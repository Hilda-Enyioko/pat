import { describe, expect, it } from "vitest";
import { Keypair } from "@solana/web3.js";
import { buildIntent } from "../lib/intent.js";
import {
  DEFAULT_MERCHANT_POLICY,
  evaluateAcceptance,
  exposureOnReservation,
  type AcceptanceContext,
  type ReservationSnapshot,
} from "../lib/merchantPolicy.js";

const NOW = 1_800_000_000;
const payer = Keypair.generate().publicKey;
const merchant = Keypair.generate().publicKey;
const reservation = Keypair.generate().publicKey;

const intent = (over: Partial<Parameters<typeof buildIntent>[0]> = {}) =>
  buildIntent({
    paymentId: new Uint8Array(32).fill(7),
    payer,
    merchant,
    reservation,
    amount: 200n,
    createdAt: BigInt(NOW - 60),
    expiresAt: BigInt(NOW + 3000),
    sequence: 0,
    committedAfter: 200n,
    ...over,
  });

const snap = (over: Partial<ReservationSnapshot> = {}): ReservationSnapshot => ({
  address: reservation.toBase58(),
  owner: payer.toBase58(),
  capacity: "1000",
  committed: "0",
  perPaymentCap: "500",
  expiresAt: NOW + 20_000,
  settleDeadline: NOW + 21_800,
  delegate: null,
  mint: null,
  syncedAt: NOW - 120,
  ...over,
});

const ctx = (over: Partial<AcceptanceContext> = {}): AcceptanceContext => ({
  policy: DEFAULT_MERCHANT_POLICY,
  nowLocal: NOW,
  merchantKey: merchant,
  snapshot: snap(),
  acceptedUnsettled: 0n,
  ...over,
});

const checks = (i: ReturnType<typeof intent>, c: AcceptanceContext) =>
  evaluateAcceptance(i, c).blocks.map((b) => b.check);

describe("evaluateAcceptance", () => {
  it("accepts a well-formed payment against a fresh, funded reservation", () => {
    const r = evaluateAcceptance(intent(), ctx());
    expect(r.ok).toBe(true);
    expect(r.blocks).toEqual([]);
  });

  it("M2: blocks a payment addressed to another wallet", () => {
    expect(checks(intent({ merchant: Keypair.generate().publicKey }), ctx())).toContain("M2");
  });

  it("M2: blocks when no wallet is connected, unless relaying", () => {
    expect(checks(intent(), ctx({ merchantKey: null }))).toContain("M2");
    const relayer = { ...DEFAULT_MERCHANT_POLICY, requireOwnPayee: false };
    expect(checks(intent(), ctx({ merchantKey: null, policy: relayer }))).not.toContain("M2");
  });

  it("M3: blocks the wrong cluster", () => {
    expect(checks(intent({ cluster: 2 }), ctx())).toContain("M3");
  });

  it("M4: blocks an expired intent, including one inside the clock-skew margin", () => {
    expect(checks(intent({ expiresAt: BigInt(NOW - 1) }), ctx())).toContain("M4");
    // 60 s left but the assumed skew is 120 s, so it is treated as expired.
    expect(checks(intent({ expiresAt: BigInt(NOW + 60) }), ctx())).toContain("M4");
  });

  it("M4: blocks an intent dated in the future", () => {
    expect(checks(intent({ createdAt: BigInt(NOW + 600), expiresAt: BigInt(NOW + 900) }), ctx())).toContain("M4");
  });

  it("M5: blocks an over-long window even if the intent is otherwise valid", () => {
    const long = intent({ createdAt: BigInt(NOW - 60), expiresAt: BigInt(NOW - 60 + 20_000) });
    expect(checks(long, ctx())).toContain("M5");
  });

  it("M6: blocks above the merchant's own sale cap and above the reservation's per-payment cap", () => {
    const capped = { ...DEFAULT_MERCHANT_POLICY, maxSaleAmount: "100" };
    expect(checks(intent(), ctx({ policy: capped }))).toContain("M6");
    expect(checks(intent({ amount: 600n, committedAfter: 600n }), ctx())).toContain("M6");
  });

  it("M7: blocks a reservation that has never been read (ghost reservation)", () => {
    expect(checks(intent(), ctx({ snapshot: null }))).toContain("M7");
    const lax = { ...DEFAULT_MERCHANT_POLICY, allowUnknownReservation: true };
    const r = evaluateAcceptance(intent(), ctx({ snapshot: null, policy: lax }));
    expect(r.ok).toBe(true);
    expect(r.warnings.length).toBeGreaterThan(0);
  });

  it("M7: blocks a USSD reservation, a wrong owner, an intent that outlives the reservation, and a closed settle window", () => {
    expect(checks(intent(), ctx({ snapshot: snap({ delegate: Keypair.generate().publicKey.toBase58() }) }))).toContain("M7");
    expect(checks(intent(), ctx({ snapshot: snap({ owner: Keypair.generate().publicKey.toBase58() }) }))).toContain("M7");
    expect(checks(intent(), ctx({ snapshot: snap({ expiresAt: NOW + 100 }) }))).toContain("M7");
    expect(checks(intent(), ctx({ snapshot: snap({ settleDeadline: NOW - 1 }) }))).toContain("M7");
  });

  it("M7: counts payments already accepted on the same reservation (double-issuance across sales)", () => {
    // 1000 capacity, 900 already promised to this merchant, a new 200 does not fit.
    expect(checks(intent(), ctx({ acceptedUnsettled: 900n }))).toContain("M7");
    // Exactly the remainder fits.
    expect(checks(intent({ amount: 100n, committedAfter: 100n }), ctx({ acceptedUnsettled: 900n }))).not.toContain("M7");
    // Value already settled on-chain is also subtracted.
    expect(checks(intent(), ctx({ snapshot: snap({ committed: "900" }) }))).toContain("M7");
  });

  it("M8: blocks a stale reservation snapshot", () => {
    expect(checks(intent(), ctx({ snapshot: snap({ syncedAt: NOW - 7200 }) }))).toContain("M8");
  });

  it("M9: a rescan is only a warning", () => {
    const r = evaluateAcceptance(intent(), ctx({ alreadyPending: true }));
    expect(r.ok).toBe(true);
    expect(r.warnings.length).toBe(1);
  });
});

describe("exposureOnReservation", () => {
  const entry = (id: string, res: string, amount: string) => ({
    paymentId: id,
    amount,
    payload: JSON.stringify({ intent: { reservation: res } }),
  });

  it("sums only the same reservation and skips the excluded payment", () => {
    const list = [entry("a", "R1", "100"), entry("b", "R1", "250"), entry("c", "R2", "999"), entry("d", "R1", "5")];
    expect(exposureOnReservation(list, "R1", "d")).toBe(350n);
  });

  it("ignores entries it cannot read", () => {
    const list = [{ paymentId: "x", amount: "10", payload: "not json" }, entry("a", "R1", "100")];
    expect(exposureOnReservation(list, "R1", "none")).toBe(100n);
  });
});
