import { describe, it, expect } from "vitest";
import { Keypair } from "@solana/web3.js";
import { buildIntent } from "../lib/intent.js";
import { DEFAULT_MERCHANT_POLICY, evaluateAcceptance, exposureStats, type AcceptanceContext } from "../lib/merchantPolicy.js";

const NOW = 1_000_000;
const RENT = 2_000_000n;
const payer = Keypair.generate().publicKey;
const merchant = Keypair.generate().publicKey;
const reservation = Keypair.generate().publicKey;

const intent = buildIntent({
  paymentId: new Uint8Array(32).fill(7), payer, merchant, reservation,
  amount: 100n, createdAt: BigInt(NOW), expiresAt: BigInt(NOW + 600), sequence: 0, committedAfter: 100n,
});

const base = (over: Partial<AcceptanceContext> = {}): AcceptanceContext => ({
  policy: DEFAULT_MERCHANT_POLICY, nowLocal: NOW, merchantKey: merchant,
  snapshot: {
    address: reservation.toBase58(), owner: payer.toBase58(), capacity: "1000", committed: "0",
    perPaymentCap: "500", expiresAt: NOW + 3600, settleDeadline: NOW + 5400, delegate: null, mint: null,
    syncedAt: NOW, rentReserve: String(5n * RENT), paymentRent: String(RENT),
  },
  acceptedUnsettled: 0n, acceptedUnsettledCount: 0, totalAcceptedUnsettled: 0n, ...over,
});

describe("M11-M13", () => {
  it("accepts a healthy payment", () => expect(evaluateAcceptance(intent, base()).ok).toBe(true));

  it("M11 blocks above the total exposure budget", () => {
    const r = evaluateAcceptance(intent, base({
      policy: { ...DEFAULT_MERCHANT_POLICY, maxTotalExposure: "1000" }, totalAcceptedUnsettled: 950n }));
    expect(r.blocks.map((b) => b.check)).toContain("M11");
  });

  it("M12 blocks when too little settle time remains", () => {
    const r = evaluateAcceptance(intent, base({ policy: { ...DEFAULT_MERCHANT_POLICY, minSettleBudgetSecs: 10_000 } }));
    expect(r.blocks.map((b) => b.check)).toContain("M12");
  });

  it("M13 blocks when slots run out, and passes with one to spare", () => {
    expect(evaluateAcceptance(intent, base({ acceptedUnsettledCount: 5 })).blocks.map((b) => b.check)).toContain("M13");
    expect(evaluateAcceptance(intent, base({ acceptedUnsettledCount: 4 })).ok).toBe(true);
  });

  it("M13 blocks a legacy snapshot without slot data", () => {
    const ctx = base();
    const { rentReserve: _rentReserve, paymentRent: _paymentRent, ...legacy } = ctx.snapshot!;
    const r = evaluateAcceptance(intent, { ...ctx, snapshot: legacy });
    expect(r.blocks.map((b) => b.check)).toContain("M13");
  });
});

describe("exposureStats", () => {
  const entry = (id: string, res: string, amount: string) => ({
    paymentId: id, amount, payload: JSON.stringify({ intent: { reservation: res } }),
  });
  it("sums per reservation and in total, skips the excluded id and payments past their deadline", () => {
    const s = exposureStats(
      [entry("a", "R1", "10"), entry("b", "R1", "20"), entry("c", "R2", "40"), entry("d", "R3", "80"), entry("x", "R1", "5")],
      "R1", "x", NOW, (r) => (r === "R3" ? NOW - 1 : NOW + 1000));
    expect(s).toEqual({ onReservation: 30n, countOnReservation: 2, total: 70n });
  });
});
