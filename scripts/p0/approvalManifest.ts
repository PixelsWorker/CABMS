/**
 * CABMS PAAR-P0 — Canonical Approval Manifest & Ed25519 Provenance
 *
 * Implements canonical JSON serialization, deterministic Ed25519 signing/verification,
 * and strict policy validation before database dispatch.
 */

import crypto from 'node:crypto';

export interface ApprovalManifest {
  operation_id: string;
  nonce: string;
  target_id: string;
  operator_email: string;
  operator_uid: string;
  workspace_scope: readonly string[];
  permitted_action: 'bootstrap_super_admin';
  issued_at: string;
  expires_at: string;
  signing_key_id: string;
  approval_identity: string;
}

export const OPERATION_ID_UUID_REGEX = /^op_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const DECLARED_MANIFEST_KEYS: ReadonlySet<string> = new Set([
  'operation_id',
  'nonce',
  'target_id',
  'operator_email',
  'operator_uid',
  'workspace_scope',
  'permitted_action',
  'issued_at',
  'expires_at',
  'signing_key_id',
  'approval_identity',
]);

function assertClosedManifestSchema(obj: unknown): void {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new ManifestValidationError('Manifest must be a non-null object', 'INVALID_FORMAT');
  }
  const unknownKeys = Object.keys(obj).filter(k => !DECLARED_MANIFEST_KEYS.has(k));
  if (unknownKeys.length > 0) {
    throw new ManifestValidationError(
      `Manifest contains unknown fields: ${unknownKeys.join(', ')}`,
      'UNKNOWN_FIELDS'
    );
  }
}

export interface SignedApprovalManifest {
  manifest: ApprovalManifest;
  signature_algorithm: 'Ed25519';
  signature_bytes: string; // base64url
  signing_key_id: string;
  canonical_manifest_json: string;
}

export interface VerifiedApprovalManifest {
  manifest: ApprovalManifest;
  signature_algorithm: 'Ed25519';
  signature_bytes: string;
  signing_key_id: string;
  canonical_manifest_json: string;
  audit_reference: string;
}

export class ManifestValidationError extends Error {
  constructor(message: string, public readonly code: string) {
    super(message);
    this.name = 'ManifestValidationError';
  }
}

/**
 * Deterministic detection of unpaired UTF-16 surrogates.
 * Rejects lone high, lone low, and trailing unpaired surrogates.
 * Required for RFC 8785 compliance on both string values and property names.
 */
export function hasUnpairedSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF) { // high surrogate
      if (i + 1 >= s.length) return true; // trailing lone high surrogate at end of string
      const next = s.charCodeAt(i + 1);
      if (next < 0xDC00 || next > 0xDFFF) return true; // high not followed by valid low
      i++; // skip valid low surrogate
    } else if (code >= 0xDC00 && code <= 0xDFFF) {
      return true; // lone low surrogate without preceding high
    }
  }
  return false;
}

/**
 * Serializes a string with deterministic lone-surrogate rejection.
 */
function checkedStringSerialize(s: string): string {
  if (hasUnpairedSurrogate(s)) {
    throw new ManifestValidationError('Strings containing lone surrogates not permitted in canonical JSON', 'INVALID_JSON_VALUE');
  }
  return JSON.stringify(s);
}

/**
 * Deterministic JSON serialization with sorted keys and compact spacing.
 * Enforces RFC 8785 JSON Canonicalization Scheme (JCS) invariants:
 * rejects undefined values, non-finite numbers, and lone surrogates
 * in both string values and property names.
 */
export function canonicalizeJson(obj: unknown): string {
  if (obj === undefined) {
    throw new ManifestValidationError('Undefined values not permitted in canonical JSON', 'INVALID_JSON_VALUE');
  }
  if (typeof obj === 'number') {
    if (!Number.isFinite(obj)) {
      throw new ManifestValidationError('Non-finite numbers not permitted in canonical JSON', 'INVALID_JSON_VALUE');
    }
    return JSON.stringify(obj);
  }
  if (typeof obj === 'string') {
    return checkedStringSerialize(obj);
  }
  if (obj === null || typeof obj === 'boolean') {
    return JSON.stringify(obj);
  }
  if (Array.isArray(obj)) {
    return `[${obj.map(canonicalizeJson).join(',')}]`;
  }
  if (typeof obj === 'object') {
    const keys = Object.keys(obj as Record<string, unknown>).sort();
    for (const key of keys) {
      if ((obj as Record<string, unknown>)[key] === undefined) {
        throw new ManifestValidationError(`Property '${key}' has undefined value`, 'INVALID_JSON_VALUE');
      }
    }
    const pairs = keys.map(
      key => `${checkedStringSerialize(key)}:${canonicalizeJson((obj as Record<string, unknown>)[key])}`
    );
    return `{${pairs.join(',')}}`;
  }
  throw new ManifestValidationError(`Unsupported JSON type: ${typeof obj}`, 'INVALID_JSON_VALUE');
}

