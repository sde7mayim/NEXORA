import crypto from "crypto";
import Razorpay from "razorpay";
import { PLAN_CONFIGS, PlanTier } from "../entitlements/types";
import { createAdminClient, getSupabaseConfig } from "@/lib/supabase/admin";

export interface CreateOrderParams {
  planTier: PlanTier;
  userId: string;
  userEmail: string;
}

export class BillingService {
  private static instance: Razorpay | null = null;
  private static processedWebhookEvents = new Set<string>();
  private static inFlightWebhookEvents = new Set<string>();

  private static getClient(): Razorpay {
    if (!this.instance) {
      const keyId =
        process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID || process.env.RAZORPAY_KEY_ID || "";
      const keySecret = process.env.RAZORPAY_KEY_SECRET || "";

      if (
        !keyId ||
        !keySecret ||
        keyId.startsWith("rzp_test_placeholder") ||
        keyId.includes("...your-") ||
        keySecret.includes("...your-") ||
        keySecret === "dummy_secret_for_test"
      ) {
        throw new Error(
          "Razorpay billing credentials are not configured. Set NEXT_PUBLIC_RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET to enable payments."
        );
      }

      this.instance = new Razorpay({
        key_id: keyId,
        key_secret: keySecret,
      });
    }
    return this.instance;
  }

  /**
   * Generates a checkout order for subscription upgrade.
   */
  static async createOrder(params: CreateOrderParams) {
    const client = this.getClient();
    const plan = PLAN_CONFIGS[params.planTier];

    if (plan.priceINR === 0) {
      throw new Error("Cannot create order for free tier.");
    }

    const options = {
      amount: plan.priceINR * 100, // Amount in paise
      currency: "INR",
      receipt: `rcpt_${params.userId.substring(0, 8)}_${Date.now()}`,
      notes: {
        userId: params.userId,
        planTier: params.planTier,
        userEmail: params.userEmail,
      },
    };

    const order = await client.orders.create(options);
    return order;
  }

  /**
   * Cryptographically verifies incoming Razorpay webhook signature using raw body HMAC-SHA256.
   */
  static verifyWebhookSignature(
    rawBody: string,
    signature: string,
    webhookSecret?: string
  ): boolean {
    const secret = webhookSecret || process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!secret || secret.startsWith("...")) {
      throw new Error(
        "RAZORPAY_WEBHOOK_SECRET is not configured in server environment."
      );
    }

    if (!signature) {
      return false;
    }

