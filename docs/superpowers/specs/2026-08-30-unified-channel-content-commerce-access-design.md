# Unified Channel, Content, and Store Access Design

**Date:** 2026-08-30  
**Status:** Approved product model, pending independent specification review

## Goal

Give every creator explicit control over how their channel, livestreams, VODs,
and Store are monetized while keeping every purchased entitlement correctly
scoped. The system must support free channels, one-time channel access,
recurring channel memberships, individually sold content, and independent
physical or digital Store goods without allowing one access type to leak into
another.

## Product Principles

1. A creator decides whether channel access is free, paid once, recurring, or
   offered through multiple plans.
2. Following is always a free relationship and never a payment entitlement.
3. A paid channel establishes a default content policy, but the creator can
   override each livestream or VOD.
4. Store commerce is independent of channel and playback access.
5. Every grant names the exact scope it authorizes.
6. Public playback stays frictionless; payment and sign-in are introduced only
   when the chosen policy requires them.
7. Labels must describe the payment honestly. A fixed-duration pass is not
   called a recurring subscription, and recurring access is not offered unless
   automatic renewal is actually operational.

## User States and Terminology

The states below are additive. One viewer may be a follower, channel member,
content purchaser, and Store customer at the same time.

- **Visitor**: may view public channel and content surfaces.
- **Follower**: has opted into the creator relationship and updates for free.
- **Channel member**: has an active one-time or recurring channel-access grant.
- **Content purchaser**: owns a grant for one specific livestream or VOD.
- **Store customer**: owns an order for a physical or digital Store item.

The product uses **Follower** only for the free relationship and **Member** only
for paid channel access. Ambiguous subscriber terminology is retired from new
UI and APIs. Counts for followers and active members are separate.

## Channel Configuration

### Free channels

A creator may operate a completely free channel with no paid channel plan.
Livestreams and VODs inherit public access by default. The creator may still
sell a particular livestream ticket or VOD unlock without converting the
channel into a paid-membership channel.

### Paid-access channels

A creator enables paid channel access by publishing at least one active plan.
New livestreams and VODs inherit `members_only` by default, while each resource
may be overridden. Disabling or archiving every paid plan does not silently
revoke previously purchased permanent access or active fixed/recurring terms;
it stops new plan purchases and changes the default for newly created content
to public after explicit creator confirmation.

### Channel plans

A creator may publish any compatible combination of:

- **One-time permanent**: one payment grants channel access with no expiry.
- **One-time fixed duration**: one payment grants access for a creator-selected
  number of days and does not renew.
- **Recurring monthly**: automatically renews every month.
- **Recurring annual**: automatically renews every year.

The creator controls plan name, description, USDC price, availability, and—on
fixed-duration plans—the duration. Prices are stored in integer USDC base units.
A creator may offer one-time and recurring choices together. A plan revision is
immutable for an accepted checkout; price or benefit changes create a new
revision for future purchases.

Recurring means genuine automatic renewal through a revocable, narrowly scoped
payment authorization. The product does not store private keys or unrestricted
wallet authority. If the configured wallet/payment rail cannot establish that
authorization, recurring plans remain unavailable rather than falling back to
manual 30-day payments under a recurring label.

### Recurring lifecycle

- A successful initial payment activates the membership term.
- Renewal attempts are idempotent and bound to the plan revision and member.
- A failed renewal begins a clearly disclosed grace period.
- Successful recovery extends access from the existing term boundary and never
  shortens an already paid term.
- Exhausting the grace period expires member access while preserving follows,
  one-time content purchases, Store purchases, receipts, and history.
- The member can cancel future renewal at any time; cancellation preserves
  access through the paid-through date.
- The creator may archive a plan for new sales, but cannot retroactively erase a
  settled access term.

The initial supported recurring cadences are monthly and annual. Quarterly is
outside this release.

## Livestream and VOD Policies

Every livestream and VOD stores one explicit access policy:

1. `public` — anyone can watch.
2. `members_only` — requires an active channel-access grant.
3. `one_time_only` — requires a resource-specific purchase.
4. `members_or_one_time` — an active channel member watches as a benefit;
   non-members may buy the resource separately.

The creator UI explains the inherited channel default and allows an override.
Changing the channel default affects new resources only; it does not silently
rewrite already published content. An explicit bulk action may update existing
resources after showing the affected audience and preserving settled grants.

Resource-specific one-time prices are independent of channel-plan prices. A
viewer sees only the payment options actually configured by the creator. The
unlock UI never invents a monthly offer merely because a resource is protected.

### Livestream tickets and replay

A paid livestream has an explicit `includes_replay` setting, on by default.
When enabled, the settled ticket creates grants for the livestream and its
resulting replay identity. If the replay asset is created later, the system
links it to the original event and applies the already-settled ticket grant.
When disabled, the ticket copy clearly says live access only.

The creator may publish the replay under a different policy after the event,
but changing that policy cannot remove replay access already promised by a
settled ticket.

## Store Boundaries

The Store sells only:

- **Physical items** requiring stock, delivery details, and fulfilment tracking.
- **Digital items** delivered as an uploaded private file or protected external
  HTTPS link.

