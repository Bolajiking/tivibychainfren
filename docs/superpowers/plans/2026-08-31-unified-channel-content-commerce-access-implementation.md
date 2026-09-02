# Unified Channel, Content, and Store Access Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the overloaded subscription/store access model with creator-controlled Base USDC channel plans, exact-scope content entitlements, and an isolated physical/digital Store.

**Architecture:** Add the new access records and a single server-side resolver alongside the legacy model, migrate and dual-write during a bounded rollback window, then switch playback and UI reads to the new model. Keep one-time payment settlement on the hardened Privy/Base transfer rail; add recurring Base Account Spend Permissions only behind a fail-closed capability check. Store orders remain a separate commerce domain and can never authorize playback.

**Tech Stack:** Next.js App Router, React 19, TypeScript, Supabase/Postgres with RLS and RPC settlement, Privy embedded wallets, Base mainnet USDC, Base Account Spend Permissions/CDP, Livepeer JWT playback, Node test runner.

---

## File map

- `supabase/migrations/0031_access_domains.sql`: new follow, plan, grant, content-policy, entitlement, migration-audit, and compatibility structures.
- `supabase/migrations/0032_access_settlement.sql`: one-time plan/content quote and atomic settlement functions plus legacy mirrors.
- `supabase/migrations/0033_recurring_access.sql`: recurring agreements, attempts, locking, lifecycle constraints, and renewal settlement.
- `supabase/migrations/0034_store_scope_cleanup.sql`: archive legacy Store membership/live products, reject non-physical/digital Store writes, and remove subscriber gating.
- `src/lib/access-model.ts`: shared access-policy, plan, grant, and entitlement types plus pure validation.
- `src/lib/access-resolver.ts`: authoritative pure playback decision and reason codes.
- `src/lib/access-repository.ts`: server-only narrow Supabase reads for the resolver.
- `src/lib/channel-plans.ts`: creator plan input parsing and immutable revision rules.
- `src/lib/content-policies.ts`: resource policy parsing, inherited defaults, price/replay validation.
- `src/lib/recurring-access.ts`: agreement state machine, renewal windows, grace and transition rules.
- `src/lib/base-spend-permissions.ts`: narrow Base permission construction/verification adapter; no secrets or provider payloads cross into UI code.
- `src/app/api/channels/[username]/follow/route.ts`: free-follow writes only.
- `src/app/api/channels/[username]/plans/route.ts`: plan list/create endpoints.
- `src/app/api/channels/[username]/plans/[planId]/route.ts`: revision/archive endpoint.
- `src/app/api/channels/[username]/access/route.ts`: viewer access summary and transition endpoint.
- `src/app/api/content/[kind]/[resourceId]/policy/route.ts`: creator content-policy reads/writes.
- `src/app/api/payments/quote/route.ts`: quote channel plans and content offers without trusting client price/recipient.
- `src/app/api/payments/settle/route.ts`: dispatch atomic settlement by exact quoted scope.
- `src/app/api/memberships/agreements/route.ts`: recurring agreement authorization and status.
- `src/app/api/memberships/agreements/[agreementId]/cancel/route.ts`: server-disable then onchain-revoke cancellation.
- `src/app/api/internal/memberships/renew/route.ts`: authenticated worker entry point.
- `vercel.json`: production cron schedules for payment reconciliation and membership renewal.
- `.github/workflows/access-integration.yml`: required release integration gate that cannot skip the unified access story.
- `src/app/api/livepeer/playback/[playbackId]/route.ts`: new resolver only; no Store reads.
- `src/components/dashboard/MonetizationDashboard.tsx`: free/one-time/monthly/annual plan management.
- `src/components/dashboard/StoreManager.tsx`: physical/digital only; no subscriber-only control or playback resource binding.
- `src/components/money/UnlockGate.tsx`: render only configured membership/content purchase choices.
- `src/components/money/PurchaseSheet.tsx`: exact plan/content/store checkout copy and balance labels.
- `src/components/wallet/WalletSheet.tsx`: separated channel, content, digital-good, and physical-order purchase groups.
- `src/lib/creator-products.ts`, `src/lib/commerce.ts`, `src/lib/db/map.ts`, `src/lib/types.ts`: physical/digital Store contracts only.
- `scripts/access-migration-check.mjs`: migration/quarantine/dual-read invariants.
- `scripts/recurring-mainnet-preflight.mjs`: fail-closed provider, wallet, permission, paymaster, and sandbox renewal checks.
- `tests/access-model.test.mjs`, `tests/access-resolver.test.mjs`, `tests/channel-plans.test.mjs`, `tests/content-policies.test.mjs`, `tests/recurring-access.test.mjs`, `tests/store-scope.test.mjs`, `tests/access-migrations.test.mjs`: domain tests.

