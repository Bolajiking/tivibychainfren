import "server-only";

/**
 * Server switch for direct physical Store payments.
 *
 * - unset / "disabled": closed for everyone (default).
 * - "canary": open only to the wallet in PHYSICAL_CHECKOUT_CANARY_BUYER, so the
 *   owner can place one real order through the production payment provider.
 * - "enabled": open to every buyer. Turning this on is a separate reviewed
 *   release gated by `npm run payments:preflight`.
 */
export const PHYSICAL_CHECKOUT_ENV = "TVINBIO_PHYSICAL_CHECKOUT";
export const PHYSICAL_CHECKOUT_CANARY_BUYER_ENV = "PHYSICAL_CHECKOUT_CANARY_BUYER";

export function physicalCheckoutEnabled(
  buyerAddress: string,
  environment: Record<string, string | undefined> = process.env,
): boolean {
  const mode = environment[PHYSICAL_CHECKOUT_ENV];
  if (mode === "enabled") return true;
  if (mode !== "canary") return false;
  const canary = environment[PHYSICAL_CHECKOUT_CANARY_BUYER_ENV]?.trim().toLowerCase() ?? "";
  return /^0x[0-9a-f]{40}$/.test(canary) && canary === buyerAddress.trim().toLowerCase();
}
