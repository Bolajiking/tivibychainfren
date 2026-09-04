import { NextResponse } from "next/server";
import { authError, resolveOwner } from "@/lib/auth/owner";
import { MOCK_MODE } from "@/lib/config";
import { supabaseAdmin } from "@/lib/db/client";

export const dynamic = "force-dynamic";

/** Authenticated, narrow projection used to hydrate the viewer's follow rail. */
export async function GET(req: Request) {
  let viewer;
  try {
    viewer = await resolveOwner(req);
  } catch (error) {
    return authError(error);
  }

  const db = supabaseAdmin();
  if (!db) {
    return NextResponse.json({ ok: MOCK_MODE, followedChannels: [] }, { status: MOCK_MODE ? 200 : 503 });
  }

  const result = await db.rpc("get_followed_channel_summaries", {
    p_follower_address: viewer.walletAddress.toLowerCase(),
  });
  if (result.error || !Array.isArray(result.data)) {
    return NextResponse.json({ ok: false, error: "follow_read_failed" }, { status: 500 });
  }
  const followedChannels = result.data;
  return NextResponse.json({ ok: true, followedChannels }, { headers: { "cache-control": "no-store" } });
}