### Task 1: Verify and checkpoint the Base payment baseline

**Files:**
- Modify only if a baseline test fails: current dirty payment files shown by `git status`
- Test: `tests/mainnet-payments.test.mjs`
- Test: `tests/commerce.test.mjs`

- [ ] **Step 1: Capture the dirty baseline without discarding any existing change**

Run: `git status --short && git diff --check`
Expected: payment-hardening files are preserved and no whitespace errors are reported.

- [ ] **Step 2: Run the focused payment tests**

Run: `node --test tests/mainnet-payments.test.mjs tests/commerce.test.mjs tests/commerce-db-integration.test.mjs`
Expected: PASS. If a test fails, fix only the proven baseline regression before proceeding.

- [ ] **Step 3: Run static verification**

Run: `npm run typecheck && npm run lint`
Expected: PASS.

- [ ] **Step 4: Checkpoint the existing payment work separately**

Run: `git add .env.example CLAUDE.md package.json package-lock.json scripts/commerce-db-integration.mjs scripts/payment-mainnet-preflight.mjs scripts/schema-drift-check.mjs src/app/api/payments/quote/route.ts src/app/api/payments/settle/route.ts src/app/api/payments/transfer/route.ts src/app/providers.tsx src/components/wallet/WalletSheet.tsx src/lib/auth/PrivyBridge.tsx src/lib/auth/SessionBridge.tsx src/lib/auth/privy-bridge.ts src/lib/config.ts src/lib/payment-recovery.ts src/lib/payment-settlement.ts src/lib/payments.ts src/lib/payments/PaymentRecoveryBridge.tsx src/lib/payments/balance.ts src/lib/payments/refresh.ts src/lib/payments/verify.ts src/lib/store/session.ts src/lib/usePaymentFlow.ts tests/commerce.test.mjs tests/mainnet-payments.test.mjs tsconfig.json eslint.config.mjs supabase/migrations/0022_mainnet_payment_safety.sql && git commit -m "fix: harden Base mainnet payment settlement"`
Expected: a dedicated baseline commit that does not contain the access-domain implementation.

### Task 2: Add pure access-domain contracts

**Files:**
- Create: `src/lib/access-model.ts`
- Create: `tests/access-model.test.mjs`
- Modify: `src/lib/types.ts`

- [ ] **Step 1: Write failing validation tests**

Cover: free channel with no plans; permanent/fixed/monthly/annual plans; contradictory duration/interval fields; integer USDC units; content policies requiring prices only when one-time sale is present; replay settings only on live events; normalized wallet addresses.

```js
assert.deepEqual(access.validatePlan({ billingKind: "one_time", durationKind: "permanent", amountUsdcUnits: 500000n }).ok, true);
assert.equal(access.validatePlan({ billingKind: "recurring", interval: "monthly", durationDays: 30, amountUsdcUnits: 500000n }).ok, false);
assert.equal(access.validateContentPolicy({ policy: "one_time_only", amountUsdcUnits: 0n }).ok, false);
```

- [ ] **Step 2: Verify the tests fail**

Run: `node --test tests/access-model.test.mjs`
Expected: FAIL because `src/lib/access-model.ts` is absent.

- [ ] **Step 3: Implement the minimal contracts**

Define `ChannelPlanBillingKind`, `ChannelGrantKind`, `ContentAccessPolicy`, `ResourceKind`, `PlanRevision`, `ChannelAccessGrant`, and `ContentEntitlement`. Validators return narrow `{ok,value}`/`{ok:false,error}` results and never accept floating-point settlement amounts.

- [ ] **Step 4: Verify and commit**

Run: `node --test tests/access-model.test.mjs && npm run typecheck`
Expected: PASS.

Run: `git add src/lib/access-model.ts src/lib/types.ts tests/access-model.test.mjs && git commit -m "feat: define scoped access domains"`

### Task 3: Add the access-domain schema and safe migration

