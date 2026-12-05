/**
 * Manual check: does the live database actually have everything the app writes?
 *
 * Migrations in `supabase/migrations/` are applied by hand through the Supabase
 * SQL editor, so nothing guarantees production matches the repo. On 2026-07-21
 * three migrations (0013, 0014, 0015) had been skipped while later ones (0016,
 * 0018, 0019) were applied — "the latest migration worked" hid the gap, and the
 * damage was silent:
 *
 *   - videos.thumbnail_url missing  -> every VOD upload failed with
 *     "Couldn't save the video" (Postgres 42703, mapped to video_write_failed)
 *   - increment_subscriber_count missing -> follows never incremented the fan
 *     count, because supabase-js .rpc() returns an error object instead of
 *     throwing, so the route carried on as if it had worked
 *   - broadcast_bridge_leases missing -> the bridge's lease audit trail would
 *     vanish into a best-effort try/catch the moment the bridge went live
 *
 * Every entry below is something application code depends on at runtime. Add to
 * it whenever a migration adds a column, table or function the app writes.
 *
 * Not part of `npm test` — needs live credentials.
 *
 *   node scripts/schema-drift-check.mjs                  # uses .env.local
 *   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node scripts/schema-drift-check.mjs
 */
import { readFile } from "node:fs/promises";

