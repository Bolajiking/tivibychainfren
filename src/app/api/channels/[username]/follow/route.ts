import { NextResponse } from "next/server";
import { getCreatorByUsername, getCreatorFollowerCount } from "@/lib/data";
import { supabaseAdmin } from "@/lib/db/client";
import { resolveOwner, authError } from "@/lib/auth/owner";
import { MOCK_MODE } from "@/lib/config";

export const dynamic = "force-dynamic";

/** Persist a free relationship only. Paid access is a separate domain. */
export async function POST(req: Request, ctx: { params: Promise<{ username: string }> }) {
  const { username } = await ctx.params;

  let body: unknown = {};
  try {
    body = await req.json();
  } catch {
    /* empty body is fine (real Privy auth carries the token in the header) */
  }

  let fan;
  try {
    fan = await resolveOwner(req, body);
  } catch (error) {
    return authError(error);
  }

  const creator = await getCreatorByUsername(username);
  if (!creator) return NextResponse.json({ ok: false, error: "channel_not_found" }, { status: 404 });

  const creatorId = creator.creatorId.toLowerCase();
  const fanAddress = fan.walletAddress.toLowerCase();

  // A creator following themselves would inflate their own count.
  if (creatorId === fanAddress) {
    const followerCount = await getCreatorFollowerCount(creatorId, creator.subscriberCount);
    return NextResponse.json({ ok: true, following: false, followerCount });
  }

  const db = supabaseAdmin();
  if (!db) {
    if (!MOCK_MODE) {
      return NextResponse.json({ ok: false, error: "server_unconfigured" }, { status: 503 });
    }
    // The fully local demo has no canonical database.
    return NextResponse.json({ ok: true, following: true, followerCount: creator.subscriberCount + 1 });
  }

  const result = await db.rpc("follow_channel", {
    p_creator_id: creatorId,
    p_follower_address: fanAddress,
  });
  if (result.error) {
    console.error("[follow] atomic follow failed", { code: result.error.code });
    return NextResponse.json({ ok: false, error: "follow_write_failed" }, { status: 500 });
  }

  const payload = result.data && typeof result.data === "object"
    ? result.data as Record<string, unknown>
    : {};
  const followerCount = Number(payload.follower_count);

  return NextResponse.json({
    ok: true,
    following: payload.following === true,
    followerCount: Number.isSafeInteger(followerCount) && followerCount >= 0
      ? followerCount
      : creator.subscriberCount,
  }, { headers: { "cache-control": "no-store" } });
}
