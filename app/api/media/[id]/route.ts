import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import { MediaStorageService } from "@/lib/ai/creative/media-storage";
import { resolveServerAuth } from "@/lib/auth/server-auth";

export async function GET(
  req: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const rawId = params.id;
    if (!rawId) {
      return NextResponse.json({ error: "Media identifier is required." }, { status: 400 });
    }

    // 1. Resolve requester identity via unified server auth (session or Bearer API key)
    const auth = await resolveServerAuth(req, { requireAuth: false });
    const requesterUserId = auth.isAuthenticated ? auth.userId : null;

    // 2. Fetch media from persistent storage with cross-user ownership verification
    const mediaResult = MediaStorageService.getMedia(rawId, requesterUserId, { isAdmin: false });

    if (mediaResult.status === "forbidden") {
      if (!requesterUserId) {
        return NextResponse.json(
          { error: "Unauthorized. Authentication is required to access private media artifacts." },
          { status: 401 }
        );
      }
      return NextResponse.json(
        { error: "Forbidden. You do not own this media artifact." },
        { status: 403 }
      );
    }

    if (mediaResult.status === "not_found" || !mediaResult.filePath) {
      return NextResponse.json(
        { error: "Media artifact not found." },
        { status: 404 }
      );
    }

    const { filePath, mimeType = "application/octet-stream", size = 0 } = mediaResult;
    const stat = fs.statSync(filePath);
    const totalSize = stat.size;

    // 3. Handle HTTP 206 Range requests for audio/video scrub and buffer
    const rangeHeader = req.headers.get("range");

    if (rangeHeader) {
      const parts = rangeHeader.replace(/bytes=/, "").split("-");
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? parseInt(parts[1], 10) : totalSize - 1;

      if (start >= totalSize || end >= totalSize) {
        return new NextResponse(null, {
          status: 416,
          headers: {
            "Content-Range": `bytes */${totalSize}`,
          },
        });
      }

      const chunkSize = end - start + 1;
      const fileStream = fs.createReadStream(filePath, { start, end });
      const webStream = new ReadableStream({
        start(controller) {
          fileStream.on("data", (chunk) => controller.enqueue(chunk));
          fileStream.on("end", () => controller.close());
          fileStream.on("error", (err) => controller.error(err));
        },
        cancel() {
          fileStream.destroy();
        },
      });

      return new NextResponse(webStream as any, {
        status: 206,
        headers: {
          "Content-Range": `bytes ${start}-${end}/${totalSize}`,
          "Accept-Ranges": "bytes",
          "Content-Length": chunkSize.toString(),
          "Content-Type": mimeType,
          "Cache-Control": "private, max-age=86400",
        },
      });
    }

    // 4. Full file response
    const fileStream = fs.createReadStream(filePath);
    const webStream = new ReadableStream({
      start(controller) {
        fileStream.on("data", (chunk) => controller.enqueue(chunk));
        fileStream.on("end", () => controller.close());
        fileStream.on("error", (err) => controller.error(err));
      },
      cancel() {
        fileStream.destroy();
      },
    });

    return new NextResponse(webStream as any, {
      status: 200,
      headers: {
        "Content-Type": mimeType,
        "Content-Length": totalSize.toString(),
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, max-age=86400",
      },
    });
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message || "Failed to retrieve media." },
      { status: 500 }
    );
  }
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const rawId = params.id;
    if (!rawId) {
      return NextResponse.json({ error: "Media identifier is required." }, { status: 400 });
    }

    const auth = await resolveServerAuth(req, { requireAuth: true });
    if (!auth.isAuthenticated || auth.errorResponse) {
      return auth.errorResponse || NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const deleted = MediaStorageService.deleteMedia(rawId, auth.userId, { isAdmin: false });
    if (!deleted) {
      return NextResponse.json(
        { error: "Media artifact not found or you are not authorized to delete it." },
        { status: 404 }
      );
    }

    return NextResponse.json({ success: true, deletedId: rawId });
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message || "Failed to delete media artifact." },
      { status: 500 }
    );
  }
}
