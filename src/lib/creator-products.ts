import {
  asRecord,
  isOneOf,
  MAX_PAID_AMOUNT_USD,
  normalizeEvmAddress,
  normalizeHexColor,
  normalizeHttpsUrl,
  trimBounded,
} from "@/lib/input-normalizers";
import type { FulfilmentKind, ProductStatus, ProductType, ValidationResult } from "@/lib/types";

type DigitalResourceIntent = { kind: "external" | "download"; reference: string };

interface CreatorProductDraft {
  creatorId: string;
  playbackId: string;
  name: string;
  description?: string;
  price: number;
  priceUsdcUnits: number;
  currency: "USDC";
  imageColor: string;
  imageUrl?: string;
  productType: ProductType;
  fulfillmentKind: FulfilmentKind;
  inventory: number | null;
  allowRepeatPurchase: boolean;
  status: ProductStatus;
  digitalResource?: DigitalResourceIntent;
}

type ProductParseResult = ValidationResult<CreatorProductDraft>;

type StatusParseResult = ValidationResult<{ status: ProductStatus }>;

interface CreatorProductEditRow {
  name?: string;
  price?: number;
  inventory?: number | null;
  description?: string | null;
  product_type?: ProductType;
  fulfillment_kind?: FulfilmentKind;
  allow_repeat_purchase?: boolean;
  digital_resource?: DigitalResourceIntent | null;
  image_color?: string;
  image_url?: string | null;
  status?: ProductStatus;
}

const PRODUCT_TYPES: ProductType[] = ["physical", "digital"];
const FULFILLMENT_KINDS: FulfilmentKind[] = ["physical", "digital"];
const PRODUCT_STATUSES: ProductStatus[] = ["active", "sold_out", "archived"];
const PRODUCT_COLORS = ["#26323f", "#2b2b2b", "#211f29", "#1d2230", "#1f3a33", "#442f2c"];

export function parseCreatorProductInput(
  input: unknown,
  context: { creatorId: string; playbackId: string },
): ProductParseResult {
  const record = asRecord(input);
  if (hasProtectedProductField(record)) return { ok: false, error: "protected_product_field" };
  if (record.subsOnly !== undefined || record.subs_only !== undefined) return { ok: false, error: "store_access_scope_forbidden" };
  if (record.resource !== undefined) return { ok: false, error: "playback_resource_forbidden" };
  const creatorId = normalizeEvmAddress(context.creatorId);
  const playbackId = trimBounded(context.playbackId, 80);
  if (!creatorId || !playbackId) return { ok: false, error: "bad_owner" };

  const name = trimBounded(record.name, 64);
  if (!name) return { ok: false, error: "missing_product_name" };

  const price = parseUsdcPrice(record.price);
  if (!price || price.value > MAX_PAID_AMOUNT_USD) return { ok: false, error: "bad_price" };

  const requestedFulfillment = record.fulfillmentKind;
  if (requestedFulfillment !== undefined && !isFulfillmentKind(requestedFulfillment)) return { ok: false, error: "bad_fulfillment_kind" };
  const requestedProductType = record.productType ?? record.product_type;
  if (requestedProductType !== undefined && !isProductType(requestedProductType)) return { ok: false, error: "bad_product_type" };
  const fulfillmentKind = requestedFulfillment ?? fulfillmentKindForProductType(productTypeFrom(record));
  const productType = record.productType !== undefined || record.product_type !== undefined
    ? productTypeFrom(record)
    : productTypeForFulfillmentKind(fulfillmentKind);
  if (!isFulfillmentCompatible(productType, fulfillmentKind)) return { ok: false, error: "fulfillment_kind_mismatch" };
  const inventory = fulfillmentKind === "digital" ? null : normalizeInventory(record.inventory);
  const effectiveValidation = validateEffectiveProductFulfillment({ product_type: productType, fulfillment_kind: fulfillmentKind, inventory });
  if (!effectiveValidation.ok) return effectiveValidation;
  const digitalResource = parseDigitalResource(record);
  if (fulfillmentKind === "digital" && !digitalResource) return { ok: false, error: "digital_delivery_required" };
  if (fulfillmentKind === "physical" && hasDigitalResourceInput(record)) return { ok: false, error: "digital_delivery_not_allowed" };
  const description = trimBounded(record.description, 240);
  const imageColor = normalizeHexColor(record.imageColor) ?? defaultProductColor(name);
  const imageUrl = normalizeHttpsUrl(record.imageUrl);

  return {
    ok: true,
    value: {
      creatorId,
      playbackId,
      name,
      ...(description ? { description } : {}),
      price: price.value,
      priceUsdcUnits: price.units,
      currency: "USDC",
      imageColor,
      ...(imageUrl ? { imageUrl } : {}),
      productType,
      fulfillmentKind,
      inventory,
      allowRepeatPurchase: fulfillmentKind === "physical" && Boolean(record.allowRepeatPurchase),
      status: "active",
      ...(digitalResource ? { digitalResource } : {}),
    },
  };
}

