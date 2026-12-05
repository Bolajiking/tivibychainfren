export type OrderDelivery = {
  name: string;
  address: string;
  city: string;
  /** Optional: many delivery regions do not use postal codes. */
  postalCode?: string;
  country: string;
  phone: string;
};

type Field = keyof OrderDelivery;

const limits: Record<Field, number> = {
  name: 120,
  address: 240,
  city: 120,
  postalCode: 20,
  country: 120,
  phone: 32,
};

const optional = new Set<Field>(["postalCode"]);
const fieldOrder: Field[] = ["name", "address", "city", "postalCode", "country", "phone"];

/** Couriers need a dialable number: digits with common separators, optional leading +, 6-15 digits. */
function isPhone(value: string) {
  if (!/^\+?[0-9 ().-]+$/.test(value)) return false;
  const digits = value.replace(/\D/g, "").length;
  return digits >= 6 && digits <= 15;
}

function isPostalCode(value: string) {
  return /^[A-Za-z0-9][A-Za-z0-9 -]*$/.test(value);
}

export function parseOrderDelivery(value: unknown): OrderDelivery | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.some((key) => !(key in limits))) return null;
  const result = {} as OrderDelivery;
  for (const key of fieldOrder) {
    const field = record[key];
    if (field === undefined && optional.has(key)) continue;
    if (typeof field !== "string") return null;
    const normalized = field.trim();
    if (!normalized) {
      if (optional.has(key)) continue;
      return null;
    }
    if (normalized.length > limits[key] || /[\u0000-\u001F\u007F]/.test(normalized)) return null;
    if (key === "phone" && !isPhone(normalized)) return null;
    if (key === "postalCode" && !isPostalCode(normalized)) return null;
    result[key] = normalized;
  }
  return result;
}