/** [migration, kind, target, detail, why it matters if missing] */
const EXPECTATIONS = [
  ["0001", "table", "creators", null, "core"],
  ["0001", "table", "streams", null, "core"],
  ["0001", "table", "videos", null, "core"],
  ["0001", "table", "products", null, "store"],
  ["0001", "table", "orders", null, "checkout"],
  ["0001", "table", "subscriptions", null, "follows + paid access"],
  ["0001", "table", "chats", null, "chat"],
  ["0001", "table", "notifications", null, "notifications"],
  ["0005", "table", "settled_payments", null, "payment replay protection"],
  ["0006", "column", "videos", "livepeer_id", "VOD asset mapping"],
  ["0006", "column", "streams", "livepeer_id", "live stream mapping"],
  ["0008", "column", "videos", "livepeer_playback_id", "VOD playback"],
  ["0010", "table", "creator_invite_codes", null, "invite redemption"],
  ["0012", "column", "creators", "header_url", "channel header"],
  ["0013", "column", "videos", "thumbnail_url", "VOD UPLOAD FAILS WITHOUT THIS"],
  ["0013", "table", "video_comments", null, "VOD comments"],
  ["0014", "rpc", "increment_subscriber_count", { p_creator_id: "0x0" }, "follows silently do not count"],
  ["0015", "table", "broadcast_bridge_leases", null, "bridge lease audit trail"],
  ["0016", "column", "creators", "accent_color", "creator theming"],
  ["0016", "column", "creators", "theme_variant", "creator theming"],
  ["0018", "rpc", "prune_expired_paid_users", {}, "monthly access expiry"],
  ["0019", "table", "broadcast_bridge_attempts", null, "bridge on serverless"],
  ["0019", "table", "broadcast_bridge_lease_events", null, "bridge lease rate limiting"],
  ["0020", "column", "products", "price_usdc_units", "server-authoritative commerce prices"],
  ["0020", "column", "products", "creator_destination", "server-authoritative commerce recipient"],
  ["0020", "table", "commerce_checkout_sessions", null, "physical checkout binding"],
  ["0020", "table", "commerce_entitlements", null, "purchase access"],
  ["0020", "table", "commerce_purchase_claims", null, "purchase replay protection"],
  ["0020", "table", "order_delivery_envelopes", null, "encrypted fulfillment"],
  ["0020", "rpc", "settle_commerce_payment", null, "atomic commerce settlement"],
  ["0021", "rpc", "write_creator_product_with_resource", null, "atomic creator offers"],
  ["0022", "column", "creators", "subscription_price_usdc_units", "server subscription price"],
  ["0022", "column", "streams", "one_time_price_usdc_units", "server stream unlock price"],
  ["0022", "column", "videos", "one_time_price_usdc_units", "server replay unlock price"],
  ["0022", "table", "payment_intents", null, "payer-bound payment quotes"],
  ["0022", "rpc", "settle_creator_payment", null, "atomic creator settlement"],
  ["0022", "rpc", "settle_commerce_intent", null, "intent-bound commerce settlement"],
  ["0023", "table", "privy_transfer_actions", null, "durable transfer action recovery"],
  ["0024", "rpc", "reserve_privy_transfer_attempt", null, "single-flight transfer creation"],
  ["0025", "column", "payment_intents", "settlement_outcome", "durable duplicate-payment recovery"],
  ["0025", "column", "privy_transfer_actions", "transfer_key", "transfer attempt generations"],
  ["0025", "rpc", "reserve_one_time_unlock_intent", null, "single-flight one-time unlock quotes"],
  ["0025", "rpc", "reset_privy_transfer_attempt", null, "terminal transfer retry"],
  ["0026", "rpc", "reserve_nonrepeatable_commerce_intent", null, "single-flight non-repeatable buy quotes"],
  ["0026", "rpc", "reserve_subscription_intent", null, "single-flight subscription quotes"],
  ["0027", "column", "settled_payments", "payment_intent_id", "durable payment-to-intent receipt binding"],
  ["0027", "table", "payment_recovery_cases", null, "paid but unfulfilled payment recovery"],
  ["0027", "rpc", "reserve_creator_payment_intent", null, "canonical creator-payment quote recovery"],
  ["0027", "rpc", "reserve_commerce_payment_intent", null, "canonical commerce quote recovery"],
  ["0027", "rpc", "finalize_payment_recovery", null, "durable late/unfulfillable payment outcome"],
  ["0028", "column", "payment_intents", "client_operation_id", "durable intentional payment identity"],
  ["0028", "column", "payment_intents", "superseded_at", "safe unsent quote supersession"],
  ["0029", "rpc", "payment_operation_subject_version", null, "exact operation-to-subject binding"],
  ["0030", "rpc", "payment_reservation_integrity_version", null, "legacy payment reservation lockdown"],
  ["0031", "table", "channel_follows", null, "free follower relationships"],
  ["0031", "table", "channel_access_plans", null, "immutable channel plan revisions"],
  ["0031", "table", "channel_access_grants", null, "channel-scoped paid access"],
  ["0031", "table", "content_access_policies", null, "explicit stream and VOD policies"],
  ["0031", "table", "content_entitlements", null, "resource-scoped purchased access"],
  ["0031", "table", "access_migration_quarantine", null, "deny-safe legacy migration review"],
  ["0031", "table", "access_feature_state", null, "bounded resolver rollout phase"],
  ["0032", "column", "payment_intents", "subject_kind", "exact access payment scope"],
  ["0032", "column", "payment_intents", "accepted_offer_revision", "immutable accepted access price"],
  ["0032", "column", "payment_intents", "accepted_payout_recipient", "immutable accepted payout"],
  ["0032", "column", "payment_intents", "provisioning_state", "recoverable grant provisioning"],
  ["0032", "rpc", "reserve_access_payment_intent", null, "server-owned access quote"],
  ["0032", "rpc", "confirm_access_payment", null, "confirmed payment evidence"],
  ["0032", "rpc", "settle_channel_access_intent", null, "atomic channel grant"],
  ["0032", "rpc", "settle_content_access_intent", null, "atomic exact-content entitlement"],
  ["0032", "rpc", "access_settlement_integrity_version", null, "access settlement integrity marker"],
  ["0033", "table", "recurring_payment_agreements", null, "bounded recurring authorization"],
  ["0033", "table", "recurring_renewal_attempts", null, "idempotent renewal attempts"],
  ["0033", "rpc", "reserve_recurring_agreement", null, "server-owned recurring agreement"],
  ["0033", "rpc", "begin_recurring_renewal_attempt", null, "single-flight renewal"],
  ["0033", "rpc", "settle_recurring_renewal", null, "atomic recurring grant"],
  ["0033", "rpc", "disable_recurring_agreement", null, "renewal cancellation"],
  ["0033", "rpc", "confirm_recurring_revocation", null, "permission revocation evidence"],
  ["0033", "rpc", "recurring_access_integrity_version", null, "recurring integrity marker"],
  ["0034", "table", "product_private_resources", null, "private digital delivery"],
  ["0034", "column", "products", "fulfillment_kind", "physical/digital Store scope"],
  ["0034", "rpc", "store_scope_integrity_version", null, "Store scope integrity marker"],
  ["0035", "rpc", "mark_recurring_charge_started", null, "durable recurring charge ownership"],
  ["0035", "rpc", "write_stream_with_policy", null, "atomic stream policy writes"],
  ["0035", "rpc", "write_video_with_policy", null, "atomic VOD policy writes"],
  ["0035", "rpc", "create_video_with_policy", null, "atomic VOD creation"],
  ["0035", "table", "commerce_entitlement_quarantine", null, "ambiguous historical fulfillment review"],
  ["0035", "rpc", "release_blocker_integrity_version", null, "release blocker integrity marker"],
  ["0036", "rpc", "release_blocker_integrity_version", null, "release blocker follow-up integrity marker"],
  ["0037", "table", "access_comparison_divergences", null, "durable compare-phase divergence telemetry"],
  ["0037", "rpc", "record_access_comparison_divergence", null, "compare-phase divergence recording"],
  ["0038", "column", "commerce_checkout_sessions", "payment_intent_id", "physical quote bound to its delivery checkout"],
  ["0038", "rpc", "physical_checkout_integrity_version", null, "physical checkout integrity marker"],
];

