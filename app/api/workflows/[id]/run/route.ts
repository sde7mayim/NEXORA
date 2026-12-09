import { NextRequest, NextResponse } from "next/server";
import { WorkflowEngine } from "@/lib/workflows/workflow-engine";
import { resolveServerAuth } from "@/lib/auth/server-auth";

export async function POST(
  req: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const auth = await resolveServerAuth(req, { requireAuth: true });
    if (!auth.isAuthenticated || auth.errorResponse) {
      return auth.errorResponse || NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const workflowId = params.id;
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
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}
