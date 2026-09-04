// ── Core domain types (the rebuild contract) ───────────────────────

export type ViewMode = "free" | "one-time" | "monthly";

export type ProductType = "physical" | "digital" | "merch" | "ad";
export type ProductStatus = "active" | "sold_out" | "archived";
export type OrderStatus = "pending" | "completed" | "failed" | "refunded";

export interface Creator {
  /** lowercase EVM wallet address — the canonical ownership key */
  creatorId: string;
  /** human-readable bio-link slug, e.g. "adaplays" → tvin.bio/adaplays */
  username: string;
  displayName: string;
  bio?: string;
  avatarColor?: string; // gradient seed for placeholder art
  avatarUrl?: string;
  headerUrl?: string; // channel stage header (shown when offline)
  /** Tier-1 brand accent (framework §8) — contrast-guarded at render time. */
  accentColor?: string;
  /** Constrained theme variant: midnight (default) · dim · voltage. */
  themeVariant?: "midnight" | "dim" | "voltage";
  subscriberCount: number;
  socialLinks?: { kind: string; url: string }[];
  category?: string;
}

export interface Stream {
  playbackId: string;
  creatorId: string;
  title: string;
  description?: string;
  viewMode: ViewMode;
  amount: number; // USD/USDC when gated
  isActive: boolean; // live now
  viewerCount: number;
  thumbColor: string; // placeholder gradient seed
  startedAt?: string;
  paidUsers: string[]; // wallets that unlocked
  donationPresets: number[];
  record: boolean;
  livepeerId?: string; // Livepeer stream id — owner-scoped mutations
  livepeerPlaybackId?: string; // Livepeer playback id — viewer HLS resolution
}

export interface Video {
  playbackId: string;
  creatorId: string;
  assetName: string;
  title: string;
  viewMode: ViewMode;
  amount: number;
  views: number;
  durationSec: number;
  publishedAt: string;
  thumbColor: string;
  thumbnailUrl?: string;
  paidUsers: string[];
  disabled?: boolean;
  status: "ready" | "processing" | "not_found";
  livepeerId?: string;
  livepeerPlaybackId?: string;
}

export interface Product {
  id: string;
  playbackId: string; // channel
  creatorId: string;
  name: string;
  description?: string;
  price: number;
  currency: "USDC";
  imageColor: string; // placeholder seed
  imageUrl?: string;
  productType: ProductType;
  /** Null means unlimited inventory. */
  inventory: number | null;
  fulfillmentKind?: FulfilmentKind;
  allowRepeatPurchase?: boolean;
  subsOnly?: boolean;
  status: ProductStatus;
}

export interface Order {
  id: string;
  productId: string;
  buyerAddress: string;
  sellerAddress: string;
  amount: number;
  txHash: string;
  status: OrderStatus;
  productSnapshot: Pick<Product, "name" | "price" | "imageColor">;
  createdAt: string;
  fulfillmentStatus?: PhysicalFulfilmentStatus | null;
  fulfilledAt?: string | null;
  cancelledAt?: string | null;
}

/** Safe creator-dashboard order shape. Buyer/seller identity stays server-side. */
export type CreatorOrder = Omit<Order, "buyerAddress" | "sellerAddress">;

export interface FeaturedProduct {
  playbackId: string;
  productId: string;
  creatorId: string;
  sortOrder: number;
  isHighlighted: boolean;
}

export type FeaturedProductWithProduct = FeaturedProduct & { product: Product };

export type ChatKind = "message" | "donation" | "system";

export interface ChatMessage {
  id: string;
  streamId: string;
  sender: string; // short display handle
  walletAddress: string;
  message: string;
  kind: ChatKind;
  amount?: number; // for donations
  role?: "host" | "mod" | "viewer";
  nameColor?: string;
  timestamp: string;
}

export interface VodComment {
  id: string;
  playbackId: string;
  walletAddress: string;
  sender: string;
  message: string;
  timestamp: string;
}