const INTEGRITY_VERSIONS = [
  ["0032", "access_settlement_integrity_version", 32],
  ["0033", "recurring_access_integrity_version", 33],
  ["0034", "store_scope_integrity_version", 34],
  ["0036", "release_blocker_integrity_version", 36],
  ["0038", "physical_checkout_integrity_version", 38],
];

const LEGACY_PAYMENT_RESERVATIONS = [
  ["reserve_commerce_payment_intent(text,text)", "reserve_commerce_payment_intent", {
    p_payer: "0x0000000000000000000000000000000000000000", p_product_id: "drift-check",
  }],
  ["reserve_commerce_payment_intent(text,text,text)", "reserve_commerce_payment_intent", {
    p_payer: "0x0000000000000000000000000000000000000000", p_product_id: "drift-check",
    p_client_operation_id: "drift-check",
  }],
  ["reserve_creator_payment_intent(text,text,text,bigint,text,text,text,text)", "reserve_creator_payment_intent", {
    p_payer: "0x0000000000000000000000000000000000000000", p_moment: "tip",
    p_recipient: "0x0000000000000000000000000000000000000000", p_amount_usdc_units: 1,
    p_resource_kind: null, p_resource_id: null, p_message: null, p_sender: null,
  }],
];

async function loadEnv() {
  const out = {
    url: process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || "",
    key: process.env.SUPABASE_SERVICE_ROLE_KEY || "",
  };
  if (out.url && out.key) return out;
  for (const relative of ["../.env.local", "../../.env.local", "../../../.env.local"]) {
    try {
      const raw = await readFile(new URL(relative, import.meta.url), "utf8");
      for (const line of raw.split("\n")) {
        const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
        if (!m) continue;
        const v = m[2].replace(/^["']|["']$/g, "");
        if (!out.url && (m[1] === "NEXT_PUBLIC_SUPABASE_URL" || m[1] === "SUPABASE_URL")) out.url = v;
        if (!out.key && m[1] === "SUPABASE_SERVICE_ROLE_KEY") out.key = v;
      }
      if (out.url && out.key) return out;
    } catch { /* try the next repo/worktree location */ }
  }
  return out;
}

async function main() {
  const { url, key } = await loadEnv();
  if (!url || !key) {
    console.error("Need SUPABASE_URL (or NEXT_PUBLIC_SUPABASE_URL) and SUPABASE_SERVICE_ROLE_KEY.");
    process.exit(1);
  }

  const response = await fetch(`${url}/rest/v1/`, {
    headers: { apikey: key, authorization: `Bearer ${key}`, accept: "application/openapi+json" },
  });
  if (!response.ok) throw new Error(`PostgREST schema request failed (${response.status})`);
  const schema = await response.json();
  const paths = schema.paths ?? {};
  const definitions = schema.definitions ?? schema.components?.schemas ?? {};

  console.log(`\nSchema drift check\n  target: ${url}\n`);

  const missing = [];
  for (const [migration, kind, target, detail, why] of EXPECTATIONS) {
    let ok = false;
    if (kind === "table") ok = Boolean(paths[`/${target}`]);
    else if (kind === "column") ok = Boolean(definitions[target]?.properties?.[detail]);
    else ok = Boolean(paths[`/rpc/${target}`]);

    const label = kind === "column" ? `${target}.${detail}` : target;
    if (ok) {
      console.log(`  ok       ${migration}  ${kind.padEnd(6)} ${label}`);
    } else {
      console.log(`  MISSING  ${migration}  ${kind.padEnd(6)} ${label}   <- ${why}`);
      missing.push({ migration, label, why });
    }
  }

  for (const [signature, procedure, args] of LEGACY_PAYMENT_RESERVATIONS) {
    let outcome;
    try {
      outcome = await callRpc(url, key, procedure, args);
    } catch { /* reported as drift below */ }
    if (outcome?.outcome === "operation_identity_required") {
      console.log(`  ok       0030  rpc    ${signature}`);
    } else {
      console.log(`  MISSING  0030  rpc    ${signature}   <- operation_identity_required`);
      missing.push({ migration: "0030", label: signature, why: "legacy reservation is not fail-closed" });
    }
  }
  let reservationVersion;
  try { reservationVersion = await callRpc(url, key, "payment_reservation_integrity_version", {}); } catch { /* drift */ }
  if (reservationVersion !== 30) {
    missing.push({ migration: "0030", label: "payment_reservation_integrity_version", why: "version marker is not 30" });
  }
  for (const [migration, procedure, expected] of INTEGRITY_VERSIONS) {
    let actual;
    try { actual = await callRpc(url, key, procedure, {}); } catch { /* drift */ }
    if (actual === expected) {
      console.log(`  ok       ${migration}  rpc    ${procedure} = ${expected}`);
    } else {
      console.log(`  MISSING  ${migration}  rpc    ${procedure}   <- version marker is not ${expected}`);
      missing.push({ migration, label: procedure, why: `version marker is not ${expected}` });
    }
  }

  if (missing.length === 0) {
    console.log(`\nNo drift. The live schema has everything the app writes.\n`);
    process.exit(0);
  }

  const migrations = [...new Set(missing.map((m) => m.migration))].sort();
  console.log(`\n${missing.length} missing across migration(s): ${migrations.join(", ")}`);
  console.log(`\nApply the corresponding files from supabase/migrations/ in the Supabase SQL editor:`);
  for (const m of migrations) console.log(`  supabase/migrations/${m}_*.sql`);
  console.log("");
  process.exit(1);
}

async function callRpc(url, key, procedure, args) {
  const response = await fetch(`${url}/rest/v1/rpc/${procedure}`, {
    method: "POST",
    headers: { apikey: key, authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify(args),
  });
  if (!response.ok) throw new Error(`${procedure} failed (${response.status})`);
  return response.json();
}

main().catch((error) => {
  console.error("\ndrift check aborted:", error.message);
  process.exit(1);
});
