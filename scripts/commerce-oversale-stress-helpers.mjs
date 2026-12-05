/**
 * Pure helpers for `npm run test:oversale-stress`. The script runs the real
 * settlement RPC from many database sessions at once; these helpers build the
 * fixture SQL and judge the result, and are unit tested without a database.
 */

export const STRESS_PRODUCT_ID = "pilot-oversale-stress-product";
export const STRESS_CREATOR = "0x00000000000000000000000000000000000000c1";
export const STRESS_PRICE_UNITS = 5_000_000;
export const BARRIER_LOCK_KEY = 74_210_031;

/** Refuse anything that is not plainly a disposable test database. */
export function assertDisposableDatabaseName(name) {
  if (!/^[a-z0-9_]+$/i.test(name)) throw new Error(`Refusing database '${name}': unexpected characters in its name.`);
  if (!/(test|testing|ci|ephemeral|temp|tmp)/i.test(name)) {
    throw new Error(`Refusing database '${name}': its name must clearly identify a disposable test database.`);
  }
}

export function scratchDatabaseName(baseName, suffix) {
  const name = `${baseName}_oversale_${suffix}`.toLowerCase().slice(0, 63);
  assertDisposableDatabaseName(name);
  return name;
}

export function buyerAddress(index) {
  return `0x${(0xb0000 + index).toString(16).padStart(40, "0")}`;
}

export function buyerTxHash(index) {
  return `0x${(0xa0000 + index).toString(16).padStart(64, "0")}`;
}

