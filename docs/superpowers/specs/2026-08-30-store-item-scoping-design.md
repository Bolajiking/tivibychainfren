# Store Item Scoping and Digital Delivery Design

**Date:** 2026-08-30  
**Status:** Superseded by `2026-08-30-unified-channel-content-commerce-access-design.md`

This Store-specific design is retained as supporting detail. Its approved rules
are incorporated into the unified channel, content, and commerce access design.

## Goal

Make the Store a commerce surface for only two kinds of goods:

- **Physical items** that require stock reservation, buyer delivery details, and creator fulfilment tracking.
- **Digital items** delivered after purchase as either a privately uploaded file or a creator-provided external HTTPS link.

VOD access, livestream access, and memberships remain owned by their existing setup and payment flows. A Store purchase must never grant access to a VOD, livestream, or channel membership.

## Existing Problem

The current Store UI offers `physical`, `digital replay`, `membership`, and `live event`. The same broad fulfilment enum is accepted by product parsing, persisted in `products`, supported by private resource records, and granted by commerce settlement. Hiding the extra dropdown options would not fix direct API access, stale clients, existing rows, or database writes.

The Store also treats a digital product as a video or stream reference. It has no general-purpose digital asset upload, protected external-link delivery, or persistent buyer purchase library.

## Scope

This change includes:

- Creator Store product creation and editing.
- Product validation in the client, API, and database.
- Physical checkout and fulfilment behavior.
- Digital asset staging, protected delivery, and buyer access.
- Settlement and entitlement scoping.
- Buyer receipt and persistent Purchases UI.
- Store merchandising on the channel, VOD, and livestream pages.
- Compatibility handling for existing Store rows and historical orders.
- Automated and browser-level verification.

This change does not redesign VOD, livestream, or membership pricing. It does not add subscriptions, product variants, tax calculation, refunds, discount codes, multi-quantity carts, or a general creator file manager.

## Domain Rules

### Store item kinds

Active Store products may use only:

1. `physical`
2. `digital`

The application may retain the broader historical `fulfillment_kind` database enum temporarily for compatibility, but Store create, edit, quote, settlement, and reactivation paths must reject `membership` and `live`. Public TypeScript APIs should expose a narrow `StoreItemKind = "physical" | "digital"` for products. Content-access entitlements remain separate domain types.

### Physical items

- Require a positive finite inventory value when activated.
- Require buyer delivery details before payment preparation.
- Reserve exactly one inventory unit during atomic settlement.
- Create a physical order with the existing fulfilment lifecycle.
- May allow repeat purchases when the creator explicitly enables them.

### Digital items

- Require exactly one delivery source: an uploaded file or an external HTTPS link.
- Always use unlimited inventory (`null`).
- Never require delivery-address checkout.
- Do not allow repeat purchases; an existing entitlement restores access.
- Create a durable order and non-expiring Store entitlement after settlement.
- Must not point at a stream or VOD playback identifier.

### Buyer eligibility

Store items are available to all authenticated buyers. Subscriber-only gating is not part of Store commerce. Product create/edit APIs reject a truthy `subsOnly` or `subs_only` value, persist `subs_only = false`, and migrations clear that flag on existing Store products. Subscriber state is never consulted by Store availability, quotes, checkout, or settlement.

## Data Model

### Products

The existing `products` table remains the public offer record. Active rows are constrained to Store kinds `physical` or `digital`. Existing public fields remain safe to expose; protected resource references do not move onto `products`.

Database constraints and server writes enforce:

- `physical` => finite inventory and no digital delivery resource.
- `digital` => null inventory, `allow_repeat_purchase = false`, and one attached digital delivery resource.
- `membership` and `live` => historical/archived only and never quotable or reactivatable through Store APIs.

### Staged uploaded assets

Add a private `creator_digital_assets` table for files uploaded before a product exists. Each row contains an opaque asset ID, creator wallet, private storage object key, sanitized display filename, byte size, content type, attachment state, and timestamps.

- Storage uses a private Supabase bucket.
- Uploads are owner-authenticated.
- Maximum size is 100 MiB.
- Allowed formats are PDF, JPEG, PNG, WEBP, MP3, WAV, MP4, and ZIP.
- Filenames are sanitized and downloads use attachment disposition.
- Unattached staged assets expire and are cleaned up after 24 hours.
- An asset becomes immutable once attached to a product; replacing a file attaches a new asset while preserving the previous asset for historical purchasers.

### Protected product delivery

Add a private, immutable `digital_delivery_resources` version table. Each row belongs to a creator and contains exactly one protected delivery target:

