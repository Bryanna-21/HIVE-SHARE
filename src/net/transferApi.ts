export interface CreateTransferRequest {
  lookupHash: string;
  sizeBytes: number;
  ttlSeconds: number;
  maxDownloads: number;
  encryptedManifest: string;
  sha256Digest: string;
}

export interface CreateTransferResponse {
  transferId: string;
  uploadUrl: string;
  expiresAtEpochMs: number;
}

export interface TransferMetadataResponse {
  transferId: string;
  sizeBytes: number;
  encryptedManifest: string;
  downloadUrl: string;
  sha256Digest: string;
  remainingDownloads: number;
  expiresAtEpochMs: number;
}

export interface TransferApiClient {
  createTransfer(req: CreateTransferRequest): Promise<CreateTransferResponse>;
  lookupTransfer(lookupHash: string): Promise<TransferMetadataResponse>;
  markUploadComplete(transferId: string): Promise<void>;
  recordDownloadCompleted(transferId: string): Promise<void>;
  getTusUploadOffset(uploadUrl: string): Promise<number>;
}

export function createTransferApiClient(baseUrl: string): TransferApiClient {
  const normalizedBase = baseUrl.replace(/\/+$/, "");

  async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${normalizedBase}${path}`, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        ...(init?.headers ?? {}),
      },
    });

    if (!res.ok) {
      const bodyText = await res.text().catch(() => "");
      throw new Error(`HTTP ${res.status} on ${path}: ${bodyText || res.statusText}`);
    }

    return (await res.json()) as T;
  }

  return {
    async createTransfer(req) {
      return requestJson<CreateTransferResponse>("/v1/transfers", {
        method: "POST",
        body: JSON.stringify(req),
      });
    },

    async lookupTransfer(lookupHash) {
      const encoded = encodeURIComponent(lookupHash);
      return requestJson<TransferMetadataResponse>(`/v1/transfers/${encoded}`, {
        method: "GET",
      });
    },

    async markUploadComplete(transferId) {
      await requestJson<void>(`/v1/transfers/${encodeURIComponent(transferId)}/complete`, {
        method: "POST",
      });
    },

    async recordDownloadCompleted(transferId) {
      await requestJson<void>(`/v1/transfers/${encodeURIComponent(transferId)}/downloaded`, {
        method: "POST",
      });
    },

    async getTusUploadOffset(uploadUrl) {
      const res = await fetch(uploadUrl, {
        method: "HEAD",
        headers: {
          "Tus-Resumable": "1.0.0",
        },
      });

      if (!res.ok) {
        throw new Error(`tus HEAD failed (${res.status}) for ${uploadUrl}`);
      }

      const offsetHeader = res.headers.get("Upload-Offset");
      const parsed = offsetHeader ? Number.parseInt(offsetHeader, 10) : 0;
      if (!Number.isFinite(parsed) || parsed < 0) {
        throw new Error(`Invalid Upload-Offset header: "${offsetHeader}"`);
      }
      return parsed;
    },
  };
}
