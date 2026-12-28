import type { PublicKey } from "@solana/web3.js";
import type { SignedIntentPayload } from "./intent";
import { DEVNET_CLUSTER, INTENT_VERSION } from "./intent";
import type { ReservationAccount } from "./pat";

/**
 * Merchant-side acceptance checks for the QR rail (model checks M2-M9).
 *
 * The chain cannot protect a merchant who hands over goods against an intent it has not
 * settled yet, so everything here runs on the merchant's device before it accepts.
 * `evaluateAcceptance` is pure: callers pass in the clock, the merchant's wallet key,
 * the last known reservation state and what is already accepted-but-unsettled.
 */

export interface MerchantPolicy {
  /** M5: longest intent window (expires_at - created_at) the merchant accepts, in seconds. */
  maxWindowSecs: number;
  /** M4: assumed maximum clock skew between this device and chain time (delta), in seconds. */
  clockSkewSecs: number;
  /** M8: oldest reservation snapshot (S) the merchant will rely on, in seconds. */
  maxSyncAgeSecs: number;
  /** M6: largest single offline sale in lamports (A_M). null = only the reservation's per-payment cap applies. */
  maxSaleAmount: string | null;
  /** M2: block payments addressed to any wallet other than the connected one. Off only for relayers. */
  requireOwnPayee: boolean;
  /** M7: accept without ever having read the reservation. Off by default: this is the ghost-reservation attack. */
  allowUnknownReservation: boolean;
}

/**
 * PLACEHOLDER VALUES. They are configurable on purpose: the research (risk model, Part 1 variable
 * definition) is meant to set them from measurements, not from these guesses.
 */
export const DEFAULT_MERCHANT_POLICY: MerchantPolicy = {
  maxWindowSecs: 3600,
  clockSkewSecs: 120,
  maxSyncAgeSecs: 3600,
  maxSaleAmount: null,
  requireOwnPayee: true,
  allowUnknownReservation: false,
};

/** What the merchant last read from the chain about one reservation. All numbers as strings so it is JSON-safe. */
export interface ReservationSnapshot {
  address: string;
  owner: string;
  capacity: string;
  committed: string;
  perPaymentCap: string;
  expiresAt: number;
  settleDeadline: number;
  delegate: string | null;
  mint: string | null;
  syncedAt: number;
}

export type AcceptanceCheck = "M2" | "M3" | "M4" | "M5" | "M6" | "M7" | "M8";

export interface AcceptanceContext {
  policy: MerchantPolicy;
  /** Merchant device clock, unix seconds (no chain offset: that is the point of the skew allowance). */
  nowLocal: number;
  /** The merchant's connected wallet, if any. */
  merchantKey: PublicKey | null;
  /** Last known reservation state, or null if never read. */
  snapshot: ReservationSnapshot | null;
  /** Value this merchant already accepted on the same reservation and has not seen settled. */
  acceptedUnsettled: bigint;
  /** Same payment_id already in the merchant's pending list (a rescan). */
  alreadyPending?: boolean;
  expectedCluster?: number;
}

export interface AcceptanceResult {
  ok: boolean;
  blocks: { check: AcceptanceCheck; message: string }[];
  warnings: string[];
}