export function buyerIntentId(index) {
  return `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;
}

/**
 * One physical product with `inventory` units, and `buyers` buyers who each
 * hold a valid checkout session, an encrypted delivery envelope, and an open
 * server quote: everything a confirmed on-chain payment would settle against.
 */
export function oversaleFixtureSql({ inventory, buyers }) {
  validateShape({ inventory, buyers });
  const rows = Array.from({ length: buyers }, (_, index) => index + 1);
  const values = (render) => rows.map(render).join(",\n    ");
  return `
BEGIN;
insert into creators (creator_id, username, display_name)
  values ('${STRESS_CREATOR}', 'pilot-oversale', 'Pilot Oversale');
insert into products (id, creator_id, name, price, product_type, inventory, allow_repeat_purchase)
  values ('${STRESS_PRODUCT_ID}', '${STRESS_CREATOR}', 'Limited drop', ${STRESS_PRICE_UNITS / 1_000_000}, 'physical', ${inventory}, false);
insert into commerce_checkout_sessions (id, product_id, buyer_address, offer_revision)
  select s.id::uuid, '${STRESS_PRODUCT_ID}', s.buyer, p.offer_revision
  from (values
    ${values((index) => `('${buyerIntentId(index)}', '${buyerAddress(index)}')`)}
  ) as s(id, buyer), products p where p.id = '${STRESS_PRODUCT_ID}';
insert into order_delivery_envelopes (checkout_session_id, key_version, envelope)
  select id, 'pilot-stress', '{"ciphertext":"fixture"}'::jsonb
  from commerce_checkout_sessions where product_id = '${STRESS_PRODUCT_ID}';
insert into payment_intents (id, payer, moment, recipient, amount_usdc_units, product_id, checkout_session_id, offer_revision)
  select c.id, c.buyer_address, 'buy', lower(p.creator_destination), p.price_usdc_units, p.id, c.id, p.offer_revision
  from commerce_checkout_sessions c join products p on p.id = c.product_id
  where c.product_id = '${STRESS_PRODUCT_ID}';
COMMIT;
`;
}

/** Each worker blocks on a shared barrier lock, then settles its own confirmed payment. */
export function workerSql(index) {
  return `
select pg_advisory_lock_shared(${BARRIER_LOCK_KEY});
select settle_commerce_intent('${buyerIntentId(index)}'::uuid, '${buyerTxHash(index)}', now())->>'outcome';
select pg_advisory_unlock_shared(${BARRIER_LOCK_KEY});
`;
}

export const STATE_SQL = `
select json_build_object(
  'inventory', (select inventory from products where id = '${STRESS_PRODUCT_ID}'),
  'orders', (select count(*) from orders where product_id = '${STRESS_PRODUCT_ID}'),
  'entitlements', (select count(*) from commerce_entitlements where product_id = '${STRESS_PRODUCT_ID}'),
  'consumedCheckouts', (select count(*) from commerce_checkout_sessions where product_id = '${STRESS_PRODUCT_ID}' and consumed_at is not null),
  'recoveryCases', (select count(*) from payment_recovery_cases rc join payment_intents pi on pi.id = rc.payment_intent_id where pi.product_id = '${STRESS_PRODUCT_ID}')
);
`;

export function summarizeOutcomes(outcomes) {
  const counts = {};
  for (const outcome of outcomes) counts[outcome] = (counts[outcome] ?? 0) + 1;
  return counts;
}

/**
 * Two verdicts. `noOversale` is the safety property: never more orders than
 * stock, and stock never below zero. `sellsThrough` is the buyer property:
 * exactly `inventory` buyers settle, every other buyer is told the item is
 * oversold, and each rejected buyer lands in manual recovery because their
 * USDC already moved on-chain. The check passes only when both hold.
 */
export function evaluateOversale({ inventory, buyers, outcomes, state }) {
  validateShape({ inventory, buyers });
  const counts = summarizeOutcomes(outcomes);
  const settled = counts.settled ?? 0;
  const oversold = counts.oversold ?? 0;
  const orders = Number(state?.orders);
  const remaining = Number(state?.inventory);

  const safety = [];
  if (settled > inventory) safety.push(`${settled} buyers settled but only ${inventory} were in stock`);
  if (orders > inventory) safety.push(`${orders} orders rows for ${inventory} units`);
  if (!(remaining >= 0)) safety.push(`inventory ended at ${state?.inventory}`);
  if (Number(state?.entitlements) !== orders) safety.push(`${state?.entitlements} entitlements for ${orders} orders`);

  const sellThrough = [];
  if (outcomes.length !== buyers) sellThrough.push(`expected ${buyers} worker results, got ${outcomes.length}`);
  if (settled !== inventory) sellThrough.push(`expected ${inventory} settled orders, got ${settled}`);
  if (oversold !== buyers - inventory) sellThrough.push(`expected ${buyers - inventory} oversold outcomes, got ${oversold}`);
  for (const key of Object.keys(counts).filter((name) => name !== "settled" && name !== "oversold")) {
    sellThrough.push(`${counts[key]} paid buyers got '${key}'${key === "price_or_product_changed" && remaining > 0 ? ` while ${remaining} units were still in stock` : ""}`);
  }
  if (remaining !== 0 && remaining >= 0) sellThrough.push(`expected inventory 0, got ${remaining}`);
  if (Number(state?.consumedCheckouts) !== settled) sellThrough.push(`${state?.consumedCheckouts} consumed checkouts for ${settled} settled orders`);
  if (Number(state?.recoveryCases) !== buyers - settled) sellThrough.push(`expected ${buyers - settled} recovery cases for rejected paid buyers, got ${state?.recoveryCases}`);

  return {
    passed: safety.length === 0 && sellThrough.length === 0,
    noOversale: safety.length === 0,
    sellsThrough: sellThrough.length === 0,
    failures: [...safety, ...sellThrough],
    counts,
  };
}

function validateShape({ inventory, buyers }) {
  if (!Number.isSafeInteger(inventory) || inventory < 1) throw new Error("inventory must be a positive integer");
  if (!Number.isSafeInteger(buyers) || buyers <= inventory) throw new Error("buyers must be an integer greater than inventory");
  if (buyers > 500) throw new Error("buyers must be 500 or fewer");
}
