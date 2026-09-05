import assert from "node:assert/strict";
import { test } from "node:test";
import { loadTsModule } from "./helpers/load-ts-module.mjs";

const access = await loadTsModule(new URL("../src/lib/access-model.ts", import.meta.url));

const CREATOR = "0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const MEMBER = "0xBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

test("a free channel is valid without any paid plans", () => {
  assert.deepEqual(access.validateChannelPlans([]), { ok: true, value: [] });
});

test("one-time permanent and fixed-duration plan terms normalize their nullable fields", () => {
  assert.deepEqual(
    access.validatePlan({ billingKind: "one_time", durationKind: "permanent", amountUsdcUnits: 500000n }),
    {
      ok: true,
      value: {
        billingKind: "one_time",
        durationKind: "permanent",
        durationDays: null,
        interval: null,
        amountUsdcUnits: 500000n,
      },
    },
  );
  assert.deepEqual(
    access.validatePlan({ billingKind: "one_time", durationKind: "fixed", durationDays: 14, amountUsdcUnits: 1000000 }),
    {
      ok: true,
      value: {
        billingKind: "one_time",
        durationKind: "fixed",
        durationDays: 14,
        interval: null,
        amountUsdcUnits: 1000000n,
      },
    },
  );
});

test("monthly and annual plans are recurring terms without one-time duration fields", () => {
  for (const interval of ["monthly", "annual"]) {
    assert.deepEqual(
      access.validatePlan({ billingKind: "recurring", interval, amountUsdcUnits: 2500000n }),
      {
        ok: true,
        value: {
          billingKind: "recurring",
          durationKind: null,
          durationDays: null,
          interval,
          amountUsdcUnits: 2500000n,
        },
      },
    );
  }
});

test("plan validation rejects contradictory duration and interval fields", () => {
  assert.deepEqual(
    access.validatePlan({ billingKind: "recurring", interval: "monthly", durationDays: 30, amountUsdcUnits: 500000n }),
    { ok: false, error: "recurring_plan_has_duration" },
  );
  assert.deepEqual(
    access.validatePlan({ billingKind: "one_time", durationKind: "fixed", durationDays: 30, interval: "monthly", amountUsdcUnits: 500000n }),
    { ok: false, error: "one_time_plan_has_interval" },
  );
  assert.deepEqual(
    access.validatePlan({ billingKind: "one_time", durationKind: "permanent", durationDays: 30, amountUsdcUnits: 500000n }),
    { ok: false, error: "permanent_plan_has_duration" },
  );
});

test("fixed durations fit the PostgreSQL integer column exactly", () => {
  assert.equal(access.validatePlan({ billingKind: "one_time", durationKind: "fixed", durationDays: 2147483647, amountUsdcUnits: 1n }).ok, true);
  assert.deepEqual(
    access.validatePlan({ billingKind: "one_time", durationKind: "fixed", durationDays: 2147483648, amountUsdcUnits: 1n }),
    { ok: false, error: "invalid_duration_days" },
  );
});

test("plan amounts are positive exact USDC base-unit integers", () => {
  for (const amountUsdcUnits of [0n, -1n, 0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, Infinity, "500000"]) {
    assert.equal(
      access.validatePlan({ billingKind: "one_time", durationKind: "permanent", amountUsdcUnits }).ok,
      false,
      `expected ${String(amountUsdcUnits)} to be rejected`,
    );
  }
  assert.equal(
    access.validatePlan({ billingKind: "one_time", durationKind: "permanent", amountUsdcUnits: Number.MAX_SAFE_INTEGER }).ok,
    true,
  );
});

