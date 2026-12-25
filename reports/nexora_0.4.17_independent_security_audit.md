# NEXORA 0.4.17 — Independent Security & Database Verification Audit

**Audit Scope:** Read-only verification of NEXORA `0.4.17` durable SSO persistence, AES-256-GCM encryption, PostgreSQL migration `20261215000001_durable_sso_persistence_and_credentials.sql`, key rotation design, API/auth boundaries, and full regression checks. No implementation code or historical migrations were modified during this audit.

---

## 1. Executive Audit Verdict

| Area | Classification | Summary |
| :--- | :--- | :--- |
| **PostgreSQL Migration, RLS, Grants & Concurrency (Local PG 18.4)** | **PASS** | Fresh 8-migration install, pre-upgrade migration with legacy secret scrub, `FORCE ROW LEVEL SECURITY`, `SECURITY DEFINER` + `search_path = ''`, `service_role`-only grants, `42501` denial for `authenticated`/`anon`, `40001` stale rotation protection, two-session concurrency serialization, and PostgreSQL cluster restart persistence all verified on disposable PostgreSQL 18.4 (`port 54334`). |
| **Cryptography & Key Management (`lib/enterprise/sso-crypto.ts`)** | **PASS** | Validated 32-byte key enforcement (64-hex / 44-base64), fail-closed missing/invalid key checks, no ephemeral or Supabase credential fallback, fresh 12-byte nonces, AES-256-GCM 16-byte tags, and tenant/purpose/version AAD binding verified. |
| **Service & API Route Security (`lib/enterprise/sso.ts`, `app/api/enterprise/sso/route.ts`)** | **PASS** | Static Maps and `ws-default` removed, all callers properly `await` async methods, `resolveServerAuth` enforces admin & org boundary, zero secret/ciphertext/metadata leakage in responses/logs/audit CSV. |
| **Live Supabase PostgREST `SsoService` Integration** | **BLOCKED** | Local Supabase PostgREST/CLI stack is not running and connecting to remote Supabase is prohibited by audit rules. `SsoService` HTTP client RPCs were exercised only via `createAdminClient()` unit mocks in Vitest; real PostgreSQL persistence & RPC behavior were independently verified directly against disposable PostgreSQL 18.4. |
| **Partial-Failure Key Rotation & Wrong-Key Test Coverage** | **NOT VERIFIED** | Code inspection confirms per-org error isolation and retry safety in `rotateAllCredentialKeys()` plus generic failure in `decryptSsoSecret()`, but unit tests currently lack dedicated assertions for multi-org partial-failure retry recovery and wrong same-version key decryption. |

---

## 2. Critical Audit Checks Matrix (1–16)

