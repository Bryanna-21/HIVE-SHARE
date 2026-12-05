import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import * as Crypto from "expo-crypto";
import * as FileSystem from "expo-file-system";
import { createTransferApiClient } from "../net/transferApi";
import { updateTransferProgress } from "../storage/transferStore";

export const CHUNK_SIZE_BYTES = 2 * 1024 * 1024; // 2 MB chunks for R2 & mobile RAM safety
const NONCE_BYTES = 24;
const TAG_BYTES = 16;

export interface TransferManifest {
  v: 1;
  name: string;
  mimeType: string;
  sizeBytes: number;
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().replace(/^0x/i, "");
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(clean)) {
    throw new Error("Invalid hex key material");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = globalThis.atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return globalThis.btoa(binary);
}

export function deriveSymmetricKey(secretKeyHex: string): Uint8Array {
  const ikm = hexToBytes(secretKeyHex);
  const salt = new TextEncoder().encode("hiveshare:v1:salt");
  const info = new TextEncoder().encode("hiveshare:v1:xchacha20poly1305");
  return hkdf(sha256, ikm, salt, info, 32);
}

export function encryptManifest(manifest: TransferManifest, secretKeyHex: string): string {
  const key = deriveSymmetricKey(secretKeyHex);
  const nonce = Crypto.getRandomBytes(NONCE_BYTES);
  const plaintext = new TextEncoder().encode(JSON.stringify(manifest));
  const cipher = xchacha20poly1305(key, nonce);
  const ct = cipher.encrypt(plaintext);

  const combined = new Uint8Array(NONCE_BYTES + ct.length);
  combined.set(nonce, 0);
  combined.set(ct, NONCE_BYTES);
  return bytesToBase64(combined);
}

export function decryptManifest(
  encryptedManifestB64: string,
  secretKeyHex: string
): TransferManifest {
  const key = deriveSymmetricKey(secretKeyHex);
  const combined = base64ToBytes(encryptedManifestB64);
  if (combined.length <= NONCE_BYTES + TAG_BYTES) {
    throw new Error("Encrypted manifest payload is too short");
  }
  const nonce = combined.slice(0, NONCE_BYTES);
  const ct = combined.slice(NONCE_BYTES);
  const cipher = xchacha20poly1305(key, nonce);
  const pt = cipher.decrypt(ct);
  const parsed = JSON.parse(new TextDecoder().decode(pt)) as TransferManifest;
  if (parsed.v !== 1 || typeof parsed.name !== "string" || typeof parsed.sizeBytes !== "number") {
    throw new Error("Malformed decrypted manifest");
  }
  return parsed;
}

export function encryptChunk(plainChunk: Uint8Array, secretKeyHex: string): Uint8Array {
  const key = deriveSymmetricKey(secretKeyHex);
  const nonce = Crypto.getRandomBytes(NONCE_BYTES);
  const cipher = xchacha20poly1305(key, nonce);
  const ct = cipher.encrypt(plainChunk);

  const packet = new Uint8Array(NONCE_BYTES + ct.length);
  packet.set(nonce, 0);
  packet.set(ct, NONCE_BYTES);
  return packet;
}

export function decryptChunk(encryptedPacket: Uint8Array, secretKeyHex: string): Uint8Array {
  if (encryptedPacket.length <= NONCE_BYTES + TAG_BYTES) {
    throw new Error("Encrypted chunk packet is truncated");
  }
  const key = deriveSymmetricKey(secretKeyHex);
  const nonce = encryptedPacket.slice(0, NONCE_BYTES);
  const ct = encryptedPacket.slice(NONCE_BYTES);
  const cipher = xchacha20poly1305(key, nonce);
  return cipher.decrypt(ct);
}