- `download` references an attached `creator_digital_assets.id`.
- `external` contains a normalized HTTPS URL.

Rows are append-only for ordinary product management. Replacing a product's file or link creates a new delivery-resource row instead of overwriting the prior row.

Reuse or migrate `product_private_resources` as the product's pointer to its current delivery-resource version:

- A digital product points to one `digital_delivery_resources.id`.
- A physical product has no protected delivery-resource pointer.

The table remains inaccessible to public, anonymous, and ordinary authenticated database roles. Product creation/editing associates the protected resource through a server-only atomic function so a digital product cannot become active without a valid resource.

### Orders and entitlements

Existing `orders` and `commerce_entitlements` remain the durable purchase records. New Store entitlements use only `physical` or `digital`.

- Every successful purchase creates a distinct order. Physical orders keep their delivery envelope and fulfilment state. Their order is the ownership and tracking record; a physical entitlement row may remain as an audit record, but it is never reused and never participates in repeat-purchase eligibility.
- Digital orders have no delivery envelope or shipping state.
- Digital settlement creates one non-expiring entitlement bound to both the order and the exact immutable `digital_delivery_resources.id` that was current in the quoted offer revision.
- Archived product offers do not revoke settled digital entitlements.
- Replacing a digital product resource increments the offer revision and affects future purchases only. Prior entitlements retain their original delivery-resource ID, so prior buyers retain the exact file or external link they bought.
- `allow_repeat_purchase = true` bypasses the product/buyer uniqueness claim only for physical items. Each repeat purchase still creates its own order, delivery envelope, inventory reservation, and fulfilment lifecycle.

## Legacy Compatibility

The migration archives existing active Store rows with `fulfillment_kind` of `membership` or `live`, plus existing non-physical rows that reference streams or VOD playback IDs. It removes their active featured-product pins but does not delete products, orders, settled payments, entitlements, or protected historical references.

Existing physical products remain active if they satisfy inventory requirements. Ambiguous legacy digital rows are archived rather than silently converted. The dedicated VOD, livestream, and membership access records remain untouched.

Store APIs reject attempts to reactivate a historical content-access product. Creators may create a new correctly scoped digital item instead.

## Creator Experience

The add/edit sheet presents two explicit item cards:

- **Physical item** — “Ship an item to the buyer.”
- **Digital item** — “Deliver a file or external download after payment.”

Shared fields are name, USDC price, description, and product image. The Store form contains no subscriber-only control.

Physical-only fields:

- Inventory.
- Allow repeat purchase.

Digital-only fields:

- Delivery method: file upload or external link.
- File picker with type and size guidance, upload progress, retry, and replacement confirmation.
- HTTPS link input with validation and a protected-reference explanation.

The sheet contains no stream, replay, membership, or live-event choice. Product list labels use customer-facing terms such as `Physical · 12 in stock`, `Digital file`, and `Digital link`, never raw internal enum names.

Archived legacy content-access products are not displayed as active Store inventory. Historical orders remain visible where applicable.

## Purchase and Delivery Flow

1. A viewer selects a currently available Store item.
2. The server returns a quote bound to product ID, offer revision, destination, amount, and narrow Store kind.
3. Physical checkout collects and encrypts delivery details before payment preparation. Digital checkout skips delivery details.
4. The existing Base USDC payment flow submits the server-authoritative transfer.
5. Settlement atomically validates the offer and payment, reserves physical inventory when required, and creates a distinct order. It grants an access-bearing entitlement only for digital items; any physical entitlement retained for compatibility is an order-scoped audit record and has no access or duplicate-purchase meaning.
6. The receipt shows physical order tracking or a digital `Access purchase` action.
7. Retrying a settled transaction returns the durable prior outcome and never creates a second order or reserves inventory twice.

For a buyer who already owns a non-repeatable digital item, checkout does not request another payment. It directs the buyer to the existing purchase.

## Purchases Library

Add a Purchases section to the existing Wallet experience. It is authenticated by the connected wallet and lists the buyer's settled Store orders without exposing buyer addresses.

Each item shows product snapshot, creator, purchase date, amount, and state:

- Digital: `Download` or `Open purchase`.
- Physical: current fulfilment status.
- Unavailable historical resource: a clear support/recovery message and order reference.

`GET /api/purchases` returns only orders owned by the authenticated wallet. `GET /api/purchases/[orderId]/access` rechecks order ownership, settled status, entitlement validity, and protected resource availability on every request.