/** Shared Ed25519 envelope primitives used by both legacy and pair bootstrap manifests. */
export function signCanonicalApprovalPayload(manifest: object, privateKey: crypto.KeyObject | string): {
  canonical_manifest_json: string; signature_bytes: string;
} {
  const key = typeof privateKey === 'string' || Buffer.isBuffer(privateKey)
    ? crypto.createPrivateKey(privateKey) : privateKey;
  if (!key || key.asymmetricKeyType !== 'ed25519') throw new ManifestValidationError('Ed25519 key required', 'KEY_TYPE_REJECTED');
  const canonical_manifest_json = canonicalizeJson(manifest);
  return { canonical_manifest_json, signature_bytes: crypto.sign(null, Buffer.from(canonical_manifest_json), key).toString('base64url') };
}

export function verifyCanonicalApprovalPayload(
  canonicalJson: string, signatureBytes: string, trustedPublicKey: crypto.KeyObject | string,
): boolean {
  const key = typeof trustedPublicKey === 'string' || Buffer.isBuffer(trustedPublicKey)
    ? crypto.createPublicKey(trustedPublicKey) : trustedPublicKey;
  if (!key || key.asymmetricKeyType !== 'ed25519') throw new ManifestValidationError('Ed25519 key required', 'KEY_TYPE_REJECTED');
  const bytes = Buffer.from(signatureBytes, 'base64url');
  if (!signatureBytes || bytes.toString('base64url') !== signatureBytes) return false;
  return crypto.verify(null, Buffer.from(canonicalJson), key, bytes);
}

/** Pair bootstrap is an additional signed action on the canonical PAAR approval mechanism. */
export interface ProtectedAdminPairManifest {
  operation_id: string; nonce: string; audit_reference: string; operation_kind: 'BOOTSTRAP'; generation: 1;
  target_id: string; firebase_project_id: string; owner_authorization_reference: string; operator_uid: string;
  slot_1_user_id: string; slot_1_uid: string; slot_1_role?: 'super_admin' | 'owner_admin';
  slot_2_user_id: string; slot_2_uid: string; slot_2_role?: 'super_admin' | 'owner_admin';
  /** Canonical JSON text is signed verbatim for D1 trigger comparison. */
  workspace_scope: string; permitted_action: 'bootstrap_protected_admin_pair'; issued_at: string; expires_at: string; signing_key_id: string;
}
export interface SignedProtectedAdminPairManifest {
  manifest: ProtectedAdminPairManifest; signature_algorithm: 'Ed25519'; signing_key_id: string;
  signature_bytes: string; canonical_manifest_json: string;
}
export interface PairVerificationExpectations { targetId: string; firebaseProjectId: string; operatorUid: string; nowMs?: number; }
export type TrustedApprovalSigningKeys = Readonly<Record<string, crypto.KeyObject | string>>;

export function signProtectedAdminPairManifest(
  manifest: ProtectedAdminPairManifest, privateKey: crypto.KeyObject | string,
): SignedProtectedAdminPairManifest {
  validateProtectedAdminPairManifest(manifest);
  const signed=signCanonicalApprovalPayload(manifest,privateKey);
  return {manifest,signature_algorithm:'Ed25519',signing_key_id:manifest.signing_key_id,...signed};
}

