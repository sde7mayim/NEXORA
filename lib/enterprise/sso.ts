import crypto from "crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  decryptSsoSecret,
  encryptSsoSecret,
  loadSsoKeyringFromEnv,
  reencryptSsoSecret,
  type EncryptedSsoCredentialRecord,
  type SsoCredentialPurpose,
} from "./sso-crypto";

export type SsoProtocol = "saml" | "oidc";

export interface SsoConfiguration {
  orgId: string;
  protocol: SsoProtocol;
  idpIssuer: string;
  ssoLoginUrl: string;
  spEntityId: string;
  acsUrl: string;
  certificatePem?: string;
  clientId?: string;
  clientSecretConfigured: boolean;
  isActive: boolean;
  verifiedAt?: string;
  updatedAt: string;
}

export interface SsoValidationResult {
  valid: boolean;
  claims?: {
    email: string;
    name?: string;
    issuer: string;
    audience: string;
    sessionIndex?: string;
  };
  error?: string;
}

export interface SsoServerCredentials {
  clientId?: string;
  clientSecret: string;
}

export interface SsoKeyRotationItemResult {
  orgId: string;
  status: "rotated" | "skipped_current" | "not_found";
  previousKeyVersion?: string;
  newKeyVersion?: string;
}

export interface SsoKeyRotationBatchResult {
  targetKeyVersion: string;
  dryRun: boolean;
  rotatedCount: number;
  skippedCount: number;
  failedOrgs: Array<{ orgId: string; error: string }>;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_SP_ENTITY_ID = "https://app.nexora.ai/saml/sp";
const DEFAULT_ACS_URL = "https://app.nexora.ai/api/auth/sso/callback";
const PUBLIC_CONFIG_COLUMNS =
  "org_id, protocol, idp_issuer, sso_login_url, sp_entity_id, acs_url, certificate_pem, client_id, client_secret_configured, is_active, verified_at, updated_at";

interface SsoConfigurationDbRow {
  org_id: string;
  protocol: SsoProtocol;
  idp_issuer: string;
  sso_login_url: string;
  sp_entity_id?: string | null;
  acs_url?: string | null;
  certificate_pem?: string | null;
  client_id?: string | null;
  client_secret_configured: boolean;
  is_active: boolean;
  verified_at?: string | null;
  updated_at: string;
}

interface SsoClientCredentialDbRow {
  org_id: string;
  credential_purpose: SsoCredentialPurpose;
  encryption_version: number;
  key_version: string;
  nonce_b64: string;
  auth_tag_b64: string;
  ciphertext_b64: string;
}

function assertValidOrgId(orgId: string): string {
  if (typeof orgId !== "string" || !UUID_REGEX.test(orgId.trim())) {
    throw new Error("Invalid organization identifier for SSO configuration.");
  }
  return orgId.trim();
}

function sanitizeOptionalUuid(value?: string | null): string | null {
  if (!value || typeof value !== "string") return null;
  const trimmed = value.trim();
  return UUID_REGEX.test(trimmed) ? trimmed : null;
}

function toPublicSsoConfigFromRow(row: SsoConfigurationDbRow): SsoConfiguration {
  return {
    orgId: row.org_id,
    protocol: row.protocol,
    idpIssuer: row.idp_issuer,
    ssoLoginUrl: row.sso_login_url,
    spEntityId: row.sp_entity_id || DEFAULT_SP_ENTITY_ID,
    acsUrl: row.acs_url || DEFAULT_ACS_URL,
    certificatePem: row.certificate_pem || undefined,
    clientId: row.client_id || undefined,
    clientSecretConfigured: Boolean(row.client_secret_configured),
    isActive: Boolean(row.is_active),
    verifiedAt: row.verified_at || undefined,
    updatedAt: row.updated_at,
  };
}

function toCredentialRecord(row: SsoClientCredentialDbRow): EncryptedSsoCredentialRecord {
  return {
    orgId: row.org_id,
    credentialPurpose: row.credential_purpose,
    encryptionVersion: row.encryption_version,
    keyVersion: row.key_version,
    nonceB64: row.nonce_b64,
    authTagB64: row.auth_tag_b64,
    ciphertextB64: row.ciphertext_b64,
  };
}

export class SsoService {
  /**
   * Generates a cryptographically random state and nonce pair to guard against CSRF & replay.
   */
  static generateAuthRequestParams(): { state: string; nonce: string } {
    return {
      state: crypto.randomBytes(16).toString("hex"),
      nonce: crypto.randomBytes(16).toString("hex"),
    };
  }