test("USDC units fit PostgreSQL bigint and round-trip through JSON as decimal strings", () => {
  const max = 9223372036854775807n;
  assert.equal(
    access.validatePlan({ billingKind: "one_time", durationKind: "permanent", amountUsdcUnits: max }).ok,
    true,
  );
  assert.deepEqual(
    access.validatePlan({ billingKind: "one_time", durationKind: "permanent", amountUsdcUnits: max + 1n }),
    { ok: false, error: "invalid_amount_usdc_units" },
  );

  const encoded = access.serializeUsdcUnitsDto(max);
  assert.deepEqual(encoded, { ok: true, value: "9223372036854775807" });
  assert.equal(JSON.stringify({ amountUsdcUnits: encoded.value }), '{"amountUsdcUnits":"9223372036854775807"}');
  assert.deepEqual(access.parseUsdcUnitsDto(JSON.parse(JSON.stringify(encoded.value))), { ok: true, value: max });
  for (const invalid of ["01", "+1", "1.0", "0", "9223372036854775808", 1, null]) {
    assert.equal(access.parseUsdcUnitsDto(invalid).ok, false);
  }
});

test("content policies require a positive price exactly when one-time sale is included", () => {
  for (const policy of ["one_time_only", "members_or_one_time"]) {
    assert.equal(access.validateContentPolicy({ resourceKind: "vod", policy }).ok, false);
    assert.equal(access.validateContentPolicy({ resourceKind: "vod", policy, amountUsdcUnits: 0n }).ok, false);
    assert.equal(access.validateContentPolicy({ resourceKind: "vod", policy, amountUsdcUnits: 500000n }).ok, true);
  }
  for (const policy of ["public", "members_only"]) {
    assert.deepEqual(access.validateContentPolicy({ resourceKind: "vod", policy }), {
      ok: true,
      value: { resourceKind: "vod", policy, amountUsdcUnits: null, includesReplay: null },
    });
    assert.equal(access.validateContentPolicy({ resourceKind: "vod", policy, amountUsdcUnits: 500000n }).ok, false);
  }
});

test("replay settings are accepted only for livestreams", () => {
  assert.deepEqual(
    access.validateContentPolicy({ resourceKind: "livestream", policy: "one_time_only", amountUsdcUnits: 500000n }),
    {
      ok: true,
      value: { resourceKind: "livestream", policy: "one_time_only", amountUsdcUnits: 500000n, includesReplay: true },
    },
  );
  assert.equal(
    access.validateContentPolicy({ resourceKind: "vod", policy: "public", includesReplay: true }).ok,
    false,
  );
});

test("wallet normalization is strict and validators return canonical lowercase owners", () => {
  assert.deepEqual(access.normalizeWalletAddress(CREATOR), { ok: true, value: CREATOR.toLowerCase() });
  assert.deepEqual(access.normalizeWalletAddress("0xshort"), { ok: false, error: "invalid_wallet_address" });

  assert.deepEqual(
    access.validateChannelAccessGrant({
      id: "grant-1",
      creatorId: CREATOR,
      memberWallet: MEMBER,
      sourcePlanId: "plan-1",
      sourcePlanRevision: 2,
      sourcePaymentId: "payment-1",
      grantKind: "permanent",
      startsAt: "2026-08-30T00:00:00.000Z",
      expiresAt: null,
    }),
    {
      ok: true,
      value: {
        id: "grant-1",
        creatorId: CREATOR.toLowerCase(),
        memberWallet: MEMBER.toLowerCase(),
        sourcePlanId: "plan-1",
        sourcePlanRevision: 2,
        sourcePaymentId: "payment-1",
        grantKind: "permanent",
        startsAt: "2026-08-30T00:00:00.000Z",
        expiresAt: null,
      },
    },
  );
});

test("content entitlements are scoped to exactly one normalized buyer and resource", () => {
  assert.deepEqual(
    access.validateContentEntitlement({
      id: "entitlement-1",
      buyerWallet: MEMBER,
      creatorId: CREATOR,
      resourceKind: "vod",
      resourceId: "vod-1",
      sourceOfferRevision: 3,
      sourcePaymentId: "payment-2",
      settledAt: "2026-08-30T00:00:00.000Z",
    }),
    {
      ok: true,
      value: {
        id: "entitlement-1",
        buyerWallet: MEMBER.toLowerCase(),
        creatorId: CREATOR.toLowerCase(),
        resourceKind: "vod",
        resourceId: "vod-1",
        sourceOfferRevision: 3,
        sourcePaymentId: "payment-2",
        settledAt: "2026-08-30T00:00:00.000Z",
      },
    },
  );
});

