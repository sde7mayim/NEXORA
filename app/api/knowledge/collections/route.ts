import { NextRequest, NextResponse } from "next/server";
import { KnowledgeService } from "@/lib/knowledge/knowledge-service";
import { resolveServerAuth } from "@/lib/auth/server-auth";

export async function GET(req: NextRequest) {
  try {
    const auth = await resolveServerAuth(req, { requireAuth: true });
    if (!auth.isAuthenticated || auth.errorResponse) {
      return auth.errorResponse || NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const collections = KnowledgeService.getCollections(auth.userId, auth.orgId);
    return NextResponse.json({ collections });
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
    const { name, description = "", isWorkspaceShared = false } = body;

    if (!name) {
      return NextResponse.json({ error: "Collection name is required." }, { status: 400 });
    }

    const collection = KnowledgeService.createCollection({
      name,
      description,
      isWorkspaceShared,
      userId: auth.userId,
      orgId: auth.orgId,
    });

    return NextResponse.json({ collection }, { status: 201 });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}
