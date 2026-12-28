import { Buffer } from "buffer";
import { Connection, Ed25519Program, PublicKey, SYSVAR_INSTRUCTIONS_PUBKEY, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import type { SignedIntentPayload } from "./intent";
import { PROGRAM_ID } from "../config";
import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID, createAtaIdempotentIx, getAta } from "./spl";

const te = new TextEncoder();

export const RESERVATION_SEED = te.encode("reservation");
export const PAYMENT_SEED = te.encode("payment");
// Must match Reservation::SPACE and Payment::SPACE in programs/pat/src/state.rs.
// Option<Pubkey> fields reserve 33 bytes each, but borsh writes None as 1 byte, so
// fields after an Option move: decode sequentially, never with fixed offsets past it.
export const RESERVATION_SPACE = 175;
export const PAYMENT_SPACE = 208;

// ---------- byte helpers ----------
export const concatBytes = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
export const u64le = (n: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, n, true); return b; };
export const i64le = (n: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigInt64(0, n, true); return b; };
export const u32le = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };

// Anchor discriminator = first 8 bytes of sha256("global:<ix>") or sha256("account:<Name>")
const discCache = new Map<string, Uint8Array>();
async function discriminator(preimage: string): Promise<Uint8Array> {
  let d = discCache.get(preimage);
  if (!d) {
    const hash = await crypto.subtle.digest("SHA-256", te.encode(preimage)); // needs https or localhost
    d = new Uint8Array(hash).slice(0, 8);
    discCache.set(preimage, d);
  }
  return d;
}

// ---------- PDAs ----------
export function findReservationPda(owner: PublicKey, reservationId: bigint): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [RESERVATION_SEED, owner.toBytes(), u64le(reservationId)],
    PROGRAM_ID,
  );
}

export function derivePaymentPda(reservation: PublicKey, paymentId: Uint8Array): [PublicKey, number] {
  if (paymentId.length !== 32) throw new Error("payment_id must be 32 bytes");
  return PublicKey.findProgramAddressSync([PAYMENT_SEED, reservation.toBytes(), paymentId], PROGRAM_ID);
}

export async function buildSettleIx({ settler, intent, signature }: { settler: PublicKey; intent: SignedIntentPayload; signature: Uint8Array }): Promise<TransactionInstruction[]> {
  if (signature.length !== 64) throw new Error("signature must be 64 bytes");
  const [payment] = derivePaymentPda(intent.reservation, intent.paymentId);
  const ed25519 = Ed25519Program.createInstructionWithPublicKey({
    publicKey: intent.payer.toBytes(),
    message: (await import("./intent")).serializeIntentSigningBytes(intent),
    signature,
  });
  const settleData = concatBytes([
    await discriminator("global:settle"),
    new Uint8Array([intent.version, intent.cluster]), intent.paymentId,
    intent.payer.toBytes(), intent.merchant.toBytes(), intent.reservation.toBytes(),
    u64le(intent.amount), i64le(intent.createdAt), i64le(intent.expiresAt),
    u32le(intent.sequence), u64le(intent.committedAfter),
  ]);
  const settle = new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: settler, isSigner: true, isWritable: true },
      { pubkey: intent.reservation, isSigner: false, isWritable: true },
      { pubkey: intent.merchant, isSigner: false, isWritable: true },
      { pubkey: payment, isSigner: false, isWritable: true },
      { pubkey: SYSVAR_INSTRUCTIONS_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.from(settleData),
  });
  return [ed25519, settle];
}

