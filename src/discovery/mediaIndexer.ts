import * as FileSystem from "expo-file-system";

export type SharableCategory = "all" | "media" | "audio" | "docs" | "files";

export interface SharableItem {
  id: string;
  name: string;
  uri: string;
  sizeBytes: number;
  mimeType: string;
  category: Exclude<SharableCategory, "all">;
  modifiedAtEpochMs: number;
}

function classifyFileName(name: string): {
  category: Exclude<SharableCategory, "all">;
  mimeType: string;
} {
  const lower = name.toLowerCase();

  if (/\.(jpg|jpeg|png|gif|webp|heic|mp4|mov|mkv|avi|webm)$/i.test(lower)) {
    const ext = lower.split(".").pop() ?? "bin";
    const isVideo = /^(mp4|mov|mkv|avi|webm)$/.test(ext);
    return {
      category: "media",
      mimeType: `${isVideo ? "video" : "image"}/${ext === "jpg" ? "jpeg" : ext}`,
    };
  }

  if (/\.(mp3|m4a|wav|ogg|flac|aac|opus)$/i.test(lower)) {
    const ext = lower.split(".").pop() ?? "mpeg";
    return {
      category: "audio",
      mimeType: `audio/${ext === "mp3" ? "mpeg" : ext}`,
    };
  }

  if (/\.(pdf|doc|docx|xls|xlsx|ppt|pptx|txt|csv|md|json)$/i.test(lower)) {
    return {
      category: "docs",
      mimeType: lower.endsWith(".pdf")
        ? "application/pdf"
        : lower.endsWith(".json")
          ? "application/json"
          : "text/plain",
    };
  }

  return {
    category: "files",
    mimeType: "application/octet-stream",
  };
}

async function scanDirectory(
  dirUri: string,
  depth: number,
  maxDepth: number,
  maxItems: number,
  out: SharableItem[]
): Promise<void> {
  if (depth > maxDepth || out.length >= maxItems) return;

  let names: string[] = [];
  try {
    names = await FileSystem.readDirectoryAsync(dirUri);
  } catch {
    return;
  }

  const normalizedDir = dirUri.endsWith("/") ? dirUri : `${dirUri}/`;

  for (const name of names) {
    if (out.length >= maxItems) break;
    if (name.startsWith("hiveshare_") && name.endsWith(".bin")) continue;

    const childUri = `${normalizedDir}${name}`;
    try {
      const info = await FileSystem.getInfoAsync(childUri);
      if (!info.exists) continue;

      if (info.isDirectory) {
        await scanDirectory(childUri, depth + 1, maxDepth, maxItems, out);
        continue;
      }

      const { category, mimeType } = classifyFileName(name);
      const sizeBytes =
        "size" in info && typeof info.size === "number" ? info.size : 0;
      const modifiedAtEpochMs =
        "modificationTime" in info && typeof info.modificationTime === "number"
          ? Math.round(info.modificationTime * 1000)
          : 0;

      out.push({
        id: `fs_${encodeURIComponent(childUri)}`,
        name,
        uri: childUri,
        sizeBytes,
        mimeType,
        category,
        modifiedAtEpochMs,
      });
    } catch {
      // Skip unreadable entries
    }
  }
}

export async function loadDeviceSharableItems(maxItems = 80): Promise<{
  items: SharableItem[];
  permissionGranted: boolean;
}> {
  const roots = [
    FileSystem.documentDirectory,
    FileSystem.cacheDirectory,
  ].filter((u): u is string => Boolean(u));

  const items: SharableItem[] = [];
  for (const root of roots) {
    if (items.length >= maxItems) break;
    await scanDirectory(root, 0, 2, maxItems, items);
  }

  items.sort((a, b) => b.modifiedAtEpochMs - a.modifiedAtEpochMs);
  return { items, permissionGranted: true };
}

export function filterSharableItems(
  items: SharableItem[],
  category: SharableCategory,
  query: string
): SharableItem[] {
  const q = query.trim().toLowerCase();
  return items.filter((item) => {
    const matchesCat = category === "all" || item.category === category;
    if (!matchesCat) return false;
    if (!q) return true;
    return (
      item.name.toLowerCase().includes(q) ||
      item.mimeType.toLowerCase().includes(q) ||
      item.category.toLowerCase().includes(q)
    );
  });
}
