import { NextRequest, NextResponse } from "next/server";
import { EmailNotificationService } from "@/lib/email/notification-service";
import { resolveServerAuth } from "@/lib/auth/server-auth";
import { getSupabaseConfig, createAdminClient } from "@/lib/supabase/admin";

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { action, email, name, updatedFields, resetUrl, phone, otpCode, selectedPlan } = body;

    if (!action) {
      return NextResponse.json({ error: "Missing required action parameter" }, { status: 400 });
    }

    let dispatched;

    switch (action) {
      case "account_registered": {
        if (!email) return NextResponse.json({ error: "Missing email" }, { status: 400 });
        dispatched = await EmailNotificationService.sendAccountRegisteredEmail({
          email,
          name,
          selectedPlan,
        });

        // Trigger real email delivery via Supabase Auth OTP/MagicLink if admin key is present
        try {
          const supaCfg = getSupabaseConfig();
          if (supaCfg.hasUrl && !supaCfg.isPlaceholderUrl && supaCfg.hasServiceKey && supaCfg.keyFormatValid) {
            const supabaseAdmin = createAdminClient();
            await supabaseAdmin.auth.signInWithOtp({
              email: email.toLowerCase().trim(),
              options: {
                emailRedirectTo: `${process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000"}/app`,
              },
            });
          }
        } catch (supaErr) {
          console.warn("[Auth Mailer] Supabase email dispatch note:", supaErr);
        }

        break;
      }
      case "account_updated": {
        const auth = await resolveServerAuth(req, { requireAuth: true });
        if (!auth.isAuthenticated || auth.errorResponse) {
          return auth.errorResponse || NextResponse.json({ error: "Unauthorized" }, { status: 401 });
        }
        const targetEmail = auth.email || email;
        if (!targetEmail) return NextResponse.json({ error: "Missing email" }, { status: 400 });
        if (auth.email && email && auth.email.toLowerCase().trim() !== String(email).toLowerCase().trim()) {
          return NextResponse.json({ error: "Forbidden. Cannot send security alert for another user." }, { status: 403 });
        }
        const clientIp = req.headers.get("x-forwarded-for") || "127.0.0.1";
        dispatched = await EmailNotificationService.sendAccountUpdatedEmail({
          email: targetEmail,
          name,
          updatedFields: Array.isArray(updatedFields) ? updatedFields : ["Profile & Security Preferences"],
          clientIp,
        });
        break;
      }
      case "password_reset": {
        if (!email) return NextResponse.json({ error: "Missing email" }, { status: 400 });
        dispatched = await EmailNotificationService.sendPasswordResetEmail({
          email,
          resetUrl,
        });
        break;
      }
      case "phone_otp": {
        if (!phone || !otpCode) {
          return NextResponse.json({ error: "Missing phone or otpCode" }, { status: 400 });
        }
        dispatched = await EmailNotificationService.sendPhoneOtpNotification({
          phone,
          email,
          otpCode,
        });
        break;
      }
      default:
        return NextResponse.json({ error: `Unknown action: ${action}` }, { status: 400 });
    }

    return NextResponse.json({
      success: true,
      message: `Notification email dispatched to ${dispatched.recipientEmail}`,
      emailId: dispatched.id,
      type: dispatched.type,
      status: dispatched.status,
      recipientEmail: dispatched.recipientEmail,
    });
  } catch (err) {
    return NextResponse.json(
      { error: (err as Error).message || "Internal server error" },
      { status: 500 }
    );
  }
}

export async function GET(req: NextRequest) {
  try {
    const auth = await resolveServerAuth(req, { requireAuth: true, requireAdmin: true });
    if (!auth.isAuthenticated || auth.errorResponse) {
      return auth.errorResponse || NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { searchParams } = new URL(req.url);
    const email = searchParams.get("email");

    const emails = EmailNotificationService.getDispatchedEmails(email || undefined);
    return NextResponse.json({ success: true, count: emails.length, emails });
  } catch (err) {
    return NextResponse.json(
      { error: (err as Error).message || "Internal server error" },
      { status: 500 }
    );
  }
}