export function creatorProductToRow(product: CreatorProductDraft, id: string) {
  return {
    id,
    playback_id: product.playbackId,
    creator_id: product.creatorId,
    name: product.name,
    description: product.description ?? null,
    price: product.price,
    price_usdc_units: product.priceUsdcUnits,
    currency: "USDC",
    image_color: product.imageColor,
    image_url: product.imageUrl ?? null,
    product_type: product.productType,
    fulfillment_kind: product.fulfillmentKind,
    inventory: product.inventory,
    subs_only: false,
    allow_repeat_purchase: product.allowRepeatPurchase,
    status: product.status,
  };
}

export function parseCreatorProductStatusInput(input: unknown): StatusParseResult {
  const record = asRecord(input);
  if (!isProductStatus(record.status)) return { ok: false, error: "bad_product_status" };
  return { ok: true, value: { status: record.status } };
}

type EditParseResult = ValidationResult<CreatorProductEditRow>;

/**
 * Build a partial product update row from only the fields present in `input`.
 * Used by PATCH for full edits (status-only edits also work). Validates each
 * provided field; rejects an empty patch so a no-op can't silently "succeed".
 */
export function parseCreatorProductEditInput(input: unknown): EditParseResult {
  const record = asRecord(input);
  if (hasProtectedProductField(record)) return { ok: false, error: "protected_product_field" };
  if (record.subsOnly !== undefined || record.subs_only !== undefined) return { ok: false, error: "store_access_scope_forbidden" };
  if (record.resource !== undefined) return { ok: false, error: "playback_resource_forbidden" };
  const patch: CreatorProductEditRow = {};

  if (record.name !== undefined) {
    const name = trimBounded(record.name, 64);
    if (!name) return { ok: false, error: "missing_product_name" };
    patch.name = name;
  }
  if (record.price !== undefined) {
    const price = parseUsdcPrice(record.price);
    if (!price || price.value > MAX_PAID_AMOUNT_USD) return { ok: false, error: "bad_price" };
    patch.price = price.value;
  }
  if (record.inventory !== undefined) patch.inventory = normalizeInventory(record.inventory);
  if (record.description !== undefined) patch.description = trimBounded(record.description, 240) ?? null;
  const type = record.productType ?? record.product_type;
  if (type !== undefined) {
    if (!isProductType(type)) return { ok: false, error: "bad_product_type" };
    patch.product_type = type;
    patch.fulfillment_kind = fulfillmentKindForProductType(type);
  }
  if (record.fulfillmentKind !== undefined) {
    if (!isFulfillmentKind(record.fulfillmentKind)) return { ok: false, error: "bad_fulfillment_kind" };
    patch.fulfillment_kind = record.fulfillmentKind;
    if (record.productType === undefined && record.product_type === undefined) patch.product_type = productTypeForFulfillmentKind(record.fulfillmentKind);
  }
  if (record.allowRepeatPurchase !== undefined) patch.allow_repeat_purchase = Boolean(record.allowRepeatPurchase);
  if (hasDigitalResourceInput(record)) {
    const resource = parseDigitalResource(record);
    if (!resource) return { ok: false, error: "bad_digital_delivery" };
    patch.digital_resource = resource;
  }
  if (record.imageColor !== undefined) {
    const color = normalizeHexColor(record.imageColor);
    if (color) patch.image_color = color;
  }
  if (record.imageUrl !== undefined) patch.image_url = normalizeHttpsUrl(record.imageUrl) ?? null;
  if (record.status !== undefined) {
    if (!isProductStatus(record.status)) return { ok: false, error: "bad_product_status" };
    patch.status = record.status;
  }

  if (Object.keys(patch).length === 0) return { ok: false, error: "empty_patch" };
  return { ok: true, value: patch };
}

