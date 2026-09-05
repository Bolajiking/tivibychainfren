import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadTsModule } from "./helpers/load-ts-module.mjs";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const plans = await loadTsModule(new URL("../src/lib/channel-plans.ts", import.meta.url));

const PERMANENT = {
  name: "Forever access",
  description: "One payment",
  billingKind: "one_time",
  durationKind: "permanent",
  amountUsdcUnits: "5000000",
};

test("free channels need no plan and plan inputs use exact integer USDC units", () => {
  assert.deepEqual(plans.parseChannelPlanInput(PERMANENT), {
    ok: true,
    value: {
      name: "Forever access",
      description: "One payment",
      billingKind: "one_time",
      durationKind: "permanent",
      durationDays: null,
      interval: null,
      amountUsdcUnits: 5000000n,
    },
  });
  assert.equal(plans.parseChannelPlanInput({ ...PERMANENT, amountUsdcUnits: "5.25" }).ok, false);
  assert.equal(plans.parseChannelPlanInput({ ...PERMANENT, creatorId: "0xevil" }).ok, false);
  assert.equal(plans.parseChannelPlanInput({ ...PERMANENT, payoutRecipient: "0xevil" }).ok, false);
});

test("permanent, fixed, monthly, and annual inputs normalize without contradictory fields", () => {
  assert.equal(plans.parseChannelPlanInput({ ...PERMANENT, durationKind: "fixed", durationDays: 45 }).value.durationDays, 45);
  assert.equal(plans.parseChannelPlanInput({ ...PERMANENT, durationKind: "fixed", durationDays: 2147483648 }).ok, false);
  for (const interval of ["monthly", "annual"]) {
    const result = plans.parseChannelPlanInput({
      name: `${interval} membership`, billingKind: "recurring", interval, amountUsdcUnits: "9000000",
    });
    assert.equal(result.ok, true);
    assert.equal(result.value.interval, interval);
    assert.equal(result.value.durationKind, null);
  }
});

test("public projection exposes active terms only and fails recurring plans closed", () => {
  const rows = [
    plans.planInputToRow(plans.parseChannelPlanInput(PERMANENT).value, {
      creatorId: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      payoutRecipient: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      planId: "11111111-1111-4111-8111-111111111111",
      revision: 1,
    }),
    plans.planInputToRow(plans.parseChannelPlanInput({
      name: "Monthly", billingKind: "recurring", interval: "monthly", amountUsdcUnits: "1000000",
    }).value, {
      creatorId: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      payoutRecipient: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      planId: "22222222-2222-4222-8222-222222222222",
      revision: 1,
    }),
  ];
  const hiddenRecurring = plans.toPublicChannelPlans(rows, { recurringCheckoutAvailable: false });
  assert.equal(hiddenRecurring.length, 1);
  assert.equal(hiddenRecurring[0].amountUsdcUnits, "5000000");
  assert.equal("creatorId" in hiddenRecurring[0], false);
  assert.equal("payoutRecipient" in hiddenRecurring[0], false);
  assert.equal(plans.toPublicChannelPlans(rows, { recurringCheckoutAvailable: true }).length, 2);
  assert.equal(plans.toPublicChannelPlans(rows.map((row) => ({ ...row, status: "archived" })), { recurringCheckoutAvailable: true }).length, 0);
});

test("plan mutations are creator-authenticated, owner-scoped, and server-own identity and recipient", async () => {
  const [collection, item] = await Promise.all([
    read("src/app/api/channels/[username]/plans/route.ts"),
    read("src/app/api/channels/[username]/plans/[planId]/route.ts"),
  ]);
  for (const source of [collection, item]) {
    assert.match(source, /resolveOwner/);
    assert.match(source, /creator\.creatorId\.toLowerCase\(\) !== owner\.walletAddress/);
    assert.match(source, /owner\.walletAddress/);
    assert.doesNotMatch(source, /payoutRecipient:\s*(record|body)|creatorId:\s*(record|body)/);
  }
  assert.match(collection, /randomUUID/);
  assert.match(collection, /publish_channel_access_plan/);
  assert.match(collection, /archive_all_channel_access_plans/);
  assert.match(collection, /change_creator_payout_recipient/);
  assert.match(collection, /owner\.walletAddresses/);
  assert.match(item, /publish_channel_access_plan/);
  assert.match(item, /archive_channel_access_plan/);
});