- Uploaded files return a short-lived signed private-storage URL through a redirect.
- External resources return a redirect only after authorization.
- Neither storage object keys nor external URLs appear in public product/profile responses.

## Merchandising Boundaries

Physical and digital Store items may appear on the channel Store section and may be featured during a livestream or alongside a VOD. This is merchandising only. Buying the item does not alter stream/video paid-user access, playback JWT authorization, or membership state.

The live feature picker and VOD Store list read only active, available Store items. Historical content-access products are excluded even if a stale row remains.

## API and Trust Boundaries

- Product kind, destination, amount, inventory, resource identity, and offer revision are server-authoritative.
- Create/edit parsers accept only `physical` and `digital` Store kinds.
- Direct attempts to submit `membership`, `live`, stream references, playback IDs, storage keys, or protected URLs in public fields fail closed.
- Uploaded asset ownership is checked before attachment.
- External links must normalize to HTTPS and must not target loopback, private, link-local, or metadata-service addresses. Save-time and access-time validation resolve every A and AAAA answer and reject the link if any answer is non-public, if answers mix public and non-public addresses, or if resolution fails. The server never fetches the target; it issues a redirect only after the access-time check.
- Quote and settlement independently reject non-Store fulfilment kinds.
- Digital access endpoints authorize by current wallet token and order ownership, not by a client-provided wallet address.
- Error logs contain opaque IDs and stages, not tokens, delivery PII, protected URLs, or signed download links.

## Error and Recovery Behavior

Creators receive specific messages for missing stock, invalid price, unsupported file, oversized file, failed upload, unsafe link, lost ownership, and incompatible legacy product type. A staged upload can be retried without losing the rest of the form.

Buyers receive specific recoverable states for sold out, product changed, duplicate purchase, checkout expired, insufficient balance, payment authorization failure, pending settlement, unavailable digital resource, expired download link, and session expiry. An expired download link is regenerated after entitlement revalidation. A confirmed payment is never presented as unpaid merely because resource delivery is temporarily unavailable.

## Testing Strategy

Implementation follows red-green-refactor. Tests cover:

### Domain and API

- Create/edit accepts physical and digital Store items.
- Create/edit rejects membership, live, replay/stream references, contradictory inventory, and protected-field injection.
- Create/edit rejects subscriber-only Store items, and Store purchase paths do not consult subscriber state.
- Digital items require exactly one valid delivery source.
- Uploaded asset attachment is owner-scoped and one-time.
- Unsafe external targets are rejected.
- Public product projections never expose protected resources.

### Database and settlement

- Active Store rows cannot use membership/live fulfilment.
- Physical inventory remains atomic under parallel settlement.
- Digital settlement grants one durable entitlement and no shipping state.
- Repeatable physical purchases create independent orders and never collapse into or consult an earlier physical entitlement.
- Duplicate digital purchase restores access rather than charging again.
- Offer/resource revisions bind settlement to what the buyer approved.
- Replacing a digital resource leaves earlier entitlements bound to their original immutable resource version.
- Legacy archival preserves historical orders and removes active merchandising pins.

### Delivery and UI

- Purchase access is denied to unauthenticated and wrong-wallet requests.
- Uploaded files receive short-lived authorized URLs.
- External links are released only to entitled buyers.
- Receipt and Purchases library recover from expired links and unavailable resources.
- Physical checkout asks for delivery; digital checkout does not.
- Store manager exposes only the two approved item kinds.
- Channel, live, and VOD merchandising include Store items without changing content access.

### Release verification

- Focused tests for each red-green cycle.
- Full unit/integration suite.
- Database migration and rollback checks.
- Type checking and lint.
- Production build.
- Browser QA of creator creation/editing, both checkout paths, receipts, Purchases library, feature placement, mobile layout, keyboard use, and failure recovery.

## Acceptance Criteria

The work is complete when:

1. A creator can create and sell a physical item end to end.
2. A creator can create and sell an uploaded-file digital item end to end.
3. A creator can create and sell an external-link digital item end to end.
4. A buyer receives immediate authorized digital access and can reopen it from Purchases later.
5. A buyer can track a physical order without seeing digital-delivery controls.
6. Store APIs and database rules reject membership, livestream, and VOD-access products.
7. Buying a Store item never modifies VOD, livestream, or membership access.
8. Legacy mis-scoped Store rows no longer appear for sale and historical records remain intact.
9. Protected files, URLs, storage keys, wallet identities, and delivery PII do not leak through public APIs or logs.
10. Relevant automated tests, migration checks, production build, and browser QA pass with fresh evidence.