  /**
   * Retrieves durable client-safe SSO configuration metadata for an organization.
   */
  static async getConfig(orgId: string): Promise<SsoConfiguration | undefined> {
    const cleanOrgId = assertValidOrgId(orgId);
    const supabase = createAdminClient();

    const { data, error } = await supabase
      .from("sso_configurations")
      .select(PUBLIC_CONFIG_COLUMNS)
      .eq("org_id", cleanOrgId)
      .maybeSingle();

    if (error) {
      throw new Error("Failed to load SSO configuration.");
    }

    if (!data) {
      return undefined;
    }

    return toPublicSsoConfigFromRow(data as SsoConfigurationDbRow);
  }

  /**
   * Retrieves and decrypts SSO client credentials strictly for authorized server-side flows.
   */
  static async getServerCredentials(
    orgId: string,
    context: { caller: "server"; authenticatedOrgId: string }
  ): Promise<SsoServerCredentials> {
    if (
      !context ||
      context.caller !== "server" ||
      typeof orgId !== "string" ||
      !orgId.trim() ||
      context.authenticatedOrgId !== orgId
    ) {
      throw new Error(
        "Unauthorized: verified organization context is required for SSO credentials."
      );
    }

    const cleanOrgId = assertValidOrgId(orgId);
    const supabase = createAdminClient();

    const [{ data: cfg, error: cfgErr }, { data: cred, error: credErr }] = await Promise.all([
      supabase
        .from("sso_configurations")
        .select("client_id, client_secret_configured")
        .eq("org_id", cleanOrgId)
        .maybeSingle(),
      supabase
        .from("sso_client_credentials")
        .select(
          "org_id, credential_purpose, encryption_version, key_version, nonce_b64, auth_tag_b64, ciphertext_b64"
        )
        .eq("org_id", cleanOrgId)
        .maybeSingle(),
    ]);

    if (cfgErr || credErr) {
      throw new Error("Failed to load SSO client credentials.");
    }

    if (!cfg || !cfg.client_secret_configured || !cred) {
      throw new Error("SSO client credentials are not configured for this organization.");
    }

    const record = toCredentialRecord(cred as SsoClientCredentialDbRow);
    const plaintextSecret = decryptSsoSecret(record);

    return {
      clientId: cfg.client_id || undefined,
      clientSecret: plaintextSecret,
    };
  }

