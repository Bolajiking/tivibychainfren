import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import { asRecord } from "@/lib/input-normalizers";

export interface ConfirmedAccessPayment {
  id: string;
  subject_kind: "channel_plan" | "content_offer" | "store_product" | "tip";
  tx_hash: string;
  paid_at: string;
}

export async function provisionConfirmedAccessPayment(db: SupabaseClient, intent: ConfirmedAccessPayment) {
  let result: { data: unknown; error: unknown };
  if (intent.subject_kind === "channel_plan") {
    result = await db.rpc("settle_channel_access_intent", { p_payment_intent_id: intent.id });
  } else if (intent.subject_kind === "content_offer") {
    result = await db.rpc("settle_content_access_intent", { p_payment_intent_id: intent.id });
  } else if (intent.subject_kind === "store_product") {
    result = await db.rpc("settle_commerce_intent", {
      p_payment_intent_id: intent.id,
      p_tx_hash: intent.tx_hash,
      p_paid_at: intent.paid_at,
    });
  } else {
    result = await db.rpc("settle_creator_payment", {
      p_payment_intent_id: intent.id,
      p_tx_hash: intent.tx_hash,
      p_paid_at: intent.paid_at,
    });
  }
  if (result.error) {
    await db.rpc("mark_access_payment_provision_failure", { p_payment_intent_id: intent.id, p_error: "provision_rpc_failed" });
    return { ok: false as const, outcome: "grant_pending" };
  }
  const row = asRecord(Array.isArray(result.data) ? result.data[0] : result.data);
  const outcome = typeof row.outcome === "string" ? row.outcome : "provision_failed";
  if (intent.subject_kind === "store_product" || intent.subject_kind === "tip") {
    await db.rpc("mark_access_payment_provisioned", { p_payment_intent_id: intent.id, p_outcome: outcome });
  }
  if (outcome !== "settled") return { ok: false as const, outcome };
  return {
    ok: true as const,
    outcome: "settled",
    ...(typeof row.order_id === "string" ? { orderId: row.order_id } : {}),
  };
}
