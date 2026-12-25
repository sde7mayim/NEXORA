import crypto from "crypto";

export const SSO_ENCRYPTION_FORMAT_VERSION = 1 as const;
export const SSO_CREDENTIAL_PURPOSE_OIDC = "oidc_client_secret" as const;
export type SsoCredentialPurpose = typeof SSO_CREDENTIAL_PURPOSE_OIDC;

export interface EncryptedSsoCredentialRecord {
  orgId: string;
  credentialPurpose: SsoCredentialPurpose;
  encryptionVersion: number;
  keyVersion: string;
  nonceB64: string;
  authTagB64: string;
  ciphertextB64: string;
}

export interface SsoKeyringConfig {
  activeKeyVersion: string;
  activeKey: Buffer;
  decryptionKeys: Map<string, Buffer>;
}

const KEY_VERSION_REGEX = /^[A-Za-z0-9._-]{1,64}$/;
const HEX_32_BYTE_REGEX = /^[0-9a-fA-F]{64}$/;
const B64_32_BYTE_REGEX = /^[A-Za-z0-9+/]{43}=$/;
const B64_STRICT_REGEX = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function assertServerContext(): void {
  if (typeof window !== "undefined") {
    throw new Error("SSO cryptographic operations are strictly restricted to server execution.");
  }
}

function isPlaceholderValue(value: string): boolean {
  const lower = value.toLowerCase();
  return (
    lower.includes("placeholder") ||
    lower.includes("...your-") ||
    lower.includes("replace_me") ||
    lower.includes("changeme")
  );
}

/**
 * Validates and decodes a documented 32-byte encryption key representation:
 * - 64 hexadecimal characters (32 bytes), OR
 * - 44 standard base64 characters decoding to exactly 32 bytes.
 */
export function parseValidated32ByteKey(rawValue: string | undefined, label = "SSO_ENCRYPTION_KEY"): Buffer {
  assertServerContext();

  if (typeof rawValue !== "string") {
    throw new Error(`${label} is required and must be a valid 32-byte hex or base64 key.`);
  }

  const trimmed = rawValue.trim();
  if (!trimmed || trimmed !== rawValue || isPlaceholderValue(trimmed)) {
    throw new Error(`${label} is invalid or contains placeholder material.`);
  }

  if (HEX_32_BYTE_REGEX.test(trimmed)) {
    const keyBuf = Buffer.from(trimmed, "hex");
    if (keyBuf.length === 32) {
      return keyBuf;
    }
  }

  if (B64_32_BYTE_REGEX.test(trimmed)) {
    const keyBuf = Buffer.from(trimmed, "base64");
    if (keyBuf.length === 32 && keyBuf.toString("base64") === trimmed) {
      return keyBuf;
    }
  }

  throw new Error(
    `${label} must be a 64-character hex string or a 44-character base64 string representing 32 bytes.`
  );
}

/**
 * Resolves the active key and optional read-only previous keys for deliberate rotation.
 * Fails closed whenever SSO_ENCRYPTION_KEY is absent/invalid or rotation keyring config is malformed.
 */
export function loadSsoKeyringFromEnv(): SsoKeyringConfig {
  assertServerContext();

  const rawActiveVersion = process.env.SSO_ENCRYPTION_KEY_VERSION ?? "v1";
  const activeKeyVersion = rawActiveVersion.trim();
  if (!KEY_VERSION_REGEX.test(activeKeyVersion)) {
    throw new Error("SSO_ENCRYPTION_KEY_VERSION is invalid.");
  }

  const activeKey = parseValidated32ByteKey(process.env.SSO_ENCRYPTION_KEY, "SSO_ENCRYPTION_KEY");
  const decryptionKeys = new Map<string, Buffer>([[activeKeyVersion, activeKey]]);

  const rawPrevious = process.env.SSO_ENCRYPTION_PREVIOUS_KEYS;
  if (rawPrevious !== undefined && rawPrevious.trim().length > 0) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawPrevious);
    } catch {
      throw new Error("SSO_ENCRYPTION_PREVIOUS_KEYS must be valid JSON.");
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("SSO_ENCRYPTION_PREVIOUS_KEYS must be a JSON object mapping keyVersion to key.");
    }

    for (const [versionId, keyMaterial] of Object.entries(parsed as Record<string, unknown>)) {
      if (!KEY_VERSION_REGEX.test(versionId)) {
        throw new Error("SSO_ENCRYPTION_PREVIOUS_KEYS contains an invalid key version identifier.");
      }
      if (versionId === activeKeyVersion) {
        throw new Error("SSO_ENCRYPTION_PREVIOUS_KEYS cannot redefine the active key version.");
      }
      if (typeof keyMaterial !== "string") {
        throw new Error("SSO_ENCRYPTION_PREVIOUS_KEYS values must be encoded key strings.");
      }
      const prevBuf = parseValidated32ByteKey(
        keyMaterial,
        `SSO_ENCRYPTION_PREVIOUS_KEYS[${versionId}]`
      );
      decryptionKeys.set(versionId, prevBuf);
    }
  }

  return {
    activeKeyVersion,
    activeKey,
    decryptionKeys,
  };
}

function decodeStrictBase64(b64: string, expectedExactLength?: number, minLength = 1): Buffer {
  if (typeof b64 !== "string" || !b64 || !B64_STRICT_REGEX.test(b64)) {
    throw new Error("SSO credential format validation failed.");
  }
  const buf = Buffer.from(b64, "base64");
  if (buf.toString("base64") !== b64) {
    throw new Error("SSO credential format validation failed.");
  }
  if (expectedExactLength !== undefined && buf.length !== expectedExactLength) {
    throw new Error("SSO credential format validation failed.");
  }
  if (buf.length < minLength) {
    throw new Error("SSO credential format validation failed.");
  }
  return buf;
}