**Files:**
- Create: `supabase/migrations/0031_access_domains.sql`
- Create: `scripts/access-migration-check.mjs`
- Create: `tests/access-migrations.test.mjs`
- Modify: `scripts/schema-drift-check.mjs`
- Modify: `package.json`

- [ ] **Step 1: Write failing schema-contract tests**

Assert the migration creates `channel_follows`, `channel_access_plans`, `channel_access_grants`, `content_access_policies`, `content_entitlements`, and `access_migration_quarantine`; enables RLS; revokes direct client mutations; normalizes wallet keys; and enforces unique source payments and creator/member relationships.

- [ ] **Step 2: Verify failure**

Run: `node --test tests/access-migrations.test.mjs`
Expected: FAIL because migration `0031` is absent.

- [ ] **Step 3: Implement additive tables and migration**

The migration must:

```sql
insert into channel_follows (creator_id, follower_address, created_at)
select lower(creator_id), lower(subscriber_address), min(created_at)
from subscriptions where view_mode = 'free'
group by lower(creator_id), lower(subscriber_address)
on conflict do nothing;
```

Map provable paid legacy rows to fixed/permanent grants, exact `paid_users` entries to resource entitlements, and ambiguous monthly/resource rows to `access_migration_quarantine` without granting new access. Add a feature-state row for `compare`, `new_reads`, and `legacy_rollback_closed` phases.

Map every existing stream and VOD `view_mode` to an explicit
`content_access_policies` revision: `free` becomes `public`, `one-time` becomes
`one_time_only` with its positive integer USDC price, and a provable creator
membership default becomes `members_only`. Any monthly row whose creator plan,
price, or intended override cannot be proved is quarantined as
`ambiguous_resource_policy` and remains on the patched legacy resolver until a
creator/admin resolves it; the migration must never guess a broader policy.

- [ ] **Step 4: Add live-database invariant checks**

`scripts/access-migration-check.mjs` must prove counts, duplicates, contradictory fields, quarantine totals, RLS presence, and no Store entitlement references in content tables. Add `npm run test:access-db`.

- [ ] **Step 5: Verify and commit**

Run: `node --test tests/access-migrations.test.mjs && npm run typecheck`
Expected: PASS.

Run: `git add supabase/migrations/0031_access_domains.sql scripts/access-migration-check.mjs scripts/schema-drift-check.mjs tests/access-migrations.test.mjs package.json package-lock.json && git commit -m "feat: add scoped access schema and migration"`

### Task 4: Build the authoritative access resolver

**Files:**
- Create: `src/lib/access-resolver.ts`
- Create: `src/lib/access-repository.ts`
- Create: `tests/access-resolver.test.mjs`
- Modify: `src/app/api/livepeer/playback/[playbackId]/route.ts`
- Modify: `src/lib/access.ts`

- [ ] **Step 1: Write the full failing access matrix**

Test owner, visitor, follower, permanent/fixed/recurring member, exact content buyer, other-content buyer, and Store buyer against `public`, `members_only`, `one_time_only`, and `members_or_one_time`. Include expired, grace, cancelled-at-period-end, replay-included, replay-excluded, and replaced-canonical-replay cases.

```js
assert.equal(resolve({ policy: "members_only", follows: [viewer] }).allowed, false);
assert.equal(resolve({ policy: "one_time_only", grants: [activeMember] }).allowed, false);
assert.equal(resolve({ policy: "members_or_one_time", entitlements: [exactPurchase] }).allowed, true);
assert.equal(resolve({ policy: "members_only", storeEntitlements: [viewer] }).allowed, false);
```

- [ ] **Step 2: Verify failure**

Run: `node --test tests/access-resolver.test.mjs`
Expected: FAIL because the resolver is absent.

- [ ] **Step 3: Implement the pure resolver and narrow repository**

Resolver order: creator ownership → public policy → exact resource/event entitlement → active channel grant when policy permits membership → deny. The repository resolves only the verified Privy canonical embedded wallet and reads no Store table or client wallet parameter.

- [ ] **Step 4: Switch playback to comparison mode**

Remove `findCommerceEntitlements()` and `hasCommercePlaybackAccess()` from the playback route. In compare phase, compute old/new decisions, emit only opaque divergence metadata, and authorize with the patched legacy decision. In new-read phase authorize only with the new resolver.

- [ ] **Step 5: Verify and commit**