test("timestamps require real RFC3339 dates with an explicit timezone and normalize to UTC", () => {
  const grant = access.validateChannelAccessGrant({
    id: "grant-2",
    creatorId: CREATOR,
    memberWallet: MEMBER,
    sourcePlanId: "plan-1",
    sourcePlanRevision: 1,
    sourcePaymentId: "payment-3",
    grantKind: "fixed_term",
    startsAt: "2026-08-30T01:30:00+01:30",
    expiresAt: "2026-09-01T02:00:00+02:00",
  });
  assert.equal(grant.ok, true);
  assert.equal(grant.value.startsAt, "2026-08-30T00:00:00.000Z");
  assert.equal(grant.value.expiresAt, "2026-09-01T00:00:00.000Z");

  for (const startsAt of [
    "2026-08-30T00:00:00",
    "2026-02-30T00:00:00Z",
    "2026-13-01T00:00:00Z",
    "2026-01-01 00:00:00Z",
    "not-a-date",
  ]) {
    assert.deepEqual(
      access.validateChannelAccessGrant({
        id: "grant-bad",
        creatorId: CREATOR,
        memberWallet: MEMBER,
        sourcePlanId: "plan-1",
        sourcePlanRevision: 1,
        sourcePaymentId: "payment-bad",
        grantKind: "permanent",
        startsAt,
        expiresAt: null,
      }),
      { ok: false, error: "invalid_grant_start" },
    );
  }

  const entitlement = access.validateContentEntitlement({
    id: "entitlement-offset",
    buyerWallet: MEMBER,
    creatorId: CREATOR,
    resourceKind: "vod",
    resourceId: "vod-1",
    sourceOfferRevision: 1,
    sourcePaymentId: "payment-4",
    settledAt: "2026-08-30T01:00:00+01:00",
  });
  assert.equal(entitlement.ok, true);
  assert.equal(entitlement.value.settledAt, "2026-08-30T00:00:00.000Z");
});

test("normalized timestamps stay within four-digit RFC3339 years and revalidate idempotently", () => {
  for (const settledAt of [
    "9999-12-31T23:59:59-23:59",
    "0001-01-01T00:00:00+23:59",
  ]) {
    assert.deepEqual(
      access.validateContentEntitlement({
        id: "entitlement-boundary",
        buyerWallet: MEMBER,
        creatorId: CREATOR,
        resourceKind: "vod",
        resourceId: "vod-boundary",
        sourceOfferRevision: 1,
        sourcePaymentId: "payment-boundary",
        settledAt,
      }),
      { ok: false, error: "invalid_settled_at" },
    );
  }

  for (const settledAt of [
    "0001-01-01T00:00:00Z",
    "9999-12-31T23:59:59Z",
    "2026-08-30T01:00:00+01:00",
  ]) {
    const first = access.validateContentEntitlement({
      id: "entitlement-valid-boundary",
      buyerWallet: MEMBER,
      creatorId: CREATOR,
      resourceKind: "vod",
      resourceId: "vod-valid-boundary",
      sourceOfferRevision: 1,
      sourcePaymentId: "payment-valid-boundary",
      settledAt,
    });
    assert.equal(first.ok, true);
    assert.match(first.value.settledAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

    const second = access.validateContentEntitlement({ ...first.value });
    assert.deepEqual(second, first);
  }
});

test("every public validator rejects malformed unknown input without throwing", () => {
  const malformed = [null, undefined, 1, "bad", true, [], [null], { nested: { surprise: true } }];
  for (const value of malformed) {
    for (const validate of [
      access.validatePlan,
      access.validateContentPolicy,
      access.validateChannelAccessGrant,
      access.validateContentEntitlement,
    ]) {
      assert.doesNotThrow(() => validate(value));
      assert.equal(validate(value).ok, false);
    }
  }

  for (const value of [null, undefined, 1, "bad", true, { nested: { surprise: true } }]) {
    assert.doesNotThrow(() => access.validateChannelPlans(value));
    assert.equal(access.validateChannelPlans(value).ok, false);
  }
  assert.doesNotThrow(() => access.validateChannelPlans([null]));
  assert.equal(access.validateChannelPlans([null]).ok, false);
});
