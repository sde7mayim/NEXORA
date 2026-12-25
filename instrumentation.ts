/**
 * Hydrate shared server-side model and subscription configuration before
 * Next.js starts serving requests. When Supabase credentials exist, errors
 * are recorded so runtime endpoints fail closed with 503 instead of using
 * stale local state; when credentials are absent, local JSON fallback loads.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    try {
      const { loadPersistedAdminConfig } = await import("@/lib/admin/model-admin");
      await loadPersistedAdminConfig({ force: true });
    } catch (error) {
      console.error(
        "[Instrumentation] Shared admin configuration warm-up failed:",
        error instanceof Error ? error.message : "Unknown storage error"
      );
    }
  }
}