Run: `node --test tests/access-resolver.test.mjs tests/protected-playback.test.mjs && npm run typecheck`
Expected: PASS and no playback route reference to `commerce_entitlements` or `product_private_resources`.

Run: `git add src/lib/access-resolver.ts src/lib/access-repository.ts src/lib/access.ts src/app/api/livepeer/playback/'[playbackId]'/route.ts tests/access-resolver.test.mjs tests/protected-playback.test.mjs && git commit -m "feat: centralize protected playback authorization"`

### Task 5: Separate free follows from paid access

**Files:**
- Modify: `src/app/api/channels/[username]/follow/route.ts`
- Modify: `src/lib/data.ts`
- Modify: `src/app/api/profile/route.ts`
- Modify: `src/lib/store/session.ts`
- Modify: `src/components/nav/Rails.tsx`
- Create: `tests/channel-follows.test.mjs`

- [ ] **Step 1: Write failing route/source tests**

Assert follow writes only `channel_follows`, is idempotent, never creates access, and follower/member counts are queried separately. Assert UI copy uses Followers/Members rather than ambiguous Subscribers.

- [ ] **Step 2: Verify failure**

Run: `node --test tests/channel-follows.test.mjs`
Expected: FAIL because the follow route still writes `subscriptions`.

- [ ] **Step 3: Implement free-follow reads/writes and compatibility dual-write**

Write the new follow and, only during rollback, an access-ineligible legacy `view_mode='free'` row in the same server transaction. The legacy playback resolver must explicitly reject free rows.

- [ ] **Step 4: Verify and commit**

Run: `node --test tests/channel-follows.test.mjs tests/profile.test.mjs && npm run typecheck`
Expected: PASS.

Run: `git add src/app/api/channels/'[username]'/follow/route.ts src/lib/data.ts src/app/api/profile/route.ts src/lib/store/session.ts src/components/nav/Rails.tsx tests/channel-follows.test.mjs && git commit -m "feat: separate followers from channel members"`

### Task 6: Implement creator-controlled channel plans

**Files:**
- Create: `src/lib/channel-plans.ts`
- Create: `src/app/api/channels/[username]/plans/route.ts`
- Create: `src/app/api/channels/[username]/plans/[planId]/route.ts`
- Modify: `src/components/dashboard/MonetizationDashboard.tsx`
- Create: `tests/channel-plans.test.mjs`

- [ ] **Step 1: Write failing plan/revision tests**

Test free channels, mixed one-time/recurring plans, permanent/fixed validation, monthly/annual validation, immutable accepted revisions, payout-recipient revisioning, archival, creator ownership, and plan list public projection.

- [ ] **Step 2: Verify failure**

Run: `node --test tests/channel-plans.test.mjs`
Expected: FAIL.

- [ ] **Step 3: Implement server-owned plan APIs**

All mutations require creator authentication. The server stores integer USDC units and canonical payout wallet, generates immutable revisions, and never accepts a client-supplied creator or recipient.

- [ ] **Step 4: Replace the single monthly-price panel**

Present `Keep channel free`, `One-time permanent`, `One-time fixed duration`, `Monthly`, and `Annual`. Show active/archived revisions and clearly label automatic renewal only when recurring capability is available.

- [ ] **Step 5: Verify and commit**

Run: `node --test tests/channel-plans.test.mjs && npm run typecheck && npm run lint`
Expected: PASS.

Run: `git add src/lib/channel-plans.ts src/app/api/channels/'[username]'/plans src/components/dashboard/MonetizationDashboard.tsx tests/channel-plans.test.mjs && git commit -m "feat: add creator-controlled channel plans"`

### Task 7: Add content policies, ticket scope, and replay promises

**Files:**
- Create: `src/lib/content-policies.ts`
- Create: `src/app/api/content/[kind]/[resourceId]/policy/route.ts`
- Modify: `src/components/dashboard/StreamsManager.tsx`
- Modify: `src/components/dashboard/VideoManager.tsx`
- Modify: `src/app/api/stream/route.ts`
- Modify: `src/app/api/videos/[playbackId]/route.ts`
- Create: `tests/content-policies.test.mjs`

- [ ] **Step 1: Write failing policy tests**

Cover inheritance at creation, no retroactive rewrite, four explicit policies, price requirements, live `includes_replay`, immutable event ID, one canonical replay, replacement audit, and preservation of settled replay promises.

