import { NextRequest, NextResponse } from "next/server";
import { WorkflowEngine } from "@/lib/workflows/workflow-engine";
import { resolveServerAuth } from "@/lib/auth/server-auth";

export async function POST(
  req: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    // 0. Enforce server-side authentication & organization admin privileges
    const auth = await resolveServerAuth(req, { requireAuth: true, requireAdmin: true });
    if (!auth.isAuthenticated || auth.errorResponse) {
      return auth.errorResponse || NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const runId = params.id;
    const body = await req.json();
    const { stepId } = body;

    if (!stepId) {
      return NextResponse.json({ error: "stepId is required." }, { status: 400 });
    }

    // Approver role is strictly derived from verified server session, not client body
    const approverRole = (auth.role === "owner" ? "owner" : "admin") as "owner" | "admin";
    const userPlan = (auth.planTier === "family" ? "pro" : auth.planTier) as "free" | "pro" | "enterprise";
    const updatedRun = await WorkflowEngine.approveStep(runId, stepId, approverRole, {
      userId: auth.userId,
      orgId: auth.orgId,
      userPlan,
    });
    return NextResponse.json({ run: updatedRun });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}
