// The 場面 the apps may download: which revision of each is published, and
// where its files are. Public and the same for everyone; locks are the app's.

import { scenesHandlers } from "@/lib/scenes/server";

export const runtime = "nodejs";
export const revalidate = 60;

export async function GET(req: Request) {
  return await scenesHandlers.published(req);
}