test("database functions publish immutable revisions and archive without deleting accepted terms", async () => {
  const sql = await read("supabase/migrations/0031_access_domains.sql");
  assert.match(sql, /create or replace function publish_channel_access_plan/i);
  assert.match(sql, /pg_advisory_xact_lock/i);
  assert.match(sql, /max\(revision\)[\s\S]*\+ 1/i);
  assert.match(sql, /insert into channel_access_plans/i);
  assert.match(sql, /payout_recipient[\s\S]*p_payout_recipient/i);
  assert.match(sql, /create or replace function archive_channel_access_plan/i);
  assert.match(sql, /create or replace function archive_all_channel_access_plans/i);
  assert.match(sql, /create or replace function change_creator_payout_recipient/i);
  assert.match(sql, /creator_payout_settings/i);
  assert.match(sql, /channel_access_plans_one_active_revision_idx/i);
  assert.match(sql, /invalid channel access plan lifecycle transition/i);
  assert.match(sql, /update channel_access_plans[\s\S]*status = 'archived'/i);
  assert.doesNotMatch(sql.match(/create or replace function archive_channel_access_plan[\s\S]*?\$\$;/i)?.[0] ?? "", /delete from channel_access_plans/i);
});

test("database verification proves revisions, payout changes, exact units, and free-channel archival", async () => {
  const checker = await read("scripts/access-migration-check.mjs");
  assert.match(checker, /plan revision or payout-recipient revisioning mismatch/);
  assert.match(checker, /plan list did not preserve exact USDC units/);
  assert.match(checker, /free-channel archive did not atomically retire active plans/);
  assert.match(checker, /direct client function execution privilege remains/);
});

test("monetization UI presents free and one-time choices while recurring remains honestly unavailable", async () => {
  const source = await read("src/components/dashboard/MonetizationDashboard.tsx");
  for (const label of ["Keep channel free", "One-time permanent", "One-time fixed duration", "Monthly", "Annual"]) {
    assert.match(source, new RegExp(label));
  }
  assert.match(source, /Automatic renewal isn(?:'|&apos;)t available yet/);
  assert.match(source, /recurringCheckoutAvailable/);
  assert.match(source, /plansLoadState/);
  assert.match(source, /planLoadRevision/);
  assert.match(source, /const mutationRevision = \+\+planLoadRevision\.current/);
  assert.match(source, /planLoadRevision\.current === mutationRevision/);
  assert.match(source, /activePlanOwnerKey\.current === mutationOwnerKey/);
  assert.match(source, /setPlans\(\[\]\)/);
  assert.match(source, /Confirm free access/);
  assert.match(source, /Existing paid access remains intact/);
  assert.doesNotMatch(source, /updateCreatorStream/);
});

test("legacy paid-channel checkout is honestly presented as a fixed pass, never recurring", async () => {
  const sources = await Promise.all([
    "src/components/money/UnlockGate.tsx",
    "src/components/dashboard/StreamsManager.tsx",
    "src/components/dashboard/VideoManager.tsx",
    "src/app/dashboard/broadcast/page.tsx",
    "src/components/ui/Badges.tsx",
  ].map(read));
  const visible = sources.join("\n");
  assert.match(visible, /does not renew automatically/);
  assert.match(visible, /30-day channel pass/);
  assert.match(visible, /30-DAY PASS/);
  assert.doesNotMatch(visible, /\/mo|Cancel anytime|Confirm membership|Membership active|<option value="monthly">Monthly<\/option>|MONTHLY/);
});