export function verifyProtectedAdminPairManifest(
  signed: SignedProtectedAdminPairManifest, trustedKeys: TrustedApprovalSigningKeys, expected: PairVerificationExpectations,
): ProtectedAdminPairManifest {
  if(!signed||signed.signature_algorithm!=='Ed25519') throw new ManifestValidationError('Ed25519 pair manifest required','ALGORITHM_REJECTED');
  validateProtectedAdminPairManifest(signed.manifest);
  const manifest=structuredClone(signed.manifest);
  const canonical=canonicalizeJson(manifest);
  if(canonical!==signed.canonical_manifest_json||signed.signing_key_id!==manifest.signing_key_id)
    throw new ManifestValidationError('Pair manifest canonicalization mismatch','CANONICALIZATION_MISMATCH');
  const trustedKey=trustedKeys[signed.signing_key_id];
  if(!trustedKey) throw new ManifestValidationError('Pair manifest signing key is not trusted','UNTRUSTED_SIGNING_KEY');
  if(!verifyCanonicalApprovalPayload(canonical,signed.signature_bytes,trustedKey))
    throw new ManifestValidationError('Pair manifest signature invalid','INVALID_SIGNATURE');
  if(manifest.target_id!==expected.targetId||manifest.firebase_project_id!==expected.firebaseProjectId||manifest.operator_uid!==expected.operatorUid)
    throw new ManifestValidationError('Pair manifest target/project/operator mismatch','TARGET_MISMATCH');
  const now=expected.nowMs??Date.now(),issued=Date.parse(manifest.issued_at),expires=Date.parse(manifest.expires_at);
  if(!Number.isFinite(now)||!Number.isFinite(issued)||!Number.isFinite(expires)||issued>now||expires<=now||expires<=issued||expires-issued>15*60_000)
    throw new ManifestValidationError('Pair manifest time window is invalid','EXPIRED_MANIFEST');
  return manifest;
}

function validateProtectedAdminPairManifest(value: ProtectedAdminPairManifest): void {
  const requiredKeys=['operation_id','nonce','audit_reference','operation_kind','generation','target_id','firebase_project_id',
    'owner_authorization_reference','operator_uid','slot_1_user_id','slot_1_uid','slot_2_user_id','slot_2_uid',
    'workspace_scope','permitted_action','issued_at','expires_at','signing_key_id'];
  const optionalKeys=['slot_1_role','slot_2_role'];
  const allowedKeys=[...requiredKeys,...optionalKeys];
  if(!value||typeof value!=='object'||Object.keys(value).some(key=>!allowedKeys.includes(key))||requiredKeys.some(key=>!(key in value))||
    value.operation_kind!=='BOOTSTRAP'||value.generation!==1||value.permitted_action!=='bootstrap_protected_admin_pair'||
    !value.operation_id?.trim()||!value.nonce?.trim()||!value.audit_reference?.trim()||!value.target_id?.trim()||
    !value.firebase_project_id?.trim()||!value.owner_authorization_reference?.trim()||!value.operator_uid?.trim()||
    !value.slot_1_user_id?.trim()||!value.slot_2_user_id?.trim()||value.slot_1_user_id===value.slot_2_user_id||
    !value.slot_1_uid?.trim()||!value.slot_2_uid?.trim()||value.slot_1_uid===value.slot_2_uid||!value.signing_key_id?.trim())
    throw new ManifestValidationError('Protected-admin pair manifest schema is invalid','INVALID_FORMAT');
  const validRole=(r:unknown)=>r===undefined||r==='super_admin'||r==='owner_admin';
  if(!validRole(value.slot_1_role)||!validRole(value.slot_2_role))
    throw new ManifestValidationError('Protected-admin pair manifest role is invalid','INVALID_ROLE');
  const r1=value.slot_1_role??'super_admin',r2=value.slot_2_role??'super_admin';
  if(r1!=='super_admin'||(r2!=='super_admin'&&r2!=='owner_admin'))
    throw new ManifestValidationError('Protected-admin pair only supports super_admin/super_admin or super_admin/owner_admin','INVALID_ROLE');
  let scope:unknown;
  try{scope=JSON.parse(value.workspace_scope);}catch{throw new ManifestValidationError('Workspace scope is invalid','INVALID_SCOPE');}
  if(!Array.isArray(scope)||scope.length<1||scope.length>21||scope.some(id=>typeof id!=='string'||!id.trim())||
    new Set(scope).size!==scope.length||value.workspace_scope!==JSON.stringify([...scope].sort()))
    throw new ManifestValidationError('Workspace scope is invalid','INVALID_SCOPE');
}

