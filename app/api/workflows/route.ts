import { NextRequest, NextResponse } from "next/server";
import { WorkflowEngine } from "@/lib/workflows/workflow-engine";
import { resolveServerAuth } from "@/lib/auth/server-auth";
import { EntitlementEngine } from "@/lib/entitlements/engine";
import { PlanTier } from "@/lib/entitlements/types";
import { ensureFreshAdminConfig, isAdminConfigStorageError } from "@/lib/admin/model-admin";

export async function GET(req: NextRequest) {
  try {
    const auth = await resolveServerAuth(req, { requireAuth: true });
    if (!auth.isAuthenticated || auth.errorResponse) {
      return auth.errorResponse || NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const userId = auth.userId;
    const orgId = auth.orgId;

    const workflows = WorkflowEngine.getWorkflows(userId, orgId);
    return NextResponse.json({ workflows });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const auth = await resolveServerAuth(req, { requireAuth: true });
    if (!auth.isAuthenticated || auth.errorResponse) {
      return auth.errorResponse || NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    await ensureFreshAdminConfig();

    const body = await req.json();
    const { name, description, steps, toolAllowlist } = body;

    if (!name || !steps) {
      return NextResponse.json({ error: "Missing required fields: name and steps." }, { status: 400 });
    }

    const planConfig = EntitlementEngine.getPlanConfig(auth.planTier as PlanTier);
    if (!planConfig.agentEnabled) {
      return NextResponse.json(
        { error: `Agent workflows are disabled for your '${planConfig.displayName}' subscription.` },
        { status: 403 }
      );
    }
    if (Array.isArray(steps) && steps.length > planConfig.maxWorkflowSteps) {
      return NextResponse.json(
        {
          error: `Workflow step count (${steps.length}) exceeds your '${planConfig.displayName}' limit of ${planConfig.maxWorkflowSteps} steps.`,
        },
        { status: 403 }
      );
    }

    const workflow = WorkflowEngine.saveWorkflow({
      name,
      description: description || "",
      steps,
      toolAllowlist,
      userId: auth.userId,
      orgId: auth.orgId,
    });

    return NextResponse.json({ workflow }, { status: 201 });
  } catch (err) {
    if (isAdminConfigStorageError(err)) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: 503 });
    }
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}
