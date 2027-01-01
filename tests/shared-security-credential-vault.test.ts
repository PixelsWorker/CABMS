import { test } from "node:test";
import assert from "node:assert/strict";
import { decryptCredential, encryptCredential, type CredentialContext } from "../backend/modules/integrations/credentialVault.ts";

const context: CredentialContext = { environment: "test", provider: "myob", connectionId: "connection-42", purpose: "oauth-token", version: 1 };
const plaintext = "synthetic-test-credential-not-a-real-secret";

async function key(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

test("credential vault round-trips with an opaque envelope and randomized nonce", async () => {
  const secretKey = await key();
  const [first, second] = await Promise.all([
    encryptCredential(plaintext, secretKey, "test-key-1", context),
    encryptCredential(plaintext, secretKey, "test-key-1", context),
  ]);
  assert.notEqual(first, second);
  const firstObject = JSON.parse(first) as { nonce: string; ciphertext: string };
  const secondObject = JSON.parse(second) as { nonce: string; ciphertext: string };
  assert.notEqual(firstObject.nonce, secondObject.nonce);
  assert.equal(first.includes(plaintext), false);
  assert.equal(firstObject.ciphertext.includes(plaintext), false);
  assert.equal(await decryptCredential(first, secretKey, "test-key-1", context), plaintext);
});

test("credential vault preserves a leading Unicode BOM in plaintext", async () => {
  const secretKey = await key();
  const bomPlaintext = "\uFEFFsynthetic-value";
  const envelope = await encryptCredential(bomPlaintext, secretKey, "test-key-1", context);
  assert.equal(await decryptCredential(envelope, secretKey, "test-key-1", context), bomPlaintext);
});

test("credential vault rejects tampering, context mismatch, and key mismatch", async () => {
  const secretKey = await key();
  const envelope = await encryptCredential(plaintext, secretKey, "test-key-1", context);
  const value = JSON.parse(envelope) as { v: number; kid: string; nonce: string; ciphertext: string };
  const altered = { ...value, ciphertext: `${value.ciphertext.slice(0, -4)}AAAA` };
  await assert.rejects(decryptCredential(JSON.stringify(altered), secretKey, "test-key-1", context));
  await assert.rejects(decryptCredential(envelope, secretKey, "other-key", context));
  const changedKid = { ...value, kid: "other-key" };
  await assert.rejects(decryptCredential(JSON.stringify(changedKid), secretKey, "other-key", context));
  await assert.rejects(decryptCredential(envelope, await key(), "test-key-1", context));
  await assert.rejects(decryptCredential(envelope, secretKey, "test-key-1", { ...context, connectionId: "connection-43" }));
  await assert.rejects(decryptCredential(envelope, secretKey, "test-key-1", { ...context, environment: "production" }));
  await assert.rejects(decryptCredential(envelope, secretKey, "test-key-1", { ...context, provider: "xero" }));
  await assert.rejects(decryptCredential(envelope, secretKey, "test-key-1", { ...context, purpose: "api-key" }));
  const nonceBytes = Uint8Array.from(atob(value.nonce), (character) => character.charCodeAt(0));
  nonceBytes[0] ^= 1;
  const changedNonce = { ...value, nonce: btoa(String.fromCharCode(...nonceBytes)) };
  await assert.rejects(decryptCredential(JSON.stringify(changedNonce), secretKey, "test-key-1", context));
});

test("credential vault binds each connection independently and permits centralized provider connection types", async () => {
  const secretKey = await key();
  const providers: CredentialContext["provider"][] = ["myob", "xero", "generic", "google_calendar", "gmail", "smtp"];
  for (const provider of providers) {
    const providerContext: CredentialContext = { ...context, provider };
    const envelope = await encryptCredential(plaintext, secretKey, "test-key-1", providerContext);
    assert.equal(await decryptCredential(envelope, secretKey, "test-key-1", providerContext), plaintext);
  }
  const firstConnection: CredentialContext = { ...context, provider: "gmail", connectionId: "central-connection-a" };
  const secondConnection: CredentialContext = { ...firstConnection, connectionId: "central-connection-b" };
  const envelope = await encryptCredential(plaintext, secretKey, "test-key-1", firstConnection);
  assert.equal(await decryptCredential(envelope, secretKey, "test-key-1", firstConnection), plaintext);
  await assert.rejects(decryptCredential(envelope, secretKey, "test-key-1", secondConnection));
  const pkceContext: CredentialContext = { ...firstConnection, purpose: "oauth-pkce" };
  const pkceEnvelope = await encryptCredential(plaintext, secretKey, "test-key-1", pkceContext);
  assert.equal(await decryptCredential(pkceEnvelope, secretKey, "test-key-1", pkceContext), plaintext);
  await assert.rejects(decryptCredential(pkceEnvelope, secretKey, "test-key-1", firstConnection));
  await assert.rejects(decryptCredential(envelope, secretKey, "test-key-1", pkceContext));
});

test("credential vault rejects malformed envelopes and invalid inputs", async () => {
  const secretKey = await key();
  await assert.rejects(encryptCredential("", secretKey, "test-key-1", context));
  await assert.rejects(encryptCredential("bad\ud800", secretKey, "test-key-1", context));
  await assert.rejects(encryptCredential("bad\udc00", secretKey, "test-key-1", context));
  await assert.rejects(encryptCredential("credential", secretKey, "test-key-1", { ...context, connectionId: "bad\ud800" }));
  await assert.rejects(encryptCredential(plaintext, secretKey, "bad key", context));
  await assert.rejects(encryptCredential(plaintext, secretKey, "test-key-1", { ...context, version: 2 as 1 }));
  const aes128 = await crypto.subtle.generateKey({ name: "AES-GCM", length: 128 }, false, ["encrypt", "decrypt"]);
  const encryptOnly = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const decryptOnly = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["decrypt"]);
  const hmac = await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign", "verify"]);
  await assert.rejects(encryptCredential(plaintext, aes128, "test-key-1", context));
  await assert.rejects(encryptCredential(plaintext, encryptOnly, "test-key-1", context));
  await assert.rejects(decryptCredential("{}", decryptOnly, "test-key-1", context));
  await assert.rejects(encryptCredential(plaintext, hmac, "test-key-1", context));
  await assert.rejects(decryptCredential("{}", secretKey, "test-key-1", context));
  await assert.rejects(decryptCredential("not-json", secretKey, "test-key-1", context));
  await assert.rejects(decryptCredential("x".repeat(45 * 1024), secretKey, "test-key-1", context));
});

