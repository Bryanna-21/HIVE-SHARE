import * as Crypto from "expo-crypto";

const ADJECTIVES = [
  "amber", "cobalt", "copper", "crimson", "delta", "ember",
  "falcon", "frost", "harbor", "iron", "jade", "kestrel",
  "lunar", "maple", "nimble", "onyx", "quartz", "river",
  "silver", "solaris", "summit", "timber", "velvet", "zephyr",
];

const NOUNS = [
  "anchor", "basalt", "canyon", "cipher", "crest", "drift",
  "echo", "field", "flare", "forge", "harbor", "horizon",
  "ledge", "marsh", "orbit", "pulse", "ridge", "spark",
  "tide", "trail", "vault", "vector", "wave", "wind",
];

export interface ShareCodeBundle {
  fullCode: string;      // e.g. "749-cobalt-river.8f3a9c..."
  lookupCode: string;    // e.g. "749-cobalt-river"
  secretKeyHex: string;  // hex secret kept client-side only
}

export interface ParsedShareCode {
  lookupCode: string;
  secretKeyHex: string;
}

function randomInt(maxExclusive: number): number {
  const bytes = Crypto.getRandomBytes(4);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return view.getUint32(0) % maxExclusive;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function generateShareCodeBundle(): Promise<ShareCodeBundle> {
  const num = String(randomInt(900) + 100);
  const word1 = ADJECTIVES[randomInt(ADJECTIVES.length)];
  const word2 = NOUNS[randomInt(NOUNS.length)];
  const lookupCode = `${num}-${word1}-${word2}`;

  const secretBytes = Crypto.getRandomBytes(32);
  const secretKeyHex = bytesToHex(secretBytes);

  return {
    fullCode: `${lookupCode}.${secretKeyHex}`,
    lookupCode,
    secretKeyHex,
  };
}

export function parseShareCode(rawInput: string): ParsedShareCode | null {
  const trimmed = rawInput.trim();
  const dotIndex = trimmed.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex === trimmed.length - 1) {
    return null;
  }
  const lookupCode = trimmed.slice(0, dotIndex).toLowerCase();
  const secretKeyHex = trimmed.slice(dotIndex + 1).trim();

  if (!/^\d{3}-[a-z]+-[a-z]+$/.test(lookupCode)) {
    return null;
  }
  if (!/^[0-9a-fA-F]{32,128}$/.test(secretKeyHex)) {
    return null;
  }
  return { lookupCode, secretKeyHex };
}

export async function computeLookupHash(lookupCode: string): Promise<string> {
  const normalized = lookupCode.trim().toLowerCase();
  return Crypto.digestStringAsync(
    Crypto.CryptoDigestAlgorithm.SHA256,
    `hiveshare:lookup:v1:${normalized}`
  );
}

export async function deriveFileKeyMaterial(secretKeyHex: string): Promise<string> {
  return Crypto.digestStringAsync(
    Crypto.CryptoDigestAlgorithm.SHA256,
    `hiveshare:file-key:v1:${secretKeyHex.toLowerCase()}`
  );
}

export async function sha256HexFromBase64(base64Data: string): Promise<string> {
  return Crypto.digestStringAsync(
    Crypto.CryptoDigestAlgorithm.SHA256,
    base64Data
  );
}