/**
 * Computes deterministic audit reference SHA-256 digest over canonical manifest and signature.
 */
export function computeAuditReference(canonicalJson: string, signatureBytes: string): string {
  return crypto
    .createHash('sha256')
    .update(canonicalJson)
    .update(':')
    .update(signatureBytes)
    .digest('hex');
}

/**
 * Signs an ApprovalManifest using Ed25519 (for test harness & authorized signers).
 */
export function signApprovalManifest(
  manifest: ApprovalManifest,
  privateKey: crypto.KeyObject | string
): SignedApprovalManifest {
  assertClosedManifestSchema(manifest);
  let keyObj: crypto.KeyObject;
  if (typeof privateKey === 'string' || Buffer.isBuffer(privateKey)) {
    try {
      keyObj = crypto.createPrivateKey(privateKey);
    } catch (err) {
      throw new ManifestValidationError(`Failed to parse private key: ${(err as Error).message}`, 'INVALID_PRIVATE_KEY');
    }
  } else if (typeof privateKey === 'object' && privateKey !== null && 'asymmetricKeyType' in privateKey) {
    keyObj = privateKey as crypto.KeyObject;
  } else {
    throw new ManifestValidationError('Invalid private key format', 'INVALID_PRIVATE_KEY');
  }

  if (keyObj.asymmetricKeyType !== 'ed25519') {
    throw new ManifestValidationError(
      `Unsupported private key type '${keyObj.asymmetricKeyType}'. Mode A strictly pins Ed25519 keys.`,
      'KEY_TYPE_REJECTED'
    );
  }

  const canonicalJson = canonicalizeJson(manifest);
  const canonicalBytes = Buffer.from(canonicalJson, 'utf8');

  // In Node.js, Ed25519 requires null digest algorithm
  const signature = crypto.sign(null, canonicalBytes, keyObj);
  const signatureBytes = signature.toString('base64url');

  return {
    manifest,
    signature_algorithm: 'Ed25519',
    signature_bytes: signatureBytes,
    signing_key_id: manifest.signing_key_id,
    canonical_manifest_json: canonicalJson,
  };
}

export interface VerifyManifestOptions {
  expectedTargetId: string;
  expectedOperatorUid: string;
  expectedOperatorEmail: string;
  expectedAction?: string;
  nowMs?: number;
  allowExpiredForRecovery?: boolean;
}

/**
 * Strictly verifies a SignedApprovalManifest before dispatching to D1.batch().
 */
