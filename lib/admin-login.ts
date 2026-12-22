import { NextResponse, type NextRequest } from "next/server";
import {
  ADMIN_COOKIE,
  ADMIN_DEVICE_COOKIE,
  cookieMaxAgeSeconds,
  deviceCookieMaxAgeSeconds,
  mintAdminDeviceToken,
  mintAdminToken,
  timingSafeEqual,
  verifyAdminDeviceToken,
} from "@/lib/auth";
import { clientIpHash, firstRefusal, type RateResult, type RateRule } from "@/lib/ratelimit";
import { readLimitedJson, RequestBodyTooLargeError } from "@/lib/request-body";

export interface AdminLoginDeps {
  rateLimit: (rule: RateRule) => Promise<RateResult>;
}

/** POST /api/auth/login: the single admin password, behind the rate limiter. */
export function createAdminLoginHandler(deps: AdminLoginDeps) {
  return async function POST(req: NextRequest) {
    const expected = process.env.ADMIN_PASSWORD;
    if (!expected) {
      return NextResponse.json(
        { error: "ADMIN_PASSWORD is not configured on the server." },
        { status: 500 },
      );
    }

    const refused = await firstRefusal(await loginRules(req), deps.rateLimit);
    if (refused && !refused.available) {
      return NextResponse.json({ error: "login temporarily unavailable" }, { status: 503 });
    }
    if (refused) {
      return NextResponse.json(
        { error: "too many attempts" },
        { status: 429, headers: { "Retry-After": String(refused.retryAfterSeconds) } },
      );
    }

    let password = "";
    try {
      const body = await readLimitedJson(req, 1_024);
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        return NextResponse.json({ error: "invalid body" }, { status: 400 });
      }
      password = String((body as Record<string, unknown>).password ?? "");
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        return NextResponse.json({ error: "body too large" }, { status: 413 });
      }
      return NextResponse.json({ error: "invalid body" }, { status: 400 });
    }

    // Cap input length so an attacker can't probe byte-by-byte comparison
    // timing with a huge supplied string.
    if (password.length > 256 || !timingSafeEqual(password, expected)) {
      return NextResponse.json({ error: "wrong password" }, { status: 401 });
    }

    const token = await mintAdminToken();
    const res = NextResponse.json({ ok: true });
    res.cookies.set(ADMIN_COOKIE, token, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: cookieMaxAgeSeconds(),
    });
    res.cookies.set(ADMIN_DEVICE_COOKIE, await mintAdminDeviceToken(), {
      httpOnly: true,
      sameSite: "strict",
      secure: process.env.NODE_ENV === "production",
      path: "/api/auth/login",
      maxAge: deviceCookieMaxAgeSeconds(),
    });
    return res;
  };
}

/**
 * Strangers share a total, which caps guessing from many addresses. A browser that signed in
 * before has its own limit instead, so strangers who use up the total cannot lock the admin out.
 */
async function loginRules(req: NextRequest): Promise<RateRule[]> {
  const device = req.cookies.get(ADMIN_DEVICE_COOKIE)?.value;
  const own = { windowSeconds: 900, limit: 8, failClosed: true };
  if (device && (await verifyAdminDeviceToken(device))) {
    return [{ ...own, bucket: `admin-login:device:${device.split(".")[0]}` }];
  }
  return [
    { ...own, bucket: `admin-login:ip:${clientIpHash(req)}` },
    { windowSeconds: 900, limit: 200, failClosed: true, bucket: "admin-login:global" },
  ];
}
