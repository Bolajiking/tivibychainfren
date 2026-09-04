import { NextResponse } from "next/server";
import { MOCK_MODE } from "@/lib/config";
import { supabaseAdmin } from "@/lib/db/client";
import {
  rowToCreator,
  rowToFeatured,
  rowToNotification,
  rowToProduct,
  rowToStream,
  rowToVideo,
  type FeaturedProductRow,
  type ProductRow,
  PUBLIC_FEATURED_PRODUCT_COLUMNS,
  PUBLIC_PRODUCT_COLUMNS,
} from "@/lib/db/map";
import { authError, resolveOwner } from "@/lib/auth/owner";
import { buildDefaultStreamRow, creatorProfileToRow, parseCreatorProfileInput, type CreatorProfileDraft } from "@/lib/profile";
import { selectCanonicalStreamRow } from "@/lib/stream-selection";
import type { CreatorOrder, CreatorProfilePayload } from "@/lib/types";

type FeaturedProductJoinRow = FeaturedProductRow & { product?: ProductRow | null };

export async function GET(req: Request) {
  let owner;
  try {
    owner = await resolveOwner(req);
  } catch (error) {
    return authError(error);
  }

  const db = supabaseAdmin();
  if (!db) return NextResponse.json({ ok: false, error: "server_unconfigured" }, { status: MOCK_MODE ? 404 : 503 });

  const payload = await loadCreatorPayload(db, owner.walletAddress);
  if (!payload) return NextResponse.json({ ok: false, error: "profile_not_found" }, { status: 404 });

  return NextResponse.json({ ok: true, ...payload });
}

export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return bad("invalid_json");
  }

  let owner;
  try {
    owner = await resolveOwner(req, body);
  } catch (error) {
    return authError(error);
  }

  const parsed = parseCreatorProfileInput(body, owner.walletAddress);
  if (!parsed.ok) return bad(parsed.error);

  const db = supabaseAdmin();
  if (!db) {
    if (!MOCK_MODE) return NextResponse.json({ ok: false, error: "server_unconfigured" }, { status: 503 });
    return NextResponse.json({
      ok: true,
      creator: parsed.value,
      audience: { followerCount: 0, activeMemberCount: 0 },
      stream: mockStream(parsed.value),
      videos: [],
      products: [],
      featuredProducts: [],
      notifications: [],
      orders: [],
    });
  }

  const usernameTaken = await db
    .from("creators")
    .select("creator_id")
    .eq("username", parsed.value.username)
    .maybeSingle();

  if (usernameTaken.data && usernameTaken.data.creator_id !== parsed.value.creatorId) {
    return NextResponse.json({ ok: false, error: "username_taken" }, { status: 409 });
  }

  const creatorError = await upsertCreatorRow(db, creatorProfileToRow(parsed.value));
  if (creatorError) {
    console.error("[profile] creator upsert failed:", creatorError);
    return NextResponse.json({ ok: false, error: "profile_write_failed" }, { status: 500 });
  }

  const existingStream = await db
    .from("streams")
    .select("playback_id")
    .eq("creator_id", parsed.value.creatorId)
    .limit(1)
    .maybeSingle();

  if (!existingStream.data) {
    const { error: streamError } = await db.from("streams").insert(buildDefaultStreamRow(parsed.value));
    if (streamError) {
      console.error("[profile] default stream insert failed:", streamError);
      return NextResponse.json({ ok: false, error: "stream_write_failed" }, { status: 500 });
    }
  }

  const payload = await loadCreatorPayload(db, parsed.value.creatorId);
  return NextResponse.json({ ok: true, ...payload });
}

/**
 * Upsert the creator row, tolerating a database that hasn't yet run migration
 * `0016` (accent_color / theme_variant). Those columns are additive Tier-1
 * theming: if PostgREST reports them missing, we retry without them so a
 * schema/deploy race never blocks channel creation. The creator's accent then
 * falls back to the default until the migration lands — reads already handle
 * the absent columns. Any other error is returned as-is.
 */
async function upsertCreatorRow(
  db: NonNullable<ReturnType<typeof supabaseAdmin>>,
  row: ReturnType<typeof creatorProfileToRow>,
): Promise<unknown> {
  const { error } = await db.from("creators").upsert(row, { onConflict: "creator_id" });
  if (!error) return null;

  const missingThemeColumn =
    error.code === "PGRST204" && /accent_color|theme_variant/.test(error.message ?? "");
  if (!missingThemeColumn) return error;

  console.warn("[profile] accent/theme columns absent — run migration 0016. Saving without them.");
  const { accent_color: _accent, theme_variant: _theme, ...base } = row;
  const retry = await db.from("creators").upsert(base, { onConflict: "creator_id" });
  return retry.error ?? null;
}