- [ ] **Step 2: Verify failure**

Run: `node --test tests/content-policies.test.mjs`
Expected: FAIL.

- [ ] **Step 3: Implement policies and creator UI**

Store explicit policy/revision records. Creator forms show the inherited default first and reveal price/replay controls only when applicable. Existing resources change only through explicit resource edits or a confirmed bulk action.

When a canonical replay is first attached or explicitly replaced during the
rollback window, the same audited database transaction updates the event's
canonical replay identity and inserts every valid replay-included ticket buyer
into the new replay's legacy `paid_users` mirror. It archives the former replay
from token issuance. Tests prove the mirror is complete, retry-safe, and does
not grant detached uploads, highlights, or the superseded replay.

- [ ] **Step 4: Verify and commit**

Run: `node --test tests/content-policies.test.mjs tests/creator-videos.test.mjs && npm run typecheck`
Expected: PASS.

Run: `git add src/lib/content-policies.ts src/app/api/content src/components/dashboard/StreamsManager.tsx src/components/dashboard/VideoManager.tsx src/app/api/stream/route.ts src/app/api/videos/'[playbackId]'/route.ts tests/content-policies.test.mjs && git commit -m "feat: scope livestream and VOD access policies"`

### Task 8: Add exact-scope one-time checkout and settlement

**Files:**
- Create: `supabase/migrations/0032_access_settlement.sql`
- Modify: `src/app/api/payments/quote/route.ts`
- Modify: `src/app/api/payments/settle/route.ts`
- Modify: `src/lib/payment-settlement.ts`
- Modify: `src/lib/payments.ts`
- Create: `src/app/api/internal/payments/reconcile/route.ts`
- Create: `scripts/reconcile-pending-access.mjs`
- Create: `vercel.json`
- Create: `tests/access-settlement.test.mjs`

- [ ] **Step 1: Write failing settlement tests**

Prove immutable quote revision, canonical embedded-wallet payer, Base mainnet USDC token, exact recipient/amount, unique transaction, scope-specific grant, idempotent retry, fixed-term extension, permanent suppression, content exactness, and transactional legacy mirrors.

- [ ] **Step 2: Verify failure**

Run: `node --test tests/access-settlement.test.mjs`
Expected: FAIL.

- [ ] **Step 3: Implement server-owned quote kinds**

Use discriminated quote subjects: `channel_plan`, `content_offer`, `store_product`, and `tip`. Settlement dispatches to a subject-specific RPC; no path writes grants from Store products or Store orders from access plans.

- [ ] **Step 4: Implement atomic RPCs**

`settle_channel_access_intent` creates/extends the one active relationship and writes its eligible rollback mirror. `settle_content_access_intent` creates only the exact content entitlement and exact `paid_users` mirror. Both return durable prior outcomes on retry.

- [ ] **Step 5: Implement confirmed-payment provisioning recovery**

Persist `payment_confirmed`, `grant_pending`, `granted`, and terminal rejection
stages separately. The authenticated internal reconciliation route claims
confirmed/pending intents with `FOR UPDATE SKIP LOCKED`, independently rechecks
the stored Base transaction evidence, and calls the same idempotent scope RPC.
`scripts/reconcile-pending-access.mjs` invokes that route for local/operational
use. It must never ask the client to resend payment or create a second grant.
Tests cover crash-after-confirmation, concurrent recovery workers, durable prior
outcome, invalidated evidence, and successful UI-visible recovery.

Register `/api/internal/payments/reconcile` in `vercel.json` on a five-minute
schedule. The route supports Vercel Cron `GET`, requires an exact
`Authorization: Bearer ${CRON_SECRET}` comparison, rejects browser/user
credentials, uses the database claim lock, and returns only aggregate counts.
Deployment preflight must fail when `CRON_SECRET` or this schedule is absent.

- [ ] **Step 6: Verify and commit**

Run: `node --test tests/access-settlement.test.mjs tests/mainnet-payments.test.mjs && npm run typecheck`
Expected: PASS.

Run: `git add supabase/migrations/0032_access_settlement.sql src/app/api/payments/quote/route.ts src/app/api/payments/settle/route.ts src/app/api/internal/payments/reconcile/route.ts src/lib/payment-settlement.ts src/lib/payments.ts scripts/reconcile-pending-access.mjs tests/access-settlement.test.mjs && git commit -m "feat: settle and recover access by exact scope"`