Store items are available to authenticated members and non-members alike. The
Store has no follower-only or member-only flag. A Store item may be merchandised
beside a livestream or VOD, but buying it never grants channel, stream, replay,
or VOD access.

Physical goods may allow repeat purchases. Digital goods are non-repeatable;
an existing buyer is directed to the prior purchase. Digital delivery is
immediate after settlement and remains available through a persistent Purchases
library. Protected files, object keys, and external URLs never appear in public
product responses.

The detailed physical inventory, digital-resource versioning, delivery,
external-link safety, and Purchases behavior in
`2026-08-30-store-item-scoping-design.md` is incorporated into this design.

## Data Model

The existing overloaded `subscriptions` record is replaced by distinct domain
records. Public clients receive narrow projections; settlement and access
tables remain server-only with row-level security and revoked direct writes.

### `channel_follows`

- creator ID and normalized follower wallet
- created/updated timestamps and notification preferences
- unique creator/follower pair
- no price, payment hash, expiry, or playback authority

### `channel_access_plans`

- creator, stable plan ID, immutable revision, name, description, status
- billing kind: `one_time` or `recurring`
- one-time duration: fixed days or permanent
- recurring interval: monthly or annual
- integer USDC amount and timestamps
- database constraints reject contradictory billing fields

### `channel_access_grants`

- creator, member wallet, source plan revision, source payment/order
- grant kind: permanent, fixed-term, or recurring-term
- starts-at, paid-through/expires-at, status, cancellation metadata
- unique idempotency/source-payment keys
- no resource playback ID because the scope is the creator's channel

### `recurring_payment_agreements`

- member, plan revision, authorization-provider reference, state
- next renewal time, last attempt, retry/grace state, cancellation state
- no private key, seed phrase, unrestricted token, or raw wallet credential

### `content_access_policies`

- resource kind and stable resource ID
- creator, explicit policy, integer one-time price when applicable
- livestream replay inclusion and linked replay identity when applicable
- immutable offer revision used by checkout and settlement
- constraints require a positive price for policies containing one-time sale

### `content_entitlements`

- buyer, creator, resource kind, stable resource ID
- source offer revision, source payment/order, settled timestamp
- optional linked event/replay scope promised at purchase
- non-expiring unless the product explicitly introduces rentals in a future spec
- unique source payment and buyer/resource purchase claim

### Store records

Store `products`, `orders`, `commerce_entitlements`, immutable digital delivery
resources, and delivery envelopes remain a separate namespace. Store
entitlements cannot reference playback resources and content authorization does
not query Store entitlements.

## Authoritative Access Decision

All protected playback token issuance uses one server-side resolver. For a
specific wallet and resource it evaluates, in order:

1. The wallet owns the channel.
2. The resource policy is public.
3. A valid resource-specific content entitlement exists.
4. The resource policy includes membership access and a current channel-access
   grant exists for the creator.
5. Otherwise deny.

Free follows are never queried by the resolver. Store orders and Store
entitlements are never queried by the resolver. A channel grant cannot satisfy
`one_time_only`, and a content purchase cannot unlock a different resource.
Client lock state and client-provided wallet addresses are never authorization
inputs. The authenticated wallet set and all grants are read server-side.

Public resources may receive short-lived guest playback tokens when the video
provider requires JWT playback. Protected resources require authenticated,
server-verified wallet identity before a token is minted.

## Checkout and Settlement

- The server creates a quote from the current plan or content offer revision.
- Recipient, amount, chain, token, scope, and expiry are server-authoritative.
- Settlement verifies the exact Base mainnet USDC transfer and atomically grants
  only the quoted scope.
- Retries are idempotent and return the existing durable outcome.
- A plan purchase writes a channel grant; a content purchase writes a content
  entitlement; a Store purchase writes a Store order/entitlement. No settlement
  path writes to another domain as a convenience side effect.
- Confirmed payment is never shown as unpaid because post-payment provisioning
  is temporarily delayed. Recovery jobs reconcile pending grants safely.

## Creator and Viewer Experience

### Creator setup

Channel settings present:

- Keep channel free.
- Add one-time access plan.
- Add monthly membership.
- Add annual membership.

Content setup presents the inherited default first, then the four access-policy
choices. Only applicable price and replay fields appear. Store setup presents
only physical and digital items.

### Viewer experience

- Following is a free, lightweight action.
- A paid channel page shows only the creator's active access plans.
- A locked content page explains whether membership, one-time purchase, or both
  can unlock it.
- Existing owners see `Watch` or `Access purchase`, not another checkout.
- Wallet Purchases separates channel access, content purchases, digital goods,
  and physical orders with their correct expiry or fulfilment state.
- Expiry, cancellation, renewal failure, grace period, and permanent ownership
  are described explicitly.

## Migration and Compatibility

Migration is additive and reversible until the new resolver is verified:

1. Create the new follow, plan, channel-grant, recurring-agreement, content
   policy, and content-entitlement records with RLS and constraints.
2. Copy `subscriptions.view_mode = 'free'` rows into `channel_follows` only.
3. Copy valid paid monthly rows into fixed legacy channel grants preserving
   their existing expiry; do not label them auto-renewing.
