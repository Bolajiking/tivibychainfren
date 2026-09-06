import { NextResponse } from "next/server";
import { matchesAny } from "@/lib/access";
import { authError, resolveOwner } from "@/lib/auth/owner";
import { contentPolicyRpcInput, inheritedContentPolicy, parseContentPolicyInput } from "@/lib/content-policies";
import { MOCK_MODE } from "@/lib/config";
import { supabaseAdmin } from "@/lib/db/client";
import { asRecord } from "@/lib/input-normalizers";
import { ensureJwtPlaybackPolicy } from "@/lib/livepeer/policy-sync";
import type { ContentAccessPolicy, ResourceKind } from "@/lib/types";
import { requirePrivyUser } from "@/lib/auth/server";
import { readPlaybackAccessSnapshot } from "@/lib/access-repository";
import { resolvePlaybackAccess } from "@/lib/access-resolver";

type Context = { params: Promise<{ kind: string; resourceId: string }> };

export async function GET(req: Request, ctx: Context) {
  const identity = await resourceIdentity(ctx);
  if (!identity.ok) return identity.response;
  const db = supabaseAdmin();
  if (!db) return NextResponse.json({ ok: false, error: "server_unconfigured" }, { status: MOCK_MODE ? 404 : 503 });
  const resource = await loadResource(db, identity.kind, identity.resourceId);
  if (!resource) return NextResponse.json({ ok: false, error: "content_not_found" }, { status: 404 });
  const result = await db.rpc("get_content_access_policy", {
    p_resource_kind: identity.kind,
    p_resource_id: identity.resourceId,
  });
  if (result.error) return NextResponse.json({ ok: false, error: "content_policy_unavailable" }, { status: 503 });
  const row = Array.isArray(result.data) ? result.data[0] : result.data;
  if (!row) return NextResponse.json({ ok: false, error: "content_policy_unavailable" }, { status: 503 });
  const access = await viewerAccessSummary(req, db, identity.kind, identity.resourceId, resource.creator_id);
  return NextResponse.json({ ok: true, policy: publicPolicy(row), access }, { headers: { "cache-control": "no-store" } });
}

export async function PATCH(req: Request, ctx: Context) {
  const identity = await resourceIdentity(ctx);
  if (!identity.ok) return identity.response;
  let body: unknown;
  try { body = await req.json(); } catch { return bad("invalid_json"); }
  const record = asRecord(body);

  let owner;
  try { owner = await resolveOwner(req, body); } catch (error) { return authError(error); }
  const db = supabaseAdmin();
  if (!db) {
    if (!MOCK_MODE) return NextResponse.json({ ok: false, error: "server_unconfigured" }, { status: 503 });
    if (record.action === "replace_canonical_replay") {
      if (identity.kind !== "livestream" || typeof record.replayId !== "string" || !record.replayId.trim()) return bad("invalid_canonical_replay");
      return NextResponse.json({
        ok: true,
        policy: {
          resourceKind: identity.kind,
          resourceId: identity.resourceId,
          policy: "public",
          amountUsdcUnits: null,
          includesReplay: true,
          canonicalReplayId: record.replayId.trim(),
          offerRevision: 1,
          resolutionState: "active",
        },
      });
    }
    const parsed = parseContentPolicyInput(body, { resourceKind: identity.kind, inheritedPolicy: "public" });
    if (!parsed.ok) return bad(parsed.error);
    return NextResponse.json({ ok: true, policy: { ...parsed.value, amountUsdcUnits: parsed.value.amountUsdcUnits?.toString() ?? null } });
  }

  const resource = await loadResource(db, identity.kind, identity.resourceId);
  if (!resource || !matchesAny(owner.walletAddresses, resource.creator_id)) {
    return NextResponse.json({ ok: false, error: "not_content_owner" }, { status: 403 });
  }

  if (record.action === "replace_canonical_replay") {
    if (identity.kind !== "livestream" || typeof record.replayId !== "string" || !record.replayId.trim()) return bad("invalid_canonical_replay");
    const result = await db.rpc("replace_content_canonical_replay", {
      p_creator_id: resource.creator_id,
      p_livestream_resource_id: identity.resourceId,
      p_new_replay_id: record.replayId.trim(),
    });
    if (result.error) return NextResponse.json({ ok: false, error: "canonical_replay_update_failed" }, { status: 409 });
    return NextResponse.json({ ok: true, policy: publicPolicy(result.data) });
  }

  const activePlans = await db.from("channel_access_plans")
    .select("plan_id", { count: "exact", head: true })
    .eq("creator_id", resource.creator_id)
    .eq("status", "active");
  if (activePlans.error) return NextResponse.json({ ok: false, error: "channel_default_unavailable" }, { status: 503 });
  const inherited = inheritedContentPolicy((activePlans.count ?? 0) > 0);
  const parsed = parseContentPolicyInput(body, { resourceKind: identity.kind, inheritedPolicy: inherited });
  if (!parsed.ok) return bad(parsed.error);

  if (parsed.value.policy !== "public") {
    const providerId = typeof resource.livepeer_id === "string" ? resource.livepeer_id : "";
    if (providerId) {
      try { await ensureJwtPlaybackPolicy({ kind: identity.kind === "vod" ? "asset" : "stream", providerId }); }
      catch { return NextResponse.json({ ok: false, error: "playback_policy_update_failed" }, { status: 502 }); }
    }
  }
  const result = await db.rpc("publish_content_access_policy", contentPolicyRpcInput(
    resource.creator_id,
    identity.kind,
    identity.resourceId,
    parsed.value,
  ));
  if (result.error) return NextResponse.json({ ok: false, error: "content_policy_update_failed" }, { status: 409 });
  return NextResponse.json({ ok: true, policy: publicPolicy(result.data) });
}

