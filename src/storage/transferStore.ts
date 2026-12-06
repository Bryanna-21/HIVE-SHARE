import * as SQLite from "expo-sqlite";

export type TransferDirection = "send" | "receive";
export type TransferMode = "long_distance" | "local_lan";

export type TransferStatus =
  | "draft"
  | "packaging"
  | "uploading"
  | "paused_offline"
  | "ready"
  | "downloading"
  | "completed"
  | "expired"
  | "failed";

export interface TransferRecord {
  id: string;
  direction: TransferDirection;
  mode: TransferMode;
  status: TransferStatus;
  lookupCode: string;
  lookupHash: string;
  secretKeyHex: string;
  localBundleUri: string | null;
  outputUri: string | null;
  uploadUrl: string | null;
  localEndpoint: string | null;
  totalBytes: number;
  uploadedBytes: number;
  downloadedBytes: number;
  sha256Digest: string | null;
  expiresAtEpochMs: number | null;
  maxDownloads: number;
  downloadCount: number;
  lastError: string | null;
  createdAtEpochMs: number;
  updatedAtEpochMs: number;
}

let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;

async function getDb(): Promise<SQLite.SQLiteDatabase> {
  if (!dbPromise) {
    dbPromise = (async () => {
      const db = await SQLite.openDatabaseAsync("hiveshare.db");
      await db.execAsync(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS transfers (
          id TEXT PRIMARY KEY NOT NULL,
          direction TEXT NOT NULL,
          mode TEXT NOT NULL DEFAULT 'long_distance',
          status TEXT NOT NULL,
          lookup_code TEXT NOT NULL,
          lookup_hash TEXT NOT NULL,
          secret_key_hex TEXT NOT NULL,
          local_bundle_uri TEXT,
          output_uri TEXT,
          upload_url TEXT,
          local_endpoint TEXT,
          total_bytes INTEGER NOT NULL DEFAULT 0,
          uploaded_bytes INTEGER NOT NULL DEFAULT 0,
          downloaded_bytes INTEGER NOT NULL DEFAULT 0,
          sha256_digest TEXT,
          expires_at_epoch_ms INTEGER,
          max_downloads INTEGER NOT NULL DEFAULT 3,
          download_count INTEGER NOT NULL DEFAULT 0,
          last_error TEXT,
          created_at_epoch_ms INTEGER NOT NULL,
          updated_at_epoch_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_transfers_status ON transfers(status);
        CREATE INDEX IF NOT EXISTS idx_transfers_updated ON transfers(updated_at_epoch_ms DESC);
      `);

      const tableInfo = await db.getAllAsync<{ name: string }>(
        `PRAGMA table_info(transfers);`
      );
      const colNames = new Set(tableInfo.map((c) => c.name));
      if (!colNames.has("mode")) {
        await db.execAsync(
          `ALTER TABLE transfers ADD COLUMN mode TEXT NOT NULL DEFAULT 'long_distance';`
        );
      }
      if (!colNames.has("local_endpoint")) {
        await db.execAsync(
          `ALTER TABLE transfers ADD COLUMN local_endpoint TEXT;`
        );
      }
      return db;
    })();
  }
  return dbPromise;
}

interface RawTransferRow {
  id: string;
  direction: TransferDirection;
  mode: TransferMode | null;
  status: TransferStatus;
  lookup_code: string;
  lookup_hash: string;
  secret_key_hex: string;
  local_bundle_uri: string | null;
  output_uri: string | null;
  upload_url: string | null;
  local_endpoint: string | null;
  total_bytes: number;
  uploaded_bytes: number;
  downloaded_bytes: number;
  sha256_digest: string | null;
  expires_at_epoch_ms: number | null;
  max_downloads: number;
  download_count: number;
  last_error: string | null;
  created_at_epoch_ms: number;
  updated_at_epoch_ms: number;
}

function mapRow(row: RawTransferRow): TransferRecord {
  return {
    id: row.id,
    direction: row.direction,
    mode: row.mode ?? "long_distance",
    status: row.status,
    lookupCode: row.lookup_code,
    lookupHash: row.lookup_hash,
    secretKeyHex: row.secret_key_hex,
    localBundleUri: row.local_bundle_uri,
    outputUri: row.output_uri,
    uploadUrl: row.upload_url,
    localEndpoint: row.local_endpoint,
    totalBytes: row.total_bytes,
    uploadedBytes: row.uploaded_bytes,
    downloadedBytes: row.downloaded_bytes,
    sha256Digest: row.sha256_digest,
    expiresAtEpochMs: row.expires_at_epoch_ms,
    maxDownloads: row.max_downloads,
    downloadCount: row.download_count,
    lastError: row.last_error,
    createdAtEpochMs: row.created_at_epoch_ms,
    updatedAtEpochMs: row.updated_at_epoch_ms,
  };
}

export async function upsertTransfer(record: TransferRecord): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT INTO transfers (
      id, direction, mode, status, lookup_code, lookup_hash, secret_key_hex,
      local_bundle_uri, output_uri, upload_url, local_endpoint, total_bytes,
      uploaded_bytes, downloaded_bytes, sha256_digest, expires_at_epoch_ms,
      max_downloads, download_count, last_error, created_at_epoch_ms, updated_at_epoch_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      mode = excluded.mode,
      status = excluded.status,
      lookup_code = excluded.lookup_code,
      lookup_hash = excluded.lookup_hash,
      secret_key_hex = excluded.secret_key_hex,
      local_bundle_uri = excluded.local_bundle_uri,
      output_uri = excluded.output_uri,
      upload_url = excluded.upload_url,
      local_endpoint = excluded.local_endpoint,
      total_bytes = excluded.total_bytes,
      uploaded_bytes = excluded.uploaded_bytes,
      downloaded_bytes = excluded.downloaded_bytes,
      sha256_digest = excluded.sha256_digest,
      expires_at_epoch_ms = excluded.expires_at_epoch_ms,
      max_downloads = excluded.max_downloads,
      download_count = excluded.download_count,
      last_error = excluded.last_error,
      updated_at_epoch_ms = excluded.updated_at_epoch_ms;`,
    [
      record.id,
      record.direction,
      record.mode,
      record.status,
      record.lookupCode,
      record.lookupHash,
      record.secretKeyHex,
      record.localBundleUri,
      record.outputUri,
      record.uploadUrl,
      record.localEndpoint,
      record.totalBytes,
      record.uploadedBytes,
      record.downloadedBytes,
      record.sha256Digest,
      record.expiresAtEpochMs,
      record.maxDownloads,
      record.downloadCount,
      record.lastError,
      record.createdAtEpochMs,
      record.updatedAtEpochMs,
    ]
  );
}

export async function updateTransferProgress(
  id: string,
  patch: Partial<
    Pick<
      TransferRecord,
      | "status"
      | "uploadUrl"
      | "localEndpoint"
      | "localBundleUri"
      | "outputUri"
      | "uploadedBytes"
      | "downloadedBytes"
      | "sha256Digest"
      | "expiresAtEpochMs"
      | "downloadCount"
      | "lastError"
    >
  >
): Promise<void> {
  const db = await getDb();
  const now = Date.now();
  const sets: string[] = ["updated_at_epoch_ms = ?"];
  const params: (string | number | null)[] = [now];

  if (patch.status !== undefined) {
    sets.push("status = ?");
    params.push(patch.status);
  }
  if (patch.uploadUrl !== undefined) {
    sets.push("upload_url = ?");
    params.push(patch.uploadUrl);
  }
  if (patch.localEndpoint !== undefined) {
    sets.push("local_endpoint = ?");
    params.push(patch.localEndpoint);
  }
  if (patch.localBundleUri !== undefined) {
    sets.push("local_bundle_uri = ?");
    params.push(patch.localBundleUri);
  }
  if (patch.outputUri !== undefined) {
    sets.push("output_uri = ?");
    params.push(patch.outputUri);
  }
  if (patch.uploadedBytes !== undefined) {
    sets.push("uploaded_bytes = ?");
    params.push(patch.uploadedBytes);
  }
  if (patch.downloadedBytes !== undefined) {
    sets.push("downloaded_bytes = ?");
    params.push(patch.downloadedBytes);
  }
  if (patch.sha256Digest !== undefined) {
    sets.push("sha256_digest = ?");
    params.push(patch.sha256Digest);
  }
  if (patch.expiresAtEpochMs !== undefined) {
    sets.push("expires_at_epoch_ms = ?");
    params.push(patch.expiresAtEpochMs);
  }
  if (patch.downloadCount !== undefined) {
    sets.push("download_count = ?");
    params.push(patch.downloadCount);
  }
  if (patch.lastError !== undefined) {
    sets.push("last_error = ?");
    params.push(patch.lastError);
  }

  params.push(id);
  await db.runAsync(`UPDATE transfers SET ${sets.join(", ")} WHERE id = ?;`, params);
}

export async function getTransferById(id: string): Promise<TransferRecord | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<RawTransferRow>(
    `SELECT * FROM transfers WHERE id = ? LIMIT 1;`,
    [id]
  );
  return row ? mapRow(row) : null;
}

export async function listRecentTransfers(limit = 30): Promise<TransferRecord[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<RawTransferRow>(
    `SELECT * FROM transfers ORDER BY updated_at_epoch_ms DESC LIMIT ?;`,
    [limit]
  );
  return rows.map(mapRow);
}

export async function deleteTransfer(id: string): Promise<void> {
  const db = await getDb();
  await db.runAsync(`DELETE FROM transfers WHERE id = ?;`, [id]);
}
