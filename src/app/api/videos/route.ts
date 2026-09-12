import { NextResponse } from "next/server";
import { MOCK_MODE } from "@/lib/config";
import { supabaseAdmin } from "@/lib/db/client";
import { rowToVideo } from "@/lib/db/map";
import { authError, resolveOwner } from "@/lib/auth/owner";
import { parseVideoDraftInput, videoDraftToRow, newVideoPlaybackId } from "@/lib/creator-videos";
import { asRecord } from "@/lib/input-normalizers";
import { prepareCreatorContentPolicy } from "@/lib/content-policy-server";

/**
 * Create a VOD draft row owned by the authenticated creator. The row is created
 * `processing`; the client then requests a Livepeer upload through the key-holder
 * proxy (which writes back livepeer_id / livepeer_playback_id), uploads the file
 * via tus, and the asset transcodes to `ready`.
 */
export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return bad("invalid_json");
  }
  const record = asRecord(body);

  let owner;
  try {
    owner = await resolveOwner(req, body);
  } catch (error) {
    return authError(error);
  }

  const parsed = parseVideoDraftInput(body);
  if (!parsed.ok) return bad(parsed.error);

  const playbackId = newVideoPlaybackId();
  const row = videoDraftToRow(parsed.value, {
    playbackId,
    creatorId: owner.walletAddress,
    thumbColor: typeof record.thumbColor === "string" ? record.thumbColor : undefined,
  });

  const db = supabaseAdmin();
  if (!db) {
    if (!MOCK_MODE) return NextResponse.json({ ok: false, error: "server_unconfigured" }, { status: 503 });
    return NextResponse.json({ ok: true, video: rowToVideo({ ...row, published_at: new Date().toISOString() }) });
  }

  const hasContentPolicy = record.contentPolicy !== undefined;
  const preparedPolicy = hasContentPolicy
    ? await prepareCreatorContentPolicy(db, {
      creatorId: owner.walletAddress,
      resourceKind: "vod",
      resourceId: playbackId,
      policyInput: record.contentPolicy,
    })
    : null;
  if (preparedPolicy && !preparedPolicy.ok) return bad(preparedPolicy.error);

  const { data, error } = await db.rpc("create_video_with_policy", {
    p_row: row,
    p_has_policy: preparedPolicy?.ok ?? false,
    p_policy: preparedPolicy?.ok ? preparedPolicy.policy.policy : null,
    p_amount_usdc_units: preparedPolicy?.ok ? preparedPolicy.policy.amountUsdcUnits?.toString() ?? null : null,
    p_includes_replay: preparedPolicy?.ok ? preparedPolicy.policy.includesReplay : null,
  });
  if (error) {
    // Surface the real cause server-side (FK to creators, enum, constraint, etc.).
    console.error("[api/videos] draft insert failed:", { code: error.code, message: error.message, details: error.details, creatorId: row.creator_id });
    return NextResponse.json({ ok: false, error: classifyInsertError(error.code) }, { status: 500 });
  }

  const final = data;
  if (!final) return NextResponse.json({ ok: false, error: "video_write_failed" }, { status: 500 });
  return NextResponse.json({ ok: true, video: rowToVideo(final) });
}

/**
 * Distinguish "retry might work" from "retrying will never work".
 *
 * A missing column or table is a deployment gap, not a transient fault — an
 * unapplied migration. Telling the creator to "try again" sends them into a
 * loop that cannot succeed, which is exactly what happened when
 * `0013_vod_thumbnails_comments.sql` had not been applied to production and
 * every VOD upload failed with 42703 mapped to a generic retry message.
 * `scripts/schema-drift-check.mjs` catches this class before a creator does.
 */
function classifyInsertError(code: string | undefined): string {
  if (code === "23503") return "creator_profile_missing";
  // 42703 undefined_column · 42P01 undefined_table · 42883 undefined_function
  if (code === "42703" || code === "42P01" || code === "42883") return "schema_out_of_date";
  return "video_write_failed";
}

function bad(error: string) {
  return NextResponse.json({ ok: false, error }, { status: 400 });
}