  /**
   * Atomically persists SSO configuration metadata and optional encrypted OIDC secret.
   * Empty or omitted `clientSecret` preserves any pre-existing encrypted credential.
   */
  static async saveConfig(params: {
    orgId: string;
    protocol: SsoProtocol;
    idpIssuer: string;
    ssoLoginUrl: string;
    certificatePem?: string;
    clientId?: string;
    clientSecret?: string;
    actorId?: string;
  }): Promise<SsoConfiguration> {
    const cleanOrgId = assertValidOrgId(params.orgId);

    if (params.protocol !== "saml" && params.protocol !== "oidc") {
      throw new Error("Unsupported SSO protocol. Must be 'saml' or 'oidc'.");
    }
    if (!params.idpIssuer?.startsWith("http://") && !params.idpIssuer?.startsWith("https://")) {
      throw new Error("Invalid IdP Issuer URI. Must be an HTTP(S) URL.");
    }
    if (!params.ssoLoginUrl?.startsWith("http://") && !params.ssoLoginUrl?.startsWith("https://")) {
      throw new Error("Invalid SSO Login URL. Must be an HTTP(S) URL.");
    }
    if (params.clientSecret !== undefined && typeof params.clientSecret !== "string") {
      throw new Error("Invalid SSO client secret format.");
    }

    const trimmedSecret = typeof params.clientSecret === "string" ? params.clientSecret.trim() : "";
    const encryptedRecord =
      trimmedSecret.length > 0
        ? encryptSsoSecret({
            orgId: cleanOrgId,
            plaintextSecret: trimmedSecret,
          })
        : null;

    const supabase = createAdminClient();
    const { data, error } = await supabase.rpc("upsert_sso_configuration_atomic", {
      p_org_id: cleanOrgId,
      p_protocol: params.protocol,
      p_idp_issuer: params.idpIssuer.trim(),
      p_sso_login_url: params.ssoLoginUrl.trim(),
      p_sp_entity_id: DEFAULT_SP_ENTITY_ID,
      p_acs_url: DEFAULT_ACS_URL,
      p_certificate_pem: params.certificatePem?.trim() || null,
      p_client_id: params.clientId?.trim() || null,
      p_encryption_version: encryptedRecord ? encryptedRecord.encryptionVersion : null,
      p_key_version: encryptedRecord ? encryptedRecord.keyVersion : null,
      p_nonce_b64: encryptedRecord ? encryptedRecord.nonceB64 : null,
      p_auth_tag_b64: encryptedRecord ? encryptedRecord.authTagB64 : null,
      p_ciphertext_b64: encryptedRecord ? encryptedRecord.ciphertextB64 : null,
      p_actor_id: sanitizeOptionalUuid(params.actorId),
    });

    if (error || !data) {
      const msg = error?.message || "Failed to persist SSO configuration.";
      if (msg.includes("Organisation not found")) {
        throw new Error("Organisation not found for SSO configuration.");
      }
      throw new Error("Failed to persist SSO configuration.");
    }

    return toPublicSsoConfigFromRow(data as SsoConfigurationDbRow);
  }

  /**
   * Validates inbound SAML/OIDC response tokens with clock skew, issuer, and audience validation.
   */
  static async validateInboundAssertion(
    orgId: string,
    assertion: {
      issuer: string;
      audience: string;
      notBefore?: number;
      notOnOrAfter?: number;
      email: string;
      name?: string;
    }
  ): Promise<SsoValidationResult> {
    const config = await this.getConfig(orgId);
    if (!config) {
      return { valid: false, error: "SSO is not configured for this organization." };
    }

    // 1. Validate Issuer
    if (assertion.issuer !== config.idpIssuer) {
      return {
        valid: false,
        error: `SSO Issuer mismatch. Expected '${config.idpIssuer}', received '${assertion.issuer}'.`,
      };
    }

    // 2. Validate Audience / SP Entity ID
    if (assertion.audience !== config.spEntityId) {
      return {
        valid: false,
        error: `SSO Audience mismatch. Expected '${config.spEntityId}', received '${assertion.audience}'.`,
      };
    }

    // 3. Validate Time Claims & Clock Skew (60-second tolerance)
    const now = Math.floor(Date.now() / 1000);
    const clockSkewSeconds = 60;

    if (assertion.notBefore && now + clockSkewSeconds < assertion.notBefore) {
      return { valid: false, error: "SAML assertion is not yet valid (NotBefore claim violated)." };
    }

    if (assertion.notOnOrAfter && now - clockSkewSeconds >= assertion.notOnOrAfter) {
      return { valid: false, error: "SAML assertion has expired (NotOnOrAfter claim violated)." };
    }

    if (!assertion.email || !assertion.email.includes("@")) {
      return { valid: false, error: "Assertion is missing a valid NameID/email attribute." };
    }

    return {
      valid: true,
      claims: {
        email: assertion.email,
        name: assertion.name,
        issuer: assertion.issuer,
        audience: assertion.audience,
        sessionIndex: `sess_${Date.now()}`,
      },
    };
  }

  /**
   * Marks SSO configuration as verified and active atomically.
   */
  static async verifyConfiguration(orgId: string, actorId?: string): Promise<SsoConfiguration> {
    const cleanOrgId = assertValidOrgId(orgId);
    const supabase = createAdminClient();

    const { data, error } = await supabase.rpc("verify_sso_configuration_atomic", {
      p_org_id: cleanOrgId,
      p_actor_id: sanitizeOptionalUuid(actorId),
    });

    if (error || !data) {
      const msg = error?.message || "";
      if (msg.includes("SSO Configuration not found")) {
        throw new Error("SSO Configuration not found.");
      }
      if (msg.includes("OIDC SSO verification requires clientId and clientSecret")) {
        throw new Error("OIDC SSO verification requires clientId and clientSecret to be configured.");
      }
      throw new Error("Failed to verify SSO configuration.");
    }

    return toPublicSsoConfigFromRow(data as SsoConfigurationDbRow);
  }

