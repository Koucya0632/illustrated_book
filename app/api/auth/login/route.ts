import { createAdminLoginHandler } from "@/lib/admin-login";
import { hitRateLimit } from "@/lib/ratelimit";

export const runtime = "nodejs";

export const POST = createAdminLoginHandler({ rateLimit: hitRateLimit });
