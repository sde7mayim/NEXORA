/**
 * Hydrate shared server-side model and subscription configuration before
 * Next.js starts serving requests. In local development without Supabase
 * service credentials, the loader intentionally uses the local JSON fallback.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { loadPersistedAdminConfig } = await import("@/lib/admin/model-admin");
    await loadPersistedAdminConfig();
  }
}
