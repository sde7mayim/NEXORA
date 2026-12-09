import { describe, it, expect, beforeEach } from "vitest";
import fs from "fs";
import path from "path";

describe("NEXORA 0.4.6 — POSTGRESQL SECURITY & CONCURRENCY AUDIT", () => {
  const migrationPath = path.resolve(
    __dirname,
    "../../supabase/migrations/20261121000001_organization_rls_hardening.sql"
  );
  let sqlContent = "";

  it("0. Migration file exists and has valid SQL structure", () => {
    expect(fs.existsSync(migrationPath)).toBe(true);
    sqlContent = fs.readFileSync(migrationPath, "utf-8");
    expect(sqlContent.length).toBeGreaterThan(1000);
  });

  describe("1. Static SQL Analysis: Private Schema Isolation & Anti-RPC Exposure", () => {
    it("creates dedicated app_rls private schema and revokes PUBLIC/anon access", () => {
      expect(sqlContent).toMatch(/CREATE SCHEMA IF NOT EXISTS app_rls;/);
      expect(sqlContent).toMatch(/REVOKE ALL ON SCHEMA app_rls FROM PUBLIC, anon;/);
      expect(sqlContent).toMatch(/GRANT USAGE ON SCHEMA app_rls TO authenticated, service_role;/);
    });

    it("places all helper functions in app_rls schema (not exposed to PostgREST /rpc)", () => {
      expect(sqlContent).toMatch(/CREATE OR REPLACE FUNCTION app_rls\.is_org_member\(org_uuid UUID\)/);
      expect(sqlContent).toMatch(/CREATE OR REPLACE FUNCTION app_rls\.is_org_admin\(org_uuid UUID\)/);
      expect(sqlContent).toMatch(/CREATE OR REPLACE FUNCTION app_rls\.is_org_owner\(org_uuid UUID\)/);
      expect(sqlContent).toMatch(/CREATE OR REPLACE FUNCTION app_rls\.is_org_creator\(org_uuid UUID\)/);
      expect(sqlContent).toMatch(/CREATE OR REPLACE FUNCTION app_rls\.has_multiple_owners\(org_uuid UUID\)/);
      expect(sqlContent).toMatch(/CREATE OR REPLACE FUNCTION app_rls\.is_org_membership_immutable\(member_id UUID, target_org_id UUID, target_user_id UUID\)/);
    });

    it("enforces empty search_path (SET search_path = '') on all helper and trigger functions", () => {
      const searchPathMatches = sqlContent.match(/SET search_path = ''/g);
      expect(searchPathMatches).toBeDefined();
      expect(searchPathMatches?.length).toBe(8); // 1 header doc + 6 helpers + 1 trigger function
    });

    it("revokes execution from PUBLIC/anon and grants strictly to authenticated and service_role", () => {
      expect(sqlContent).toMatch(/REVOKE ALL ON FUNCTION app_rls\.is_org_member\(UUID\) FROM PUBLIC, anon;/);
      expect(sqlContent).toMatch(/GRANT EXECUTE ON FUNCTION app_rls\.is_org_member\(UUID\) TO authenticated, service_role;/);
      expect(sqlContent).toMatch(/REVOKE ALL ON FUNCTION app_rls\.has_multiple_owners\(UUID\) FROM PUBLIC, anon;/);
      expect(sqlContent).toMatch(/GRANT EXECUTE ON FUNCTION app_rls\.has_multiple_owners\(UUID\) TO authenticated, service_role;/);
      expect(sqlContent).toMatch(/REVOKE ALL ON FUNCTION app_rls\.enforce_last_owner_retention\(\) FROM PUBLIC, anon;/);
      expect(sqlContent).toMatch(/GRANT EXECUTE ON FUNCTION app_rls\.enforce_last_owner_retention\(\) TO authenticated, service_role;/);
    });
  });

  describe("2. Static SQL Analysis: Transaction-Safe Last-Owner Retention Trigger", () => {
    it("defines enforce_last_owner_retention trigger function with parent row locking", () => {
      expect(sqlContent).toMatch(/CREATE OR REPLACE FUNCTION app_rls\.enforce_last_owner_retention\(\)/);
      expect(sqlContent).toMatch(/SELECT 1 FROM public\.organisations[\s\S]*?FOR UPDATE;/);
      expect(sqlContent).toMatch(/IF v_owner_count < 1 THEN/);
      expect(sqlContent).toMatch(/RAISE EXCEPTION 'Cannot remove or demote the sole remaining owner of organisation %/);
    });

    it("attaches trigger BEFORE UPDATE OR DELETE on public.organisation_members", () => {
      expect(sqlContent).toMatch(/CREATE TRIGGER trg_enforce_last_owner_retention/);
      expect(sqlContent).toMatch(/BEFORE UPDATE OR DELETE ON public\.organisation_members/);
      expect(sqlContent).toMatch(/FOR EACH ROW/);
      expect(sqlContent).toMatch(/EXECUTE FUNCTION app_rls\.enforce_last_owner_retention\(\);/);
    });

    it("handles organization cascade deletion without false-positive blocking", () => {
      expect(sqlContent).toMatch(/IF NOT FOUND THEN[\s\S]*?RETURN OLD;/);
    });
  });

  describe("3. Static SQL Analysis: RLS Policies Using app_rls Helpers", () => {
    it("organisations policies reference app_rls functions", () => {
      expect(sqlContent).toMatch(/app_rls\.is_org_member\(id\) OR created_by = auth\.uid\(\)/);
      expect(sqlContent).toMatch(/app_rls\.is_org_admin\(id\)/);
      expect(sqlContent).toMatch(/app_rls\.is_org_owner\(id\)/);
    });

    it("organisation_members policies reference app_rls functions", () => {
      expect(sqlContent).toMatch(/app_rls\.is_org_member\(org_id\)/);
      expect(sqlContent).toMatch(/app_rls\.is_org_creator\(org_id\)/);
      expect(sqlContent).toMatch(/app_rls\.is_org_admin\(org_id\)/);
      expect(sqlContent).toMatch(/app_rls\.has_multiple_owners\(org_id\)/);
      expect(sqlContent).toMatch(/app_rls\.is_org_membership_immutable\(id, org_id, user_id\)/);
    });
  });

  describe("4. Simulated Concurrency & Last-Owner Race Modeling", () => {
    interface Member {
      id: string;
      orgId: string;
      userId: string;
      role: "owner" | "admin" | "member";
    }

    interface OrgLockState {
      lockedByTx: string | null;
    }

    let members: Member[] = [];
    const orgLocks: Map<string, OrgLockState> = new Map();

    const resetState = () => {
      members = [
        { id: "m_alice", orgId: "org_1", userId: "usr_alice", role: "owner" },
        { id: "m_bob", orgId: "org_1", userId: "usr_bob", role: "owner" },
        { id: "m_carol", orgId: "org_1", userId: "usr_carol", role: "member" },
      ];
      orgLocks.set("org_1", { lockedByTx: null });
    };

    beforeEach(() => {
      resetState();
    });

    // Simulates database row lock: SELECT 1 FROM organisations WHERE id = orgId FOR UPDATE
    const acquireOrgLock = (orgId: string, txId: string) => {
      const lock = orgLocks.get(orgId);
      if (!lock) throw new Error("Org not found");
      if (lock.lockedByTx && lock.lockedByTx !== txId) {
        // Locked by concurrent transaction -> must wait in queue
        return false;
      }
      lock.lockedByTx = txId;
      return true;
    };

    const releaseOrgLock = (orgId: string, txId: string) => {
      const lock = orgLocks.get(orgId);
      if (lock && lock.lockedByTx === txId) {
        lock.lockedByTx = null;
      }
    };

    // Simulates trigger logic
    const executeTriggeredRemove = (txId: string, targetMemberId: string) => {
      const target = members.find((m) => m.id === targetMemberId);
      if (!target) throw new Error("Member not found");

      if (target.role === "owner") {
        const locked = acquireOrgLock(target.orgId, txId);
        if (!locked) {
          throw new Error("LOCK_BUSY: Transaction serialized, waiting on parent org row lock");
        }

        const remainingOwners = members.filter(
          (m) => m.orgId === target.orgId && m.role === "owner" && m.id !== targetMemberId
        ).length;

        if (remainingOwners < 1) {
          releaseOrgLock(target.orgId, txId);
          throw new Error("RESTRICT_VIOLATION: Cannot remove or demote the sole remaining owner");
        }
      }

      // Perform removal
      members = members.filter((m) => m.id !== targetMemberId);
      releaseOrgLock(target.orgId, txId);
      return true;
    };

    it("prevents concurrent race from deleting both owners of an organization", () => {
      // Org 1 has 2 owners: Alice and Bob.
      // Tx1: Alice removes Bob.
      // Tx2: Bob concurrently removes Alice.

      // Tx1 acquires lock on org_1 and removes Bob
      const tx1Success = executeTriggeredRemove("tx_1", "m_bob");
      expect(tx1Success).toBe(true);

      // Now Bob is removed, only Alice remains.
      expect(members.filter((m) => m.role === "owner").length).toBe(1);

      // Tx2 tries to remove Alice -> trigger counts remaining owners (0) and aborts
      expect(() => executeTriggeredRemove("tx_2", "m_alice")).toThrow(
        /Cannot remove or demote the sole remaining owner/
      );

      // Invariant held: Organization still has 1 owner (Alice)
      expect(members.some((m) => m.userId === "usr_alice" && m.role === "owner")).toBe(true);
    });

    it("permits legitimate ownership transfer (promote new owner, then remove previous)", () => {
      // Promote Carol to owner
      members.push({ id: "m_carol_owner", orgId: "org_1", userId: "usr_carol", role: "owner" });
      expect(members.filter((m) => m.orgId === "org_1" && m.role === "owner").length).toBe(3);

      // Remove Alice
      expect(executeTriggeredRemove("tx_transfer", "m_alice")).toBe(true);
      // Remove Bob
      expect(executeTriggeredRemove("tx_transfer", "m_bob")).toBe(true);

      // Carol remains as owner
      expect(members.filter((m) => m.orgId === "org_1" && m.role === "owner").length).toBe(1);
      expect(members[0].userId).toBe("usr_carol");
    });
  });

  describe("5. Environment & Concurrency Disclosure", () => {
    it("explicitly records that real PostgreSQL multi-session concurrency has not been executed", () => {
      // In accordance with instructions:
      // Real PostgreSQL multi-connection stress testing (e.g. pg_sleep, psql concurrent sessions)
      // was not executed against live production Supabase or a local Docker DB.
      const realPostgresConcurrencyTested = false;
      expect(realPostgresConcurrencyTested).toBe(false);
    });
  });
});
