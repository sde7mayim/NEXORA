import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { BillingService } from "@/lib/billing/razorpay";
import { PlanTier } from "@/lib/entitlements/types";
import { resolveServerAuth } from "@/lib/auth/server-auth";

const CheckoutSchema = z.object({
  planTier: z.enum(["pro", "enterprise"]),
  userId: z.string().optional(),
  userEmail: z.string().email().optional(),
});

export async function POST(req: NextRequest) {
  try {
    const auth = await resolveServerAuth(req, { requireAuth: true });
    if (!auth.isAuthenticated || auth.errorResponse) {
      return auth.errorResponse || NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const json = await req.json();
    const parsed = CheckoutSchema.safeParse(json);

    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid checkout request", details: parsed.error.format() },
        { status: 400 }
      );
    }

    const { planTier } = parsed.data;
    const userId = auth.userId;
    const userEmail = auth.email || parsed.data.userEmail || "user@nexora.internal";

    const order = await BillingService.createOrder({
      planTier: planTier as PlanTier,
      userId,
      userEmail,
    });

    const keyId = process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID || process.env.RAZORPAY_KEY_ID || "";
    return NextResponse.json({
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      keyId,
    });
  } catch (err) {
    return NextResponse.json(
      { error: (err as Error).message || "Checkout creation failed" },
      { status: 500 }
    );
  }
}
