import { NextRequest, NextResponse } from "next/server";
import { BillingService } from "@/lib/billing/razorpay";

export async function POST(req: NextRequest) {
  try {
    const rawBody = await req.text();
    const signature = req.headers.get("x-razorpay-signature") || "";

    // 1. Cryptographic HMAC Signature Verification
    const isValid = BillingService.verifyWebhookSignature(rawBody, signature);
    if (!isValid) {
      return NextResponse.json({ error: "Invalid webhook signature" }, { status: 400 });
    }

    let event: Record<string, any>;
    try {
      event = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: "Invalid JSON webhook payload" }, { status: 400 });
    }

    if (!event || typeof event !== "object" || Array.isArray(event) || typeof event.event !== "string" || !event.event.trim()) {
      return NextResponse.json({ error: "Invalid webhook event payload structure" }, { status: 400 });
    }

    const headerEventId = req.headers.get("x-razorpay-event-id");
    const eventId =
      headerEventId ||
      event.id ||
      event.payload?.payment?.entity?.id ||
      event.payload?.subscription?.entity?.id;

    if (!eventId || typeof eventId !== "string" || !eventId.trim()) {
      return NextResponse.json(
        { error: "Missing deterministic webhook event ID" },
        { status: 400 }
      );
    }

    // 2. Durable Cross-Instance Idempotency Claim (lease-backed in Supabase webhook_events)
    const cleanEventId = eventId.trim();
    const claim = await BillingService.recordWebhookEventDurable({
      eventId: cleanEventId,
      eventType: event.event.trim(),
      payload: event,
    });

    if (claim.status === "already_completed") {
      return NextResponse.json({ message: "Event already processed" }, { status: 200 });
    }

    if (claim.status === "in_flight") {
      return NextResponse.json(
        { error: "Event currently processing on another worker", code: "WEBHOOK_IN_FLIGHT" },
        { status: 409 }
      );
    }

    // 3. Process Event transactionally (on failure mark 'failed' so provider retries reclaim safely)
    const eventType = event.event.trim();
    try {
      const normalizedEvent = { ...event, id: cleanEventId };
      const outcome = await BillingService.processWebhookEvent(normalizedEvent);
      await BillingService.finalizeWebhookEvent(cleanEventId, true);
      console.log(`[Billing Webhook] Verified event: ${eventType} (${cleanEventId}) -> ${outcome.action}`);
      return NextResponse.json({ status: "success", received: true, action: outcome.action }, { status: 200 });
    } catch (procErr) {
      await BillingService.finalizeWebhookEvent(
        cleanEventId,
        false,
        (procErr as Error)?.message || "Processing error"
      );
      throw procErr;
    }
  } catch (err) {
    console.error("[Billing Webhook] Error:", err);
    return NextResponse.json(
      { error: (err as Error).message || "Webhook processing error" },
      { status: 500 }
    );
  }
}
