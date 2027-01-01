const ENVELOPE_VERSION = 1 as const;
const MAX_CONTEXT_FIELD_LENGTH = 128;
const MAX_KEY_ID_LENGTH = 64;
const MAX_PLAINTEXT_BYTES = 16 * 1024;
const MAX_ENVELOPE_LENGTH = 44 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export type CredentialEnvironment = "development" | "test" | "staging" | "production";
export type CredentialProvider = "myob" | "xero" | "generic" | "google_calendar" | "gmail" | "smtp";
export type CredentialPurpose = "oauth-token" | "api-key" | "refresh-token" | "oauth-pkce";

export interface CredentialContext {
  readonly environment: CredentialEnvironment;
  readonly provider: CredentialProvider;
  /** Stable ID for this provider connection; may be shared across workspaces. */
  readonly connectionId: string;
  readonly purpose: CredentialPurpose;
  readonly version: typeof ENVELOPE_VERSION;
}

export interface CredentialEnvelope {
  readonly v: typeof ENVELOPE_VERSION;
  readonly kid: string;
  readonly nonce: string;
  readonly ciphertext: string;
}

export class CredentialVaultError extends Error {
  constructor(message = "Credential vault operation failed") {
    super(message);
    this.name = "CredentialVaultError";
  }
}

function fail(): never {
  throw new CredentialVaultError();
}

function validateContext(context: CredentialContext): void {
  if (!context || typeof context !== "object" || context.version !== ENVELOPE_VERSION) fail();
  if (!["development", "test", "staging", "production"].includes(context.environment)) fail();
  if (!["myob", "xero", "generic", "google_calendar", "gmail", "smtp"].includes(context.provider)) fail();
  if (!["oauth-token", "api-key", "refresh-token", "oauth-pkce"].includes(context.purpose)) fail();
  if (typeof context.connectionId !== "string" || context.connectionId.length < 1 || context.connectionId.length > MAX_CONTEXT_FIELD_LENGTH) fail();
}

function validateKey(key: CryptoKey): void {
  if (!key || key.type !== "secret" || key.algorithm.name !== "AES-GCM" ||
      (key.algorithm as AesKeyAlgorithm).length !== 256 || !key.usages.includes("encrypt") || !key.usages.includes("decrypt")) fail();
}

function validateKeyId(keyId: string): void {
  if (typeof keyId !== "string" || keyId.length < 1 || keyId.length > MAX_KEY_ID_LENGTH || !/^[A-Za-z0-9._-]+$/.test(keyId)) fail();
}

function isWellFormedUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      if (index + 1 >= value.length) return false;
      const next = value.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) return false;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return false;
  }
  return true;
}

function lengthDelimited(parts: readonly string[]): Uint8Array {
  const bytes: Uint8Array[] = [];
  for (const part of parts) {
    if (!isWellFormedUnicode(part)) fail();
    const value = encoder.encode(part);
    if (value.length > 0xffff) fail();
    bytes.push(new Uint8Array([value.length >>> 8, value.length & 0xff]), value);
  }
  const output = new Uint8Array(bytes.reduce((sum, item) => sum + item.length, 0));
  let offset = 0;
  for (const item of bytes) { output.set(item, offset); offset += item.length; }
  return output;
}

function aad(context: CredentialContext, keyId: string): Uint8Array {
  validateContext(context);
  validateKeyId(keyId);
  return lengthDelimited(["CABMS-CREDENTIAL", String(context.version), context.environment, context.provider, context.purpose, context.connectionId, keyId]);
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function ownedBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function fromBase64(value: string, expectedLength?: number): Uint8Array {
  if (typeof value !== "string" || value.length === 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) fail();
  const binary = atob(value);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  if (expectedLength !== undefined && bytes.length !== expectedLength) fail();
  if (toBase64(bytes) !== value) fail();
  return bytes;
}

function parseEnvelope(value: string): CredentialEnvelope {
  if (typeof value !== "string" || value.length > MAX_ENVELOPE_LENGTH) fail();
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return fail(); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) fail();
  const object = parsed as Record<string, unknown>;
  if (Object.keys(object).sort().join(",") !== "ciphertext,kid,nonce,v" || object.v !== ENVELOPE_VERSION) fail();
  if (JSON.stringify(object) !== value) fail();
  if (typeof object.kid !== "string") fail();
  validateKeyId(object.kid);
  if (typeof object.nonce !== "string") fail();
  fromBase64(object.nonce, 12);
  if (typeof object.ciphertext !== "string") fail();
  const cipher = fromBase64(object.ciphertext);
  if (cipher.length < 16 || cipher.length > MAX_PLAINTEXT_BYTES + 16) fail();
  return object as unknown as CredentialEnvelope;
}

/** Encrypts a credential without storing or provisioning its key. This primitive is not wired to application consumers. */
export async function encryptCredential(plaintext: string, key: CryptoKey, keyId: string, context: CredentialContext): Promise<string> {
  validateKey(key);
  validateKeyId(keyId);
  const additionalData = aad(context, keyId);
  if (typeof plaintext !== "string" || !isWellFormedUnicode(plaintext)) fail();
  const encoded = encoder.encode(plaintext);
  if (encoded.length < 1 || encoded.length > MAX_PLAINTEXT_BYTES) fail();
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv: ownedBuffer(nonce), additionalData: ownedBuffer(additionalData), tagLength: 128 }, key, ownedBuffer(encoded));
  return JSON.stringify({ v: ENVELOPE_VERSION, kid: keyId, nonce: toBase64(nonce), ciphertext: toBase64(new Uint8Array(ciphertext)) });
}

/** Decrypts only when envelope, key ID, and complete caller-supplied context match. */
export async function decryptCredential(envelopeText: string, key: CryptoKey, expectedKeyId: string, context: CredentialContext): Promise<string> {
  validateKey(key);
  validateKeyId(expectedKeyId);
  const additionalData = aad(context, expectedKeyId);
  const envelope = parseEnvelope(envelopeText);
  if (envelope.kid !== expectedKeyId) fail();
  try {
    const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv: ownedBuffer(fromBase64(envelope.nonce, 12)), additionalData: ownedBuffer(additionalData), tagLength: 128 }, key, ownedBuffer(fromBase64(envelope.ciphertext)));
    const bytes = new Uint8Array(plaintext);
    if (bytes.length < 1 || bytes.length > MAX_PLAINTEXT_BYTES) fail();
    return decoder.decode(bytes);
  } catch { return fail(); }
}