export function buildSsoCredentialAad(params: {
  orgId: string;
  credentialPurpose: SsoCredentialPurpose;
  encryptionVersion: number;
  keyVersion: string;
}): Buffer {
  if (!params.orgId || !params.orgId.trim()) {
    throw new Error("Organisation ID is required for SSO credential authentication.");
  }
  if (params.credentialPurpose !== SSO_CREDENTIAL_PURPOSE_OIDC) {
    throw new Error("Unsupported SSO credential purpose.");
  }
  if (params.encryptionVersion !== SSO_ENCRYPTION_FORMAT_VERSION) {
    throw new Error("Unsupported SSO encryption format version.");
  }
  if (!KEY_VERSION_REGEX.test(params.keyVersion)) {
    throw new Error("Invalid SSO key version.");
  }

  return Buffer.from(
    `nexora:sso:v${params.encryptionVersion}:${params.orgId}:${params.credentialPurpose}:${params.keyVersion}`,
    "utf8"
  );
}

/**
 * Encrypts an OIDC client secret using AES-256-GCM, a fresh 12-byte CSPRNG nonce,
 * and tenant/purpose/version AAD binding.
 */
export function encryptSsoSecret(params: {
  orgId: string;
  plaintextSecret: string;
  credentialPurpose?: SsoCredentialPurpose;
  keyring?: SsoKeyringConfig;
}): EncryptedSsoCredentialRecord {
  assertServerContext();

  const secret = typeof params.plaintextSecret === "string" ? params.plaintextSecret : "";
  if (!secret.trim()) {
    throw new Error("SSO client secret must be a non-empty string.");
  }

  const purpose = params.credentialPurpose ?? SSO_CREDENTIAL_PURPOSE_OIDC;
  const keyring = params.keyring ?? loadSsoKeyringFromEnv();
  const nonce = crypto.randomBytes(12);
  const aad = buildSsoCredentialAad({
    orgId: params.orgId,
    credentialPurpose: purpose,
    encryptionVersion: SSO_ENCRYPTION_FORMAT_VERSION,
    keyVersion: keyring.activeKeyVersion,
  });

  const cipher = crypto.createCipheriv("aes-256-gcm", keyring.activeKey, nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    orgId: params.orgId,
    credentialPurpose: purpose,
    encryptionVersion: SSO_ENCRYPTION_FORMAT_VERSION,
    keyVersion: keyring.activeKeyVersion,
    nonceB64: nonce.toString("base64"),
    authTagB64: authTag.toString("base64"),
    ciphertextB64: ciphertext.toString("base64"),
  };
}

/**
 * Decrypts a persisted AES-256-GCM SSO credential record after strictly validating
 * format, key version, nonce/tag lengths, and AAD integrity. Fails closed with generic error.
 */
export function decryptSsoSecret(
  record: EncryptedSsoCredentialRecord,
  keyring?: SsoKeyringConfig
): string {
  assertServerContext();

  if (
    !record ||
    record.encryptionVersion !== SSO_ENCRYPTION_FORMAT_VERSION ||
    record.credentialPurpose !== SSO_CREDENTIAL_PURPOSE_OIDC ||
    !KEY_VERSION_REGEX.test(record.keyVersion)
  ) {
    throw new Error("SSO credential decryption failed.");
  }

  const resolvedKeyring = keyring ?? loadSsoKeyringFromEnv();
  const key = resolvedKeyring.decryptionKeys.get(record.keyVersion);
  if (!key) {
    throw new Error("SSO credential decryption failed.");
  }

  let nonce: Buffer;
  let authTag: Buffer;
  let ciphertext: Buffer;
  let aad: Buffer;

  try {
    nonce = decodeStrictBase64(record.nonceB64, 12);
    authTag = decodeStrictBase64(record.authTagB64, 16);
    ciphertext = decodeStrictBase64(record.ciphertextB64, undefined, 1);
    aad = buildSsoCredentialAad({
      orgId: record.orgId,
      credentialPurpose: record.credentialPurpose,
      encryptionVersion: record.encryptionVersion,
      keyVersion: record.keyVersion,
    });
  } catch {
    throw new Error("SSO credential decryption failed.");
  }

  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(aad);
    decipher.setAuthTag(authTag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return plaintext.toString("utf8");
  } catch {
    throw new Error("SSO credential decryption failed.");
  }
}

/**
 * Deliberately re-encrypts a credential record from an older key version to the active key version
 * and verifies round-trip decryption before returning the rotated payload.
 */
export function reencryptSsoSecret(
  record: EncryptedSsoCredentialRecord,
  keyring?: SsoKeyringConfig
): { rotated: boolean; record: EncryptedSsoCredentialRecord } {
  const resolvedKeyring = keyring ?? loadSsoKeyringFromEnv();
  if (
    record.keyVersion === resolvedKeyring.activeKeyVersion &&
    record.encryptionVersion === SSO_ENCRYPTION_FORMAT_VERSION
  ) {
    return { rotated: false, record };
  }

  const plaintext = decryptSsoSecret(record, resolvedKeyring);
  const reencrypted = encryptSsoSecret({
    orgId: record.orgId,
    plaintextSecret: plaintext,
    credentialPurpose: record.credentialPurpose,
    keyring: resolvedKeyring,
  });

  // Verify round-trip under the active key before committing rotation.
  const verifiedPlaintext = decryptSsoSecret(reencrypted, resolvedKeyring);
  if (verifiedPlaintext !== plaintext) {
    throw new Error("SSO credential key rotation verification failed.");
  }

  return { rotated: true, record: reencrypted };
}