### Task 9: Implement recurring Base membership agreements

**Files:**
- Create: `supabase/migrations/0033_recurring_access.sql`
- Create: `src/lib/recurring-access.ts`
- Create: `src/lib/base-spend-permissions.ts`
- Create: `src/app/api/memberships/agreements/route.ts`
- Create: `src/app/api/memberships/agreements/[agreementId]/cancel/route.ts`
- Create: `src/app/api/channels/[username]/access/route.ts`
- Create: `src/app/api/channels/[username]/plans/[planId]/retire/route.ts`
- Create: `src/app/api/internal/memberships/renew/route.ts`
- Modify: `vercel.json`
- Create: `scripts/recurring-mainnet-preflight.mjs`
- Create: `tests/recurring-access.test.mjs`

- [ ] **Step 1: Write failing lifecycle tests**

Test initial payment+permission activation, monthly/annual bounds, 13-month authorization cap, 30-day future-start authorization horizon, one agreement per creator/member, deterministic period idempotency, DB claim lock, exact permission fields, second-charge rejection, retry, seven-day grace, recovery from prior paid-through, expiry, cancellation pending, confirmed revocation, and no fallback recurring label. Also test fixed-to-recurring scheduling, fresh authorization when the start is more than 30 days away, monthly-to-annual and annual-to-monthly boundary changes without proration, permanent-access suppression/cancellation, and creator retirement of a legacy revision only at a paid-term boundary after at least 30 days' notice.

- [ ] **Step 2: Verify failure**

Run: `node --test tests/recurring-access.test.mjs`
Expected: FAIL.

- [ ] **Step 3: Implement the database state machine**

Use explicit states (`pending_authorization`, `scheduled`, `active`, `grace`, `cancellation_pending`, `cancelled`, `expired`, `blocked`) with constraints and state-transition RPCs. Renewal attempts are unique on `(agreement_id, period_start)` and transaction hash.

- [ ] **Step 4: Implement the narrow Base adapter**

The adapter builds/verifies fixed USDC token, payer, owner-spender, amount, period, start/end, permission hash and immutable creator recipient. Browser code receives no CDP credential, unrestricted wallet capability, or arbitrary charge fields.

- [ ] **Step 5: Implement worker, cancellation, and preflight**

The worker claims due rows, revalidates the linked Privy user binding and onchain permission, submits the exact accepted charge, verifies settlement independently, and advances the grant. Cancellation disables server renewal before attempting onchain revocation. Preflight fails closed unless provider configuration, paymaster, sandbox renewal and revocation all pass.

Register `/api/internal/memberships/renew` in `vercel.json` on a five-minute
schedule with the same `CRON_SECRET` authentication and aggregate-only
response. Tests prove unauthorized invocations fail, overlapping invocations
cannot double-charge, and a due agreement is charged by the scheduled route
without a user request. Production preflight verifies both cron registrations.

- [ ] **Step 6: Implement member plan transitions and legacy-plan retirement**

`channels/[username]/access/route.ts` returns the canonical viewer relationship
and accepts only a server-resolved target plan revision. It extends fixed terms
from the later of now/paid-through; queues fixed-to-recurring and cadence changes
at the existing boundary; creates no Spend Permission more than 30 days before
start; requests fresh consent inside that horizon; and cancels future renewal
when permanent access settles. A creator retirement operation records notice
at least 30 days before the paid-term boundary, stops new sales immediately,
and never shortens the current paid-through date or redirects its recipient.

- [ ] **Step 7: Verify and commit**

Run: `node --test tests/recurring-access.test.mjs && npm run typecheck && npm run lint`
Expected: PASS.

Run: `git add supabase/migrations/0033_recurring_access.sql src/lib/recurring-access.ts src/lib/base-spend-permissions.ts src/app/api/memberships src/app/api/channels/'[username]'/access/route.ts src/app/api/channels/'[username]'/plans/'[planId]'/retire/route.ts src/app/api/internal/memberships scripts/recurring-mainnet-preflight.mjs tests/recurring-access.test.mjs vercel.json package.json package-lock.json && git commit -m "feat: add bounded recurring Base memberships"`

### Task 10: Enforce physical/digital-only Store scope

