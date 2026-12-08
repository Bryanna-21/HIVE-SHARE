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

type ActiveTab = "send" | "receive" | "queue";
type SendStep = "select" | "configure";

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
  const [sendStep, setSendStep] = useState<SendStep>("select");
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
    const items = await listRecentTransfers(25);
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
        `${res.items.length} local items indexed • Tap "+ File" for Gallery or Downloads`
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
      Alert.alert("Nothing selected", "Select at least one item first.");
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
      setBusyMessage("Creating local LAN invite...");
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
    Alert.alert("Copied", "Invite copied to clipboard.");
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
      setTab("queue");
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
    setTab("queue");
  };

  const handleRemoveTransfer = async (id: string) => {
    await deleteTransfer(id);
    await refreshTransfers();
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      <StatusBar style="light" />

      <View style={styles.header}>
        <View>
          <Text style={styles.title}>HIVE-SHARE</Text>
          <Text style={styles.subtitle}>
            Local LAN (0 MB data) • Direct Peer • {formatBytes(MAX_TRANSFER_BYTES)} cap
          </Text>
        </View>
        <View style={styles.badgePill}>
          <Text style={styles.badgeText}>
            {mode === "local_lan" ? "LAN READY" : "DIRECT"}
          </Text>
        </View>
      </View>

      {busyMessage ? (
        <View style={styles.busyBanner}>
          <ActivityIndicator size="small" color="#38bdf8" />
          <Text style={styles.busyText}>{busyMessage}</Text>
        </View>
      ) : null}

      <ScrollView contentContainerStyle={styles.body}>
        {tab === "send" && sendStep === "select" ? (
          <View style={styles.card}>
            <View style={styles.rowBetween}>
              <Text style={styles.cardTitle}>Sharable Files ({visibleItems.length})</Text>
              <View style={styles.rowGap}>
                <Pressable style={styles.miniBtn} onPress={() => void scanSharableLibrary()}>
                  <Text style={styles.miniBtnText}>Rescan</Text>
                </Pressable>
                <Pressable style={styles.miniBtnAccent} onPress={handlePickExternalFile}>
                  <Text style={styles.miniBtnText}>+ File</Text>
                </Pressable>
              </View>
            </View>

            {libraryHint ? <Text style={styles.muted}>{libraryHint}</Text> : null}

            <TextInput
              style={styles.input}
              value={searchQuery}
              onChangeText={setSearchQuery}
              placeholder="Search by file name or type..."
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

            {visibleItems.length === 0 ? (
              <View style={styles.emptyBox}>
                <Text style={styles.muted}>No matching files in this category.</Text>
                <Pressable style={styles.secondaryBtn} onPress={handlePickExternalFile}>
                  <Text style={styles.btnText}>Pick from Device Storage</Text>
                </Pressable>
              </View>
            ) : (
              visibleItems.slice(0, 30).map((item) => {
                const checked = selectedIds.includes(item.id);
                return (
                  <Pressable
                    key={item.id}
                    style={[styles.itemRow, checked && styles.itemRowSelected]}
                    onPress={() => toggleSelectItem(item.id)}
                  >
                    <View style={[styles.checkCircle, checked && styles.checkCircleActive]}>
                      <Text style={styles.checkMark}>{checked ? "✓" : ""}</Text>
                    </View>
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
        ) : null}

        {tab === "send" && sendStep === "configure" ? (
          <View style={styles.card}>
            <View style={styles.rowBetween}>
              <Text style={styles.cardTitle}>
                Send Basket ({selectedItems.length} • {formatBytes(totalSelectedBytes)})
              </Text>
              <Pressable onPress={() => setSendStep("select")}>
                <Text style={styles.linkText}>← Edit Files</Text>
              </Pressable>
            </View>

            <View style={styles.basketSummary}>
              {selectedItems.map((it) => (
                <Text key={it.id} numberOfLines={1} style={styles.metaText}>
                  • {it.name} ({formatBytes(it.sizeBytes)})
                </Text>
              ))}
            </View>

            <Text style={styles.fieldLabel}>Transport Mode</Text>
            <View style={styles.modeRow}>
              <Pressable
                style={[
                  styles.modeCard,
                  mode === "local_lan" && styles.modeCardActiveLan,
                ]}
                onPress={() => {
                  setMode("local_lan");
                  setGeneratedCode(null);
                }}
              >
                <Text style={styles.modeTitle}>Local LAN</Text>
                <Text style={styles.modeSub}>Same Wi-Fi / Hotspot • 0 MB</Text>
              </Pressable>
              <Pressable
                style={[
                  styles.modeCard,
                  mode === "long_distance" && styles.modeCardActiveDirect,
                ]}
                onPress={() => {
                  setMode("long_distance");
                  setGeneratedCode(null);
                }}
              >
                <Text style={styles.modeTitle}>Direct Peer</Text>
                <Text style={styles.modeSub}>Reachable URL • No Cloud DB</Text>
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
                  placeholder="Direct URL (http://host:port/blob)"
                  placeholderTextColor="#64748b"
                  autoCapitalize="none"
                  autoCorrect={false}
                />
                <TextInput
                  style={styles.input}
                  value={directSecretInput}
                  onChangeText={setDirectSecretInput}
                  placeholder="Secret hex key (32–128 hex chars)"
                  placeholderTextColor="#64748b"
                  autoCapitalize="none"
                  autoCorrect={false}
                />
              </View>
            )}

            <Pressable style={styles.primaryBtn} onPress={handlePrepareSend}>
              <Text style={styles.btnText}>
                {mode === "local_lan" ? "Generate LAN Invite" : "Generate Direct Invite"}
              </Text>
            </Pressable>

            {generatedCode ? (
              <View style={styles.codeBox}>
                <Text style={styles.codeLabel}>Share Invite with Receiver</Text>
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
        ) : null}

        {tab === "receive" ? (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Receive Transfer</Text>
            <Text style={styles.muted}>
              Paste a local LAN session invite (local://ip:port/id#secret) or direct
              endpoint invite (http(s)://url#secret).
            </Text>
            <TextInput
              style={styles.input}
              value={codeInput}
              onChangeText={setCodeInput}
              placeholder="local://192.168.43.1:8787/lan_..."
              placeholderTextColor="#64748b"
              autoCapitalize="none"
              autoCorrect={false}
            />
            <View style={styles.rowGap}>
              <Pressable style={styles.secondaryBtn} onPress={handlePasteFromClipboard}>
                <Text style={styles.btnText}>Paste</Text>
              </Pressable>
              <Pressable style={styles.primaryBtn} onPress={handleStartReceive}>
                <Text style={styles.btnText}>Receive & Decrypt</Text>
              </Pressable>
            </View>
          </View>
        ) : null}

        {tab === "queue" ? (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Transfer History ({transfers.length})</Text>
            {transfers.length === 0 ? (
              <Text style={styles.muted}>No transfers recorded yet.</Text>
            ) : (
              transfers.map((item) => (
                <View key={item.id} style={styles.txItem}>
                  <View style={styles.txHeader}>
                    <Text style={styles.txCode}>
                      {item.direction.toUpperCase()} •{" "}
                      {item.mode === "local_lan" ? "LAN" : "DIRECT"} • {item.lookupCode}
                    </Text>
                    <Text style={styles.txStatus}>{item.status}</Text>
                  </View>
                  <Text style={styles.metaText}>
                    Total: {formatBytes(item.totalBytes)} • Done:{" "}
                    {formatBytes(item.downloadedBytes || item.uploadedBytes)}
                  </Text>
                  {item.lastError ? (
                    <Text style={styles.errorText}>{item.lastError}</Text>
                  ) : null}
                  <Pressable onPress={() => handleRemoveTransfer(item.id)}>
                    <Text style={styles.removeLink}>Delete record</Text>
                  </Pressable>
                </View>
              ))
            )}
          </View>
        ) : null}
      </ScrollView>

      {tab === "send" && sendStep === "select" && selectedItems.length > 0 ? (
        <View style={styles.stickyBar}>
          <View style={{ flex: 1 }}>
            <Text style={styles.stickyTitle}>
              {selectedItems.length} selected • {formatBytes(totalSelectedBytes)}
            </Text>
            <Text style={styles.metaText}>Cap: {formatBytes(MAX_TRANSFER_BYTES)}</Text>
          </View>
          <Pressable style={styles.stickyBtn} onPress={() => setSendStep("configure")}>
            <Text style={styles.btnText}>Next: Mode →</Text>
          </Pressable>
        </View>
      ) : null}

      <View style={styles.bottomNav}>
        <Pressable
          style={[styles.navItem, tab === "send" && styles.navItemActive]}
          onPress={() => setTab("send")}
        >
          <Text style={[styles.navText, tab === "send" && styles.navTextActive]}>
            Send{selectedItems.length > 0 ? ` (${selectedItems.length})` : ""}
          </Text>
        </Pressable>
        <Pressable
          style={[styles.navItem, tab === "receive" && styles.navItemActive]}
          onPress={() => setTab("receive")}
        >
          <Text style={[styles.navText, tab === "receive" && styles.navTextActive]}>
            Receive
          </Text>
        </Pressable>
        <Pressable
          style={[styles.navItem, tab === "queue" && styles.navItemActive]}
          onPress={() => setTab("queue")}
        >
          <Text style={[styles.navText, tab === "queue" && styles.navTextActive]}>
            Queue ({transfers.length})
          </Text>
        </Pressable>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: "#090d16" },
  header: {
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 10,
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    borderBottomWidth: 1,
    borderBottomColor: "#1e293b",
  },
  title: { fontSize: 22, fontWeight: "800", color: "#f8fafc", letterSpacing: 0.4 },
  subtitle: { fontSize: 12, color: "#94a3b8", marginTop: 2 },
  badgePill: {
    backgroundColor: "#064e3b",
    borderColor: "#10b981",
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
  },
  badgeText: { color: "#6ee7b7", fontSize: 11, fontWeight: "700" },
  busyBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 8,
    backgroundColor: "#0c4a6e",
  },
  busyText: { color: "#e0f2fe", fontSize: 12, fontWeight: "600" },
  body: { padding: 14, gap: 12, paddingBottom: 92 },
  card: {
    backgroundColor: "#111827",
    borderRadius: 14,
    padding: 14,
    gap: 10,
    borderWidth: 1,
    borderColor: "#1e293b",
  },
  cardTitle: { fontSize: 16, fontWeight: "700", color: "#f1f5f9" },
  fieldLabel: { fontSize: 12, fontWeight: "700", color: "#94a3b8", marginTop: 2 },
  rowBetween: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },
  rowGap: { flexDirection: "row", gap: 8 },
  linkText: { color: "#38bdf8", fontSize: 13, fontWeight: "600" },
  miniBtn: {
    backgroundColor: "#1e293b",
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
  },
  miniBtnAccent: {
    backgroundColor: "#0284c7",
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
  },
  miniBtnText: { color: "#f8fafc", fontSize: 12, fontWeight: "700" },
  input: {
    backgroundColor: "#090d16",
    color: "#f8fafc",
    borderWidth: 1,
    borderColor: "#334155",
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
  },
  catScroll: { gap: 8, paddingVertical: 2 },
  catChip: {
    paddingVertical: 7,
    paddingHorizontal: 14,
    borderRadius: 999,
    backgroundColor: "#090d16",
    borderWidth: 1,
    borderColor: "#334155",
  },
  catChipActive: {
    backgroundColor: "#0284c7",
    borderColor: "#38bdf8",
  },
  catText: { color: "#f8fafc", fontSize: 12, fontWeight: "600" },
  emptyBox: { paddingVertical: 14, gap: 10, alignItems: "center" },
  itemRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    padding: 11,
    borderRadius: 10,
    backgroundColor: "#090d16",
    borderWidth: 1,
    borderColor: "#1e293b",
  },
  itemRowSelected: {
    borderColor: "#0ea5e9",
    backgroundColor: "#0c4a6e",
  },
  checkCircle: {
    width: 22,
    height: 22,
    borderRadius: 11,
    borderWidth: 1.5,
    borderColor: "#475569",
    alignItems: "center",
    justifyContent: "center",
  },
  checkCircleActive: {
    backgroundColor: "#0ea5e9",
    borderColor: "#38bdf8",
  },
  checkMark: { color: "#f8fafc", fontSize: 12, fontWeight: "800" },
  itemName: { color: "#f8fafc", fontSize: 13, fontWeight: "600" },
  basketSummary: {
    backgroundColor: "#090d16",
    borderRadius: 10,
    padding: 10,
    gap: 4,
    borderWidth: 1,
    borderColor: "#1e293b",
  },
  modeRow: { flexDirection: "row", gap: 8 },
  modeCard: {
    flex: 1,
    padding: 11,
    borderRadius: 10,
    backgroundColor: "#090d16",
    borderWidth: 1,
    borderColor: "#334155",
    gap: 3,
  },
  modeCardActiveLan: {
    borderColor: "#10b981",
    backgroundColor: "#064e3b",
  },
  modeCardActiveDirect: {
    borderColor: "#38bdf8",
    backgroundColor: "#0c4a6e",
  },
  modeTitle: { color: "#f8fafc", fontSize: 13, fontWeight: "700" },
  modeSub: { color: "#cbd5e1", fontSize: 11 },
  primaryBtn: {
    backgroundColor: "#0284c7",
    paddingVertical: 12,
    paddingHorizontal: 14,
    borderRadius: 10,
    alignItems: "center",
    flex: 1,
  },
  secondaryBtn: {
    backgroundColor: "#1e293b",
    paddingVertical: 12,
    paddingHorizontal: 14,
    borderRadius: 10,
    alignItems: "center",
    flex: 1,
  },
  smallBtn: {
    backgroundColor: "#0284c7",
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 8,
    alignSelf: "flex-start",
  },
  btnText: { color: "#f8fafc", fontWeight: "700", fontSize: 14 },
  metaText: { color: "#94a3b8", fontSize: 12 },
  codeBox: {
    backgroundColor: "#090d16",
    borderColor: "#0ea5e9",
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
    gap: 6,
  },
  codeLabel: { color: "#94a3b8", fontSize: 12, fontWeight: "600" },
  codeValue: { color: "#38bdf8", fontWeight: "700", fontSize: 13 },
  muted: { color: "#64748b", fontSize: 12 },
  txItem: {
    borderTopWidth: 1,
    borderTopColor: "#1e293b",
    paddingTop: 10,
    gap: 4,
  },
  txHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  txCode: { color: "#f8fafc", fontWeight: "600", fontSize: 12, flex: 1 },
  txStatus: { color: "#38bdf8", fontSize: 12, fontWeight: "700" },
  errorText: { color: "#f87171", fontSize: 12 },
  removeLink: { color: "#94a3b8", fontSize: 12, marginTop: 2 },
  stickyBar: {
    position: "absolute",
    left: 14,
    right: 14,
    bottom: 62,
    backgroundColor: "#0f172a",
    borderColor: "#0ea5e9",
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  stickyTitle: { color: "#f8fafc", fontSize: 13, fontWeight: "700" },
  stickyBtn: {
    backgroundColor: "#0284c7",
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 8,
  },
  bottomNav: {
    flexDirection: "row",
    borderTopWidth: 1,
    borderTopColor: "#1e293b",
    backgroundColor: "#090d16",
    paddingVertical: 6,
    paddingHorizontal: 10,
    gap: 6,
  },
  navItem: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: 10,
    alignItems: "center",
  },
  navItemActive: {
    backgroundColor: "#1e293b",
  },
  navText: { color: "#94a3b8", fontSize: 13, fontWeight: "600" },
  navTextActive: { color: "#38bdf8", fontWeight: "700" },
});
