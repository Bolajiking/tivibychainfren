import { NextResponse } from "next/server";
import { authError, resolveOwner } from "@/lib/auth/owner";
import { channelPlanRpcInput, parseChannelPlanInput, recurringCheckoutAvailable, toPublicChannelPlans, type ChannelPlanRow } from "@/lib/channel-plans";
import { MOCK_MODE } from "@/lib/config";
import { getCreatorByUsername } from "@/lib/data";
import { supabaseAdmin } from "@/lib/db/client";

export async function PATCH(req: Request, { params }: { params: Promise<{ username: string; planId: string }> }) {
  const { username, planId } = await params;
  let body: unknown;
  try { body = await req.json(); } catch { return bad("invalid_json"); }
  let owner;
  try { owner = await resolveOwner(req, body); } catch (error) { return authError(error); }

  const creator = await getCreatorByUsername(username);
  if (!creator) return NextResponse.json({ ok: false, error: "channel_not_found" }, { status: 404 });
  if (creator.creatorId.toLowerCase() !== owner.walletAddress) {
    return NextResponse.json({ ok: false, error: "forbidden" }, { status: 403 });
  }
  const db = supabaseAdmin();
  if (!db) {
    if (!MOCK_MODE) return unavailable();
    return NextResponse.json({ ok: true, archived: isArchive(body), plan: null });
  }

  // Prove ownership before either mutation; an unknown or foreign stable ID is
  // indistinguishable to the caller.
  const existing = await db.rpc("get_channel_access_plans", { p_creator_id: owner.walletAddress, p_include_archived: true });
  const owned = !existing.error && Array.isArray(existing.data) && existing.data.some((row) => row.plan_id === planId);
  if (!owned) return NextResponse.json({ ok: false, error: "plan_not_found" }, { status: 404 });

  if (isArchive(body)) {
    const result = await db.rpc("archive_channel_access_plan", { p_creator_id: owner.walletAddress, p_plan_id: planId });
    if (result.error) return NextResponse.json({ ok: false, error: "plan_archive_failed" }, { status: 500 });
    return NextResponse.json({ ok: true, archived: result.data === true });
  }

  const parsed = parseChannelPlanInput(body);
  if (!parsed.ok) return bad(parsed.error);
  if (parsed.value.billingKind === "recurring" && !recurringCheckoutAvailable) {
    return NextResponse.json({ ok: false, error: "recurring_unavailable" }, { status: 503 });
  }
  const result = await db.rpc("publish_channel_access_plan", channelPlanRpcInput(owner.walletAddress, planId, parsed.value));
  if (result.error) return NextResponse.json({ ok: false, error: "plan_write_failed" }, { status: 500 });
  const plan = await readPlan(db, owner.walletAddress, planId);
  if (!plan) return NextResponse.json({ ok: false, error: "plan_read_after_write_failed" }, { status: 500 });
  return NextResponse.json({ ok: true, plan });
}

function isArchive(body: unknown) {
  return Boolean(body && typeof body === "object" && !Array.isArray(body) && (body as Record<string, unknown>).action === "archive");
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