export async function uploadEncryptedFileTus(params: {
  transferId: string;
  apiBaseUrl: string;
  uploadUrl: string;
  localFileUri: string;
  totalPlainBytes: number;
  secretKeyHex: string;
  onProgress?: (uploadedPlainBytes: number) => void;
}): Promise<string> {
  const {
    transferId,
    apiBaseUrl,
    uploadUrl,
    localFileUri,
    totalPlainBytes,
    secretKeyHex,
    onProgress,
  } = params;

  const api = createTransferApiClient(apiBaseUrl);
  await updateTransferProgress(transferId, { status: "uploading", lastError: null });

  let plainOffset = 0;
  let tusOffset = 0;

  try {
    tusOffset = await api.getTusUploadOffset(uploadUrl);
  } catch {
    tusOffset = 0;
  }

  // Encrypted chunk size is CHUNK_SIZE_BYTES + NONCE_BYTES + TAG_BYTES
  const encChunkSize = CHUNK_SIZE_BYTES + NONCE_BYTES + TAG_BYTES;
  const completedEncChunks = Math.floor(tusOffset / encChunkSize);
  plainOffset = Math.min(completedEncChunks * CHUNK_SIZE_BYTES, totalPlainBytes);

  const hasher = sha256.create();

  while (plainOffset < totalPlainBytes) {
    const length = Math.min(CHUNK_SIZE_BYTES, totalPlainBytes - plainOffset);
    const chunkB64 = await FileSystem.readAsStringAsync(localFileUri, {
      encoding: FileSystem.EncodingType.Base64,
      position: plainOffset,
      length,
    });

    const plainBytes = base64ToBytes(chunkB64);
    const encPacket = encryptChunk(plainBytes, secretKeyHex);
    hasher.update(encPacket);

    const patchRes = await fetch(uploadUrl, {
      method: "PATCH",
      headers: {
        "Tus-Resumable": "1.0.0",
        "Upload-Offset": String(tusOffset),
        "Content-Type": "application/offset+octet-stream",
      },
      body: encPacket,
    });

    if (!patchRes.ok) {
      const errText = await patchRes.text().catch(() => "");
      await updateTransferProgress(transferId, {
        status: "paused_offline",
        uploadedBytes: plainOffset,
        lastError: `Upload PATCH failed (${patchRes.status}): ${errText || patchRes.statusText}`,
      });
      throw new Error(`Upload PATCH failed (${patchRes.status})`);
    }

    const nextOffsetHeader = patchRes.headers.get("Upload-Offset");
    tusOffset = nextOffsetHeader
      ? Number.parseInt(nextOffsetHeader, 10)
      : tusOffset + encPacket.byteLength;

    plainOffset += length;
    await updateTransferProgress(transferId, {
      status: "uploading",
      uploadedBytes: plainOffset,
    });
    onProgress?.(plainOffset);
  }

  const cipherSha256Hex = Array.from(hasher.digest(), (b) =>
    b.toString(16).padStart(2, "0")
  ).join("");

  await api.markUploadComplete(transferId);
  await updateTransferProgress(transferId, {
    status: "ready",
    uploadedBytes: totalPlainBytes,
    sha256Digest: cipherSha256Hex,
    lastError: null,
  });

  return cipherSha256Hex;
}

export async function downloadAndDecryptFile(params: {
  transferId: string;
  downloadUrl: string;
  outputUri: string;
  secretKeyHex: string;
  onProgress?: (decryptedBytes: number) => void;
}): Promise<string> {
  const { transferId, downloadUrl, outputUri, secretKeyHex, onProgress } = params;

  await updateTransferProgress(transferId, { status: "downloading", lastError: null });

  const res = await fetch(downloadUrl);
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    await updateTransferProgress(transferId, {
      status: "paused_offline",
      lastError: `Download failed (${res.status}): ${errText || res.statusText}`,
    });
    throw new Error(`Download failed (${res.status})`);
  }

  const arrayBuffer = await res.arrayBuffer();
  const cipherStream = new Uint8Array(arrayBuffer);
  const encChunkSize = CHUNK_SIZE_BYTES + NONCE_BYTES + TAG_BYTES;

  // Reset output file cleanly before writing decrypted chunks
  await FileSystem.writeAsStringAsync(outputUri, "", {
    encoding: FileSystem.EncodingType.Base64,
  });

  let cursor = 0;
  let totalDecrypted = 0;

  while (cursor < cipherStream.length) {
    const sliceEnd = Math.min(cursor + encChunkSize, cipherStream.length);
    const encPacket = cipherStream.slice(cursor, sliceEnd);
    const plainChunk = decryptChunk(encPacket, secretKeyHex);

    const chunkB64 = bytesToBase64(plainChunk);
    const existingB64 =
      totalDecrypted === 0
        ? ""
        : await FileSystem.readAsStringAsync(outputUri, {
            encoding: FileSystem.EncodingType.Base64,
          });

    if (totalDecrypted === 0) {
      await FileSystem.writeAsStringAsync(outputUri, chunkB64, {
        encoding: FileSystem.EncodingType.Base64,
      });
    } else {
      const prevBytes = base64ToBytes(existingB64);
      const nextBytes = new Uint8Array(prevBytes.length + plainChunk.length);
      nextBytes.set(prevBytes, 0);
      nextBytes.set(plainChunk, prevBytes.length);
      await FileSystem.writeAsStringAsync(outputUri, bytesToBase64(nextBytes), {
        encoding: FileSystem.EncodingType.Base64,
      });
    }

    cursor = sliceEnd;
    totalDecrypted += plainChunk.length;
    await updateTransferProgress(transferId, {
      status: "downloading",
      downloadedBytes: totalDecrypted,
    });
    onProgress?.(totalDecrypted);
  }

  await updateTransferProgress(transferId, {
    status: "completed",
    downloadedBytes: totalDecrypted,
    lastError: null,
  });

  return outputUri;
}
