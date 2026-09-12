import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadTsModule } from "./helpers/load-ts-module.mjs";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const policies = await loadTsModule(new URL("../src/lib/content-policies.ts", import.meta.url));

test("new resources snapshot the creator's channel default without creating a live dependency", () => {
  assert.equal(policies.inheritedContentPolicy(false), "public");
  assert.equal(policies.inheritedContentPolicy(true), "members_only");
  assert.deepEqual(policies.parseContentPolicyInput({}, { resourceKind: "vod", inheritedPolicy: "public" }), {
    ok: true,
    value: { policy: "public", amountUsdcUnits: null, includesReplay: null },
  });
  assert.deepEqual(policies.parseContentPolicyInput({}, { resourceKind: "livestream", inheritedPolicy: "members_only" }), {
    ok: true,
    value: { policy: "members_only", amountUsdcUnits: null, includesReplay: true },
  });
});

test("all four explicit policies validate exact one-time prices only when applicable", () => {
  for (const policy of ["public", "members_only"]) {
    assert.equal(policies.parseContentPolicyInput({ policy }, { resourceKind: "vod", inheritedPolicy: "public" }).ok, true);
    assert.equal(policies.parseContentPolicyInput({ policy, amountUsdcUnits: "1" }, { resourceKind: "vod", inheritedPolicy: "public" }).ok, false);
  }
  for (const policy of ["one_time_only", "members_or_one_time"]) {
    const parsed = policies.parseContentPolicyInput({ policy, amountUsdcUnits: "1250000" }, { resourceKind: "vod", inheritedPolicy: "public" });
    assert.equal(parsed.ok, true);
    assert.equal(parsed.value.amountUsdcUnits, 1250000n);
    assert.equal(policies.parseContentPolicyInput({ policy, amountUsdcUnits: "1.25" }, { resourceKind: "vod", inheritedPolicy: "public" }).ok, false);
    assert.equal(policies.parseContentPolicyInput({ policy }, { resourceKind: "vod", inheritedPolicy: "public" }).ok, false);
  }
});

test("replay promises are livestream-only and server-owned identities cannot be supplied", () => {
  assert.equal(policies.parseContentPolicyInput({ policy: "one_time_only", amountUsdcUnits: "500000", includesReplay: false }, { resourceKind: "livestream", inheritedPolicy: "public" }).value.includesReplay, false);
  assert.equal(policies.parseContentPolicyInput({ policy: "public", includesReplay: true }, { resourceKind: "vod", inheritedPolicy: "public" }).ok, false);
  for (const field of ["creatorId", "creator_id", "livestreamEventId", "livestream_event_id", "canonicalReplayId", "canonical_replay_id"]) {
    assert.equal(policies.parseContentPolicyInput({ policy: "public", [field]: "spoofed" }, { resourceKind: "livestream", inheritedPolicy: "public" }).ok, false);
  }
});

test("published revisions preserve immutable event identity and current canonical replay", () => {
  const next = policies.nextContentPolicyRevision({
    offerRevision: 3,
    livestreamEventId: "11111111-1111-4111-8111-111111111111",
    canonicalReplayId: "vod-old",
  }, {
    policy: "members_or_one_time",
    amountUsdcUnits: 2500000n,
    includesReplay: false,
  }, "livestream");
  assert.deepEqual(next, {
    offerRevision: 4,
    policy: "members_or_one_time",
    amountUsdcUnits: "2500000",
    includesReplay: false,
    livestreamEventId: "11111111-1111-4111-8111-111111111111",
    canonicalReplayId: "vod-old",
  });
});

test("database policy publication is revisioned, inherited on insert, and never retroactive", async () => {
  const sql = await read("supabase/migrations/0031_access_domains.sql");
  assert.match(sql, /create or replace function ensure_content_access_policy/i);
  assert.match(sql, /create trigger streams_content_access_policy_after_insert/i);
  assert.match(sql, /create trigger videos_content_access_policy_after_insert/i);
  assert.match(sql, /exists[\s\S]*channel_access_plans[\s\S]*status = 'active'/i);
  assert.match(sql, /create or replace function publish_content_access_policy/i);
  assert.match(sql, /max\(offer_revision\)[\s\S]*\+ 1/i);
  assert.match(sql, /set is_current = false/i);
  assert.doesNotMatch(sql.match(/create or replace function publish_content_access_policy[\s\S]*?\$\$;/i)?.[0] ?? "", /update\s+content_access_policies\s+set\s+policy\s*=/i);
});

