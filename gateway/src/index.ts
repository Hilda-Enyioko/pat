import { createHash, timingSafeEqual } from "crypto";
import { getMint } from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import express from "express";
import { connection, readReservation } from "./chain";
import { config } from "./config";
import { q } from "./db";
import { mountEnroll } from "./enroll";
import { useCors } from "./http";
import { startKeeper } from "./keeper";
import { mountMerchant } from "./merchant";
import { hashPin, validPinFormat } from "./pin";
import { handleUssd } from "./ussd";

const digest = (s: string) => createHash("sha256").update(s).digest();
const sameSecret = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));

if (!config.ussdCallbackToken || config.ussdCallbackToken.length < 32) {
  throw new Error("USSD_CALLBACK_TOKEN must be a random string of at least 32 characters");
}

const app = express();
app.set("trust proxy", 1); // Render terminates TLS in front of us; req.ip must be the client
useCors(app);
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

app.use((req, _res, next) => {
  const path = req.path.startsWith("/ussd/") ? "/ussd/[redacted]" : req.path;
  console.log(new Date().toISOString(), req.method, path);
  next();
});

mountEnroll(app);
mountMerchant(app);

app.get("/health", async (_req, res) => {
  try {
    await q("select 1");
    res.json({ ok: true });
  } catch {
    res.status(503).json({ ok: false });
  }
});

// Africa's Talking USSD callback (form-encoded). Reply must be text/plain "CON ..." or "END ...".
app.post("/ussd/:token", async (req, res) => {
  res.type("text/plain");
  if (!sameSecret(req.params.token ?? "", config.ussdCallbackToken)) {
    res.sendStatus(404);
    return;
  }

  const { sessionId, phoneNumber, text = "" } = (req.body ?? {}) as {
    sessionId?: string;
    phoneNumber?: string;
    text?: string;
  };
  if (!sessionId || !phoneNumber) {
    res.status(400).send("END Bad request");
    return;
  }

  try {
    res.send(await handleUssd({ sessionId, phone: phoneNumber, text }));
  } catch (e) {
    console.error("ussd handler error:", (e as Error).message);
    res.send("END Service unavailable. Please try again.");
  }
});

// DEV ONLY. Phase 4 replaces this with SMS OTP plus a wallet-signed proof of ownership.
if (process.env.ENABLE_DEV_ENROLL === "true" && process.env.NODE_ENV !== "production") {
  app.post("/enroll", async (req, res) => {
    try {
      const given = req.get("x-enroll-token") ?? "";
      if (!config.enrollToken || !sameSecret(given, config.enrollToken)) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }

      const {
        phone,
        reservation,
        pin,
        symbol = "USDC",
      } = (req.body ?? {}) as {
        phone?: string;
        reservation?: string;
        pin?: string;
        symbol?: string;
      };

      if (!/^\+\d{8,15}$/.test(phone ?? "") || !validPinFormat(pin ?? "")) {
        res.status(400).json({ error: "bad phone or pin" });
        return;
      }

      if (!reservation) {
        res.status(400).json({ error: "missing reservation" });
        return;
      }

      let key: PublicKey;
      try {
        key = new PublicKey(reservation);
      } catch {
        res.status(400).json({ error: "invalid reservation address" });
        return;
      }

      const r = await readReservation(key);
      if (!r?.mint || r.delegate?.toBase58() !== config.keeper.publicKey.toBase58()) {
        console.error("Reservation validation failed:", {
          reservation: key.toBase58(),
          fetchedMint: r?.mint?.toBase58(),
          fetchedDelegate: r?.delegate?.toBase58(),
          expectedKeeper: config.keeper.publicKey.toBase58(),
          rIsNull: r === null,
        });
        res.status(400).json({ error: "not a delegated token reservation for this gateway" });
        return;
      }

      if (r.expiresAt * 1000 < Date.now()) {
        res.status(400).json({ error: "reservation expired" });
        return;
      }

      const { decimals } = await getMint(connection, r.mint);
      await q(
        `insert into enrollments (phone, owner, reservation, mint, decimals, symbol, pin_hash)
         values ($1,$2,$3,$4,$5,$6,$7)
         on conflict (phone) do update set
           owner=excluded.owner, reservation=excluded.reservation, mint=excluded.mint,
           decimals=excluded.decimals, symbol=excluded.symbol, pin_hash=excluded.pin_hash,
           failed_attempts=0, locked_until=null`,
        [phone, r.owner.toBase58(), key.toBase58(), r.mint.toBase58(), decimals, symbol, await hashPin(pin ?? "")],
      );
      res.json({ ok: true });
    } catch (e) {
      console.error("enroll error", e);
      res.status(500).json({ error: "internal error" });
    }
  });
}

const server = app.listen(config.port, "0.0.0.0", () => {
  console.log(`gateway on :${config.port}, keeper ${config.keeper.publicKey.toBase58()}`);
});
const stopKeeper = startKeeper();

process.on("SIGTERM", () => {
  stopKeeper();
  server.close(() => process.exit(0));
});