    try {
      const expectedSignature = crypto
        .createHmac("sha256", secret)
        .update(rawBody)
        .digest("hex");

      return crypto.timingSafeEqual(
        Buffer.from(expectedSignature, "utf8"),
        Buffer.from(signature, "utf8")
      );
    } catch {
      return false;
    }
  }

  /**
   * Idempotent event processor: prevents duplicate actions for redelivered webhooks.
   */
  static markEventProcessed(eventId: string): boolean {
    if (this.processedWebhookEvents.has(eventId)) {
      return false; // Already processed
    }
    this.processedWebhookEvents.add(eventId);
    return true; // First time processing
  }

  /**
   * Durable cross-instance webhook event claim with lease recovery:
   * - Uses PostgreSQL `claim_webhook_event` RPC when Supabase is configured
   * - Distinguishes claimed/reclaimed (proceed), in_flight (409 concurrent), and already_completed (200 replay)
   */
  static async recordWebhookEventDurable(params: {
    eventId: string;
    eventType: string;
    payload: Record<string, any>;
    leaseSeconds?: number;
  }): Promise<{
    status: "claimed" | "reclaimed" | "in_flight" | "already_completed";
    isNew: boolean;
    persisted: boolean;
  }> {
    const cleanEventId = params.eventId?.trim();
    if (!cleanEventId) {
      throw new Error("Webhook event ID is required for idempotency.");
    }

    // Synchronous single-process fast check before async RPC
    if (this.inFlightWebhookEvents.has(cleanEventId)) {
      return { status: "in_flight", isNew: false, persisted: false };
    }
    if (this.processedWebhookEvents.has(cleanEventId)) {
      return { status: "already_completed", isNew: false, persisted: false };
    }

    const cfg = getSupabaseConfig();
    const canPersist =
      cfg.hasUrl &&
      !cfg.isPlaceholderUrl &&
      cfg.hasServiceKey &&
      cfg.keyFormatValid &&
      !cfg.isPlaceholderKey;

    if (canPersist) {
      this.inFlightWebhookEvents.add(cleanEventId);
      try {
        const supabase = createAdminClient();
        const { data, error } = await supabase.rpc("claim_webhook_event", {
          p_provider: "razorpay",
          p_event_id: cleanEventId,
          p_event_type: params.eventType || "unknown",
          p_payload: params.payload || {},
          p_lease_seconds: params.leaseSeconds ?? 60,
        });

        if (error) {
          this.inFlightWebhookEvents.delete(cleanEventId);
          throw new Error(`Failed to claim webhook event '${cleanEventId}': ${error.message}`);
        }

        const claimStatus = String(data || "claimed") as
          | "claimed"
          | "reclaimed"
          | "in_flight"
          | "already_completed";

        if (claimStatus === "already_completed") {
          this.inFlightWebhookEvents.delete(cleanEventId);
          this.processedWebhookEvents.add(cleanEventId);
          return { status: "already_completed", isNew: false, persisted: true };
        }
        if (claimStatus === "in_flight") {
          this.inFlightWebhookEvents.delete(cleanEventId);
          return { status: "in_flight", isNew: false, persisted: true };
        }

        return { status: claimStatus, isNew: true, persisted: true };
      } catch (err) {
        this.inFlightWebhookEvents.delete(cleanEventId);
        throw err;
      }
    }

    if (process.env.NODE_ENV === "production") {
      throw new Error("Persistent webhook event storage is required in production.");
    }

    this.inFlightWebhookEvents.add(cleanEventId);
    return { status: "claimed", isNew: true, persisted: false };
  }

  /**
   * Completes or marks failed an in-flight webhook event so retries can reclaim cleanly.
   */
  static async finalizeWebhookEvent(
    eventId: string,
    succeeded: boolean,
    errorMessage?: string
  ): Promise<void> {
    const cleanEventId = eventId?.trim();
    if (!cleanEventId) return;
    this.inFlightWebhookEvents.delete(cleanEventId);

    if (succeeded) {
      this.processedWebhookEvents.add(cleanEventId);
      return;
    }

    this.processedWebhookEvents.delete(cleanEventId);
    const cfg = getSupabaseConfig();
    const canPersist =
      cfg.hasUrl &&
      !cfg.isPlaceholderUrl &&
      cfg.hasServiceKey &&
      cfg.keyFormatValid &&
      !cfg.isPlaceholderKey;
    if (canPersist) {
      try {
        const supabase = createAdminClient();
        await supabase.rpc("fail_webhook_event", {
          p_event_id: cleanEventId,
          p_error: errorMessage || "Webhook processing failed",
        });
      } catch {
        // Best-effort failure marker; lease expiration also guarantees safe retry
      }
    }
  }

  /**
   * Applies validated subscription/payment state transitions inside one ACID database transaction.
   */
  static async processWebhookEvent(event: Record<string, any>): Promise<{ updated: boolean; action: string }> {
    const eventType = String(event?.event || "");
    const eventId = String(event?.id || event?.payload?.payment?.entity?.id || event?.payload?.subscription?.entity?.id || "").trim();
    const paymentEntity = event?.payload?.payment?.entity;
    const subEntity = event?.payload?.subscription?.entity;
    const notes = subEntity?.notes || paymentEntity?.notes || {};
    const userId = typeof notes?.userId === "string" ? notes.userId.trim() : "";
    const rawTier = typeof notes?.planTier === "string" ? notes.planTier.toLowerCase().trim() : "";
    const validPlanTier = rawTier === "pro" || rawTier === "enterprise" || rawTier === "family" ? rawTier : null;

    // Require canonical Supabase UUID when persisting subscription state
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId);

    const cfg = getSupabaseConfig();
    const canPersist =
      cfg.hasUrl &&
      !cfg.isPlaceholderUrl &&
      cfg.hasServiceKey &&
      cfg.keyFormatValid &&
      !cfg.isPlaceholderKey;

    if (!canPersist) {
      return { updated: false, action: eventType || "noop" };
    }

    let targetStatus: "active" | "canceled" | "past_due" | null = null;
    let actionLabel = eventType || "ignored";

    if (
      (eventType === "payment.captured" ||
        eventType === "subscription.charged" ||
        eventType === "subscription.activated") &&
      validPlanTier
    ) {
      if (eventType === "payment.captured" && paymentEntity?.status && paymentEntity.status !== "captured") {
        actionLabel = `ignored_status:${paymentEntity.status}`;
      } else if (
        (eventType === "subscription.activated" || eventType === "subscription.charged") &&
        subEntity?.status &&
        !["active", "authenticated"].includes(subEntity.status)
      ) {
        actionLabel = `ignored_status:${subEntity.status}`;
      } else if (isUuid) {
        targetStatus = "active";
        actionLabel = `activated:${validPlanTier}`;
      }
    } else if (eventType === "subscription.cancelled" || eventType === "subscription.halted") {
      if (isUuid) {
        targetStatus = "canceled";
        actionLabel = "canceled";
      }
    } else if (eventType === "payment.failed" || eventType === "refund.created") {
      if (isUuid) {
        targetStatus = eventType === "refund.created" ? "canceled" : "past_due";
        actionLabel = eventType;
      }
    }

    const supabase = createAdminClient();
    const { data, error } = await supabase.rpc("process_razorpay_webhook_tx", {
      p_event_id: eventId,
      p_event_type: eventType,
      p_user_id: isUuid && targetStatus ? userId : null,
      p_plan_id: targetStatus === "active" ? validPlanTier : null,
      p_sub_status: targetStatus,
      p_external_sub_id: subEntity?.id || paymentEntity?.order_id || null,
    });

    if (error) {
      throw new Error(`Transactional webhook processing failed: ${error.message}`);
    }

    if (data === "already_completed") {
      return { updated: false, action: "already_completed" };
    }

    return { updated: Boolean(targetStatus), action: actionLabel };
  }
}
