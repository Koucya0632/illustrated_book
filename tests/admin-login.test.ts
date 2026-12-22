import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server";
import { createAdminLoginHandler } from "../lib/admin-login";
import { ADMIN_COOKIE, verifyAdminToken } from "../lib/auth";
import { memoryLimiter } from "./helpers/memory-limiter";

process.env.ADMIN_PASSWORD = "correct horse battery staple";
process.env.ADMIN_SECRET = "test-signing-key";

function browser(post: ReturnType<typeof createAdminLoginHandler>) {
  const jar = new Map<string, string>();
  return {
    jar,
    async login(password: string, ip: string, claimed = "") {
      const res = await post(new NextRequest("https://tuji.nexflow.team/api/auth/login", {
        method: "POST",
        headers: {
          host: "tuji.nexflow.team",
          "content-type": "application/json",
          "cf-connecting-ip": ip,
          "x-forwarded-for": `${claimed ? `${claimed}, ` : ""}${ip}, 172.68.10.20`,
          cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; "),
        },
        body: JSON.stringify({ password }),
      }));
      for (const cookie of res.cookies.getAll()) jar.set(cookie.name, cookie.value);
      return res.status;
    },
  };
}

const RIGHT = "correct horse battery staple";

/** Wrong guesses from enough addresses to use up what every stranger shares. */
async function flood(post: ReturnType<typeof createAdminLoginHandler>) {
  const stranger = browser(post);
  for (let i = 0; i < 210; i++) await stranger.login("wrong", `198.51.100.${i}`);
}

test("a new X-Forwarded-For value does not buy more guesses", async () => {
  const stranger = browser(createAdminLoginHandler({ rateLimit: memoryLimiter() }));
  const statuses: number[] = [];
  for (let i = 0; i < 9; i++) statuses.push(await stranger.login("wrong", "203.0.113.7", `198.51.100.${i}`));
  assert.deepEqual(statuses, [401, 401, 401, 401, 401, 401, 401, 401, 429]);
});

test("strangers who use up the shared limit do not lock out a browser that signed in before", async () => {
  const post = createAdminLoginHandler({ rateLimit: memoryLimiter() });
  const admin = browser(post);
  assert.equal(await admin.login(RIGHT, "203.0.113.7"), 200);
  await flood(post);
  assert.equal(await browser(post).login(RIGHT, "203.0.113.8"), 429, "the shared limit still holds for a new browser");
  assert.equal(await admin.login(RIGHT, "203.0.113.7"), 200);
  assert.equal(await verifyAdminToken(admin.jar.get(ADMIN_COOKIE)), true);
});

test("a browser that signed in before still gets a limited number of guesses", async () => {
  const admin = browser(createAdminLoginHandler({ rateLimit: memoryLimiter() }));
  assert.equal(await admin.login(RIGHT, "203.0.113.7"), 200);
  const statuses: number[] = [];
  for (let i = 0; i < 9; i++) statuses.push(await admin.login("wrong", `198.51.100.${i}`));
  assert.deepEqual(statuses, [401, 401, 401, 401, 401, 401, 401, 401, 429]);
});

test("the cookie that marks a known browser is not an admin session, nor the other way round", async () => {
  const post = createAdminLoginHandler({ rateLimit: memoryLimiter() });
  const admin = browser(post);
  await admin.login(RIGHT, "203.0.113.7");
  const others = [...admin.jar].filter(([name]) => name !== ADMIN_COOKIE);
  assert.equal(others.length, 1);
  const [[deviceCookie, deviceToken]] = others;
  assert.equal(await verifyAdminToken(deviceToken), false);
  assert.equal(await verifyAdminToken(`device:${deviceToken}`), false, "the signed text itself is not an expiry");

  await flood(post);
  const forged = browser(post);
  forged.jar.set(deviceCookie, admin.jar.get(ADMIN_COOKIE)!);
  assert.equal(await forged.login(RIGHT, "203.0.113.9"), 429);
});
