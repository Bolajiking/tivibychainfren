import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export const ORDER_DELIVERY_KEYS_ENV = "TVINBIO_ORDER_DATA_KEYS";
export const ORDER_DELIVERY_CURRENT_KEY_VERSION_ENV = "TVINBIO_ORDER_DATA_KEY_VERSION";

export interface OrderDeliveryKeyring {
  currentKeyVersion: string;
  keys: Record<string, string>;
}

export interface EncryptedOrderDelivery {
  ciphertext: string;
  iv: string;
  authTag: string;
  keyVersion: string;
}

type DeliveryData = Record<string, unknown>;
type Environment = Record<string, string | undefined>;

/**
 * Parses the explicitly supplied server environment. Pure crypto helpers do
 * not read process.env, so callers can provide a rotated keyring directly.
 */
export function parseOrderDeliveryKeyring(environment: Environment): OrderDeliveryKeyring | null {
  const currentKeyVersion = environment[ORDER_DELIVERY_CURRENT_KEY_VERSION_ENV];
  const rawKeys = environment[ORDER_DELIVERY_KEYS_ENV];
  if (!isVersion(currentKeyVersion) || typeof rawKeys !== "string") return null;

  try {
    const keys: unknown = JSON.parse(rawKeys);
    if (!isStringRecord(keys) || !Object.keys(keys).every((version) => isVersion(version) && isBase64Key(keys[version]))) {
      return null;
    }
    const keyring = { currentKeyVersion, keys };
    return getKey(keyring, currentKeyVersion) ? keyring : null;
  } catch {
    return null;
  }
}

/** Server-only convenience wrapper. Never return key details to an API caller. */
export function orderDeliveryKeyringFromServerEnvironment(): OrderDeliveryKeyring | null {
  return parseOrderDeliveryKeyring(process.env);
}

export function encryptOrderDelivery(data: DeliveryData, keyring: OrderDeliveryKeyring): EncryptedOrderDelivery {
  const serialized = serializeDeliveryData(data);
  const key = requiredCurrentKey(keyring);

  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(serialized, "utf8"), cipher.final()]);

  return {
    ciphertext: ciphertext.toString("base64"),
    iv: iv.toString("base64"),
    authTag: cipher.getAuthTag().toString("base64"),
    keyVersion: keyring.currentKeyVersion,
  };
}

export function decryptOrderDelivery<T extends DeliveryData = DeliveryData>(
  envelope: unknown,
  keyring: OrderDeliveryKeyring,
): T | null {
  if (!isEnvelope(envelope)) return null;
  const key = getKey(keyring, envelope.keyVersion);
  const iv = decodeBase64(envelope.iv);
  const authTag = decodeBase64(envelope.authTag);
  const ciphertext = decodeBase64(envelope.ciphertext);
  if (!key || !iv || iv.length !== 12 || !authTag || authTag.length !== 16 || !ciphertext) return null;

  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(authTag);
    const parsed: unknown = JSON.parse(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8"));
    return isDeliveryData(parsed) ? (parsed as T) : null;
  } catch {
    return null;
  }
}

/** Re-wraps a retained-key envelope under the current key. Call only in trusted server jobs. */
export function reencryptOrderDelivery(
  envelope: unknown,
  keyring: OrderDeliveryKeyring,
): EncryptedOrderDelivery | null {
  const data = decryptOrderDelivery(envelope, keyring);
  if (!data) return null;

  try {
    return encryptOrderDelivery(data, keyring);
  } catch {
    return null;
  }
}

function requiredCurrentKey(keyring: OrderDeliveryKeyring): Buffer {
  if (!isVersion(keyring?.currentKeyVersion)) throw new Error("order_delivery_missing_key");
  const key = getKey(keyring, keyring.currentKeyVersion);
  if (!key) {
    const rawKey = keyring?.keys?.[keyring.currentKeyVersion];
    throw new Error(typeof rawKey === "string" ? "order_delivery_invalid_key" : "order_delivery_missing_key");
  }
  return key;
}

function getKey(keyring: OrderDeliveryKeyring, keyVersion: string): Buffer | null {
  if (!isVersion(keyVersion) || !keyring || !isStringRecord(keyring.keys)) return null;
  const rawKey = keyring.keys[keyVersion];
  return isBase64Key(rawKey) ? Buffer.from(rawKey, "base64") : null;
}

function isEnvelope(value: unknown): value is EncryptedOrderDelivery {
  if (!isStringRecord(value)) return false;
  const expectedKeys = ["ciphertext", "iv", "authTag", "keyVersion"];
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.length !== expectedKeys.length || !expectedKeys.every((key) => ownKeys.includes(key))) return false;

  return typeof value.ciphertext === "string"
    && typeof value.iv === "string"
    && typeof value.authTag === "string"
    && isVersion(value.keyVersion);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDeliveryData(value: unknown): value is DeliveryData {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function serializeDeliveryData(value: unknown): string {
  try {
    if (!isDeliveryData(value)) throw new Error();
    const serialized = JSON.stringify(value);
    if (typeof serialized !== "string") throw new Error();
    return serialized;
  } catch {
    throw new Error("order_delivery_invalid_payload");
  }
}

function isVersion(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128;
}

function isBase64Key(value: unknown): value is string {
  const decoded = decodeBase64(value);
  return !!decoded && decoded.length === 32;
}

function decodeBase64(value: unknown): Buffer | null {
  if (typeof value !== "string" || value.length === 0 || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    return null;
  }
  const decoded = Buffer.from(value, "base64");
  return decoded.toString("base64") === value ? decoded : null;
}