async function loadCreatorPayload(
  db: NonNullable<ReturnType<typeof supabaseAdmin>>,
  creatorId: string,
): Promise<CreatorProfilePayload | null> {
  const creator = await db.from("creators").select("*").eq("creator_id", creatorId).maybeSingle();
  if (!creator.data) return null;

  const streams = await db.from("streams").select("*").eq("creator_id", creatorId);
  const stream = selectCanonicalStreamRow(streams.data ?? []);
  const streamPlaybackId = typeof stream?.playback_id === "string" ? stream.playback_id : "";

  const [videos, products, featuredProducts, notifications, orders, audienceCounts] = await Promise.all([
    db.from("videos").select("*").eq("creator_id", creatorId).eq("disabled", false).order("published_at", { ascending: false }).limit(100),
    db.from("products").select(PUBLIC_PRODUCT_COLUMNS).eq("creator_id", creatorId).neq("status", "archived").order("created_at"),
    streamPlaybackId
      ? db.from("featured_products").select(PUBLIC_FEATURED_PRODUCT_COLUMNS).eq("playback_id", streamPlaybackId).order("sort_order")
      : Promise.resolve({ data: [] as FeaturedProductJoinRow[] }),
    db.from("notifications").select("*").eq("creator_id", creatorId).order("created_at", { ascending: false }).limit(100),
    // The dashboard only needs a creator-safe receipt. Buyer identity and
    // delivery information never enter browser state through this payload.
    db.from("orders").select("id,product_id,amount,tx_hash,status,product_snapshot,fulfillment_status,created_at,fulfilled_at,cancelled_at").eq("seller_address", creatorId).order("created_at", { ascending: false }).limit(100),
    db.rpc("get_channel_audience_counts", { p_creator_ids: [creatorId] }),
  ]);
  const creatorProfile = rowToCreator(creator.data);
  const audienceRow = Array.isArray(audienceCounts.data) ? audienceCounts.data[0] : null;
  const followerCount = audienceCounts.error ? creatorProfile.subscriberCount : Number(audienceRow?.follower_count ?? 0);
  const activeMemberCount = audienceCounts.error ? 0 : Number(audienceRow?.active_member_count ?? 0);

  const featuredRows = (featuredProducts.data ?? []) as unknown as FeaturedProductJoinRow[];
  return {
    creator: { ...creatorProfile, subscriberCount: followerCount },
    audience: { followerCount, activeMemberCount },
    stream: stream ? rowToStream(stream) : null,
    videos: (videos.data ?? []).map(rowToVideo),
    products: (products.data ?? []).map(rowToProduct),
    featuredProducts: featuredRows
      .filter((r: FeaturedProductJoinRow): r is FeaturedProductJoinRow & { product: ProductRow } => Boolean(r.product))
      .map((r) => ({ ...rowToFeatured(r), product: rowToProduct(r.product) })),
    notifications: (notifications.data ?? []).map(rowToNotification),
    orders: (orders.data ?? []).map(creatorOrderReceipt),
  };
}

function creatorOrderReceipt(row: Record<string, unknown>): CreatorOrder {
  const snapshot = row.product_snapshot && typeof row.product_snapshot === "object" ? row.product_snapshot as Record<string, unknown> : {};
  return {
    id: String(row.id ?? ""),
    productId: String(row.product_id ?? ""),
    amount: Number(row.amount ?? 0),
    txHash: typeof row.tx_hash === "string" ? row.tx_hash : "",
    status: row.status as CreatorOrder["status"],
    productSnapshot: {
      name: typeof snapshot.name === "string" ? snapshot.name : "",
      price: snapshot.price !== undefined ? Number(snapshot.price) : snapshot.price_usdc_units !== undefined ? Number(snapshot.price_usdc_units) / 1_000_000 : Number(row.amount ?? 0),
      imageColor: typeof snapshot.imageColor === "string" ? snapshot.imageColor : "#2b2b2b",
    },
    createdAt: String(row.created_at ?? ""),
    fulfillmentStatus: row.fulfillment_status as CreatorOrder["fulfillmentStatus"],
    fulfilledAt: row.fulfilled_at ? String(row.fulfilled_at) : null,
    cancelledAt: row.cancelled_at ? String(row.cancelled_at) : null,
  };
}

function mockStream(profile: CreatorProfileDraft) {
  const row = buildDefaultStreamRow(profile);
  return {
    playbackId: row.playback_id,
    creatorId: row.creator_id,
    title: row.title,
    description: row.description,
    viewMode: row.view_mode,
    amount: row.amount,
    isActive: row.is_active,
    viewerCount: row.viewer_count,
    thumbColor: row.thumb_color,
    paidUsers: row.paid_users,
    donationPresets: row.donation_presets,
    record: row.record,
  };
}

function bad(error: string) {
  return NextResponse.json({ ok: false, error }, { status: 400 });
}