export type NotificationType = "payment" | "subscription" | "donation" | "order" | "other";

export interface CreatorNotification {
  id: string;
  type: NotificationType;
  title: string;
  message: string;
  walletAddress: string;
  txHash?: string;
  amount?: number;
  createdAt: string;
  read?: boolean;
}

export interface CreatorProfilePayload {
  creator: Creator;
  audience: {
    followerCount: number;
    activeMemberCount: number;
  };
  stream: Stream | null;
  videos: Video[];
  products: Product[];
  featuredProducts: FeaturedProductWithProduct[];
  notifications: CreatorNotification[];
  orders: CreatorOrder[];
}

// ── Money moments ──────────────────────────────────────────────────

export type MoneyMoment = "unlock" | "subscribe" | "tip" | "buy" | "fund";
export type PaymentPhase = "idle" | "preparing" | "confirming" | "success" | "error";

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

// ── Scoped channel/content access contracts ───────────────────────

export type ChannelPlanBillingKind = "one_time" | "recurring";
export type ChannelPlanDurationKind = "permanent" | "fixed";
export type ChannelPlanInterval = "monthly" | "annual";
export type ChannelGrantKind = "permanent" | "fixed_term" | "recurring_term";
export type ContentAccessPolicy =
  | "public"
  | "members_only"
  | "one_time_only"
  | "members_or_one_time";
export type ResourceKind = "livestream" | "vod";
declare const normalizedWalletAddressBrand: unique symbol;
export type NormalizedWalletAddress = string & {
  readonly [normalizedWalletAddressBrand]: "NormalizedWalletAddress";
};
declare const usdcUnitsDtoBrand: unique symbol;
/** JSON-safe, canonical positive decimal representation of USDC base units. */
export type UsdcUnitsDto = string & {
  readonly [usdcUnitsDtoBrand]: "UsdcUnitsDto";
};

export interface PlanRevision {
  planId: string;
  revision: number;
  creatorId: NormalizedWalletAddress;
  payoutRecipient: NormalizedWalletAddress;
  name: string;
  description?: string;
  status: "draft" | "active" | "archived";
  billingKind: ChannelPlanBillingKind;
  durationKind: ChannelPlanDurationKind | null;
  durationDays: number | null;
  interval: ChannelPlanInterval | null;
  amountUsdcUnits: bigint;
}

export interface ChannelAccessGrant {
  id: string;
  creatorId: NormalizedWalletAddress;
  memberWallet: NormalizedWalletAddress;
  sourcePlanId: string;
  sourcePlanRevision: number;
  sourcePaymentId: string;
  grantKind: ChannelGrantKind;
  startsAt: string;
  expiresAt: string | null;
}

export interface ContentEntitlement {
  id: string;
  buyerWallet: NormalizedWalletAddress;
  creatorId: NormalizedWalletAddress;
  resourceKind: ResourceKind;
  resourceId: string;
  sourceOfferRevision: number;
  sourcePaymentId: string;
  settledAt: string;
  /** Present only for livestream tickets whose replay promise follows the event. */
  livestreamEventId?: string;
}

// ── Commerce contract ──────────────────────────────────────────────

export type FulfilmentKind = "physical" | "digital" | "membership" | "live";

export type PhysicalFulfilmentStatus =
  | "pending"
  | "processing"
  | "shipped"
  | "delivered"
  | "cancelled"
  | "returned";

export type CommerceOutcome =
  | { kind: "paid" }
  | { kind: "paid_duplicate" }
  | { kind: "payment_failed"; reason: "rejected" }
  | { kind: "duplicate_purchase" }
  | { kind: "oversold" }
  | { kind: "checkout_expired" }
  | { kind: "delivery_required" }
  | { kind: "price_or_product_changed" }
  | { kind: "duplicate_payment_recovery_required" }
  | { kind: "payment_recovery_required" };

export interface MembershipEntitlement {
  durationDays: 30;
  renewable: "manual";
}