**Files:**
- Create: `supabase/migrations/0034_store_scope_cleanup.sql`
- Modify: `src/lib/types.ts`
- Modify: `src/lib/creator-products.ts`
- Modify: `src/lib/commerce.ts`
- Modify: `src/lib/db/map.ts`
- Modify: `src/components/dashboard/StoreManager.tsx`
- Modify: `src/components/money/PurchaseSheet.tsx`
- Modify: `src/app/api/products/route.ts`
- Modify: `src/app/api/products/[productId]/route.ts`
- Modify: `supabase/seed.sql`
- Create: `tests/store-scope.test.mjs`
- Modify: `tests/commerce.test.mjs`
- Modify: `tests/creator-products.test.mjs`

- [ ] **Step 1: Write failing Store-boundary tests**

Assert only `physical|digital`, no `subsOnly`, no `membership|live`, no playback resource reference, physical finite inventory/repeat purchases/delivery, digital immutable private resource/non-repeatable/persistent library, and no Store path reads channel membership.

- [ ] **Step 2: Verify failure**

Run: `node --test tests/store-scope.test.mjs tests/commerce.test.mjs tests/creator-products.test.mjs`
Expected: FAIL on current membership/live/subscriber controls.

- [ ] **Step 3: Implement database cleanup and rejection**

Archive active `membership` and `live` Store products, remove featured pins, preserve orders/history, and quarantine linked live resources for explicit migration. Add constraints/triggers that reject new non-physical/digital fulfillment and force subscriber gating false.

- [ ] **Step 4: Simplify server and creator UI contracts**

Delete Store membership helpers and playback resource intents. The form offers `Physical item` and `Digital item` only. Physical shows inventory/repeat controls; digital shows protected upload/external HTTPS delivery configuration. No member-only checkbox appears.

- [ ] **Step 5: Verify and commit**

Run: `node --test tests/store-scope.test.mjs tests/commerce.test.mjs tests/creator-products.test.mjs tests/commerce-db-integration.test.mjs && npm run typecheck`
Expected: PASS and `rg 'membership|live|subsOnly|Subscribers only' src/components/dashboard/StoreManager.tsx src/lib/creator-products.ts` finds no Store access option.

Run: `git add supabase/migrations/0034_store_scope_cleanup.sql supabase/seed.sql src/lib/types.ts src/lib/creator-products.ts src/lib/commerce.ts src/lib/db/map.ts src/components/dashboard/StoreManager.tsx src/components/money/PurchaseSheet.tsx src/app/api/products tests/store-scope.test.mjs tests/commerce.test.mjs tests/creator-products.test.mjs && git commit -m "fix: isolate Store physical and digital goods"`

### Task 11: Complete viewer unlock and Purchases experiences

**Files:**
- Modify: `src/components/money/UnlockGate.tsx`
- Modify: `src/components/money/PurchaseSheet.tsx`
- Modify: `src/components/watch/LiveWatch.tsx`
- Modify: `src/components/watch/VodWatch.tsx`
- Modify: `src/components/wallet/WalletSheet.tsx`
- Modify: `src/components/channel/ChannelLanding.tsx`
- Create: `tests/access-ui.test.mjs`

- [ ] **Step 1: Write failing UI contract tests**

Assert configured choices only, honest one-time/fixed/recurring labels, free follow separated from membership, existing owners get Watch/Access purchase, Base embedded and Base Account balances remain separately labelled, and Purchases groups channel/content/digital/physical states correctly.

- [ ] **Step 2: Verify failure**

Run: `node --test tests/access-ui.test.mjs`
Expected: FAIL.

- [ ] **Step 3: Implement UI state rendering**

Use server-returned access summaries and offer revisions. Never infer authorization from session arrays. Include payment-confirmed/access-pending recovery, expiry, grace, cancellation, delivery, and resource-unavailable states.

- [ ] **Step 4: Verify and commit**

Run: `node --test tests/access-ui.test.mjs && npm run typecheck && npm run lint`
Expected: PASS.

Run: `git add src/components/money src/components/watch src/components/wallet/WalletSheet.tsx src/components/channel/ChannelLanding.tsx tests/access-ui.test.mjs && git commit -m "feat: present scoped access and purchases"`

### Task 12: Close migration, security, and end-to-end release gates

