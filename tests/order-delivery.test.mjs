import assert from "node:assert/strict";
import { test } from "node:test";
import { loadTsModule } from "./helpers/load-ts-module.mjs";

const delivery = await loadTsModule(new URL("../src/lib/order-delivery.ts", import.meta.url));

const CURRENT_KEY = Buffer.alloc(32, 7).toString("base64");
const OLD_KEY = Buffer.alloc(32, 8).toString("base64");
const deliveryAddress = {
  name: "Ada Lovelace",
  phone: "+234-800-555-0100",
  address: "12 Analytical Engine Way, Lagos",
  city: "Lagos",
};
const currentKeyring = {
  currentKeyVersion: "2026-08",
  keys: { "2026-08": CURRENT_KEY },
};

test("encrypts and decrypts physical delivery data with a 32-byte base64 key", () => {
  const encrypted = delivery.encryptOrderDelivery(deliveryAddress, currentKeyring);

  assert.deepEqual(delivery.decryptOrderDelivery(encrypted, currentKeyring), deliveryAddress);
  assert.equal(encrypted.keyVersion, "2026-08");
});

test("delivery ciphertext row contains no plaintext PII", () => {
  const encrypted = delivery.encryptOrderDelivery(deliveryAddress, currentKeyring);
  const storedRow = JSON.stringify(encrypted);

  for (const value of [deliveryAddress.name, deliveryAddress.phone, deliveryAddress.address]) {
    assert.equal(storedRow.includes(value), false, `${value} must not be stored as plaintext`);
  }
  assert.deepEqual(Object.keys(encrypted).sort(), ["authTag", "ciphertext", "iv", "keyVersion"]);
});

test("tampered delivery data fails closed", () => {
  const encrypted = delivery.encryptOrderDelivery(deliveryAddress, currentKeyring);
  const replacement = encrypted.ciphertext.endsWith("A") ? "B" : "A";
  const tampered = { ...encrypted, ciphertext: `${encrypted.ciphertext.slice(0, -1)}${replacement}` };

  assert.equal(delivery.decryptOrderDelivery(tampered, currentKeyring), null);
});

test("an envelope with an extra plaintext field fails closed", () => {
  const encrypted = delivery.encryptOrderDelivery(deliveryAddress, currentKeyring);
  const polluted = { ...encrypted, name: deliveryAddress.name };

  assert.equal(delivery.decryptOrderDelivery(polluted, currentKeyring), null);
});

test("decrypts with a retained old key and re-encrypts under the current key", () => {
  const oldKeyring = { currentKeyVersion: "2025-01", keys: { "2025-01": OLD_KEY } };
  const encryptedWithOldKey = delivery.encryptOrderDelivery(deliveryAddress, oldKeyring);
  const rotatedKeyring = {
    currentKeyVersion: "2026-08",
    keys: { "2025-01": OLD_KEY, "2026-08": CURRENT_KEY },
  };

  const reencrypted = delivery.reencryptOrderDelivery(encryptedWithOldKey, rotatedKeyring);
  assert.ok(reencrypted);
  assert.equal(reencrypted.keyVersion, "2026-08");
  assert.deepEqual(delivery.decryptOrderDelivery(reencrypted, rotatedKeyring), deliveryAddress);
});

test("retired delivery keys fail closed", () => {
  const encryptedWithOldKey = delivery.encryptOrderDelivery(deliveryAddress, {
    currentKeyVersion: "2025-01",
    keys: { "2025-01": OLD_KEY },
  });

  assert.equal(delivery.decryptOrderDelivery(encryptedWithOldKey, currentKeyring), null);
  assert.equal(delivery.reencryptOrderDelivery(encryptedWithOldKey, currentKeyring), null);
});

test("rejects malformed envelopes and missing or invalid keys without exposing data", () => {
  const encrypted = delivery.encryptOrderDelivery(deliveryAddress, currentKeyring);

  for (const envelope of [null, {}, { ...encrypted, iv: "not-base64" }, { ...encrypted, keyVersion: "missing" }]) {
    assert.equal(delivery.decryptOrderDelivery(envelope, currentKeyring), null);
  }
  assert.throws(
    () => delivery.encryptOrderDelivery(deliveryAddress, { currentKeyVersion: "current", keys: { current: "bad" } }),
    /order_delivery_invalid_key/,
  );
  assert.throws(
    () => delivery.encryptOrderDelivery(deliveryAddress, { currentKeyVersion: "missing", keys: {} }),
    /order_delivery_missing_key/,
  );
});

test("rejects invalid delivery payload shapes with a stable error", () => {
  for (const invalidPayload of [null, undefined, "address", 42, [deliveryAddress], new Date()]) {
    assert.throws(
      () => delivery.encryptOrderDelivery(invalidPayload, currentKeyring),
      { message: "order_delivery_invalid_payload" },
    );
  }
});

test("normalizes delivery serialization failures to a stable error", () => {
  const cyclic = { ...deliveryAddress };
  cyclic.self = cyclic;
  const throwingToJson = { ...deliveryAddress, toJSON: () => { throw new Error("customer-controlled message"); } };

  for (const invalidPayload of [{ ...deliveryAddress, postalCode: 1n }, cyclic, throwingToJson]) {
    assert.throws(
      () => delivery.encryptOrderDelivery(invalidPayload, currentKeyring),
      { message: "order_delivery_invalid_payload" },
    );
  }
});

test("parses the explicit server delivery-key environment without reading process.env", () => {
  const keyring = delivery.parseOrderDeliveryKeyring({
    TVINBIO_ORDER_DATA_KEYS: JSON.stringify({ "2025-01": OLD_KEY, "2026-08": CURRENT_KEY }),
    TVINBIO_ORDER_DATA_KEY_VERSION: "2026-08",
  });

  assert.deepEqual(keyring, {
    currentKeyVersion: "2026-08",
    keys: { "2025-01": OLD_KEY, "2026-08": CURRENT_KEY },
  });
  assert.equal(delivery.parseOrderDeliveryKeyring({ TVINBIO_ORDER_DATA_KEYS: "{}" }), null);
});
