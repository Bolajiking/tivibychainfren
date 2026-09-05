import { NextResponse } from "next/server";
import { authError, resolveOwner } from "@/lib/auth/owner";
import { getCreatorByUsername } from "@/lib/data";
import { supabaseAdmin } from "@/lib/db/client";

export async function POST(req: Request, { params }: { params: Promise<{ username: string; planId: string }> }) {
  let owner;
  try { owner = await resolveOwner(req); } catch (error) { return authError(error); }
  const { username, planId } = await params;
  const creator = await getCreatorByUsername(username);
  if (!creator) return bad("channel_not_found", 404);
  if (creator.creatorId.toLowerCase() !== owner.walletAddress) return bad("forbidden", 403);
  let body: unknown;
  try { body = await req.json(); } catch { return bad("invalid_json"); }
  const row = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
  const revision = Number(row.revision);
  const effectiveAt = new Date(String(row.effectiveAt ?? ""));
  if (!Number.isSafeInteger(revision) || revision < 1 || Number.isNaN(effectiveAt.getTime())) return bad("invalid_retirement");
  const db = supabaseAdmin();
  if (!db) return bad("server_unconfigured", 503);
  const result = await db.rpc("retire_recurring_plan_revision", {
    p_creator_id: owner.walletAddress, p_plan_id: planId, p_revision: revision, p_effective_at: effectiveAt.toISOString(),
  });
  if (result.error) return bad("retirement_failed", 500);
  const outcome = result.data as Record<string, unknown>;
  if (outcome?.outcome !== "retirement_scheduled") return bad(String(outcome?.outcome ?? "retirement_rejected"), 409);
  return NextResponse.json({ ok: true, retirementEffectiveAt: outcome.retirement_effective_at });
}

function bad(error: string, status = 400) { return NextResponse.json({ ok: false, error }, { status }); }