export function validateEffectiveProductFulfillment(
  product: Pick<CreatorProductEditRow, "product_type" | "fulfillment_kind" | "inventory">,
): ValidationResult<void> {
  const productType = product.product_type;
  const fulfillmentKind = product.fulfillment_kind ?? (productType ? fulfillmentKindForProductType(productType) : undefined);
  if (productType && fulfillmentKind && !isFulfillmentCompatible(productType, fulfillmentKind)) {
    return { ok: false, error: "fulfillment_kind_mismatch" };
  }
  if (fulfillmentKind === "physical" && product.inventory === null) return { ok: false, error: "physical_inventory_required" };
  if (fulfillmentKind === "digital" && product.inventory !== null && product.inventory !== undefined) return { ok: false, error: "digital_inventory_must_be_unlimited" };
  return { ok: true, value: undefined };
}

export function buildFeaturedProductRow({
  creatorId,
  playbackId,
  productId,
  now = new Date().toISOString(),
}: {
  creatorId: string;
  playbackId: string;
  productId: string;
  now?: string;
}) {
  return {
    creator_id: normalizeEvmAddress(creatorId) ?? creatorId.toLowerCase(),
    playback_id: playbackId,
    product_id: productId,
    sort_order: 0,
    is_highlighted: true,
    highlighted_at: now,
  };
}

function normalizeInventory(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0) return null;
  return Math.min(999999, Math.floor(amount));
}

function defaultProductColor(_name: string): string {
  return PRODUCT_COLORS[0];
}

function isProductType(value: unknown): value is ProductType {
  return isOneOf(value, PRODUCT_TYPES);
}

function productTypeFrom(record: Record<string, unknown>): ProductType {
  const type = record.productType ?? record.product_type;
  return isProductType(type) ? type : "physical";
}

function fulfillmentKindForProductType(productType: ProductType): FulfilmentKind {
  return productType;
}

function isFulfillmentCompatible(productType: ProductType, kind: FulfilmentKind): boolean {
  return productType === kind;
}

function productTypeForFulfillmentKind(kind: FulfilmentKind): ProductType {
  return kind;
}

function isFulfillmentKind(value: unknown): value is FulfilmentKind {
  return isOneOf(value, FULFILLMENT_KINDS);
}

function hasDigitalResourceInput(record: Record<string, unknown>) {
  return record.digitalDeliveryUrl !== undefined || record.digitalUploadPath !== undefined;
}

function parseDigitalResource(record: Record<string, unknown>): DigitalResourceIntent | undefined {
  if (record.digitalDeliveryUrl !== undefined) {
    const url = normalizeHttpsUrl(record.digitalDeliveryUrl);
    return url ? { kind: "external", reference: url } : undefined;
  }
  if (record.digitalUploadPath !== undefined) {
    const path = trimBounded(record.digitalUploadPath, 500);
    return path && /^digital-products\/[0-9a-fx/-]+[a-z0-9._-]+$/i.test(path)
      ? { kind: "download", reference: path }
      : undefined;
  }
  return undefined;
}

function hasProtectedProductField(record: Record<string, unknown>): boolean {
  return ["creatorDestination", "creator_destination", "recipient", "priceUsdcUnits", "price_usdc_units", "resourceReference", "resource_reference", "deliveryCiphertext", "delivery_ciphertext"].some(
    (field) => record[field] !== undefined,
  );
}

function parseUsdcPrice(value: unknown): { value: number; units: number } | null {
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
  if (!/^\d+(?:\.\d{1,6})?$/.test(text)) return null;
  const [whole, fraction = ""] = text.split(".");
  const units = Number(whole) * 1_000_000 + Number((fraction + "000000").slice(0, 6));
  if (!Number.isSafeInteger(units) || units <= 0) return null;
  return { value: units / 1_000_000, units };
}

function isProductStatus(value: unknown): value is ProductStatus {
  return isOneOf(value, PRODUCT_STATUSES);
}
