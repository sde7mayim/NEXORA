# Enterprise SSO Credential Encryption & Key Rotation Guide

## Overview

Nexora encrypts tenant OIDC client secrets (`oidc_client_secret`) on the server using **AES-256-GCM** before persisting them in `public.sso_client_credentials` (separate from non-secret metadata in `public.sso_configurations`).

Key architectural guarantees:
- **Fail-closed server key**: `SSO_ENCRYPTION_KEY` is mandatory on the server; Nexora never generates an ephemeral fallback key and never falls back to `SUPABASE_SECRET_KEY` or other credentials.
- **Per-record CSPRNG nonce**: Every encryption generates a fresh 12-byte nonce (`crypto.randomBytes(12)`).
- **AAD binding**: Each GCM tag authenticates `orgId`, `credentialPurpose`, `encryptionVersion`, and `keyVersion`, preventing cross-tenant ciphertext transplantation or version downgrade.
- **Database isolation**: `public.sso_configurations` and `public.sso_client_credentials` have `ENABLE` + `FORCE ROW LEVEL SECURITY` and revoke all table and RPC privileges from `PUBLIC`, `anon`, and `authenticated` (`service_role` only).

---

## Key Provisioning

1. Generate a 32-byte (256-bit) cryptographically random key in a secure operator environment (never commit keys to Git):

```bash
# 64-character hex representation (32 bytes)
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

# OR 44-character base64 representation (32 bytes)
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

2. Configure **server-only** environment variables (never prefix with `NEXT_PUBLIC_`):
   - `SSO_ENCRYPTION_KEY`: Exact 64-char hex or 44-char base64 32-byte key.
   - `SSO_ENCRYPTION_KEY_VERSION`: Active key identifier matching `^[A-Za-z0-9._-]{1,64}$` (defaults to `v1`).
   - `SSO_ENCRYPTION_PREVIOUS_KEYS` *(optional, rotation window only)*: JSON map of `{ "<oldVersion>": "<32-byte key>" }`.

3. Store backup copies in your secrets manager / KMS vault (e.g., encrypted secret vault with audit logging and access control) before enabling enterprise OIDC writes.

---

## Deliberate Key Rotation Procedure

Never silently overwrite encrypted credentials or drop an old key before re-encrypting existing rows.

1. **Snapshot Database**: Take a verified PostgreSQL snapshot / ensure Point-In-Time Recovery (PITR) is active before rotation.
2. **Generate Replacement Key**: Generate a new 32-byte key (for example, version `v2`).
3. **Stage Dual-Key Read Window**:
   - Move the outgoing `v1` key into `SSO_ENCRYPTION_PREVIOUS_KEYS`:
     ```env
     SSO_ENCRYPTION_KEY=<new_v2_32byte_key>
     SSO_ENCRYPTION_KEY_VERSION=v2
     SSO_ENCRYPTION_PREVIOUS_KEYS={"v1":"<old_v1_32byte_key>"}
     ```
   - Deploy/restart all application instances so every instance can decrypt `v1` while encrypting new writes under `v2`.
4. **Dry-Run Verification**:
   - Run `SsoService.rotateAllCredentialKeys({ dryRun: true })` from a privileged server script/job.
   - Confirm `failedOrgs` is empty and round-trip decryption verification passes.
5. **Commit Rotation**:
   - Run `SsoService.rotateAllCredentialKeys({ dryRun: false })`.
   - Each record is re-encrypted with a fresh 12-byte nonce, verified for round-trip decryption, and updated atomically via `rotate_sso_credential_key_atomic` checking `p_expected_key_version` against concurrent edits.
6. **Verify Remaining Old Versions**:
   - Query `SELECT key_version, count(*) FROM public.sso_client_credentials GROUP BY key_version;` and verify `0` rows remain on `v1`.
7. **Decommission Old Key**:
   - Remove `v1` from `SSO_ENCRYPTION_PREVIOUS_KEYS` in secrets configuration and restart instances.

---

## Rollback Plan

- If rotation is interrupted or a subset of organizations fail before Step 7:
  - Keep `v1` in `SSO_ENCRYPTION_PREVIOUS_KEYS` (still readable without data loss because `rotate_sso_credential_key_atomic` only updates rows that passed round-trip verification).
  - If reverting the deployment back to `v1` as active key after some rows moved to `v2`, place `v2` into `SSO_ENCRYPTION_PREVIOUS_KEYS={"v2":"<v2_key>"}` with `SSO_ENCRYPTION_KEY=<v1_key>` and `SSO_ENCRYPTION_KEY_VERSION=v1` so both `v1` and `v2` rows remain decryptable while rolling back.