**Files:**
- Modify: `scripts/access-migration-check.mjs`
- Modify: `scripts/payment-mainnet-preflight.mjs`
- Modify: `scripts/recurring-mainnet-preflight.mjs`
- Modify: `scripts/schema-drift-check.mjs`
- Create: `tests/access-security.test.mjs`
- Create: `tests/unified-access-e2e.test.mjs`
- Create: `.github/workflows/access-integration.yml`
- Modify: `CLAUDE.md`
- Modify: `package.json`

- [ ] **Step 1: Add security regression tests**

Test payer/owner mismatch, client-supplied recipient/amount, cross-resource entitlement, Store-to-playback escalation, direct client writes, duplicate settlement, expired quote/token, protected URL leakage, renewal credential leakage, cancellation races, and ambiguous migration rows.

- [ ] **Step 2: Implement the automated end-to-end access story**

Create `tests/unified-access-e2e.test.mjs` as an executable database/API story
using unique fixture IDs. It must create one free creator and one paid creator,
publish permanent/fixed/monthly/annual plans, create all four content policies,
settle exact channel/content/physical/digital purchases, exercise a renewal and
cancellation, request playback decisions for owner/follower/member/content
buyer/Store buyer, and assert the complete allow/deny matrix plus persistent
Purchases records. The test must clean only its own uniquely prefixed fixtures
in `after()` and skip with an explicit reason when the integration environment
is absent; release CI must configure the environment so a skip fails the gate.

Add `npm run test:access-e2e:required`, which sets
`REQUIRE_ACCESS_E2E=1` and makes missing integration configuration a test
failure rather than a skip. Add `.github/workflows/access-integration.yml` as a
manual/reusable protected-environment release workflow: install, typecheck,
run schema/migration checks, run `test:access-e2e:required`, and build using the
`access-integration` environment secrets. Production deployment must require
this workflow; ordinary untrusted pull-request CI continues running unit tests
without exposing integration secrets.

- [ ] **Step 3: Run the complete automated suite**

Run: `npm test && npm run typecheck && npm run lint && npm run build`
Expected: PASS with fresh output.

- [ ] **Step 4: Run database and provider preflight**

Run: `node scripts/schema-drift-check.mjs && node scripts/access-migration-check.mjs && npm run payments:preflight && node scripts/recurring-mainnet-preflight.mjs`
Expected: PASS against the intended environment; recurring plans remain hidden if recurring preflight is unavailable.

- [ ] **Step 5: Run browser QA**

Verify desktop/mobile/keyboard flows for free creator, paid creator, all plan types, every content policy, Store physical/digital checkout, Purchases, renewal/grace/cancel states, playback token issuance, and payment recovery. Check browser console and failed network requests after every critical flow.

Record these as deterministic browser scenarios backed by the same uniquely
named fixtures: public guest playback; follower denial; active/expired member;
exact content buyer; Store buyer denial; creator plan create/archive; physical
and digital checkout; Purchases; renewal grace/cancel. Save screenshots and
console/network evidence for failures. Manual exploratory QA supplements these
scenarios but does not replace `tests/unified-access-e2e.test.mjs`.

- [ ] **Step 6: Activate and observe new resolver reads**

After comparison telemetry has zero unexplained divergence, switch feature
state from `compare` to `new_reads` while continuing transactional legacy
mirrors. Observe at least the documented rollback window across public,
membership, exact purchase, event replay, expiry, grace, cancellation, and
Store-denial decisions. Any divergence returns the state to `compare` and opens
an incident; it never falls through to broader access.

- [ ] **Step 7: Resolve authorization-impacting quarantine**

Require every `ambiguous_resource_policy` and Store-linked live-resource row to
be explicitly resolved, archived from sale/token issuance, or documented as a
deny-safe permanent quarantine. The migration check must report zero unresolved
row capable of changing an allow/deny result. Informational historical rows may
remain only when they cannot participate in authorization.

- [ ] **Step 8: Close the rollback window only with evidence**

Require zero unexplained old/new resolver divergences and reconciled mirror counts. Then set `legacy_rollback_closed`, stop compatibility writes, and document the later cleanup migration; do not delete legacy records in this release.

- [ ] **Step 9: Commit release-gate artifacts**

Run: `git add .github/workflows/access-integration.yml scripts tests CLAUDE.md package.json package-lock.json && git commit -m "test: verify unified access release gates"`

- [ ] **Step 10: Final clean-tree review**

Run: `git diff --check && git status --short && git log --oneline -15`
Expected: clean working tree and reviewable task commits.