  /**
   * Deliberately rotates a single organization's encrypted OIDC secret to the active key version.
   */
  static async rotateCredentialKey(
    orgId: string,
    options?: { actorId?: string; dryRun?: boolean }
  ): Promise<SsoKeyRotationItemResult> {
    const cleanOrgId = assertValidOrgId(orgId);
    const keyring = loadSsoKeyringFromEnv();
    const supabase = createAdminClient();

    const { data: cred, error } = await supabase
      .from("sso_client_credentials")
      .select(
        "org_id, credential_purpose, encryption_version, key_version, nonce_b64, auth_tag_b64, ciphertext_b64"
      )
      .eq("org_id", cleanOrgId)
      .maybeSingle();

    if (error) {
      throw new Error("Failed to inspect SSO credential for key rotation.");
    }
    if (!cred) {
      return { orgId: cleanOrgId, status: "not_found" };
    }

    const currentRecord = toCredentialRecord(cred as SsoClientCredentialDbRow);
    const { rotated, record: nextRecord } = reencryptSsoSecret(currentRecord, keyring);

    if (!rotated) {
      return {
        orgId: cleanOrgId,
        status: "skipped_current",
        previousKeyVersion: currentRecord.keyVersion,
        newKeyVersion: keyring.activeKeyVersion,
      };
    }

    if (options?.dryRun) {
      return {
        orgId: cleanOrgId,
        status: "rotated",
        previousKeyVersion: currentRecord.keyVersion,
        newKeyVersion: nextRecord.keyVersion,
      };
    }

    const { data: rpcOk, error: rpcErr } = await supabase.rpc("rotate_sso_credential_key_atomic", {
      p_org_id: cleanOrgId,
      p_expected_key_version: currentRecord.keyVersion,
      p_new_key_version: nextRecord.keyVersion,
      p_encryption_version: nextRecord.encryptionVersion,
      p_nonce_b64: nextRecord.nonceB64,
      p_auth_tag_b64: nextRecord.authTagB64,
      p_ciphertext_b64: nextRecord.ciphertextB64,
      p_actor_id: sanitizeOptionalUuid(options?.actorId),
    });

    if (rpcErr || !rpcOk) {
      throw new Error("Failed to commit SSO credential key rotation.");
    }

    return {
      orgId: cleanOrgId,
      status: "rotated",
      previousKeyVersion: currentRecord.keyVersion,
      newKeyVersion: nextRecord.keyVersion,
    };
  }

  /**
   * Deliberately rotates all persisted SSO credentials not yet on the active key version.
   */
  static async rotateAllCredentialKeys(options?: {
    actorId?: string;
    dryRun?: boolean;
  }): Promise<SsoKeyRotationBatchResult> {
    const keyring = loadSsoKeyringFromEnv();
    const dryRun = Boolean(options?.dryRun);
    const supabase = createAdminClient();

    const { data: rows, error } = await supabase
      .from("sso_client_credentials")
      .select("org_id, key_version");

    if (error) {
      throw new Error("Failed to list SSO credentials for key rotation.");
    }

    let rotatedCount = 0;
    let skippedCount = 0;
    const failedOrgs: Array<{ orgId: string; error: string }> = [];

    for (const row of (rows || []) as Array<{ org_id: string; key_version: string }>) {
      if (row.key_version === keyring.activeKeyVersion) {
        skippedCount++;
        continue;
      }
      try {
        const res = await this.rotateCredentialKey(row.org_id, {
          actorId: options?.actorId,
          dryRun,
        });
        if (res.status === "rotated") {
          rotatedCount++;
        } else {
          skippedCount++;
        }
      } catch (err) {
        failedOrgs.push({
          orgId: row.org_id,
          error: (err as Error).message,
        });
      }
    }

    return {
      targetKeyVersion: keyring.activeKeyVersion,
      dryRun,
      rotatedCount,
      skippedCount,
      failedOrgs,
    };
  }
}
