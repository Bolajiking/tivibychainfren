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
