import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { resolveServerAuth } from "@/lib/auth/server-auth";

interface StoredConversation {
  id: string;
  userId: string;
  title: string;
  modelSelected: string;
  isPinned: boolean;
  createdAt: string;
  updatedAt: string;
  messages: Array<{
    id: string;
    role: string;
    content: string;
    modelUsed?: string;
  }>;
}

// In-memory conversation registry (partitioned by userId)
const memoryConversations = new Map<string, StoredConversation>();

export async function GET(req: NextRequest) {
  const auth = await resolveServerAuth(req, { requireAuth: true });
  if (!auth.isAuthenticated || auth.errorResponse) {
    return auth.errorResponse || NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  const id = searchParams.get("id");

  if (id) {
    const conv = memoryConversations.get(id);
    if (!conv || conv.userId !== auth.userId) {
      return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
    }
    return NextResponse.json({ conversation: conv });
  }

  const list = Array.from(memoryConversations.values())
    .filter((c) => c.userId === auth.userId)
    .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());

  return NextResponse.json({ conversations: list });
}

export async function POST(req: NextRequest) {
  try {
    const auth = await resolveServerAuth(req, { requireAuth: true });
    if (!auth.isAuthenticated || auth.errorResponse) {
      return auth.errorResponse || NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const json = await req.json();
    const id = typeof json.id === "string" && json.id.trim() ? json.id.trim() : `conv_${Date.now()}`;
    const existing = memoryConversations.get(id);
    if (existing && existing.userId !== auth.userId) {
      return NextResponse.json({ error: "Forbidden. Cannot overwrite another user's conversation." }, { status: 403 });
    }

    const newConv: StoredConversation = {
      id,
      userId: auth.userId,
      title: typeof json.title === "string" && json.title ? json.title : "New Conversation",
      modelSelected: typeof json.modelSelected === "string" && json.modelSelected ? json.modelSelected : "nexora-core",
      isPinned: !!json.isPinned,
      createdAt: existing?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      messages: Array.isArray(json.messages) ? json.messages : [],
    };

    memoryConversations.set(id, newConv);
    return NextResponse.json({ conversation: newConv }, { status: 201 });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  const auth = await resolveServerAuth(req, { requireAuth: true });
  if (!auth.isAuthenticated || auth.errorResponse) {
    return auth.errorResponse || NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  const id = searchParams.get("id");

  if (!id) {
    return NextResponse.json({ error: "Conversation ID required" }, { status: 400 });
  }

  const existing = memoryConversations.get(id);
  if (!existing) {
    return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
  }

  if (existing.userId !== auth.userId) {
    return NextResponse.json({ error: "Forbidden. Cannot delete another user's conversation." }, { status: 403 });
  }

  memoryConversations.delete(id);
  return NextResponse.json({ success: true, deletedId: id });
}