| # | Audit Requirement | Status | Evidence & Exact Files / SQL Findings |
| :---: | :--- | :---: | :--- |
| **1** | Clean disposable PostgreSQL migration | **PASS** | Disposable PostgreSQL 18.4 cluster DB `nexora_fresh_4d4fa39e` applied all 8 migrations (`20261021000001` through `20261215000001`) sequentially with `-v ON_ERROR_STOP=1` (`exit 0`). |
| **2** | Forward upgrade against previous schema | **PASS** | Seeded `nexora_upgrade_4d4fa39e` through `20261209000001` with non-null legacy `client_secret_encrypted = 'legacy_plaintext_or_blob'`; applying [20261215000001_durable_sso_persistence_and_credentials.sql](file:///c:/Users/JOSHUA/OneDrive/Desktop/NEXORA/NEXORA/supabase/migrations/20261215000001_durable_sso_persistence_and_credentials.sql) cleared legacy blob (`legacy_cleared = t`, `client_secret_configured = f`) and enforced `sso_configurations_no_legacy_secret_chk`. |
| **3** | Safe `SECURITY DEFINER`, `search_path`, grants & ownership | **PASS** | `pg_proc` on `upsert_sso_configuration_atomic`, `verify_sso_configuration_atomic`, and `rotate_sso_credential_key_atomic` confirmed `prosecdef = t`, `proconfig = {"search_path=\"\""}`, `owner = postgres`, and `grants = {postgres:EXECUTE,service_role:EXECUTE}` (zero `PUBLIC`/`anon`/`authenticated` grants). |
| **4** | RLS & `FORCE ROW LEVEL SECURITY` including `service_role` | **PASS** | `pg_class` confirmed `relrowsecurity = t` and `relforcerowsecurity = t` on both `sso_configurations` and `sso_client_credentials`. Verified `SET LOCAL ROLE service_role` succeeds under `"sso_*_service_only"` policies. |
| **5** | Ordinary authenticated users cannot read credentials | **PASS** | `SET LOCAL ROLE authenticated` (with valid org-owner JWT claim) and `SET LOCAL ROLE anon` both failed with SQLSTATE `42501` querying `sso_client_credentials`, `sso_configurations`, and executing all 3 RPCs. |
| **6** | Organization IDs validated against authenticated server context | **PASS** | [app/api/enterprise/sso/route.ts](file:///c:/Users/JOSHUA/OneDrive/Desktop/NEXORA/NEXORA/app/api/enterprise/sso/route.ts#L8-L46) resolves canonical `orgId` strictly via `resolveServerAuth(req, { requireAuth: true, requireAdmin: true })` ([server-auth.ts](file:///c:/Users/JOSHUA/OneDrive/Desktop/NEXORA/NEXORA/lib/auth/server-auth.ts#L79-L169)); `SsoService.getServerCredentials` enforces `caller === "server"` and `authenticatedOrgId === orgId`; UUID regex enforced in `assertValidOrgId`. *(See Section 5 for minor status-code & context-parameter notes.)* |
| **7** | Atomic config & credential updates under concurrent requests | **PASS** | Real PostgreSQL two-session concurrency test (`PID 14248` vs `PID 4756`) proved `upsert_sso_configuration_atomic` locks `public.organisations` `FOR UPDATE`, serializing concurrent writes without losing credentials. Concurrent stale rotation blocked with SQLSTATE `40001`. *(See Section 5 for two-RPC `verifyNow` note.)* |
| **8** | Secret preserved when omitted or empty | **PASS** | Tested in PostgreSQL 18.4 (`NULL` credential args preserve `sso_client_credentials` and keep `client_secret_configured = true`, even concurrently) and in [governance-sso.test.ts](file:///c:/Users/JOSHUA/OneDrive/Desktop/NEXORA/NEXORA/tests/unit/governance-sso.test.ts) (`undefined` and `"   "` preserve decrypted secret). |
| **9** | Validated 32-byte key, unique nonce, GCM tag & org AAD | **PASS** | [sso-crypto.ts](file:///c:/Users/JOSHUA/OneDrive/Desktop/NEXORA/NEXORA/lib/enterprise/sso-crypto.ts#L47-L215) enforces 64-hex or 44-base64 32-byte keys, fresh `crypto.randomBytes(12)`, 16-byte GCM auth tag, and `nexora:sso:v1:<orgId>:<credentialPurpose>:<keyVersion>` AAD; DB `CHECK` constraints enforce `octet_length(decode(nonce_b64, 'base64')) = 12` and `auth_tag_b64 = 16`. |
| **10** | Missing or invalid keys fail closed | **PASS** | Verified in [sso-crypto.ts](file:///c:/Users/JOSHUA/OneDrive/Desktop/NEXORA/NEXORA/lib/enterprise/sso-crypto.ts#L47-L130) and [governance-sso.test.ts](file:///c:/Users/JOSHUA/OneDrive/Desktop/NEXORA/NEXORA/tests/unit/governance-sso.test.ts): missing `SSO_ENCRYPTION_KEY`, placeholders, wrong lengths, and whitespace fail closed even when `SUPABASE_SECRET_KEY` is present. |
| **11** | Ciphertext tampering & wrong-key decryption fail safely | **PASS** | Code & tests verify modified GCM auth tags, cross-org `orgId` AAD swaps, invalid formats, and unknown key versions throw generic `"SSO credential decryption failed."` without leaking secrets. *(Note: wrong same-version 32-byte key decryption lacks an explicit unit test case; see Section 5.)* |
| **12** | Key rotation handles versions, partial failure & retry | **PASS** / **NOT VERIFIED** | **PASS** for versioning (`SSO_ENCRYPTION_KEY_VERSION` + `SSO_ENCRYPTION_PREVIOUS_KEYS`), round-trip verification (`reencryptSsoSecret`), dry-run/commit, and PostgreSQL `40001` mismatch protection. Multi-org partial-failure & retry loop in `rotateAllCredentialKeys()` ([sso.ts](file:///c:/Users/JOSHUA/OneDrive/Desktop/NEXORA/NEXORA/lib/enterprise/sso.ts#L472-L502)) is sound by inspection, **NOT VERIFIED** by unit test. |
| **13** | Zero secrets, ciphertext, keys, or metadata leak in API/logs/errors | **PASS** | `PUBLIC_CONFIG_COLUMNS` & `toPublicSsoConfigFromRow()` ([sso.ts](file:///c:/Users/JOSHUA/OneDrive/Desktop/NEXORA/NEXORA/lib/enterprise/sso.ts#L59-L120)) strip secret/crypto columns; `route.ts` rejects non-string `clientSecret` without reflection; unit suites verify `GET`/`POST`, `AuditLogger` CSV, and `console` spies are secret-free. |
| **14** | Restart persistence using actual PostgreSQL storage | **PASS** / **BLOCKED** | **PASS** for PostgreSQL storage + AES-256-GCM decryption: after `pg_ctl stop` and `pg_ctl start` on cluster `nexora_pg_audit_4d4fa39e`, persisted row was queried and decrypted cleanly (`RESTART_PERSISTED_DECRYPT_MATCH=true`). **BLOCKED** for live `SsoService` -> Supabase PostgREST wire execution (no local PostgREST instance; remote Supabase forbidden). |
| **15** | All existing SSO callers `await` async service methods | **PASS** | Codebase scan confirmed [app/api/enterprise/sso/route.ts](file:///c:/Users/JOSHUA/OneDrive/Desktop/NEXORA/NEXORA/app/api/enterprise/sso/route.ts) is the sole app/lib caller of `SsoService`; all 5 calls (`getConfig` x2, `validateInboundAssertion`, `saveConfig`, `verifyConfiguration`) use `await`. |
| **16** | Hardcoded demo org & insecure fallbacks removed | **PASS** | Confirmed static `configs`/`encryptedSecrets` Maps, `"ws-default"`, ephemeral key fallback, and `SUPABASE_SECRET_KEY` fallback are completely removed from `lib/enterprise/sso.ts` and `lib/enterprise/sso-crypto.ts`. |

---

## 3. SQL Migration & PostgreSQL 18.4 Privilege Findings

Inspected [20261215000001_durable_sso_persistence_and_credentials.sql](file:///c:/Users/JOSHUA/OneDrive/Desktop/NEXORA/NEXORA/supabase/migrations/20261215000001_durable_sso_persistence_and_credentials.sql) and verified in disposable PostgreSQL 18.4 (`port 54334`):
- **Schema Separation & FKs**: `public.sso_configurations` remains metadata-only (`CHECK (client_secret_encrypted IS NULL)`); `public.sso_client_credentials` enforces `org_id UUID PRIMARY KEY` referencing both `public.organisations(id) ON DELETE CASCADE` and `public.sso_configurations(org_id) ON DELETE CASCADE`.
- **Ciphertext Integrity Constraints**: Rejected invalid 11-byte nonce (`SQLSTATE 23514`), incomplete RPC credential fields (`SQLSTATE 22023`), and unconfigured OIDC verification (`SQLSTATE P0001`).
- **Two-Session SSO Concurrency Evidence**:
  - Session 1 (`PID 14248`, `22:02:13.160`) committed `v2` credential at `22:02:14.717`.
  - Session 2 (`PID 4756`, `22:02:13.610`) blocked on `organisations` row lock until Session 1 committed, encountered expected `CONCURRENT_STALE_ROTATION_BLOCKED:40001` on `rotate_sso_credential_key_atomic(..., 'v1', ...)`, and then committed metadata-only `upsert_sso_configuration_atomic` at `22:02:14.772` with `client_secret_configured: true`.
- **Organization RLS Suite (`20261121000001`) on Disposable DB `nexora_orgrls_4d4fa39e`**:
  - All 8 sequential RLS scenarios (`TEST 1`–`TEST 8`) passed.
  - Concurrent owner-removal race (`PID 18412` vs `PID 15892`) passed with `SESSION_1_COMMITTED_SUCCESSFULLY` and `SESSION_2_EXPECTED_SQLSTATE_23001_VERIFIED`.

---

## 4. Regression & Build Execution Results

All checks executed on the unmodified repository state after final audit inspection:

| Check | Command | Exit Code | Result |
| :--- | :--- | :---: | :--- |
| **PostgreSQL 18.4 Audit Harness** | Disposable cluster on `127.0.0.1:54334` (`fresh`, `upgrade`, `catalog`, `role_isolation`, `constraints`, `concurrency`, `restart_decrypt`, `org_rls`) | **0** | **PASSED** (`PG_AUDIT_EXIT=0`, `RESTART_PERSISTED_DECRYPT_MATCH=true`) |
| **TypeScript** | `.\node_modules\.bin\tsc.cmd --noEmit` | **0** | **PASSED** (0 errors) |
| **Targeted Security & RLS Suites** | `.\node_modules\.bin\vitest.cmd run tests/unit/governance-sso.test.ts tests/unit/organization-rls-hardening.test.ts tests/unit/security-readiness-0.4.12.test.ts` | **0** | **PASSED** — **3/3 files, 47/47 tests passed** (`organization-rls-hardening.test.ts`: 13, `governance-sso.test.ts`: 10, `security-readiness-0.4.12.test.ts`: 24) |
| **Full Vitest Suite** | `.\node_modules\.bin\vitest.cmd run` | **0** | **PASSED** — **60/60 files passed; 578 passed \| 9 skipped (587 total)** (9 skips are offline-sandbox external-network checks: 3 HF ZeroGPU in `creative-studio-production-readiness.test.ts`, 6 live Supabase in `supabase-api-platform.test.ts`) |
| **ESLint** | `.\node_modules\.bin\next.cmd lint` | **0** | **PASSED** — 0 errors; 5 pre-existing `@next/next/no-img-element` warnings |
| **Next.js Production Build** | `node scripts/clean-next.js; .\node_modules\.bin\next.cmd build` | **0** | **PASSED** — compiled cleanly; 62/62 routes/pages generated (`Middleware 86.4 kB`) |

---

## 5. Findings & Recommended Future Remediation (Do Not Fix Silently)

No Critical or High security vulnerabilities were found in the NEXORA `0.4.17` SSO implementation. The following Low / Test-Coverage items are recorded for follow-up:

1. **Test Coverage Gap — Partial-Failure Key Rotation & Wrong Same-Version Key (`NOT VERIFIED`)**:
   - *Files*: [tests/unit/governance-sso.test.ts](file:///c:/Users/JOSHUA/OneDrive/Desktop/NEXORA/NEXORA/tests/unit/governance-sso.test.ts), [lib/enterprise/sso.ts](file:///c:/Users/JOSHUA/OneDrive/Desktop/NEXORA/NEXORA/lib/enterprise/sso.ts#L452-L502)
   - *Recommended Remediation*: Add unit tests simulating a 2-org `rotateAllCredentialKeys()` batch where Org 1 fails (e.g., RPC `40001` or missing previous key), verifying Org 2 still rotates, `failedOrgs` records Org 1 safely, and retrying succeeds; plus a test verifying decryption under a mismatched 32-byte key at the same `keyVersion` throws `"SSO credential decryption failed."`.
2. **Non-Atomic `verifyNow` Across Two RPCs (`LOW`)**:
   - *Files*: [app/api/enterprise/sso/route.ts](file:///c:/Users/JOSHUA/OneDrive/Desktop/NEXORA/NEXORA/app/api/enterprise/sso/route.ts#L79-L92)
   - *Observation*: `POST` with `verifyNow: true` executes `saveConfig` and `verifyConfiguration` as separate transactions, leaving a brief window where concurrent config updates can interleave between save and verify.
   - *Recommended Remediation*: Optionally add `p_verify_now BOOLEAN DEFAULT false` to `upsert_sso_configuration_atomic` in a future migration so save + OIDC credential check + activation occur in one transaction.
3. **Invalid Non-UUID `orgId` Status Code on `GET` (`LOW`)**:
   - *Files*: [app/api/enterprise/sso/route.ts](file:///c:/Users/JOSHUA/OneDrive/Desktop/NEXORA/NEXORA/app/api/enterprise/sso/route.ts#L20-L24), [lib/enterprise/sso.ts](file:///c:/Users/JOSHUA/OneDrive/Desktop/NEXORA/NEXORA/lib/enterprise/sso.ts#L81-L86)
   - *Observation*: If `auth.orgId` is ever non-UUID, `SsoService.getConfig` throws inside `GET`'s catch block, returning HTTP `500` instead of `400`/`403`.
4. **Live Supabase PostgREST Wire Verification & In-Memory Audit Logger (`BLOCKED` / `RESIDUAL RISK`)**:
   - *Files*: [lib/audit/logger.ts](file:///c:/Users/JOSHUA/OneDrive/Desktop/NEXORA/NEXORA/lib/audit/logger.ts), [docs/SSO_KEY_MANAGEMENT.md](file:///c:/Users/JOSHUA/OneDrive/Desktop/NEXORA/NEXORA/docs/SSO_KEY_MANAGEMENT.md)
   - *Observation*: Real PostgreSQL 18.4 persistence is verified, but `createAdminClient()` over Supabase PostgREST still requires verification against an isolated staging Supabase project after `SSO_ENCRYPTION_KEY` is provisioned and migrations are applied. Additionally, `AuditLogger.log` in `/api/enterprise/sso` remains process-local memory rather than persisted to `public.workspace_audit_logs`.
