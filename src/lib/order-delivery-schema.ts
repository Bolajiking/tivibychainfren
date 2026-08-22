export type OrderDelivery = {
  name: string;
  address: string;
  city: string;
  country: string;
};

const limits: Record<keyof OrderDelivery, number> = {
  name: 120,
  address: 240,
  city: 120,
  country: 120,
};

export function parseOrderDelivery(value: unknown): OrderDelivery | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 4 || keys.some((key) => !(key in limits))) return null;
  const result = {} as OrderDelivery;
  for (const key of Object.keys(limits) as (keyof OrderDelivery)[]) {
    const field = record[key];
    if (typeof field !== "string") return null;
    const normalized = field.trim();
    if (!normalized || normalized.length > limits[key] || /[\u0000-\u001F\u007F]/.test(normalized)) return null;
    result[key] = normalized;
  }
  return result;
}
