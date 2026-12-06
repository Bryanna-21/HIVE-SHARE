import { SharableItem } from "../discovery/mediaIndexer";

export interface BatchEntry {
  name: string;
  uri: string;
  mimeType: string;
  sizeBytes: number;
}

export interface TransferBatch {
  v: 1;
  entries: BatchEntry[];
  totalBytes: number;
}

export function buildTransferBatch(items: SharableItem[]): TransferBatch {
  if (items.length === 0) {
    throw new Error("Cannot build an empty transfer batch");
  }

  const entries: BatchEntry[] = items.map((item) => ({
    name: item.name,
    uri: item.uri,
    mimeType: item.mimeType,
    sizeBytes: item.sizeBytes,
  }));

  const totalBytes = entries.reduce((sum, entry) => sum + entry.sizeBytes, 0);
  return { v: 1, entries, totalBytes };
}

export function serializeBatch(batch: TransferBatch): string {
  return JSON.stringify(batch);
}

export function parseBatch(raw: string): TransferBatch {
  const parsed = JSON.parse(raw) as Partial<TransferBatch>;
  if (parsed.v !== 1 || !Array.isArray(parsed.entries) || parsed.entries.length === 0) {
    throw new Error("Invalid transfer batch payload");
  }

  for (const entry of parsed.entries) {
    if (
      typeof entry.name !== "string" ||
      typeof entry.uri !== "string" ||
      typeof entry.mimeType !== "string" ||
      typeof entry.sizeBytes !== "number"
    ) {
      throw new Error("Malformed batch entry");
    }
  }

  return {
    v: 1,
    entries: parsed.entries,
    totalBytes:
      typeof parsed.totalBytes === "number"
        ? parsed.totalBytes
        : parsed.entries.reduce((sum, entry) => sum + entry.sizeBytes, 0),
  };
}
