import React, { useCallback, useEffect, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Pressable,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import * as Clipboard from "expo-clipboard";
import * as DocumentPicker from "expo-document-picker";
import * as FileSystem from "expo-file-system";
import { StatusBar } from "expo-status-bar";
import {
  computeLookupHash,
  generateShareCodeBundle,
  parseShareCode,
} from "./src/crypto/transferCrypto";
import { createTransferApiClient } from "./src/net/transferApi";
import {
  deleteTransfer,
  listRecentTransfers,
  TransferRecord,
  upsertTransfer,
} from "./src/storage/transferStore";
import {
  encryptManifest,
  uploadEncryptedFileTus,
} from "./src/transfer/chunkEngine";

type ActiveTab = "send" | "receive";

const MAX_TRANSFER_BYTES = 100 * 1024 * 1024; // 100 MB v1 ceiling
const DEFAULT_TTL_SECONDS = 86_400; // 24 hours
const DEFAULT_MAX_DOWNLOADS = 3;
const API_BASE_URL =
  process.env.EXPO_PUBLIC_API_URL?.trim() || "https://api.hiveshare.local";

function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const idx = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / Math.pow(1024, idx);
  return `${val >= 10 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

function makeId(): string {
  return `tx_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export default function App() {
  const [tab, setTab] = useState<ActiveTab>("send");
  const [selectedFile, setSelectedFile] =
    useState<DocumentPicker.DocumentPickerAsset | null>(null);
  const [generatedCode, setGeneratedCode] = useState<string | null>(null);
  const [codeInput, setCodeInput] = useState("");
  const [busyMessage, setBusyMessage] = useState<string | null>(null);
  const [transfers, setTransfers] = useState<TransferRecord[]>([]);

  const api = createTransferApiClient(API_BASE_URL);

  const refreshTransfers = useCallback(async () => {
    const items = await listRecentTransfers(20);
    setTransfers(items);
  }, []);

  useEffect(() => {
    void refreshTransfers();
  }, [refreshTransfers]);

  const handlePickFile = async () => {
    const result = await DocumentPicker.getDocumentAsync({
      copyToCacheDirectory: true,
      multiple: false,
    });
    if (result.canceled || !result.assets.length) return;

    const asset = result.assets[0];
    const size = asset.size ?? 0;
    if (size > MAX_TRANSFER_BYTES) {
      Alert.alert(
        "File exceeds v1 limit",
        `Selected file is ${formatBytes(size)}. Current cap is ${formatBytes(MAX_TRANSFER_BYTES)}.`
      );
      return;
    }

    setSelectedFile(asset);
    setGeneratedCode(null);
  };

  const handlePrepareSend = async () => {
    if (!selectedFile) {
      Alert.alert("No file selected", "Pick a file first before generating a share code.");
      return;
    }

    setBusyMessage("Encrypting manifest & registering transfer...");
    try {
      const codeBundle = await generateShareCodeBundle();
      const lookupHash = await computeLookupHash(codeBundle.lookupCode);
      const sizeBytes = selectedFile.size ?? 0;
      const now = Date.now();
      const id = makeId();

      const encryptedManifest = encryptManifest(
        {
          v: 1,
          name: selectedFile.name,
          mimeType: selectedFile.mimeType ?? "application/octet-stream",
          sizeBytes,
        },
        codeBundle.secretKeyHex
      );

      const record: TransferRecord = {
        id,
        direction: "send",
        status: "uploading",
        lookupCode: codeBundle.lookupCode,
        lookupHash,
        secretKeyHex: codeBundle.secretKeyHex,
        localBundleUri: selectedFile.uri,
        outputUri: null,
        uploadUrl: null,
        totalBytes: sizeBytes,
        uploadedBytes: 0,
        downloadedBytes: 0,
        sha256Digest: null,
        expiresAtEpochMs: now + DEFAULT_TTL_SECONDS * 1000,
        maxDownloads: DEFAULT_MAX_DOWNLOADS,
        downloadCount: 0,
        lastError: null,
        createdAtEpochMs: now,
        updatedAtEpochMs: now,
      };

      await upsertTransfer(record);
      setGeneratedCode(codeBundle.fullCode);

      try {
        const created = await api.createTransfer({
          lookupHash,
          sizeBytes,
          ttlSeconds: DEFAULT_TTL_SECONDS,
          maxDownloads: DEFAULT_MAX_DOWNLOADS,
          encryptedManifest,
          sha256Digest: "pending-chunk-pipeline",
        });

        await upsertTransfer({
          ...record,
          uploadUrl: created.uploadUrl,
          expiresAtEpochMs: created.expiresAtEpochMs,
          updatedAtEpochMs: Date.now(),
        });

        setBusyMessage("Uploading encrypted chunks...");
        await uploadEncryptedFileTus({
          transferId: id,
          apiBaseUrl: API_BASE_URL,
          uploadUrl: created.uploadUrl,
          localFileUri: selectedFile.uri,
          totalPlainBytes: sizeBytes,
          secretKeyHex: codeBundle.secretKeyHex,
          onProgress: () => {
            void refreshTransfers();
          },
        });
      } catch (netErr) {
        await upsertTransfer({
          ...record,
          status: "paused_offline",
          lastError: netErr instanceof Error ? netErr.message : "Network error",
          updatedAtEpochMs: Date.now(),
        });
      }

      await refreshTransfers();
    } finally {
      setBusyMessage(null);
    }
  };

  const handleCopyCode = async (value: string) => {
    await Clipboard.setStringAsync(value);
    Alert.alert("Copied", "Share code copied to clipboard.");
  };

  const handlePasteFromClipboard = async () => {
    const clip = await Clipboard.getStringAsync();
    if (clip.trim()) {
      setCodeInput(clip.trim());
    }
  };

  const handleStartReceive = async () => {
    const parsed = parseShareCode(codeInput);
    if (!parsed) {
      Alert.alert(
        "Invalid code format",
        "Expected format: 123-word-word.<secret>"
      );
      return;
    }

    setBusyMessage("Looking up transfer...");
    try {
      const lookupHash = await computeLookupHash(parsed.lookupCode);
      const now = Date.now();
      const id = makeId();

      const draftRecord: TransferRecord = {
        id,
        direction: "receive",
        status: "downloading",
        lookupCode: parsed.lookupCode,
        lookupHash,
        secretKeyHex: parsed.secretKeyHex,
        localBundleUri: null,
        outputUri: `${FileSystem.documentDirectory ?? ""}hiveshare_${parsed.lookupCode}.bin`,
        uploadUrl: null,
        totalBytes: 0,
        uploadedBytes: 0,
        downloadedBytes: 0,
        sha256Digest: null,
        expiresAtEpochMs: null,
        maxDownloads: DEFAULT_MAX_DOWNLOADS,
        downloadCount: 0,
        lastError: null,
        createdAtEpochMs: now,
        updatedAtEpochMs: now,
      };

      await upsertTransfer(draftRecord);

      try {
        const meta = await api.lookupTransfer(lookupHash);
        await upsertTransfer({
          ...draftRecord,
          totalBytes: meta.sizeBytes,
          sha256Digest: meta.sha256Digest,
          expiresAtEpochMs: meta.expiresAtEpochMs,
          status: "downloading",
          updatedAtEpochMs: Date.now(),
        });
      } catch (err) {
        await upsertTransfer({
          ...draftRecord,
          status: "paused_offline",
          lastError: err instanceof Error ? err.message : "Lookup failed",
          updatedAtEpochMs: Date.now(),
        });
      }

      await refreshTransfers();
    } finally {
      setBusyMessage(null);
    }
  };

  const handleRemoveTransfer = async (id: string) => {
    await deleteTransfer(id);
    await refreshTransfers();
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      <StatusBar style="light" />
      <ScrollView contentContainerStyle={styles.container}>
        <Text style={styles.title}>HIVE-SHARE</Text>
        <Text style={styles.subtitle}>
          Code-paired async file transfer • Max {formatBytes(MAX_TRANSFER_BYTES)}
        </Text>

        <View style={styles.tabRow}>
          <Pressable
            style={[styles.tabButton, tab === "send" && styles.tabActive]}
            onPress={() => setTab("send")}
          >
            <Text style={styles.tabText}>Send</Text>
          </Pressable>
          <Pressable
            style={[styles.tabButton, tab === "receive" && styles.tabActive]}
            onPress={() => setTab("receive")}
          >
            <Text style={styles.tabText}>Receive</Text>
          </Pressable>
        </View>

        {busyMessage ? (
          <View style={styles.busyBox}>
            <ActivityIndicator color="#38bdf8" />
            <Text style={styles.busyText}>{busyMessage}</Text>
          </View>
        ) : null}

        {tab === "send" ? (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Send a File</Text>
            <Pressable style={styles.secondaryBtn} onPress={handlePickFile}>
              <Text style={styles.btnText}>
                {selectedFile ? "Change Selected File" : "Pick File"}
              </Text>
            </Pressable>

            {selectedFile ? (
              <View style={styles.metaBox}>
                <Text style={styles.metaText}>Name: {selectedFile.name}</Text>
                <Text style={styles.metaText}>
                  Size: {formatBytes(selectedFile.size ?? 0)}
                </Text>
              </View>
            ) : null}

            <Pressable style={styles.primaryBtn} onPress={handlePrepareSend}>
              <Text style={styles.btnText}>Generate Code & Queue</Text>
            </Pressable>

            {generatedCode ? (
              <View style={styles.codeBox}>
                <Text style={styles.codeLabel}>Share Code (keep secret part private):</Text>
                <Text selectable style={styles.codeValue}>
                  {generatedCode}
                </Text>
                <Pressable
                  style={styles.smallBtn}
                  onPress={() => handleCopyCode(generatedCode)}
                >
                  <Text style={styles.btnText}>Copy Code</Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        ) : (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Receive by Code</Text>
            <TextInput
              style={styles.input}
              value={codeInput}
              onChangeText={setCodeInput}
              placeholder="123-word-word.<secret>"
              placeholderTextColor="#64748b"
              autoCapitalize="none"
              autoCorrect={false}
            />
            <View style={styles.rowGap}>
              <Pressable style={styles.secondaryBtn} onPress={handlePasteFromClipboard}>
                <Text style={styles.btnText}>Paste Clipboard</Text>
              </Pressable>
              <Pressable style={styles.primaryBtn} onPress={handleStartReceive}>
                <Text style={styles.btnText}>Lookup & Receive</Text>
              </Pressable>
            </View>
          </View>
        )}

        <View style={styles.card}>
          <Text style={styles.cardTitle}>Persisted Transfers ({transfers.length})</Text>
          {transfers.length === 0 ? (
            <Text style={styles.muted}>No transfers recorded yet.</Text>
          ) : (
            transfers.map((item) => (
              <View key={item.id} style={styles.txItem}>
                <View style={styles.txHeader}>
                  <Text style={styles.txCode}>
                    [{item.direction.toUpperCase()}] {item.lookupCode}
                  </Text>
                  <Text style={styles.txStatus}>{item.status}</Text>
                </View>
                <Text style={styles.metaText}>
                  Size: {formatBytes(item.totalBytes)} • Uploaded:{" "}
                  {formatBytes(item.uploadedBytes)}
                </Text>
                {item.lastError ? (
                  <Text style={styles.errorText}>{item.lastError}</Text>
                ) : null}
                <Pressable onPress={() => handleRemoveTransfer(item.id)}>
                  <Text style={styles.removeLink}>Remove record</Text>
                </Pressable>
              </View>
            ))
          )}
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: "#0b1120" },
  container: { padding: 16, gap: 14 },
  title: { fontSize: 24, fontWeight: "700", color: "#f8fafc" },
  subtitle: { fontSize: 13, color: "#94a3b8" },
  tabRow: { flexDirection: "row", gap: 8 },
  tabButton: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: 8,
    backgroundColor: "#1e293b",
    alignItems: "center",
  },
  tabActive: { backgroundColor: "#0284c7" },
  tabText: { color: "#f8fafc", fontWeight: "600" },
  card: {
    backgroundColor: "#111827",
    borderRadius: 12,
    padding: 14,
    gap: 10,
    borderWidth: 1,
    borderColor: "#1f2937",
  },
  cardTitle: { fontSize: 16, fontWeight: "700", color: "#e2e8f0" },
  primaryBtn: {
    backgroundColor: "#0284c7",
    paddingVertical: 11,
    paddingHorizontal: 14,
    borderRadius: 8,
    alignItems: "center",
    flex: 1,
  },
  secondaryBtn: {
    backgroundColor: "#334155",
    paddingVertical: 11,
    paddingHorizontal: 14,
    borderRadius: 8,
    alignItems: "center",
    flex: 1,
  },
  smallBtn: {
    backgroundColor: "#0369a1",
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 6,
    alignSelf: "flex-start",
  },
  btnText: { color: "#f8fafc", fontWeight: "600", fontSize: 14 },
  input: {
    backgroundColor: "#0b1120",
    color: "#f8fafc",
    borderWidth: 1,
    borderColor: "#334155",
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
  },
  rowGap: { flexDirection: "row", gap: 8 },
  metaBox: { backgroundColor: "#0b1120", padding: 10, borderRadius: 8, gap: 4 },
  metaText: { color: "#cbd5e1", fontSize: 12 },
  codeBox: {
    backgroundColor: "#0f172a",
    borderColor: "#0284c7",
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    gap: 6,
  },
  codeLabel: { color: "#94a3b8", fontSize: 12 },
  codeValue: { color: "#38bdf8", fontWeight: "700", fontSize: 13 },
  busyBox: { flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 4 },
  busyText: { color: "#38bdf8", fontSize: 13 },
  muted: { color: "#64748b", fontSize: 13 },
  txItem: {
    borderTopWidth: 1,
    borderTopColor: "#1f2937",
    paddingTop: 10,
    gap: 4,
  },
  txHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  txCode: { color: "#f8fafc", fontWeight: "600", fontSize: 13 },
  txStatus: { color: "#38bdf8", fontSize: 12, fontWeight: "600" },
  errorText: { color: "#f87171", fontSize: 12 },
  removeLink: { color: "#94a3b8", fontSize: 12, marginTop: 2 },
});