test("credential vault enforces plaintext byte boundaries", async () => {
  const secretKey = await key();
  const minimum = await encryptCredential("x", secretKey, "test-key-1", context);
  assert.equal(await decryptCredential(minimum, secretKey, "test-key-1", context), "x");
  const maximumPlaintext = "x".repeat(16 * 1024);
  const maximum = await encryptCredential(maximumPlaintext, secretKey, "test-key-1", context);
  assert.equal((await decryptCredential(maximum, secretKey, "test-key-1", context)).length, 16 * 1024);
  await assert.rejects(encryptCredential("x".repeat(16 * 1024 + 1), secretKey, "test-key-1", context));
  await assert.rejects(encryptCredential("é".repeat(8 * 1024 + 1), secretKey, "test-key-1", context));
});

test("credential vault rejects malformed and noncanonical envelope encodings", async () => {
  const secretKey = await key();
  const envelope = await encryptCredential(plaintext, secretKey, "test-key-1", context);
  const value = JSON.parse(envelope) as { v: number; kid: string; nonce: string; ciphertext: string };
  const shortEnvelope = await encryptCredential("x", secretKey, "test-key-1", context);
  const shortValue = JSON.parse(shortEnvelope) as { v: number; kid: string; nonce: string; ciphertext: string };
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const lastIndex = alphabet.indexOf(shortValue.ciphertext.at(-2)!);
  assert.equal(lastIndex % 4, 0);
  const noncanonicalCiphertext = shortValue.ciphertext.slice(0, -2) + alphabet[lastIndex + 1] + "=";
  await assert.rejects(decryptCredential(JSON.stringify({ ...shortValue, ciphertext: noncanonicalCiphertext }), secretKey, "test-key-1", context));
  await assert.rejects(decryptCredential(JSON.stringify({ ...value, ciphertext: value.ciphertext.slice(0, -1) + "$" }), secretKey, "test-key-1", context));
  await assert.rejects(decryptCredential(JSON.stringify({ ...value, extra: true }), secretKey, "test-key-1", context));
  await assert.rejects(decryptCredential(` ${envelope}`, secretKey, "test-key-1", context));
});

test("credential vault rejects authenticated malformed UTF-8 plaintext", async () => {
  const secretKey = await key();
  const keyId = "test-key-1";
  const fields = ["CABMS-CREDENTIAL", "1", context.environment, context.provider, context.purpose, context.connectionId, keyId];
  const aadParts = fields.map((field) => {
    const bytes = new TextEncoder().encode(field);
    const prefix = new Uint8Array([bytes.length >>> 8, bytes.length & 0xff]);
    return [prefix, bytes];
  }).flat();
  const aad = new Uint8Array(aadParts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of aadParts) { aad.set(part, offset); offset += part.length; }
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: aad, tagLength: 128 }, secretKey, new Uint8Array([0xff]));
  const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
  const envelope = JSON.stringify({ v: 1, kid: keyId, nonce: toBase64(nonce), ciphertext: toBase64(new Uint8Array(ciphertext)) });
  await assert.rejects(decryptCredential(envelope, secretKey, keyId, context));
});
