import crypto from "crypto";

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

interface EncryptedSecretEnvelope {
  iv: string;
  authTag: string;
  ciphertext: string;
}

export interface SsoServerCredentials {
  clientId?: string;
  clientSecret: string;
}

function toPublicSsoConfig(config: SsoConfiguration): SsoConfiguration {
  return {
    orgId: config.orgId,
    protocol: config.protocol,
    idpIssuer: config.idpIssuer,
    ssoLoginUrl: config.ssoLoginUrl,
    spEntityId: config.spEntityId,
    acsUrl: config.acsUrl,
    certificatePem: config.certificatePem,
    clientId: config.clientId,
    clientSecretConfigured: Boolean(config.clientSecretConfigured),
    isActive: Boolean(config.isActive),
    verifiedAt: config.verifiedAt,
    updatedAt: config.updatedAt,
  };
}

export class SsoService {
  private static configs: Map<string, SsoConfiguration> = new Map([
    [
      "ws-default",
      {
        orgId: "ws-default",
        protocol: "saml",
        idpIssuer: "https://identity.okta.com/app/exk12345/sso/saml",
        ssoLoginUrl: "https://identity.okta.com/app/exk12345/sso/saml/login",
        spEntityId: "https://app.nexora.ai/saml/sp",
        acsUrl: "https://app.nexora.ai/api/auth/sso/callback",
        certificatePem: "-----BEGIN CERTIFICATE-----\nMIIDXTCCAkWgAwIBAgIJAL0k7\n-----END CERTIFICATE-----",
        clientSecretConfigured: false,
        isActive: true,
        verifiedAt: "2026-10-10T12:00:00Z",
        updatedAt: "2026-10-10T12:00:00Z",
      },
    ],
  ]);

  // Encrypted server-only secret store; never exposed on SsoConfiguration.
  private static encryptedSecrets: Map<string, EncryptedSecretEnvelope> = new Map();
  private static ephemeralKey: Buffer | null = null;

  private static getSecretEncryptionKey(): Buffer {
    const configuredKey =
      process.env.SSO_ENCRYPTION_KEY?.trim() ||
      process.env.SUPABASE_SECRET_KEY?.trim();

    if (configuredKey) {
      return crypto.createHash("sha256").update(configuredKey).digest();
    }

    if (!this.ephemeralKey) {
      this.ephemeralKey = crypto.randomBytes(32);
    }
    return this.ephemeralKey;
  }

  private static encryptSecret(plaintext: string): EncryptedSecretEnvelope {
    const key = this.getSecretEncryptionKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return {
      iv: iv.toString("hex"),
      authTag: authTag.toString("hex"),
      ciphertext: ciphertext.toString("hex"),
    };
  }

  private static decryptSecret(envelope: EncryptedSecretEnvelope): string {
    const key = this.getSecretEncryptionKey();
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(envelope.iv, "hex")
    );
    decipher.setAuthTag(Buffer.from(envelope.authTag, "hex"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertext, "hex")),
      decipher.final(),
    ]);
    return plaintext.toString("utf8");
  }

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
   * Retrieves client-safe SSO configuration metadata for an organization.
   */
  static getConfig(orgId: string): SsoConfiguration | undefined {
    const config = this.configs.get(orgId);
    return config ? toPublicSsoConfig(config) : undefined;
  }

  /**
   * Retrieves decrypted SSO client credentials strictly for authorized server-side flows.
   */
  static getServerCredentials(
    orgId: string,
    context: { caller: "server"; authenticatedOrgId: string }
  ): SsoServerCredentials {
    if (
      context.caller !== "server" ||
      !orgId ||
      !orgId.trim() ||
      context.authenticatedOrgId !== orgId
    ) {
      throw new Error("Unauthorized: verified organization context is required for SSO credentials.");
    }

    const config = this.configs.get(orgId);
    const envelope = this.encryptedSecrets.get(orgId);
    if (!config || !config.clientSecretConfigured || !envelope) {
      throw new Error("SSO client credentials are not configured for this organization.");
    }

    return {
      clientId: config.clientId,
      clientSecret: this.decryptSecret(envelope),
    };
  }

  /**
   * Updates or saves SSO configuration without overwriting existing secrets on empty updates.
   */
  static saveConfig(params: {
    orgId: string;
    protocol: SsoProtocol;
    idpIssuer: string;
    ssoLoginUrl: string;
    certificatePem?: string;
    clientId?: string;
    clientSecret?: string;
  }): SsoConfiguration {
    if (params.protocol !== "saml" && params.protocol !== "oidc") {
      throw new Error("Unsupported SSO protocol. Must be 'saml' or 'oidc'.");
    }
    // Protocol validation
    if (!params.idpIssuer.startsWith("http://") && !params.idpIssuer.startsWith("https://")) {
      throw new Error("Invalid IdP Issuer URI. Must be an HTTP(S) URL.");
    }
    if (!params.ssoLoginUrl.startsWith("http://") && !params.ssoLoginUrl.startsWith("https://")) {
      throw new Error("Invalid SSO Login URL. Must be an HTTP(S) URL.");
    }

    if (params.clientSecret !== undefined && typeof params.clientSecret !== "string") {
      throw new Error("Invalid SSO client secret format.");
    }

    const trimmedSecret = typeof params.clientSecret === "string" ? params.clientSecret.trim() : "";
    if (trimmedSecret.length > 0) {
      this.encryptedSecrets.set(params.orgId, this.encryptSecret(trimmedSecret));
    }

    const hasStoredSecret = this.encryptedSecrets.has(params.orgId);

    const config: SsoConfiguration = {
      orgId: params.orgId,
      protocol: params.protocol,
      idpIssuer: params.idpIssuer.trim(),
      ssoLoginUrl: params.ssoLoginUrl.trim(),
      spEntityId: "https://app.nexora.ai/saml/sp",
      acsUrl: "https://app.nexora.ai/api/auth/sso/callback",
      certificatePem: params.certificatePem?.trim(),
      clientId: params.clientId?.trim(),
      clientSecretConfigured: trimmedSecret.length > 0 || hasStoredSecret,
      isActive: false, // Must be verified before active
      updatedAt: new Date().toISOString(),
    };

    this.configs.set(params.orgId, config);
    return toPublicSsoConfig(config);
  }

  /**
   * Validates inbound SAML/OIDC response tokens with clock skew, issuer, and audience validation.
   */
  static validateInboundAssertion(
    orgId: string,
    assertion: {
      issuer: string;
      audience: string;
      notBefore?: number;
      notOnOrAfter?: number;
      email: string;
      name?: string;
    }
  ): SsoValidationResult {
    const config = this.configs.get(orgId);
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
   * Marks SSO configuration as verified and active.
   */
  static verifyConfiguration(orgId: string): SsoConfiguration {
    const config = this.configs.get(orgId);
    if (!config) throw new Error("SSO Configuration not found.");

    if (
      config.protocol === "oidc" &&
      (!config.clientId || !config.clientSecretConfigured || !this.encryptedSecrets.has(orgId))
    ) {
      throw new Error(
        "OIDC SSO verification requires clientId and clientSecret to be configured."
      );
    }

    config.isActive = true;
    config.verifiedAt = new Date().toISOString();
    config.updatedAt = new Date().toISOString();
    return toPublicSsoConfig(config);
  }
}