const PROGRAM_ERRORS: Record<string, string> = {
  MerchantMismatch: "Merchant account does not match the signed payment.",
  PayerMismatch: "The signed payer is not the owner of this reservation.",
  ReservationMismatch: "The signed payment names a different reservation.",
  UnsupportedVersion: "Unsupported payment version. Ask the customer to update the app.",
  WrongCluster: "This payment was signed for a different Solana cluster.",
  ZeroAmount: "The payment amount must be greater than zero.",
  InvalidIntentWindow:
    "Invalid intent window; the customer's device clock may have been off. Ask for a new payment.",
  InvalidLedgerClaim: "The payment's running total is invalid. Ask the customer for a new payment.",
  ExceedsPerPaymentCap: "The payment exceeds the reservation per-payment cap.",
  InsufficientCapacity: "The reservation has insufficient remaining capacity.",
  SettleWindowClosed: "The settlement deadline has passed.",
  RentReserveExhausted: "The reservation cannot cover payment account rent.",
  LamportInvariantBroken: "The reservation balance invariant was violated.",
  Overflow: "Arithmetic overflow while settling.",
  NotReservationOwner: "Only the wallet that created this reservation can withdraw it.",
  WithdrawTooEarly: "This reservation is still in its settlement window.",
  InvalidCapacity: "Capacity must be greater than zero.",
  InvalidPerPaymentCap: "Per-payment cap must be greater than zero and no more than capacity.",
  InvalidReservationWindow: "The spending window must end in the future.",
  InvalidMaxPayments: "Max payments is outside the allowed range.",
  AccountNotInitialized: "The reservation no longer exists. It may have been withdrawn.",
  InvalidDelegate: "The gateway key cannot be the owner or empty.",
  MintMismatch: "The token does not match this reservation.",
  TokenReservation: "This is a token reservation. Use the token withdraw.",
  ReservationIsDelegated: "This reservation is for phone (USSD) payments and cannot be used for QR payments.",
  ReservationNotDelegated: "This reservation is not enabled for USSD.",
  NotDelegate: "This reservation is not enabled for USSD.",
  ReservationExpired: "The spending window has ended.",
  TokenInvariantBroken: "The vault balance check failed. Please contact support.",
  NotAdmin: "Only the PAT admin can do this.",
  InvalidMerchantCode: "Merchant codes must be greater than zero.",
};

function collectLogs(err: unknown, logs?: string[]): string[] {
  const attached =
    typeof err === "object" && err !== null && Array.isArray((err as { logs?: unknown }).logs)
      ? ((err as { logs: string[] }).logs)
      : [];
  return [...(logs ?? []), ...attached];
}

export function mapProgramError(err: unknown, logs?: string[]): string {
  const message = err instanceof Error ? err.message : String(err);
  const haystack = `${message}\n${collectLogs(err, logs).join("\n")}`;

  const code = /Error Code: (\w+)/.exec(haystack)?.[1];
  if (code && PROGRAM_ERRORS[code]) return PROGRAM_ERRORS[code];

  const lower = haystack.toLowerCase();
  if (lower.includes("already in use") || lower.includes("account already exists")) return "Already settled";
  if (/ed25519sigverify\w* failed/i.test(haystack)) return "The on-chain signature verification failed.";
  if (lower.includes("blockhash not found")) return "The network is busy or the blockhash expired. Try again.";
  // SPL Token logs "Error: insufficient funds" when a token account is short.
  if (lower.includes("program log: error: insufficient funds")) {
    return "Your token account does not hold enough of this token.";
  }
  if (lower.includes("insufficient funds") || lower.includes("insufficient lamports")) {
    return "The wallet does not have enough SOL to pay for this transaction.";
  }
  if (lower.includes("user rejected") || lower.includes("rejected the request")) {
    return "You rejected the wallet request.";
  }
  if (lower.includes("accountnotinitialized") || lower.includes("could not find account") || lower.includes("invalidaccountdata")) {
    return "A token account is missing. Make sure your wallet holds this token.";
  }

  return message || "Settlement failed.";
}

// ---------- reserve ----------
export interface ReserveParams {
  owner: PublicKey;
  reservationId: bigint;
  capacity: bigint;       // lamports
  perPaymentCap: bigint;  // lamports
  expiresAt: bigint;      // unix seconds
  maxPayments: number;
}

export async function buildReserveIx(p: ReserveParams) {
  const [reservation] = findReservationPda(p.owner, p.reservationId);
  const data = concatBytes([
    await discriminator("global:reserve"),
    u64le(p.reservationId),
    u64le(p.capacity),
    u64le(p.perPaymentCap),
    i64le(p.expiresAt),
    u32le(p.maxPayments),
  ]);
  const ix = new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: p.owner, isSigner: true, isWritable: true },        // owner
      { pubkey: reservation, isSigner: false, isWritable: true },   // reservation (PDA, init)
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.from(data),
  });
  return { ix, reservation };
}

// ---------- withdraw ----------
export async function buildWithdrawIx(reservation: PublicKey, owner: PublicKey) {
  const data = await discriminator("global:withdraw");
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: owner, isSigner: true, isWritable: true },
      { pubkey: reservation, isSigner: false, isWritable: true },
    ],
    data: Buffer.from(data),
  });
}

// ---------- USSD rail: reserve_delegated / withdraw_token ----------
export interface ReserveDelegatedParams extends ReserveParams {
  mint: PublicKey;
  delegate: PublicKey;  // the gateway keeper
}

