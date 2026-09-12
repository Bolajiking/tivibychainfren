import { createPublicClient, fallback, http, parseUnits } from "viem";
import { base } from "viem/chains";
import { config } from "@/lib/config";
import { hasExactUsdcTransfer } from "@/lib/payment-settlement";

/**
 * SERVER-ONLY on-chain trust gate. Confirms a USDC Transfer actually landed on
 * Base before we grant access or write an order. Checks: receipt success, token
 * = USDC contract, sender (when provided) matches the claiming payer, recipient
 * matches, amount equals the server quote. Conclusive mismatches are `invalid`;
 * transient provider/RPC failures are `unavailable` so callers can retry safely.
 * Binding `from` to the payer stops one wallet's real payment
 * from being claimed by a different wallet. The confirmed block timestamp is
 * returned so a delayed settlement retry can prove that payment was mined
 * while its server-issued quote was still valid.
 */
const rpcUrls = [...new Set([
  ...(process.env.BASE_RPC_URLS ?? "").split(",").map((value) => value.trim()).filter(Boolean),
  process.env.BASE_RPC_URL?.trim(),
  "https://mainnet.base.org",
].filter((value): value is string => Boolean(value)))];

const client = createPublicClient({
  chain: base,
  transport: fallback(rpcUrls.map((url) => http(url))),
});

const isHash = (v: string) => /^0x[a-fA-F0-9]{64}$/.test(v);
const isAddr = (v: string) => /^0x[a-fA-F0-9]{40}$/.test(v);

export type UsdcTransferVerification =
  | { status: "valid"; blockTimestamp: Date }
  | { status: "invalid" }
  | { status: "unavailable" };

export async function verifyUsdcTransfer(opts: {
  txHash: string;
  expectedRecipient: string;
  expectedAmountUsd?: number;
  expectedAmountUnits?: bigint;
  /** When set, the on-chain Transfer `from` must equal this address. */
  expectedSender?: string;
}): Promise<UsdcTransferVerification> {
  const { txHash, expectedRecipient, expectedAmountUsd, expectedAmountUnits, expectedSender } = opts;
  if (!isHash(txHash)) return { status: "invalid" };
  if (!isAddr(expectedRecipient)) return { status: "invalid" };
  if (expectedSender !== undefined && !isAddr(expectedSender)) return { status: "invalid" };

  try {
    const confirmations = positiveInteger(process.env.PAYMENT_CONFIRMATIONS, 2);
    const timeout = positiveInteger(process.env.PAYMENT_RECEIPT_TIMEOUT_MS, 120_000);
    const receipt = await client.waitForTransactionReceipt({
      hash: txHash as `0x${string}`,
      confirmations,
      timeout,
    });
    if (receipt.status !== "success") return { status: "invalid" };
    const want = expectedAmountUnits ?? (
      typeof expectedAmountUsd === "number" && Number.isFinite(expectedAmountUsd) && expectedAmountUsd > 0
        ? parseUnits(expectedAmountUsd.toFixed(6), 6)
        : null
    );
    if (want === null || !expectedSender) return { status: "invalid" };
    if (!hasExactUsdcTransfer(receipt.logs, {
      usdcContract: config.payments.usdcContract,
      sender: expectedSender,
      recipient: expectedRecipient,
      amountUnits: want,
    })) return { status: "invalid" };
    const block = await client.getBlock({ blockNumber: receipt.blockNumber });
    const blockTimestamp = new Date(Number(block.timestamp) * 1000);
    return Number.isFinite(blockTimestamp.getTime())
      ? { status: "valid", blockTimestamp }
      : { status: "unavailable" };
  } catch {
    return { status: "unavailable" };
  }
}

function positiveInteger(value: string | undefined, fallback: number) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}
