import React, { useCallback, useEffect, useMemo, useState } from "react";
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
import { computeLookupHash } from "./src/crypto/transferCrypto";
import {
  filterSharableItems,
  loadDeviceSharableItems,
  SharableCategory,
  SharableItem,
} from "./src/discovery/mediaIndexer";
import {
  deleteTransfer,
  listRecentTransfers,
  TransferMode,
  TransferRecord,
  upsertTransfer,
} from "./src/storage/transferStore";
import { buildTransferBatch, serializeBatch } from "./src/transfer/batchManifest";
import {
  downloadAndDecryptFile,
  encryptManifest,
  TransferManifest,
} from "./src/transfer/chunkEngine";
import {
  createLocalSessionInvite,
  fetchAndReceiveLocalTransfer,
  parseLocalSessionInvite,
  publishLocalManifest,
} from "./src/transfer/localLanTransfer";

type ActiveTab = "send" | "receive";

const MAX_TRANSFER_BYTES = 100 * 1024 * 1024;
const DEFAULT_MAX_DOWNLOADS = 5;
const CATEGORIES: { key: SharableCategory; label: string }[] = [
  { key: "all", label: "All" },
  { key: "media", label: "Media" },
  { key: "audio", label: "Audio" },
  { key: "docs", label: "Docs" },
  { key: "files", label: "Files" },
];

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
  const [mode, setMode] = useState<TransferMode>("local_lan");
  const [hostIp, setHostIp] = useState("192.168.43.1");
  const [hostPort, setHostPort] = useState("8787");
  const [directUrlInput, setDirectUrlInput] = useState("");
  const [directSecretInput, setDirectSecretInput] = useState("");

  const [catalog, setCatalog] = useState<SharableItem[]>([]);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [category, setCategory] = useState<SharableCategory>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [libraryHint, setLibraryHint] = useState<string | null>(null);

  const [generatedCode, setGeneratedCode] = useState<string | null>(null);
  const [codeInput, setCodeInput] = useState("");
  const [busyMessage, setBusyMessage] = useState<string | null>(null);
  const [transfers, setTransfers] = useState<TransferRecord[]>([]);

  const refreshTransfers = useCallback(async () => {
    const items = await listRecentTransfers(20);
    setTransfers(items);
  }, []);

  const scanSharableLibrary = useCallback(async () => {
    setBusyMessage("Scanning sharable files...");
    try {
      const res = await loadDeviceSharableItems(80);
      setCatalog((prev) => {
        const pickedOnly = prev.filter((item) => item.id.startsWith("picked_"));
        const merged = new Map<string, SharableItem>();
        for (const p of pickedOnly) merged.set(p.id, p);
        for (const m of res.items) merged.set(m.id, m);
        return Array.from(merged.values());
      });
      setLibraryHint(
        `Indexed ${res.items.length} local app files. Use "+ Browse Storage File" for Gallery/Downloads.`
      );
    } finally {
      setBusyMessage(null);
    }
  }, []);

  useEffect(() => {
    void refreshTransfers();
    void scanSharableLibrary();
  }, [refreshTransfers, scanSharableLibrary]);

  const visibleItems = useMemo(
    () => filterSharableItems(catalog, category, searchQuery),
    [catalog, category, searchQuery]
  );

  const selectedItems = useMemo(
    () => catalog.filter((item) => selectedIds.includes(item.id)),
    [catalog, selectedIds]
  );

  const totalSelectedBytes = useMemo(
    () => selectedItems.reduce((acc, item) => acc + item.sizeBytes, 0),
    [selectedItems]
  );

  const toggleSelectItem = (id: string) => {
    setGeneratedCode(null);
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const handlePickExternalFile = async () => {
    const result = await DocumentPicker.getDocumentAsync({
      copyToCacheDirectory: true,
      multiple: false,
    });
    if (result.canceled || !result.assets.length) return;

    const asset = result.assets[0];
    const pickedItem: SharableItem = {
      id: `picked_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      name: asset.name,
      uri: asset.uri,
      sizeBytes: asset.size ?? 0,
      mimeType: asset.mimeType ?? "application/octet-stream",
      category: "files",
      modifiedAtEpochMs: Date.now(),
    };

    setCatalog((prev) => [pickedItem, ...prev]);
    setSelectedIds((prev) => [...prev, pickedItem.id]);
    setGeneratedCode(null);
  };

  const handlePrepareSend = async () => {
    if (selectedItems.length === 0) {
      Alert.alert("Nothing selected", "Tap one or more items from the list first.");
      return;
    }

    const batch = buildTransferBatch(selectedItems);
    if (batch.totalBytes > MAX_TRANSFER_BYTES) {
      Alert.alert(
        "Selection exceeds v1 limit",
        `Selected total is ${formatBytes(batch.totalBytes)}. Current cap is ${formatBytes(MAX_TRANSFER_BYTES)}.`
      );
      return;
    }

    const primaryEntry = batch.entries[0];
    const batchSummaryUri = `${FileSystem.cacheDirectory ?? ""}batch_${Date.now().toString(36)}.json`;
    if (batch.entries.length > 1 && FileSystem.cacheDirectory) {
      await FileSystem.writeAsStringAsync(batchSummaryUri, serializeBatch(batch));
    }

    const now = Date.now();
    const id = makeId();
    const manifest: TransferManifest = {
      v: 1,
      name:
        batch.entries.length === 1
          ? primaryEntry.name
          : `${primaryEntry.name} (+${batch.entries.length - 1} more)`,
      mimeType:
        batch.entries.length === 1
          ? primaryEntry.mimeType
          : "application/x-hiveshare-batch+json",
      sizeBytes: batch.totalBytes,
    };

    if (mode === "local_lan") {
      setBusyMessage("Creating local LAN share invite...");
      try {
        const portNum = Number.parseInt(hostPort, 10);
        const invite = createLocalSessionInvite(hostIp, portNum);
        const lookupHash = await computeLookupHash(invite.sessionId);

        const record: TransferRecord = {
          id,
          direction: "send",
          mode: "local_lan",
          status: "ready",
          lookupCode: invite.sessionId,
          lookupHash,
          secretKeyHex: invite.secretKeyHex,
          localBundleUri: batch.entries.length > 1 ? batchSummaryUri : primaryEntry.uri,
          outputUri: null,
          uploadUrl: null,
          localEndpoint: `http://${invite.hostIp}:${invite.port}`,
          totalBytes: batch.totalBytes,
          uploadedBytes: 0,
          downloadedBytes: 0,
          sha256Digest: null,
          expiresAtEpochMs: now + 3600 * 1000,
          maxDownloads: DEFAULT_MAX_DOWNLOADS,
          downloadCount: 0,
          lastError: null,
          createdAtEpochMs: now,
          updatedAtEpochMs: now,
        };

        await upsertTransfer(record);
        setGeneratedCode(invite.inviteCode);

        try {
          await publishLocalManifest({ invite, manifest });
        } catch (err) {
          await upsertTransfer({
            ...record,
            status: "paused_offline",
            lastError:
              err instanceof Error ? err.message : "Local host unreachable on LAN",
            updatedAtEpochMs: Date.now(),
          });
        }

        await refreshTransfers();
      } catch (err) {
        Alert.alert(
          "Local LAN setup failed",
          err instanceof Error ? err.message : "Invalid LAN settings"
        );
      } finally {
        setBusyMessage(null);
      }
      return;
    }

    const cleanUrl = directUrlInput.trim();
    const cleanSecret = directSecretInput.trim();
    if (!/^https?:\/\/.+/i.test(cleanUrl) || !/^[0-9a-fA-F]{32,128}$/.test(cleanSecret)) {
      Alert.alert(
        "Direct peer info required",
        "Enter a reachable direct http(s) endpoint URL and a 32-128 hex secret key."
      );
      return;
    }

    setBusyMessage("Encrypting manifest for direct transfer...");
    try {
      const sessionId = `peer_${Date.now().toString(36)}`;
      const lookupHash = await computeLookupHash(sessionId);
      const _encryptedManifest = encryptManifest(manifest, cleanSecret);
      void _encryptedManifest;

      const record: TransferRecord = {
        id,
        direction: "send",
        mode: "long_distance",
        status: "ready",
        lookupCode: sessionId,
        lookupHash,
        secretKeyHex: cleanSecret,
        localBundleUri: batch.entries.length > 1 ? batchSummaryUri : primaryEntry.uri,
        outputUri: null,
        uploadUrl: cleanUrl,
        localEndpoint: cleanUrl,
        totalBytes: batch.totalBytes,
        uploadedBytes: 0,
        downloadedBytes: 0,
        sha256Digest: null,
        expiresAtEpochMs: now + 86_400 * 1000,
        maxDownloads: DEFAULT_MAX_DOWNLOADS,
        downloadCount: 0,
        lastError: null,
        createdAtEpochMs: now,
        updatedAtEpochMs: now,
      };

      await upsertTransfer(record);
      setGeneratedCode(`${cleanUrl}#${cleanSecret}`);
      await refreshTransfers();
    } finally {
      setBusyMessage(null);
    }
  };

  const handleCopyCode = async (value: string) => {
    await Clipboard.setStringAsync(value);
    Alert.alert("Copied", "Share invite copied to clipboard.");
  };

  const handlePasteFromClipboard = async () => {
    const clip = await Clipboard.getStringAsync();
    if (clip.trim()) {
      setCodeInput(clip.trim());
    }
  };

  const handleStartReceive = async () => {
    const trimmed = codeInput.trim();
    const localInvite = parseLocalSessionInvite(trimmed);
    const now = Date.now();
    const id = makeId();

    if (localInvite) {
      setBusyMessage("Connecting to local LAN sender...");
      const lookupHash = await computeLookupHash(localInvite.sessionId);
      const outputUri = `${FileSystem.documentDirectory ?? ""}hiveshare_${localInvite.sessionId}.bin`;

      const draftRecord: TransferRecord = {
        id,
        direction: "receive",
        mode: "local_lan",
        status: "downloading",
        lookupCode: localInvite.sessionId,
        lookupHash,
        secretKeyHex: localInvite.secretKeyHex,
        localBundleUri: null,
        outputUri,
        uploadUrl: null,
        localEndpoint: `http://${localInvite.hostIp}:${localInvite.port}`,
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
        const res = await fetchAndReceiveLocalTransfer({
          transferId: id,
          invite: localInvite,
          outputUri,
          onProgress: () => {
            void refreshTransfers();
          },
        });
        await upsertTransfer({
          ...draftRecord,
          status: "completed",
          totalBytes: res.sizeBytes,
          downloadedBytes: res.sizeBytes,
          updatedAtEpochMs: Date.now(),
        });
      } catch (err) {
        await upsertTransfer({
          ...draftRecord,
          status: "paused_offline",
          lastError: err instanceof Error ? err.message : "Local transfer failed",
          updatedAtEpochMs: Date.now(),
        });
      } finally {
        setBusyMessage(null);
      }

      await refreshTransfers();
      return;
    }

    const hashIdx = trimmed.lastIndexOf("#");
    const directUrl = hashIdx > 0 ? trimmed.slice(0, hashIdx) : "";
    const directSecret = hashIdx > 0 ? trimmed.slice(hashIdx + 1) : "";

    if (
      !/^https?:\/\/.+/i.test(directUrl) ||
      !/^[0-9a-fA-F]{32,128}$/.test(directSecret)
    ) {
      Alert.alert(
        "Invalid invite",
        "Enter local://ip:port/session#<secret> or http(s)://url#<hexSecret>."
      );
      return;
    }

    setBusyMessage("Downloading & decrypting direct transfer...");
    const codeLabel = `peer_${now.toString(36)}`;
    const lookupHash = await computeLookupHash(codeLabel);
    const outputUri = `${FileSystem.documentDirectory ?? ""}hiveshare_${codeLabel}.bin`;

    const draftRecord: TransferRecord = {
      id,
      direction: "receive",
      mode: "long_distance",
      status: "downloading",
      lookupCode: codeLabel,
      lookupHash,
      secretKeyHex: directSecret,
      localBundleUri: null,
      outputUri,
      uploadUrl: directUrl,
      localEndpoint: directUrl,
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
      await downloadAndDecryptFile({
        transferId: id,
        downloadUrl: directUrl,
        outputUri,
        secretKeyHex: directSecret,
        onProgress: () => {
          void refreshTransfers();
        },
      });
      await refreshTransfers();
    } catch (err) {
      await upsertTransfer({
        ...draftRecord,
        status: "paused_offline",
        lastError: err instanceof Error ? err.message : "Direct transfer failed",
        updatedAtEpochMs: Date.now(),
      });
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
          Xender-style library picker + LAN & direct transfer • Cap{" "}
          {formatBytes(MAX_TRANSFER_BYTES)}
        </Text>

        <View style={styles.tabRow}>
          <Pressable
            style={[styles.tabButton, tab === "send" && styles.tabActive]}
            onPress={() => setTab("send")}
          >
            <Text style={styles.tabText}>Send ({selectedItems.length})</Text>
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
          <>
            <View style={styles.card}>
              <View style={styles.rowBetween}>
                <Text style={styles.cardTitle}>Sharable Items ({visibleItems.length})</Text>
                <Pressable onPress={() => void scanSharableLibrary()}>
                  <Text style={styles.linkText}>Rescan</Text>
                </Pressable>
              </View>

              {libraryHint ? <Text style={styles.muted}>{libraryHint}</Text> : null}

              <TextInput
                style={styles.input}
                value={searchQuery}
                onChangeText={setSearchQuery}
                placeholder="Search media, audio, docs, files..."
                placeholderTextColor="#64748b"
                autoCapitalize="none"
                autoCorrect={false}
              />

              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.catScroll}
              >
                {CATEGORIES.map((cat) => (
                  <Pressable
                    key={cat.key}
                    style={[
                      styles.catChip,
                      category === cat.key && styles.catChipActive,
                    ]}
                    onPress={() => setCategory(cat.key)}
                  >
                    <Text style={styles.catText}>{cat.label}</Text>
                  </Pressable>
                ))}
              </ScrollView>

              <Pressable style={styles.secondaryBtn} onPress={handlePickExternalFile}>
                <Text style={styles.btnText}>+ Browse Storage File</Text>
              </Pressable>

              {visibleItems.length === 0 ? (
                <Text style={styles.muted}>
                  No indexed items in this view. Tap "+ Browse Storage File" to add one.
                </Text>
              ) : (
                visibleItems.slice(0, 25).map((item) => {
                  const checked = selectedIds.includes(item.id);
                  return (
                    <Pressable
                      key={item.id}
                      style={[styles.itemRow, checked && styles.itemRowSelected]}
                      onPress={() => toggleSelectItem(item.id)}
                    >
                      <Text style={styles.checkBox}>{checked ? "[✓]" : "[ ]"}</Text>
                      <View style={{ flex: 1 }}>
                        <Text numberOfLines={1} style={styles.itemName}>
                          {item.name}
                        </Text>
                        <Text style={styles.metaText}>
                          {item.category.toUpperCase()} • {formatBytes(item.sizeBytes)}
                        </Text>
                      </View>
                    </Pressable>
                  );
                })
              )}
            </View>

            <View style={styles.card}>
              <Text style={styles.cardTitle}>
                Selection Basket: {selectedItems.length} item(s) •{" "}
                {formatBytes(totalSelectedBytes)}
              </Text>

              <View style={styles.modeRow}>
                <Pressable
                  style={[
                    styles.modeChip,
                    mode === "local_lan" && styles.modeChipActive,
                  ]}
                  onPress={() => {
                    setMode("local_lan");
                    setGeneratedCode(null);
                  }}
                >
                  <Text style={styles.modeText}>Local LAN (No Data)</Text>
                </Pressable>
                <Pressable
                  style={[
                    styles.modeChip,
                    mode === "long_distance" && styles.modeChipActive,
                  ]}
                  onPress={() => {
                    setMode("long_distance");
                    setGeneratedCode(null);
                  }}
                >
                  <Text style={styles.modeText}>Long-Distance (Direct)</Text>
                </Pressable>
              </View>

              {mode === "local_lan" ? (
                <View style={styles.rowGap}>
                  <TextInput
                    style={[styles.input, { flex: 2 }]}
                    value={hostIp}
                    onChangeText={setHostIp}
                    placeholder="Host IP (192.168.43.1)"
                    placeholderTextColor="#64748b"
                    autoCapitalize="none"
                    autoCorrect={false}
                  />
                  <TextInput
                    style={[styles.input, { flex: 1 }]}
                    value={hostPort}
                    onChangeText={setHostPort}
                    placeholder="8787"
                    placeholderTextColor="#64748b"
                    keyboardType="number-pad"
                  />
                </View>
              ) : (
                <View style={{ gap: 8 }}>
                  <TextInput
                    style={styles.input}
                    value={directUrlInput}
                    onChangeText={setDirectUrlInput}
                    placeholder="Direct endpoint URL (http://peer-ip:port/blob)"
                    placeholderTextColor="#64748b"
                    autoCapitalize="none"
                    autoCorrect={false}
                  />
                  <TextInput
                    style={styles.input}
                    value={directSecretInput}
                    onChangeText={setDirectSecretInput}
                    placeholder="32-128 hex key (e.g. 64 hex chars)"
                    placeholderTextColor="#64748b"
                    autoCapitalize="none"
                    autoCorrect={false}
                  />
                </View>
              )}

              <Pressable style={styles.primaryBtn} onPress={handlePrepareSend}>
                <Text style={styles.btnText}>
                  {mode === "local_lan"
                    ? "Create Local Invite"
                    : "Prepare Direct Invite"}
                </Text>
              </Pressable>

              {generatedCode ? (
                <View style={styles.codeBox}>
                  <Text style={styles.codeLabel}>
                    {mode === "local_lan"
                      ? "Local LAN Invite (same Wi-Fi/Hotspot):"
                      : "Direct Invite:"}
                  </Text>
                  <Text selectable style={styles.codeValue}>
                    {generatedCode}
                  </Text>
                  <Pressable
                    style={styles.smallBtn}
                    onPress={() => handleCopyCode(generatedCode)}
                  >
                    <Text style={styles.btnText}>Copy Invite</Text>
                  </Pressable>
                </View>
              ) : null}
            </View>
          </>
        ) : (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Receive by Local or Direct Invite</Text>
            <TextInput
              style={styles.input}
              value={codeInput}
              onChangeText={setCodeInput}
              placeholder="local://ip:port/id#<secret> or http(s)://url#<secret>"
              placeholderTextColor="#64748b"
              autoCapitalize="none"
              autoCorrect={false}
            />
            <View style={styles.rowGap}>
              <Pressable style={styles.secondaryBtn} onPress={handlePasteFromClipboard}>
                <Text style={styles.btnText}>Paste Clipboard</Text>
              </Pressable>
              <Pressable style={styles.primaryBtn} onPress={handleStartReceive}>
                <Text style={styles.btnText}>Connect & Receive</Text>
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
                    [{item.direction.toUpperCase()} •{" "}
                    {item.mode === "local_lan" ? "LAN" : "DIRECT"}] {item.lookupCode}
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
  modeRow: { flexDirection: "row", gap: 8 },
  modeChip: {
    flex: 1,
    paddingVertical: 8,
    paddingHorizontal: 10,
    borderRadius: 8,
    backgroundColor: "#0b1120",
    borderWidth: 1,
    borderColor: "#334155",
    alignItems: "center",
  },
  modeChipActive: {
    borderColor: "#38bdf8",
    backgroundColor: "#0c4a6e",
  },
  modeText: { color: "#e2e8f0", fontSize: 12, fontWeight: "600" },
  catScroll: { gap: 8, paddingVertical: 2 },
  catChip: {
    paddingVertical: 6,
    paddingHorizontal: 12,
    borderRadius: 999,
    backgroundColor: "#0b1120",
    borderWidth: 1,
    borderColor: "#334155",
  },
  catChipActive: {
    backgroundColor: "#0369a1",
    borderColor: "#38bdf8",
  },
  catText: { color: "#f8fafc", fontSize: 12, fontWeight: "600" },
  itemRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    padding: 10,
    borderRadius: 8,
    backgroundColor: "#0b1120",
    borderWidth: 1,
    borderColor: "#1e293b",
  },
  itemRowSelected: {
    borderColor: "#38bdf8",
    backgroundColor: "#0c4a6e",
  },
  checkBox: { color: "#38bdf8", fontWeight: "700", fontSize: 13 },
  itemName: { color: "#f8fafc", fontSize: 13, fontWeight: "600" },
  card: {
    backgroundColor: "#111827",
    borderRadius: 12,
    padding: 14,
    gap: 10,
    borderWidth: 1,
    borderColor: "#1f2937",
  },
  cardTitle: { fontSize: 16, fontWeight: "700", color: "#e2e8f0" },
  rowBetween: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },
  linkText: { color: "#38bdf8", fontSize: 13, fontWeight: "600" },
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
