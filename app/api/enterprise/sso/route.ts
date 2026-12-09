import { NextRequest, NextResponse } from "next/server";
import { SsoService } from "@/lib/enterprise/sso";
import { AuditLogger } from "@/lib/audit/logger";
import { resolveServerAuth } from "@/lib/auth/server-auth";

export async function GET(req: NextRequest) {
  try {
    const auth = await resolveServerAuth(req, { requireAuth: true, requireAdmin: true });
    if (!auth.isAuthenticated || auth.errorResponse) {
      return auth.errorResponse || NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const orgId = auth.orgId;
    if (!orgId || !orgId.trim()) {
      return NextResponse.json(
        { error: "Forbidden. Verified organization membership required.", code: "ORG_REQUIRED" },
        { status: 403 }
      );
    }
    const config = SsoService.getConfig(orgId);
    const sanitizedConfig = config
      ? {
        ...config,
        clientSecret: config.clientSecret ? "***REDACTED***" : undefined,
      }
      : null;
    return NextResponse.json({ config: sanitizedConfig });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const auth = await resolveServerAuth(req, { requireAuth: true, requireAdmin: true });
    if (!auth.isAuthenticated || auth.errorResponse) {
      return auth.errorResponse || NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const orgId = auth.orgId;
    if (!orgId || !orgId.trim()) {
      return NextResponse.json(
        { error: "Forbidden. Verified organization membership required.", code: "ORG_REQUIRED" },
        { status: 403 }
      );
    }
    const body = await req.json();

    if (body.action === "test_assertion") {
      const result = SsoService.validateInboundAssertion(orgId, {
        issuer: body.issuer,
        audience: body.audience,
        email: body.email,
        name: body.name,
        notBefore: body.notBefore,
        notOnOrAfter: body.notOnOrAfter,
      });
      return NextResponse.json({ result });
    }

    const {
      protocol = "saml",
      idpIssuer,
      ssoLoginUrl,
      certificatePem,
      clientId,
      clientSecret,
      verifyNow = false,
    } = body;

    if (!idpIssuer || !ssoLoginUrl) {
      return NextResponse.json(
        { error: "idpIssuer and ssoLoginUrl are required endpoints." },
        { status: 400 }
      );
    }

    const savedConfig = SsoService.saveConfig({
      orgId,
      protocol,
      idpIssuer,
      ssoLoginUrl,
      certificatePem,
      clientId,
      clientSecret,
    });

    if (verifyNow) {
      SsoService.verifyConfiguration(orgId);
      AuditLogger.log({
        orgId,
        actorId: auth.userId,
        actorEmail: auth.email || "admin@nexora.internal",
        action: "sso.verified",
        targetType: "sso_configuration",
        targetId: orgId,
        details: { protocol, idpIssuer },
      });
    }

    const finalConfig = SsoService.getConfig(orgId);
    const sanitizedConfig = finalConfig
      ? {
        ...finalConfig,
        clientSecret: finalConfig.clientSecret ? "***REDACTED***" : undefined,
      }
      : null;
    return NextResponse.json({ config: sanitizedConfig });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}
