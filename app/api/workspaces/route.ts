import { NextRequest, NextResponse } from "next/server";
import { WorkspaceService } from "@/lib/workspaces/workspace-service";
import { resolveServerAuth } from "@/lib/auth/server-auth";

export async function GET(req: NextRequest) {
  try {
    const auth = await resolveServerAuth(req, { requireAuth: true });
    if (!auth.isAuthenticated || auth.errorResponse) {
      return auth.errorResponse || NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const workspaces = WorkspaceService.getUserWorkspaces(auth.userId);
    return NextResponse.json({ workspaces });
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

    const body = await req.json();
    const { name, slug, userName } = body;

    if (!name || !slug) {
      return NextResponse.json({ error: "Missing required fields: name and slug." }, { status: 400 });
    }

    const result = WorkspaceService.createWorkspace({
      name,
      slug,
      creatorUserId: auth.userId,
      creatorEmail: auth.email || "user@nexora.internal",
      creatorName: userName || auth.email?.split("@")[0] || "Nexora User",
    });

    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}
