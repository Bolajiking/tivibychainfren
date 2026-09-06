import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { authError, resolveOwner } from "@/lib/auth/owner";
import { channelPlanRpcInput, recurringCheckoutAvailable, parseChannelPlanInput, planInputToRow, toPublicChannelPlans, type ChannelPlanRow } from "@/lib/channel-plans";
import { MOCK_MODE } from "@/lib/config";
import { getCreatorByUsername } from "@/lib/data";
import { supabaseAdmin } from "@/lib/db/client";

export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ username: string }> }) {
  const { username } = await params;
  const creator = await getCreatorByUsername(username);
  if (!creator) return NextResponse.json({ ok: false, error: "channel_not_found" }, { status: 404 });

  const includeHistory = new URL(req.url).searchParams.get("includeHistory") === "true";
  if (includeHistory) {
    let owner;
    try { owner = await resolveOwner(req); } catch (error) { return authError(error); }
    if (owner.walletAddress !== creator.creatorId.toLowerCase()) {
      return NextResponse.json({ ok: false, error: "forbidden" }, { status: 403 });
    }
  }

  const db = supabaseAdmin();
  if (!db) {
    if (!MOCK_MODE) return unavailable();
    return NextResponse.json({ ok: true, plans: [], recurringCheckoutAvailable, recurringSpender: recurringCheckoutAvailable ? process.env.BASE_SUBSCRIPTION_OWNER_ADDRESS : null });
  }
  const result = await db.rpc("get_channel_access_plans", {
    p_creator_id: creator.creatorId.toLowerCase(),
    p_include_archived: includeHistory,
  });
  if (result.error) return NextResponse.json({ ok: false, error: "plan_read_failed" }, { status: 500 });
  const plans = toPublicChannelPlans((result.data ?? []) as ChannelPlanRow[], { recurringCheckoutAvailable }, {
    includeArchived: includeHistory,
    includeUnavailableRecurring: includeHistory,
  });
  const payoutResult = includeHistory
    ? await db.rpc("get_creator_payout_recipient", { p_creator_id: creator.creatorId.toLowerCase() })
    : null;
  if (payoutResult?.error) return NextResponse.json({ ok: false, error: "payout_read_failed" }, { status: 500 });
  return NextResponse.json({
    ok: true,
    plans,
    recurringCheckoutAvailable,
    recurringSpender: recurringCheckoutAvailable ? process.env.BASE_SUBSCRIPTION_OWNER_ADDRESS : null,
    ...(includeHistory ? { payoutRecipient: String(payoutResult?.data ?? creator.creatorId).toLowerCase() } : {}),
  }, { headers: { "cache-control": "no-store" } });
}

/** Change the server-owned payout setting and atomically revision active plans. */
export async function PUT(req: Request, { params }: { params: Promise<{ username: string }> }) {
  const { username } = await params;
  let body: unknown;
  try { body = await req.json(); } catch { return bad("invalid_json"); }
  let owner;
  try { owner = await resolveOwner(req, body); } catch (error) { return authError(error); }
  const creator = await getCreatorByUsername(username);
  if (!creator) return NextResponse.json({ ok: false, error: "channel_not_found" }, { status: 404 });
  if (creator.creatorId.toLowerCase() !== owner.walletAddress) {
    return NextResponse.json({ ok: false, error: "forbidden" }, { status: 403 });
  }
  const requested = body && typeof body === "object" && !Array.isArray(body)
    ? String((body as Record<string, unknown>).payoutRecipient ?? "").toLowerCase()
    : "";
  if (!/^0x[0-9a-f]{40}$/.test(requested) || !owner.walletAddresses.map((address) => address.toLowerCase()).includes(requested)) {
    return bad("payout_wallet_not_linked");
  }
  const db = supabaseAdmin();
  if (!db) {
    if (!MOCK_MODE) return unavailable();
    return NextResponse.json({ ok: true, payoutRecipient: requested, revisedPlanCount: 0 });
  }
  const result = await db.rpc("change_creator_payout_recipient", {
    p_creator_id: owner.walletAddress,
    p_payout_recipient: requested,
  });
  if (result.error) return NextResponse.json({ ok: false, error: "payout_update_failed" }, { status: 500 });
  return NextResponse.json({ ok: true, payoutRecipient: requested, revisedPlanCount: Number(result.data ?? 0) });
}

