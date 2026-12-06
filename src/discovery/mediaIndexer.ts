import * as FileSystem from "expo-file-system";
import * as MediaLibrary from "expo-media-library";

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

function classifyMimeAndName(
  mimeType: string,
  name: string,
  mediaType?: MediaLibrary.MediaTypeValue
): Exclude<SharableCategory, "all"> {
  const lowerName = name.toLowerCase();
  const lowerMime = mimeType.toLowerCase();

  if (
    mediaType === MediaLibrary.MediaType.photo ||
    mediaType === MediaLibrary.MediaType.video ||
    lowerMime.startsWith("image/") ||
    lowerMime.startsWith("video/")
  ) {
    return "media";
  }

  if (
    mediaType === MediaLibrary.MediaType.audio ||
    lowerMime.startsWith("audio/") ||
    /\.(mp3|m4a|wav|ogg|flac|aac)$/i.test(lowerName)
  ) {
    return "audio";
  }

  if (
    /\.(pdf|doc|docx|xls|xlsx|ppt|pptx|txt|csv|md|json)$/i.test(lowerName) ||
    lowerMime.includes("pdf") ||
    lowerMime.includes("document") ||
    lowerMime.includes("spreadsheet") ||
    lowerMime.includes("text/")
  ) {
    return "docs";
  }

  return "files";
}

export async function loadDeviceSharableItems(maxItems = 80): Promise<{
  items: SharableItem[];
  permissionGranted: boolean;
}> {
  const perm = await MediaLibrary.requestPermissionsAsync();
  if (!perm.granted) {
    return { items: [], permissionGranted: false };
  }

  const page = await MediaLibrary.getAssetsAsync({
    first: maxItems,
    mediaType: [
      MediaLibrary.MediaType.photo,
      MediaLibrary.MediaType.video,
      MediaLibrary.MediaType.audio,
    ],
    sortBy: [MediaLibrary.SortBy.creationTime],
  });

  const items: SharableItem[] = [];

  for (const asset of page.assets) {
    let resolvedUri = asset.uri;
    let fileSize = 0;

    try {
      const info = await FileSystem.getInfoAsync(asset.uri);
      if (info.exists) {
        resolvedUri = info.uri;
        if ("size" in info && typeof info.size === "number") {
          fileSize = info.size;
        }
      }
    } catch {
      // Keep asset.uri if FileSystem metadata is unavailable
    }

    const mimeGuess =
      asset.mediaType === MediaLibrary.MediaType.video
        ? "video/mp4"
        : asset.mediaType === MediaLibrary.MediaType.audio
          ? "audio/mpeg"
          : "image/jpeg";

    const name = asset.filename || `asset_${asset.id}`;
    items.push({
      id: `media_${asset.id}`,
      name,
      uri: resolvedUri,
      sizeBytes: fileSize,
      mimeType: mimeGuess,
      category: classifyMimeAndName(mimeGuess, name, asset.mediaType),
      modifiedAtEpochMs: Math.round((asset.creationTime || 0) * 1000),
    });
  }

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