test("canonical replay replacement is audited, retry-safe, and mirrors only promised ticket buyers", async () => {
  const sql = await read("supabase/migrations/0031_access_domains.sql");
  assert.match(sql, /create table if not exists content_replay_replacement_audit/i);
  assert.match(sql, /constraint content_replay_replacement_audit_event_scope foreign key[\s\S]*\(creator_id, livestream_resource_id, livestream_event_id\)[\s\S]*references livestream_access_events\(creator_id, resource_id, id\)/i);
  const fn = sql.match(/create or replace function replace_content_canonical_replay[\s\S]*?\$\$;/i)?.[0] ?? "";
  assert.match(fn, /pg_advisory_xact_lock/i);
  assert.match(fn, /includes_replay = true/i);
  assert.match(fn, /source_offer_revision/i);
  assert.match(fn, /paid_users/i);
  assert.match(fn, /access_feature_state/i);
  assert.match(fn, /legacy_rollback_closed/i);
  assert.match(fn, /disabled = true/i);
  assert.match(fn, /content_replay_replacement_audit/i);
  assert.doesNotMatch(fn, /product|commerce_entitlement/i);
});

test("policy API derives ownership server-side and exposes only the narrow policy projection", async () => {
  const source = await read("src/app/api/content/[kind]/[resourceId]/policy/route.ts");
  assert.match(source, /resolveOwner/);
  assert.match(source, /publish_content_access_policy/);
  assert.match(source, /replace_content_canonical_replay/);
  assert.match(source, /matchesAny\(owner\.walletAddresses/);
  assert.doesNotMatch(source, /creatorId:\s*record|creator_id:\s*record/);
  // Compare mode reads the legacy paid-user mirror server-side, but the public
  // policy projection must never serialize it or any buyer/payout identity.
  assert.match(source, /paid_users/);
  const projection = source.match(/function publicPolicy[\s\S]*?\n}/)?.[0] ?? "";
  assert.doesNotMatch(projection, /payout|paid_users|buyer_address/);
});

test("creator forms show inherited default first and only reveal applicable price and replay controls", async () => {
  const source = (await Promise.all([
    read("src/components/dashboard/StreamsManager.tsx"),
    read("src/components/dashboard/VideoManager.tsx"),
    read("src/app/dashboard/broadcast/page.tsx"),
    read("src/components/dashboard/ContentPolicyControls.tsx"),
  ])).join("\n");
  for (const label of ["Channel default", "Public", "Members only", "One-time purchase", "Members or one-time purchase"]) {
    assert.match(source, new RegExp(label));
  }
  assert.match(source, /includesReplay/);
  assert.match(source, /Replay included/);
  assert.match(source, /one_time_only|members_or_one_time/);
});

test("the broadcast studio uses canonical policies and status-only writes cannot mutate legacy access fields", async () => {
  const [broadcast, streamRoute, videoRoute] = await Promise.all([
    read("src/app/dashboard/broadcast/page.tsx"),
    read("src/app/api/stream/route.ts"),
    read("src/app/api/videos/[playbackId]/route.ts"),
  ]);
  assert.match(broadcast, /ContentPolicyControls/);
  assert.match(broadcast, /contentPolicyRequest/);
  assert.doesNotMatch(broadcast, /<option value="(?:free|one-time|monthly)"/);
  assert.match(streamRoute, /content_policy_required/);
  assert.match(videoRoute, /content_policy_required/);
});

test("mock replay replacement follows the replay action before policy parsing", async () => {
  const source = await read("src/app/api/content/[kind]/[resourceId]/policy/route.ts");
  const mockBranch = source.match(/if \(!db\)[\s\S]*?\n  }\n\n  const resource/)?.[0] ?? "";
  assert.match(mockBranch, /replace_canonical_replay/);
  assert.match(mockBranch, /canonicalReplayId/);
});

test("superseded replay VODs are excluded from token issuance", async () => {
  const source = await read("src/app/api/livepeer/playback/[playbackId]/route.ts");
  assert.match(source, /mode === "vod"[\s\S]*\.eq\("disabled", false\)/);
});