async function resourceIdentity(ctx: Context): Promise<
  { ok: true; kind: ResourceKind; resourceId: string }
  | { ok: false; response: NextResponse }
> {
  const { kind, resourceId } = await ctx.params;
  if ((kind !== "livestream" && kind !== "vod") || !resourceId.trim()) {
    return { ok: false, response: bad("invalid_content_identity") };
  }
  return { ok: true, kind, resourceId: resourceId.trim() };
}

async function loadResource(
  db: NonNullable<ReturnType<typeof supabaseAdmin>>,
  kind: ResourceKind,
  resourceId: string,
) {
  const table = kind === "livestream" ? "streams" : "videos";
  const result = await db.from(table)
    .select("creator_id,livepeer_id")
    .eq("playback_id", resourceId)
    .maybeSingle();
  return result.data as { creator_id: string; livepeer_id?: string | null } | null;
}

async function viewerAccessSummary(
  req: Request,
  db: NonNullable<ReturnType<typeof supabaseAdmin>>,
  kind: ResourceKind,
  resourceId: string,
  creatorId: string,
) {
  let viewer: Awaited<ReturnType<typeof requirePrivyUser>> | null = null;
  if (req.headers.has("authorization")) {
    try { viewer = await requirePrivyUser(req); } catch { return { allowed: false, reason: "access_denied" }; }
  }
  const wallet = viewer?.embeddedWalletAddress ?? null;
  const snapshot = await readPlaybackAccessSnapshot({
    creatorId, resourceKind: kind, resourceId, embeddedWalletAddress: wallet, db,
  });
  const decision = resolvePlaybackAccess({
    viewerWallet: wallet,
    resource: { creatorId, resourceKind: kind, resourceId },
    policy: snapshot.policy,
    channelGrants: snapshot.channelGrants,
    contentEntitlements: snapshot.contentEntitlements,
    dataAvailable: snapshot.dataAvailable,
  });
  const currentGrant = snapshot.channelGrants.find((grant) => grant.status === "active" || grant.status === "grace");
  if (!decision.allowed && wallet) {
    const pending = await db.from("payment_intents").select("id")
      .eq("payer", wallet).eq("subject_kind", "content_offer")
      .eq("subject_resource_kind", kind).eq("subject_resource_id", resourceId)
      .in("provisioning_state", ["payment_confirmed", "grant_pending"]).limit(1);
    if (!pending.error && pending.data?.length) return { allowed: false, reason: "payment_confirmed" };
  }
  const reason = decision.reason === "creator_owner" ? "creator"
    : decision.reason === "public_resource" ? "public"
    : decision.reason === "content_entitlement" ? "content_entitlement"
    : decision.reason === "active_channel_grant" ? "channel_grant"
    : decision.reason === "access_data_unavailable" || decision.reason === "access_policy_unavailable" ? "access_unavailable"
    : "access_denied";
  return {
    allowed: decision.allowed,
    reason,
    ...(currentGrant ? { grantStatus: currentGrant.status, expiresAt: currentGrant.expiresAt, cancellationRequestedAt: currentGrant.cancelledAt ?? null } : {}),
  };
}

function publicPolicy(value: unknown) {
  const row = asRecord(value);
  const policy = row.policy as ContentAccessPolicy | null;
  return {
    resourceKind: row.resource_kind,
    resourceId: row.resource_id,
    policy,
    amountUsdcUnits: row.amount_usdc_units == null ? null : String(row.amount_usdc_units),
    includesReplay: typeof row.includes_replay === "boolean" ? row.includes_replay : null,
    canonicalReplayId: typeof row.canonical_replay_id === "string" ? row.canonical_replay_id : null,
    offerRevision: Number(row.offer_revision ?? 0),
    resolutionState: row.resolution_state,
  };
}

function bad(error: string) {
  return NextResponse.json({ ok: false, error }, { status: 400 });
}
