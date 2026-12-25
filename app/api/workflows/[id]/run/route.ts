import { NextRequest, NextResponse } from "next/server";
import { WorkflowEngine } from "@/lib/workflows/workflow-engine";
import { resolveServerAuth } from "@/lib/auth/server-auth";
import { EntitlementEngine } from "@/lib/entitlements/engine";
import { PlanTier } from "@/lib/entitlements/types";
import { ensureFreshAdminConfig, isAdminConfigStorageError } from "@/lib/admin/model-admin";

export async function POST(
  req: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const auth = await resolveServerAuth(req, { requireAuth: true });
    if (!auth.isAuthenticated || auth.errorResponse) {
      return auth.errorResponse || NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    await ensureFreshAdminConfig();

    const planConfig = EntitlementEngine.getPlanConfig(auth.planTier as PlanTier);
    if (!planConfig.agentEnabled) {
      return NextResponse.json(
        { error: `Agent workflows are disabled for your '${planConfig.displayName}' subscription.` },
        { status: 403 }
      );
    }

    const workflowId = params.id;
    const wf = WorkflowEngine.getWorkflow(workflowId);
    if (wf && wf.steps.length > planConfig.maxWorkflowSteps) {
      return NextResponse.json(
        {
          error: `Workflow exceeds your '${planConfig.displayName}' step limit (${planConfig.maxWorkflowSteps} steps).`,
        },
        { status: 403 }
      );
    }

    const body = await req.json().catch(() => ({}));
    const { input = {} } = body;

    const runState = await WorkflowEngine.executeWorkflow({
      workflowId,
      initialInput: input,
      userId: auth.userId,
      orgId: auth.orgId,
      userPlan: (auth.planTier === "family" ? "pro" : auth.planTier) as "free" | "pro" | "enterprise",
    });

    return NextResponse.json({ run: runState });
  } catch (err) {
    if (isAdminConfigStorageError(err)) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: 503 });
    }
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}