export function verifyApprovalManifest(
  signed: SignedApprovalManifest,
  trustedPublicKey: crypto.KeyObject | string,
  options: VerifyManifestOptions
): VerifiedApprovalManifest {
  if (!signed || typeof signed !== 'object') {
    throw new ManifestValidationError('Signed manifest must be an object', 'INVALID_FORMAT');
  }

  // Mandatory verification options in Mode A
  if (!options || typeof options !== 'object' || !options.expectedTargetId) {
    throw new ManifestValidationError('expectedTargetId is strictly mandatory in Mode A', 'TARGET_REQUIRED');
  }
  if (!options.expectedOperatorUid) {
    throw new ManifestValidationError('expectedOperatorUid is strictly mandatory in Mode A', 'OPERATOR_UID_REQUIRED');
  }
  if (!options.expectedOperatorEmail) {
    throw new ManifestValidationError('expectedOperatorEmail is strictly mandatory in Mode A', 'OPERATOR_EMAIL_REQUIRED');
  }

  // 1. Pinned algorithm check
  if (signed.signature_algorithm !== 'Ed25519') {
    throw new ManifestValidationError(
      `Unsupported signature algorithm: ${signed.signature_algorithm}. Mode A strictly pins Ed25519.`,
      'ALGORITHM_REJECTED'
    );
  }

  // Snapshot envelope fields into primitives to prevent getter-based TOCTOU
  const envelopeSignatureBytes = String(signed.signature_bytes ?? '');
  const envelopeSigningKeyId = String(signed.signing_key_id ?? '');
  const envelopeCanonicalJson = String(signed.canonical_manifest_json ?? '');

  const rawManifest = signed.manifest;
  if (!rawManifest || typeof rawManifest !== 'object') {
    throw new ManifestValidationError('Manifest payload missing', 'MISSING_MANIFEST');
  }
  assertClosedManifestSchema(rawManifest);

  // Create an immediate detached plain data snapshot to prevent getter manipulation or mutating accessors
  const manifest: ApprovalManifest = {
    operation_id: String((rawManifest as any).operation_id ?? ''),
    nonce: String((rawManifest as any).nonce ?? ''),
    target_id: String((rawManifest as any).target_id ?? ''),
    operator_email: String((rawManifest as any).operator_email ?? ''),
    operator_uid: String((rawManifest as any).operator_uid ?? ''),
    workspace_scope: Array.isArray((rawManifest as any).workspace_scope)
      ? [...(rawManifest as any).workspace_scope].map(String)
      : (rawManifest as any).workspace_scope,
    permitted_action: (rawManifest as any).permitted_action,
    issued_at: String((rawManifest as any).issued_at ?? ''),
    expires_at: String((rawManifest as any).expires_at ?? ''),
    signing_key_id: String((rawManifest as any).signing_key_id ?? ''),
    approval_identity: String((rawManifest as any).approval_identity ?? ''),
  };

  // 2. Canonical JSON consistency check
  const recalculatedJson = canonicalizeJson(manifest);
  if (envelopeCanonicalJson !== recalculatedJson) {
    throw new ManifestValidationError(
      'canonical_manifest_json does not match canonical serialization of manifest',
      'CANONICALIZATION_MISMATCH'
    );
  }

  // 3. Cryptographic signature verification with strict Ed25519 key type enforcement
  let keyObj: crypto.KeyObject;
  if (typeof trustedPublicKey === 'string' || Buffer.isBuffer(trustedPublicKey)) {
    try {
      keyObj = crypto.createPublicKey(trustedPublicKey);
    } catch (err) {
      throw new ManifestValidationError(`Failed to parse public key: ${(err as Error).message}`, 'INVALID_PUBLIC_KEY');
    }
  } else if (typeof trustedPublicKey === 'object' && trustedPublicKey !== null && 'asymmetricKeyType' in trustedPublicKey) {
    keyObj = trustedPublicKey as crypto.KeyObject;
  } else {
    throw new ManifestValidationError('Invalid public key format', 'INVALID_PUBLIC_KEY');
  }

  if (keyObj.asymmetricKeyType !== 'ed25519') {
    throw new ManifestValidationError(
      `Unsupported public key type '${keyObj.asymmetricKeyType}'. Mode A strictly pins Ed25519 keys.`,
      'KEY_TYPE_REJECTED'
    );
  }

  const canonicalBytes = Buffer.from(recalculatedJson, 'utf8');
  let signatureBuffer: Buffer;
  try {
    signatureBuffer = Buffer.from(envelopeSignatureBytes, 'base64url');
  } catch {
    throw new ManifestValidationError('Invalid signature encoding', 'INVALID_SIGNATURE_ENCODING');
  }

  // Strictly enforce canonical, unpadded base64url representation
  if (signatureBuffer.toString('base64url') !== envelopeSignatureBytes) {
    throw new ManifestValidationError(
      'Signature must be canonical unpadded base64url without whitespace or padding',
      'NON_CANONICAL_SIGNATURE_ENCODING'
    );
  }

  let signatureValid = false;
  try {
    signatureValid = crypto.verify(null, canonicalBytes, keyObj, signatureBuffer);
  } catch (err) {
    throw new ManifestValidationError(
      `Signature verification threw error: ${(err as Error).message}`,
      'SIGNATURE_VERIFICATION_ERROR'
    );
  }

  if (!signatureValid) {
    throw new ManifestValidationError('Cryptographic signature verification failed', 'INVALID_SIGNATURE');
  }

  // 4. Signing key ID match
  if (envelopeSigningKeyId !== manifest.signing_key_id) {
    throw new ManifestValidationError(
      'Manifest signing_key_id does not match envelope signing_key_id',
      'KEY_ID_MISMATCH'
    );
  }

  // 5. Issuance and expiry check with strict finite clock validation
  if (options.nowMs !== undefined && (!Number.isFinite(options.nowMs) || Number.isNaN(options.nowMs))) {
    throw new ManifestValidationError('nowMs option must be a finite number', 'INVALID_CLOCK');
  }
  const now = options.nowMs ?? Date.now();

  const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
  const DATE_TIME_PREFIX_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;
  const TZ_OFFSET_RE = /(?:Z|[+-](?:0\d|1\d|2[0-3]):[0-5]\d)$/;

  function validateIsoTimestamp(tsStr: string, fieldName: 'issued_at' | 'expires_at'): number {
    if (typeof tsStr !== 'string' || !tsStr.trim()) {
      throw new ManifestValidationError(`Approval manifest ${fieldName} timestamp is invalid`, fieldName === 'issued_at' ? 'INVALID_ISSUED_AT' : 'INVALID_EXPIRES_AT');
    }

    // 1. Check basic date-time format prefix
    if (!DATE_TIME_PREFIX_RE.test(tsStr)) {
      throw new ManifestValidationError(`Approval manifest ${fieldName} timestamp is invalid`, fieldName === 'issued_at' ? 'INVALID_ISSUED_AT' : 'INVALID_EXPIRES_AT');
    }

    // 2. Check explicit timezone offset presence
    if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(tsStr)) {
      throw new ManifestValidationError(`${fieldName} must include explicit timezone offset (Z or ±HH:MM)`, 'MISSING_TIMEZONE_OFFSET');
    }

    // 3. Check full ISO format
    if (!ISO_TIMESTAMP_RE.test(tsStr)) {
      throw new ManifestValidationError(`Approval manifest ${fieldName} timestamp is invalid`, fieldName === 'issued_at' ? 'INVALID_ISSUED_AT' : 'INVALID_EXPIRES_AT');
    }

    // 4. Validate timezone offset range (+00:00 to +23:59)
    if (!TZ_OFFSET_RE.test(tsStr)) {
      throw new ManifestValidationError(`Approval manifest ${fieldName} has invalid timezone offset`, 'INVALID_TIMEZONE_OFFSET');
    }

    // 3. Validate calendar dates (e.g. February 30)
    const dateMatch = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/.exec(tsStr);
    if (dateMatch) {
      const year = Number(dateMatch[1]);
      const month = Number(dateMatch[2]);
      const day = Number(dateMatch[3]);
      const hour = Number(dateMatch[4]);
      const min = Number(dateMatch[5]);
      const sec = Number(dateMatch[6]);

      if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || min > 59 || sec > 59) {
        throw new ManifestValidationError(`Approval manifest ${fieldName} has invalid calendar date`, 'INVALID_CALENDAR_DATE');
      }

      // Days per month
      const isLeap = (year % 4 === 0 && year % 100 !== 0) || (year % 400 === 0);
      const daysInMonth = [0, 31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
      if (day > daysInMonth[month]) {
        throw new ManifestValidationError(`Approval manifest ${fieldName} has invalid calendar date`, 'INVALID_CALENDAR_DATE');
      }
    }

    const parsed = Date.parse(tsStr);
    if (Number.isNaN(parsed)) {
      throw new ManifestValidationError(`Approval manifest ${fieldName} timestamp is invalid`, fieldName === 'issued_at' ? 'INVALID_ISSUED_AT' : 'INVALID_EXPIRES_AT');
    }

    return parsed;
  }

  const issuedAt = validateIsoTimestamp(manifest.issued_at, 'issued_at');
  if (issuedAt > now) {
    throw new ManifestValidationError('Approval manifest issued_at is in the future relative to verification clock', 'FUTURE_ISSUED_MANIFEST');
  }

  const expiresAt = validateIsoTimestamp(manifest.expires_at, 'expires_at');
  if (expiresAt <= issuedAt) {
    throw new ManifestValidationError('Approval manifest expires_at must be strictly later than issued_at', 'INVALID_EXPIRATION_WINDOW');
  }
  if (expiresAt <= now && !options.allowExpiredForRecovery) {
    throw new ManifestValidationError('Approval manifest has expired', 'EXPIRED_MANIFEST');
  }

  // 6. Action check
  const expectedAction = options.expectedAction ?? 'bootstrap_super_admin';
  if (manifest.permitted_action !== expectedAction) {
    throw new ManifestValidationError(
      `Permitted action '${manifest.permitted_action}' does not match expected action '${expectedAction}'`,
      'ACTION_MISMATCH'
    );
  }

  // 7. Target check
  if (manifest.target_id !== options.expectedTargetId) {
    throw new ManifestValidationError(
      `Target '${manifest.target_id}' does not match expected target '${options.expectedTargetId}'`,
      'TARGET_MISMATCH'
    );
  }

  // 8. Operator UID check
  if (manifest.operator_uid !== options.expectedOperatorUid) {
    throw new ManifestValidationError(
      `Operator UID '${manifest.operator_uid}' does not match expected '${options.expectedOperatorUid}'`,
      'OPERATOR_UID_MISMATCH'
    );
  }

  // 9. Operator Email check
  if (manifest.operator_email !== options.expectedOperatorEmail) {
    throw new ManifestValidationError(
      `Operator email '${manifest.operator_email}' does not match expected '${options.expectedOperatorEmail}'`,
      'OPERATOR_EMAIL_MISMATCH'
    );
  }

  // 10. Required fields validation
  if (!manifest.operation_id || !manifest.operation_id.trim()) {
    throw new ManifestValidationError('Missing operation_id', 'MISSING_OPERATION_ID');
  }
  if (!OPERATION_ID_UUID_REGEX.test(manifest.operation_id)) {
    throw new ManifestValidationError(
      `operation_id '${manifest.operation_id}' does not match agreed format op_<UUID>`,
      'INVALID_OPERATION_ID'
    );
  }
  if (!manifest.nonce || !manifest.nonce.trim()) {
    throw new ManifestValidationError('Missing nonce', 'MISSING_NONCE');
  }
  if (!manifest.operator_uid || !manifest.operator_uid.trim() || manifest.operator_uid.length > 128) {
    throw new ManifestValidationError(
      'operator_uid must be non-empty, non-whitespace, and at most 128 chars',
      'INVALID_UID_LENGTH'
    );
  }
  if (!manifest.signing_key_id || !manifest.signing_key_id.trim()) {
    throw new ManifestValidationError('signing_key_id must be non-empty string', 'MISSING_SIGNING_KEY_ID');
  }
  if (!Array.isArray(manifest.workspace_scope) || manifest.workspace_scope.length === 0) {
    throw new ManifestValidationError('workspace_scope must be non-empty array', 'INVALID_WORKSPACE_SCOPE');
  }
  if (manifest.workspace_scope.some(id => typeof id !== 'string' || id.trim().length === 0)) {
    throw new ManifestValidationError('workspace_scope entries must be non-blank strings', 'INVALID_WORKSPACE_SCOPE');
  }
  if (manifest.workspace_scope.length > 21) {
    throw new ManifestValidationError(
      `workspace_scope length ${manifest.workspace_scope.length} exceeds Mode A limit of 21 workspaces`,
      'WORKSPACE_SCOPE_EXCEEDS_LIMIT'
    );
  }
  if (new Set(manifest.workspace_scope).size !== manifest.workspace_scope.length) {
    throw new ManifestValidationError('workspace_scope contains duplicate workspace IDs', 'DUPLICATE_WORKSPACE_SCOPE');
  }
  if (typeof manifest.approval_identity !== 'string' || !manifest.approval_identity.trim()) {
    throw new ManifestValidationError('approval_identity must be a non-blank string', 'MISSING_APPROVAL_IDENTITY');
  }

  const auditReference = computeAuditReference(recalculatedJson, envelopeSignatureBytes);

  // Return deeply frozen immutable detached snapshot
  const frozenManifest: ApprovalManifest = Object.freeze({
    operation_id: manifest.operation_id,
    nonce: manifest.nonce,
    target_id: manifest.target_id,
    operator_email: manifest.operator_email,
    operator_uid: manifest.operator_uid,
    workspace_scope: Object.freeze([...manifest.workspace_scope]),
    permitted_action: manifest.permitted_action,
    issued_at: manifest.issued_at,
    expires_at: manifest.expires_at,
    signing_key_id: manifest.signing_key_id,
    approval_identity: manifest.approval_identity,
  });

  return Object.freeze({
    manifest: frozenManifest,
    signature_algorithm: 'Ed25519' as const,
    signature_bytes: envelopeSignatureBytes,
    signing_key_id: envelopeSigningKeyId,
    canonical_manifest_json: recalculatedJson,
    audit_reference: auditReference,
  });
}