export function evaluateAcceptance(intent: SignedIntentPayload, ctx: AcceptanceContext): AcceptanceResult {
  const { policy, nowLocal, merchantKey, snapshot, acceptedUnsettled } = ctx;
  const blocks: AcceptanceResult["blocks"] = [];
  const warnings: string[] = [];
  const block = (check: AcceptanceCheck, message: string) => blocks.push({ check, message });
  const now = BigInt(nowLocal);
  const skew = BigInt(policy.clockSkewSecs);

  // M2: payee is me.
  if (policy.requireOwnPayee) {
    if (!merchantKey) {
      block("M2", "Connect your wallet so PAT can check that this payment is addressed to you.");
    } else if (!intent.merchant.equals(merchantKey)) {
      block("M2", "This payment is addressed to a different wallet, not yours. Don't hand over goods for it.");
    }
  }

  // M3: structural.
  if (intent.version !== INTENT_VERSION) block("M3", "Unsupported payment version.");
  if (intent.cluster !== (ctx.expectedCluster ?? DEVNET_CLUSTER)) block("M3", "This payment is for a different network.");
  if (intent.amount <= 0n) block("M3", "The payment amount must be greater than zero.");

  // M4: not expired, not dated in the future, allowing for clock skew.
  if (now + skew > intent.expiresAt) block("M4", "This payment has expired. Ask the payer for a new one.");
  if (intent.createdAt > now + skew) block("M4", "This payment is dated in the future. Check your device clock.");
  if (intent.createdAt > intent.expiresAt) block("M4", "This payment's time window is invalid.");

  // M5: the payer chooses the window, so the merchant caps it (the wallet's 1h is a wallet habit, not a rule).
  if (intent.expiresAt - intent.createdAt > BigInt(policy.maxWindowSecs)) {
    block("M5", "This payment stays valid for longer than you accept. Ask for a shorter one.");
  }

  // M6: merchant's own sale cap.
  if (policy.maxSaleAmount !== null && intent.amount > BigInt(policy.maxSaleAmount)) {
    block("M6", "This is above the largest offline sale you accept.");
  }

  // M7 / M8: reservation state.
  if (!snapshot) {
    if (policy.allowUnknownReservation) {
      warnings.push("This reservation has never been checked on-chain. Nothing proves the payer has funds behind it.");
    } else {
      block("M7", "PAT has not seen this reservation on-chain yet. Go online once to load it, then accept.");
    }
  } else {
    if (snapshot.address !== intent.reservation.toBase58()) {
      block("M7", "Stored reservation state does not match this payment.");
    }
    if (snapshot.delegate || snapshot.mint) {
      block("M7", "This payment names a phone (USSD) reservation, which cannot be settled from a QR code.");
    }
    if (snapshot.owner !== intent.payer.toBase58()) {
      block("M7", "The signer is not the owner of this reservation.");
    }
    if (intent.amount > BigInt(snapshot.perPaymentCap)) {
      block("M6", "This is above the reservation's per-payment cap, so the chain would reject it.");
    }
    if (intent.expiresAt > BigInt(snapshot.expiresAt)) {
      block("M7", "This payment outlives its reservation.");
    }
    if (now > BigInt(snapshot.settleDeadline)) {
      block("M7", "This reservation's settle window has closed, so the payment can no longer be collected.");
    }
    const remaining = BigInt(snapshot.capacity) - BigInt(snapshot.committed) - acceptedUnsettled;
    if (intent.amount > (remaining > 0n ? remaining : 0n)) {
      block("M7", "The reservation does not have enough left once the payments you already accepted are counted.");
    }
    if (nowLocal - snapshot.syncedAt > policy.maxSyncAgeSecs) {
      block("M8", "Reservation state is too old to rely on. Go online to refresh it.");
    }
  }

  // M9: a rescan of the same payment is harmless, so only note it.
  if (ctx.alreadyPending) warnings.push("You already hold this payment. It will not be counted twice.");

  return { ok: blocks.length === 0, blocks, warnings };
}

/** Sum of accepted-but-unsettled amounts on one reservation, excluding one payment_id (the one being re-checked). */
export function exposureOnReservation(
  pending: { paymentId: string; amount: string; payload: string }[],
  reservation: string,
  excludePaymentId: string,
): bigint {
  let total = 0n;
  for (const p of pending) {
    if (p.paymentId === excludePaymentId) continue;
    try {
      const parsed = JSON.parse(p.payload) as { intent?: { reservation?: string } };
      if (parsed.intent?.reservation === reservation) total += BigInt(p.amount);
    } catch {
      /* an unreadable entry cannot be attributed to a reservation */
    }
  }
  return total;
}

export function snapshotFromAccount(address: string, a: ReservationAccount, syncedAt: number): ReservationSnapshot {
  return {
    address,
    owner: a.owner.toBase58(),
    capacity: a.capacity.toString(),
    committed: a.committed.toString(),
    perPaymentCap: a.perPaymentCap.toString(),
    expiresAt: Number(a.expiresAt),
    settleDeadline: Number(a.settleDeadline),
    delegate: a.delegate ? a.delegate.toBase58() : null,
    mint: a.mint ? a.mint.toBase58() : null,
    syncedAt,
  };
}

// ---- browser storage (guarded: storage can be missing, full or cleared) ----

const SNAPSHOTS_KEY = "pat:merchant_reservations";
const POLICY_KEY = "pat:merchant_policy";

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function getReservationSnapshot(address: string): ReservationSnapshot | null {
  return readJson<Record<string, ReservationSnapshot>>(SNAPSHOTS_KEY, {})[address] ?? null;
}

export function saveReservationSnapshot(s: ReservationSnapshot): void {
  try {
    const all = readJson<Record<string, ReservationSnapshot>>(SNAPSHOTS_KEY, {});
    all[s.address] = s;
    localStorage.setItem(SNAPSHOTS_KEY, JSON.stringify(all));
  } catch {
    /* storage unavailable: the next acceptance simply has no snapshot and is blocked by M7 */
  }
}

export function getMerchantPolicy(): MerchantPolicy {
  return { ...DEFAULT_MERCHANT_POLICY, ...readJson<Partial<MerchantPolicy>>(POLICY_KEY, {}) };
}

export function saveMerchantPolicy(p: Partial<MerchantPolicy>): MerchantPolicy {
  const next = { ...getMerchantPolicy(), ...p };
  try {
    localStorage.setItem(POLICY_KEY, JSON.stringify(next));
  } catch {
    /* keep the in-memory value for this call */
  }
  return next;
}