export async function buildReserveDelegatedIx(p: ReserveDelegatedParams) {
  const [reservation] = findReservationPda(p.owner, p.reservationId);
  const ownerTokenAccount = getAta(p.mint, p.owner);
  const vault = getAta(p.mint, reservation, true);
  const data = concatBytes([
    await discriminator("global:reserve_delegated"),
    u64le(p.reservationId),
    u64le(p.capacity),
    u64le(p.perPaymentCap),
    i64le(p.expiresAt),
    u32le(p.maxPayments),
    p.delegate.toBytes(),
  ]);
  const ix = new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: p.owner, isSigner: true, isWritable: true },
      { pubkey: reservation, isSigner: false, isWritable: true },
      { pubkey: p.mint, isSigner: false, isWritable: false },
      { pubkey: ownerTokenAccount, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.from(data),
  });
  return { ix, reservation, vault, ownerTokenAccount };
}

/** withdraw_token, preceded by an idempotent ATA create so a closed owner ATA can't block the refund. */
export async function buildWithdrawTokenIxs(reservation: PublicKey, owner: PublicKey, mint: PublicKey) {
  const ownerTokenAccount = getAta(mint, owner);
  const vault = getAta(mint, reservation, true);
  const ix = new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: owner, isSigner: true, isWritable: true },
      { pubkey: reservation, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: ownerTokenAccount, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.from(await discriminator("global:withdraw_token")),
  });
  return [createAtaIdempotentIx(owner, ownerTokenAccount, owner, mint), ix];
}

// ---------- Reservation account ----------
export interface ReservationAccount {
  owner: PublicKey;
  reservationId: bigint;
  capacity: bigint;
  committed: bigint;
  rentReserve: bigint;
  perPaymentCap: bigint;
  paymentsSettled: number;
  createdAt: bigint;
  expiresAt: bigint;
  settleDeadline: bigint;
  /** Some = USSD rail: only this key may settle_delegated. */
  delegate: PublicKey | null;
  /** Some = SPL token reservation (USSD rail). None = SOL (QR rail). */
  mint: PublicKey | null;
  bump: number;
}

export function decodeReservation(data: Uint8Array): ReservationAccount {
  if (data.length < RESERVATION_SPACE) throw new Error(`Reservation data too short: ${data.length}`);
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let o = 8; // skip discriminator
  const key = () => { const k = new PublicKey(data.subarray(o, o + 32)); o += 32; return k; };
  const u64 = () => { const v = dv.getBigUint64(o, true); o += 8; return v; };
  const i64 = () => { const v = dv.getBigInt64(o, true); o += 8; return v; };
  const optKey = () => { const tag = data[o]; o += 1; return tag === 1 ? key() : null; };
  const owner = key();
  const reservationId = u64();
  const capacity = u64();
  const committed = u64();
  const rentReserve = u64();
  const perPaymentCap = u64();
  const paymentsSettled = dv.getUint32(o, true); o += 4;
  const createdAt = i64();
  const expiresAt = i64();
  const settleDeadline = i64();
  const delegate = optKey();
  const mint = optKey();
  const bump = dv.getUint8(o);
  return { owner, reservationId, capacity, committed, rentReserve, perPaymentCap,
           paymentsSettled, createdAt, expiresAt, settleDeadline, delegate, mint, bump };
}

/** The account exists but belongs to another program (an older PAT deployment). */
export class ForeignProgramError extends Error {
  constructor() {
    super("Account is not owned by the PAT program");
    this.name = "ForeignProgramError";
  }
}

/** null = account does not exist (never created, or closed by withdraw). */
export async function fetchReservation(c: Connection, address: PublicKey): Promise<ReservationAccount | null> {
  const info = await c.getAccountInfo(address, "confirmed");
  if (!info) return null;
  if (!info.owner.equals(PROGRAM_ID)) throw new ForeignProgramError();
  return decodeReservation(info.data);
}

/** Chain time, so expires_at is computed against the same clock the program uses. */
export async function chainNow(c: Connection): Promise<number> {
  try {
    const t = await c.getBlockTime(await c.getSlot("confirmed"));
    if (t) return t;
  } catch { /* fall through */ }
  return Math.floor(Date.now() / 1000);
}

export const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

/** SPL Memo with no signer keys: plain text recorded in the transaction. */
export const buildMemoIx = (text: string) =>
  new TransactionInstruction({ programId: MEMO_PROGRAM_ID, keys: [], data: Buffer.from(new TextEncoder().encode(text)) });
