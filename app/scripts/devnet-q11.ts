// Run from app/:  VITE_PROGRAM_ID=<id> npx tsx scripts/devnet-q11.ts
import { createPrivateKey, randomBytes, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { ComputeBudgetProgram, Connection, Keypair, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { RPC_URL } from "../src/config.js";
import { buildIntent, serializeIntentSigningBytes } from "../src/lib/intent.js";
import { buildReserveIx, buildSettleIx } from "../src/lib/pat.js";

const conn = new Connection(RPC_URL, "confirmed");
const payer = Keypair.fromSecretKey(
  Uint8Array.from(JSON.parse(readFileSync(`${homedir()}/.config/solana/id.json`, "utf8"))),
);
const key = createPrivateKey({
  key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(payer.secretKey.slice(0, 32))]),
  format: "der",
  type: "pkcs8",
});

const reservationId = BigInt(Date.now());
const expiresAt = BigInt(Math.floor(Date.now() / 1000) + 600);
const { ix, reservation } = await buildReserveIx({
  owner: payer.publicKey, reservationId, capacity: 10_000_000n,
  perPaymentCap: 2_000_000n, expiresAt, maxPayments: 1,
});
const reserveSig = await sendAndConfirmTransaction(conn, new Transaction().add(ix), [payer]);
const createdAt = BigInt((await conn.getTransaction(reserveSig, { maxSupportedTransactionVersion: 0 }))!.blockTime!);
console.log("reservation", reservation.toBase58(), "(withdraw after expiry + 30 min)");

async function settleTx(amount: bigint, sequence: number, merchant = Keypair.generate().publicKey) {
  const intent = buildIntent({
    paymentId: randomBytes(32), payer: payer.publicKey, merchant, reservation,
    amount, createdAt, expiresAt, sequence, committedAfter: amount,
  });
  const signature = sign(null, Buffer.from(serializeIntentSigningBytes(intent)), key);
  const tx = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
    ...(await buildSettleIx({ settler: payer.publicKey, intent, signature })),
  );
  tx.feePayer = payer.publicKey;
  tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
  return tx;
}

// Q4: 1 lamport to an unfunded merchant (simulation only)
const dust = await settleTx(1n, 0);
dust.sign(payer);
console.log("Q4", JSON.stringify((await conn.simulateTransaction(dust)).value.err));

// Q11 + F1: the second settle has no prepaid receipt left
for (const n of [1, 2]) {
  const tx = await settleTx(1_000_000n, n);
  const start = Date.now();
  const sig = await sendAndConfirmTransaction(conn, tx, [payer]);
  const ms = Date.now() - start;
  const meta = (await conn.getTransaction(sig, { maxSupportedTransactionVersion: 0 }))!.meta!;
  console.log("Q11", {
    n, bytes: tx.serialize().length, cu: meta.computeUnitsConsumed, fee: meta.fee,
    settlerNetCost: meta.preBalances[0] - meta.postBalances[0], confirmMs: ms, sig,
  });
}
