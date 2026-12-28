import type { PublicKey } from "@solana/web3.js";
import type { SignedIntentPayload } from "./intent";
import { DEVNET_CLUSTER, INTENT_VERSION } from "./intent";
import type { ReservationAccount } from "./pat";

export interface MerchantPolicy {
  maxWindowSecs: number;
  clockSkewSecs: number;
  maxSyncAgeSecs: number;
  maxSaleAmount: string | null;
  requireOwnPayee: boolean;
  allowUnknownReservation: boolean;
  maxTotalExposure: string | null;
  minSettleBudgetSecs: number;
  requireSlotCheck: boolean;
}

export const DEFAULT_MERCHANT_POLICY: MerchantPolicy = {
  maxWindowSecs: 3600,
  clockSkewSecs: 120,
  maxSyncAgeSecs: 3600,
  maxSaleAmount: null,
  requireOwnPayee: true,
  allowUnknownReservation: false,
  maxTotalExposure: null,
  minSettleBudgetSecs: 0,
  requireSlotCheck: true,
};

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
  rentReserve?: string;
  paymentsSettled?: number;
  paymentRent?: string;
}

export type AcceptanceCheck = "M2" | "M3" | "M4" | "M5" | "M6" | "M7" | "M8" | "M11" | "M12" | "M13";

export interface AcceptanceContext {
  policy: MerchantPolicy;
  nowLocal: number;
  merchantKey: PublicKey | null;
  snapshot: ReservationSnapshot | null;
  acceptedUnsettled: bigint;
  acceptedUnsettledCount: number;
  totalAcceptedUnsettled: bigint;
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
  const block = (check: AcceptanceCheck, message: string) => {
    blocks.push({ check, message });
  };
  const now = BigInt(nowLocal);
  const skew = BigInt(policy.clockSkewSecs);

  if (policy.requireOwnPayee) {
    if (!merchantKey) {
      block("M2", "Connect your wallet so PAT can check that this payment is addressed to you.");
    } else if (!intent.merchant.equals(merchantKey)) {
      block("M2", "This payment is addressed to a different wallet, not yours. Don't hand over goods for it.");
    }
  }

  if (intent.version !== INTENT_VERSION) block("M3", "Unsupported payment version.");
  if (intent.cluster !== (ctx.expectedCluster ?? DEVNET_CLUSTER)) block("M3", "This payment is for a different network.");
  if (intent.amount <= 0n) block("M3", "The payment amount must be greater than zero.");

  if (now + skew > intent.expiresAt) block("M4", "This payment has expired. Ask the payer for a new one.");
  if (intent.createdAt > now + skew) block("M4", "This payment is dated in the future. Check your device clock.");
  if (intent.createdAt > intent.expiresAt) block("M4", "This payment's time window is invalid.");

  if (intent.expiresAt - intent.createdAt > BigInt(policy.maxWindowSecs)) {
    block("M5", "This payment stays valid for longer than you accept. Ask for a shorter one.");
  }

  if (policy.maxSaleAmount !== null && intent.amount > BigInt(policy.maxSaleAmount)) {
    block("M6", "This is above the largest offline sale you accept.");
  }

  if (policy.maxTotalExposure !== null) {
    if (ctx.totalAcceptedUnsettled + intent.amount > BigInt(policy.maxTotalExposure)) {
      block("M11", "Accepting this would take your unsettled offline sales above your total limit. Settle some payments first.");
    }
  }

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

    if (policy.minSettleBudgetSecs > 0) {
      const budget = snapshot.settleDeadline - (nowLocal + policy.clockSkewSecs);
      if (budget < policy.minSettleBudgetSecs) {
        block("M12", "There is not enough time left to settle this payment before the reservation's settle window closes. Don't accept it unless you will be online sooner.");
      }
    }

    if (policy.requireSlotCheck) {
      if (snapshot.rentReserve === undefined || !snapshot.paymentRent || BigInt(snapshot.paymentRent) <= 0n) {
        block("M13", "PAT cannot tell how many payment slots this reservation has left. Go online once to refresh it.");
      } else {
        const slotsLeft = BigInt(snapshot.rentReserve) / BigInt(snapshot.paymentRent);
        if (BigInt(ctx.acceptedUnsettledCount) + 1n > slotsLeft) {
          block("M13", "This reservation does not have enough payment slots left for this payment and the ones you already accepted.");
        }
      }
    }
  }

  if (ctx.alreadyPending) warnings.push("You already hold this payment. It will not be counted twice.");

  return { ok: blocks.length === 0, blocks, warnings };
}

export interface PendingLike {
  paymentId: string;
  amount: string;
  payload: string;
}

export interface ExposureStats {
  onReservation: bigint;
  countOnReservation: number;
  total: bigint;
}

export function exposureStats(
  pending: PendingLike[],
  reservation: string,
  excludePaymentId: string,
  nowLocal: number,
  settleDeadlineOf: (reservation: string) => number | undefined,
): ExposureStats {
  const out: ExposureStats = { onReservation: 0n, countOnReservation: 0, total: 0n };
  for (const p of pending) {
    if (p.paymentId === excludePaymentId) continue;
    let res: string | undefined;
    try {
      const parsed = JSON.parse(p.payload) as { intent?: { reservation?: string } };
      res = parsed.intent?.reservation;
    } catch {
      res = undefined;
    }
    if (res !== undefined) {
      const deadline = settleDeadlineOf(res);
      if (deadline !== undefined && nowLocal > deadline) continue;
    }
    const amount = BigInt(p.amount);
    out.total += amount;
    if (res === reservation) {
      out.onReservation += amount;
      out.countOnReservation += 1;
    }
  }
  return out;
}

export function exposureOnReservation(
  pending: PendingLike[],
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
      // Ignore malformed payloads.
    }
  }
  return total;
}

export function snapshotFromAccount(
  address: string,
  a: ReservationAccount,
  syncedAt: number,
  paymentRent: bigint | null = null,
): ReservationSnapshot {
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
    rentReserve: a.rentReserve.toString(),
    paymentsSettled: a.paymentsSettled,
    ...(paymentRent !== null ? { paymentRent: paymentRent.toString() } : {}),
  };
}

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
    // Storage unavailable; next check falls back to missing snapshot.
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
    // Keep the in-memory value for this call.
  }
  return next;
}