export async function POST(req: Request, { params }: { params: Promise<{ username: string }> }) {
  const { username } = await params;
  let body: unknown;
  try { body = await req.json(); } catch { return bad("invalid_json"); }

  let owner;
  try { owner = await resolveOwner(req, body); } catch (error) { return authError(error); }
  const creator = await getCreatorByUsername(username);
  if (!creator) return NextResponse.json({ ok: false, error: "channel_not_found" }, { status: 404 });
  if (creator.creatorId.toLowerCase() !== owner.walletAddress) {
    return NextResponse.json({ ok: false, error: "forbidden" }, { status: 403 });
  }
  const parsed = parseChannelPlanInput(body);
  if (!parsed.ok) return bad(parsed.error);
  if (parsed.value.billingKind === "recurring" && !recurringCheckoutAvailable) {
    return NextResponse.json({ ok: false, error: "recurring_unavailable" }, { status: 503 });
  }

  const planId = randomUUID();
  const db = supabaseAdmin();
  if (!db) {
    if (!MOCK_MODE) return unavailable();
    const row = planInputToRow(parsed.value, { creatorId: owner.walletAddress, payoutRecipient: owner.walletAddress, planId, revision: 1 });
    return NextResponse.json({ ok: true, plan: toPublicChannelPlans([row], { recurringCheckoutAvailable: true })[0] });
  }
  const result = await db.rpc("publish_channel_access_plan", channelPlanRpcInput(owner.walletAddress, planId, parsed.value));
  if (result.error) return NextResponse.json({ ok: false, error: "plan_write_failed" }, { status: 500 });
  const plan = await readPlan(db, owner.walletAddress, planId);
  if (!plan) return NextResponse.json({ ok: false, error: "plan_read_after_write_failed" }, { status: 500 });
  return NextResponse.json({ ok: true, plan }, { status: 201 });
}

/** Atomically remove every plan from sale; the immutable history remains. */
export async function DELETE(req: Request, { params }: { params: Promise<{ username: string }> }) {
  const { username } = await params;
  let owner;
  try { owner = await resolveOwner(req); } catch (error) { return authError(error); }
  const creator = await getCreatorByUsername(username);
  if (!creator) return NextResponse.json({ ok: false, error: "channel_not_found" }, { status: 404 });
  if (creator.creatorId.toLowerCase() !== owner.walletAddress) {
    return NextResponse.json({ ok: false, error: "forbidden" }, { status: 403 });
  }
  const db = supabaseAdmin();
  if (!db) {
    if (!MOCK_MODE) return unavailable();
    return NextResponse.json({ ok: true, archivedCount: 0 });
  }
  const result = await db.rpc("archive_all_channel_access_plans", { p_creator_id: owner.walletAddress });
  if (result.error) return NextResponse.json({ ok: false, error: "plan_archive_failed" }, { status: 500 });
  return NextResponse.json({ ok: true, archivedCount: Number(result.data ?? 0) });
}

async function readPlan(db: NonNullable<ReturnType<typeof supabaseAdmin>>, creatorId: string, planId: string) {
  const result = await db.rpc("get_channel_access_plans", { p_creator_id: creatorId, p_include_archived: true });
  if (result.error) return null;
  const rows = (result.data ?? []) as ChannelPlanRow[];
  return toPublicChannelPlans(rows.filter((row) => row.plan_id === planId), { recurringCheckoutAvailable }, {
    includeArchived: true, includeUnavailableRecurring: true,
  })[0] ?? null;
}

function bad(error: string) { return NextResponse.json({ ok: false, error }, { status: 400 }); }
function unavailable() { return NextResponse.json({ ok: false, error: "server_unconfigured" }, { status: 503 }); }
