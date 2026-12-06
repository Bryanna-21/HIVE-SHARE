import * as Crypto from "expo-crypto";
import { downloadAndDecryptFile, encryptManifest, TransferManifest } from "./chunkEngine";

export interface LocalSessionInvite {
  sessionId: string;
  hostIp: string;
  port: number;
  secretKeyHex: string;
  inviteCode: string;
}

export interface LocalManifestPayload {
  sessionId: string;
  encryptedManifest: string;
  sizeBytes: number;
  downloadUrl: string;
}

export function createLocalSessionInvite(
  hostIp: string,
  port = 8787
): LocalSessionInvite {
  const cleanIp = hostIp.trim();
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(cleanIp)) {
    throw new Error("Enter a valid local IPv4 address (for example 192.168.43.1)");
  }
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error("Port must be between 1024 and 65535");
  }

  const randBytes = Crypto.getRandomBytes(16);
  const sessionId = `lan_${Array.from(randBytes.slice(0, 6), (b) =>
    b.toString(16).padStart(2, "0")
  ).join("")}`;
  const secretKeyHex = Array.from(Crypto.getRandomBytes(32), (b) =>
    b.toString(16).padStart(2, "0")
  ).join("");

  const inviteCode = `local://${cleanIp}:${port}/${sessionId}#${secretKeyHex}`;
  return { sessionId, hostIp: cleanIp, port, secretKeyHex, inviteCode };
}

export function parseLocalSessionInvite(raw: string): LocalSessionInvite | null {
  const trimmed = raw.trim();
  const match =
    /^local:\/\/(\d{1,3}(?:\.\d{1,3}){3}):(\d{2,5})\/([a-zA-Z0-9_-]+)#([0-9a-fA-F]{32,128})$/.exec(
      trimmed
    );
  if (!match) return null;

  const hostIp = match[1];
  const port = Number.parseInt(match[2], 10);
  const sessionId = match[3];
  const secretKeyHex = match[4];

  if (port < 1024 || port > 65535) return null;
  return { sessionId, hostIp, port, secretKeyHex, inviteCode: trimmed };
}

export async function publishLocalManifest(params: {
  invite: LocalSessionInvite;
  manifest: TransferManifest;
}): Promise<LocalManifestPayload> {
  const { invite, manifest } = params;
  const baseUrl = `http://${invite.hostIp}:${invite.port}`;
  const encryptedManifest = encryptManifest(manifest, invite.secretKeyHex);

  const res = await fetch(`${baseUrl}/v1/local/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sessionId: invite.sessionId,
      sizeBytes: manifest.sizeBytes,
      encryptedManifest,
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Local host rejected session (${res.status}): ${errText || res.statusText}`);
  }

  return (await res.json()) as LocalManifestPayload;
}

export async function fetchAndReceiveLocalTransfer(params: {
  transferId: string;
  invite: LocalSessionInvite;
  outputUri: string;
  onProgress?: (decryptedBytes: number) => void;
}): Promise<{ sizeBytes: number; encryptedManifest: string; outputUri: string }> {
  const { transferId, invite, outputUri, onProgress } = params;
  const baseUrl = `http://${invite.hostIp}:${invite.port}`;

  const metaRes = await fetch(
    `${baseUrl}/v1/local/sessions/${encodeURIComponent(invite.sessionId)}`
  );
  if (!metaRes.ok) {
    throw new Error(`Local session lookup failed (${metaRes.status})`);
  }

  const meta = (await metaRes.json()) as LocalManifestPayload;

  await downloadAndDecryptFile({
    transferId,
    downloadUrl: meta.downloadUrl,
    outputUri,
    secretKeyHex: invite.secretKeyHex,
    onProgress,
  });

  return {
    sizeBytes: meta.sizeBytes,
    encryptedManifest: meta.encryptedManifest,
    outputUri,
  };
}