4. Convert existing `paid_users` and resource-specific one-time settlements into
   `content_entitlements` bound to the exact stream or VOD.
5. Map existing resource `view_mode` values into explicit policies, with manual
   review for ambiguous monthly resources.
6. Archive active Store `membership` and `live` products, remove merchandising
   pins, and preserve orders/payment history. The existing Store-linked live
   resource must be migrated to a content offer or archived, never silently
   converted into a general digital good.
7. Run the old and new resolver in comparison-only telemetry without exposing
   protected data. Any divergence fails the rollout gate.
8. Switch token issuance and UI reads to the new model.
9. Stop writes to legacy subscription/`paid_users` paths. Retain compatibility
   reads only for a bounded rollback window, then remove them in a later cleanup.

No migration grants broader access than the source record proves. Ambiguous rows
are quarantined for creator/admin review rather than defaulting to access.

## Security and Privacy

- All wallet addresses are normalized before uniqueness and comparison.
- Authorization endpoints authenticate the wallet; they do not trust a wallet
  supplied in query parameters or request bodies.
- RLS denies direct client mutation of plans, grants, payment agreements,
  entitlements, and protected Store resources.
- Database constraints enforce scope and prevent contradictory policies.
- Playback tokens, signed downloads, and external-link redirects are short-lived
  and issued only after a fresh entitlement check.
- Revocation affects future token issuance; already settled permanent purchases
  remain valid unless refunded or invalidated through an explicit audited flow.
- Logs contain opaque IDs and stages, not wallet credentials, payment mandates,
  protected URLs, delivery details, playback JWTs, or signed asset URLs.
- Renewal workers use least-privilege provider credentials, bounded retries,
  idempotency keys, and auditable state transitions.

## Failure and Recovery Behavior

- Offer changed: expire the quote and show the current price/policy.
- Payment pending: retain the attempt and reconcile; do not ask for a duplicate
  payment.
- Grant provisioning delayed: show confirmed payment with pending access and
  recover automatically.
- Recurring authorization unavailable: do not offer recurring checkout.
- Renewal failed: show grace status and a safe method to update authorization.
- Content resource unavailable: preserve the entitlement and show a recoverable
  support state.
- Expired playback/download token: revalidate and mint a replacement.
- Creator archives content or a plan: stop new sales without deleting settled
  grants or receipts.

## Testing Strategy

Implementation follows red-green-refactor.

### Access matrix

Test owner, visitor, follower, active/expired permanent/fixed/recurring member,
content purchaser, and Store customer against every content policy. Explicitly
prove that:

- A free follow never unlocks protected playback.
- Store ownership never unlocks playback.
- A channel grant does not unlock `one_time_only` content.
- A resource entitlement unlocks only its exact stream/VOD and promised replay.
- Expired/grace/cancelled recurring states behave as specified.

### Plans and settlement

- Free channels publish without paid plans.
- One-time permanent and fixed-duration plan validation and settlement.
- Monthly and annual agreement creation, renewal, cancellation, failure, grace,
  recovery, and idempotency.
- Creator plan combinations, archival, revision binding, and price changes.
- Exact Base USDC amount, destination, chain, and transaction uniqueness checks.

### Content and replay

- Policy inheritance and per-resource overrides.
- Only configured unlock choices appear.
- Livestream ticket with and without replay.
- Replay created after purchase inherits promised ticket entitlement.
- Policy changes preserve settled content rights.

### Store isolation

- Only physical and digital Store goods are accepted in UI, API, and database.
- Store paths never read follower/member state.
- Store settlement cannot create channel or content grants.
- Digital delivery remains protected and persistent.
- Physical inventory and independent repeat orders remain atomic.

### Migration and release

- Snapshot and rollback verification.
- Free follows, paid legacy terms, one-time unlocks, and ambiguous rows map as
  specified without widening access.
- Old/new resolver comparison has zero unexplained authorization divergence.
- Type checking, lint, full unit/integration tests, production build, migration
  checks, and browser QA pass.
- Browser QA covers free and paid creators, all plan types, all content policies,
  Store purchases, Purchases, expiry/recovery states, mobile layout, and keyboard
  use.

## Acceptance Criteria

The work is complete when:

1. A creator can keep a channel free or publish any approved one-time, monthly,
   and annual channel-plan combination.
2. Permanent and fixed-duration one-time channel access settle and authorize
   correctly.
3. Monthly and annual memberships genuinely auto-renew, cancel, recover, and
   expire according to the documented lifecycle.
4. Every livestream and VOD inherits the correct default and supports an
   explicit creator override.
5. Followers never receive paid playback access.
6. Content purchases authorize only the purchased resource and promised replay.
7. Store items are physical or digital, available to members and non-members,
   and never affect channel or playback access.
8. Existing valid access is migrated without widening or silently revoking it;
   ambiguous records are quarantined.
9. Protected resources, wallets, payment authorizations, playback tokens, and
   delivery data do not leak through public APIs, logs, or client state.
10. Relevant automated tests, migrations, production build, and end-to-end
    browser verification pass with fresh evidence.
