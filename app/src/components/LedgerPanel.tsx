import { useCallback, useEffect, useRef, useState } from "react";
import { PublicKey } from "@solana/web3.js";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { Vault } from "lucide-react";
import * as PricingCard from "@/components/ui/pricing-card";
import { cn } from "@/lib/utils";
import {
  availableOffline,
  isUssd,
  patchLedger,
  unspentOnChain,
  isLocked,
  isReleasable,
  nowAdjusted,
  pendingTotal,
  phaseOf,
  reconcileWithChain,
  releasesIn,
  type HistoryStatus,
  type OfflineLedger,
  type Phase,
} from "../lib/ledger";
import { chainNow } from "../lib/pat";
import { refundPreview, withdrawReservation } from "../lib/withdraw";
import { formatUnits, lamportsToSol, shortKey } from "../lib/format";
import { tokenMeta } from "../lib/tokens";
import { enrollStatus } from "../lib/gateway";
import { USSD_ENABLED } from "../config";
import { EnrollPhone } from "./EnrollPhone";
import { DialCode } from "./site/DialCode";
import { PillButton } from "./site/Pill";
import { StatusNote } from "./site/StatusNote";
import { PaymentQrDialog, type ShownPayment } from "./site/PaymentQr";
import { notify, reportError } from "../lib/notify";

type WithdrawStage = "idle" | "checking" | "confirm" | "working";

const phaseTile: Record<Phase | "Withdrawn", string> = {
  Active: "bg-blue",
  Expiring: "bg-yellow",
  Releasable: "bg-red",
  Withdrawn: "bg-stone",
};

const statusPill: Record<HistoryStatus, string> = {
  SIGNED: "bg-yellow",
  SETTLED: "bg-blue",
  EXPIRED: "bg-stone",
  FAILED: "bg-red/25",
};

const when = (unix: number) =>
  new Date(unix * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

function formatDuration(totalSeconds: number) {
  const s = Math.max(0, Math.ceil(totalSeconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${Math.max(1, m)}m`;
}

export function LedgerPanel({
  ledger,
  online,
  onChange,
  onWithdrawn,
}: {
  ledger: OfflineLedger;
  online: boolean;
  onChange: () => void;
  onWithdrawn: () => void;
}) {
  const { connection } = useConnection();
  const { publicKey, sendTransaction } = useWallet();
  const [stage, setStage] = useState<WithdrawStage>("idle");
  const [refund, setRefund] = useState<{ lamports: bigint; tokens: bigint | null }>({ lamports: 0n, tokens: null });
  const [enrollOpen, setEnrollOpen] = useState(false);
  const [unsettled, setUnsettled] = useState(0);
  const [, setTick] = useState(0);
  const [shown, setShown] = useState<ShownPayment | null>(null);

  const ledgerRef = useRef(ledger);
  ledgerRef.current = ledger;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  // Background syncs repeat every 15s; report a failing one once, not every time.
  const silentFailureShown = useRef(false);

  const now = nowAdjusted(ledger);
  const ussd = isUssd(ledger);
  const meta = ledger.mint ? tokenMeta(ledger.mint) : null;
  const decimals = ledger.decimals ?? meta?.decimals;
  const symbol = ledger.symbol ?? meta?.symbol ?? "tokens";
  /** Amount in this reservation's unit: SOL on the QR rail, the token on USSD. */
  const fmt = (v: bigint) =>
    !ussd ? `${lamportsToSol(v)} SOL` : decimals === undefined ? `${v} base units` : formatUnits(v, decimals, symbol);
  const fmtNumber = (v: bigint) => (!ussd ? lamportsToSol(v) : decimals === undefined ? v.toString() : formatUnits(v, decimals));
  const phase = ledger.withdrawn ? "Withdrawn" : phaseOf(ledger, now);
  const phaseLabel = ledger.legacy ? "Legacy" : ussd && phase === "Expiring" ? "USSD stopped" : phase;
  const locked = isLocked(ledger);
  const releasable = isReleasable(ledger, now);
  const hasSigned = ledger.history?.some((h) => h.status === "SIGNED") ?? false;
  const isOwner = publicKey?.toBase58() === ledger.owner;
  const unspent = unspentOnChain(ledger);
  const canEnroll = ussd && USSD_ENABLED && !ledger.withdrawn && !ledger.legacy && now < ledger.expiresAt && isOwner;

  const refresh = useCallback(
    async (silent = false) => {
      try {
        await reconcileWithChain(connection, ledgerRef.current);
        silentFailureShown.current = false;
        if (!silent) notify.success("Synced from chain", undefined, { key: `sync-${ledgerRef.current.reservation}` });
        onChangeRef.current();
      } catch (e) {
        if (silent && silentFailureShown.current) return;
        if (silent) silentFailureShown.current = true;
        notify.warning(
          "Couldn't sync this reservation",
          `${e instanceof Error ? e.message : String(e)}. Your local ledger is still safe to use.`,
          { key: `sync-${ledgerRef.current.reservation}` }
        );
      }
    },
    [connection]
  );

  useEffect(() => {
    if (online) void refresh(true);
  }, [online, refresh]);

  useEffect(() => {
    if (!online || !hasSigned || ledger.withdrawn) return;
    const id = window.setInterval(() => void refresh(true), 15000);
    return () => window.clearInterval(id);
  }, [online, hasSigned, ledger.withdrawn, ledger.reservation, refresh]);

  // Enrollment lives in the gateway, not on chain: ask it whether a phone is linked.
  useEffect(() => {
    if (!online || !ussd || !USSD_ENABLED || ledger.withdrawn || ledger.legacy) return;
    let live = true;
    enrollStatus(ledger.reservation)
      .then(async (s) => {
        if (!live) return;
        if (s.enrolled !== Boolean(ledger.enrolled) || s.phoneMasked !== ledger.phoneMasked) {
          await patchLedger(ledger.reservation, { enrolled: s.enrolled, phoneMasked: s.phoneMasked });
          onChangeRef.current();
        }
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [online, ussd, ledger.reservation, ledger.withdrawn, ledger.legacy, ledger.enrolled, ledger.phoneMasked]);

  useEffect(() => {
    if (ledger.withdrawn || releasable) return;
    const id = window.setInterval(() => setTick((t) => t + 1), 30000);
    return () => window.clearInterval(id);
  }, [ledger.withdrawn, releasable]);

  async function prepareWithdraw() {
    setStage("checking");
    try {
      const chainTime = await chainNow(connection);
      if (chainTime <= ledger.settleDeadline) {
        setStage("idle");
        notify.warning("Not yet", `The settle window is still open. Withdraw opens in ${formatDuration(ledger.settleDeadline + 1 - chainTime)}.`);
        return;
      }
      const fresh = await reconcileWithChain(connection, ledger);
      if (fresh.withdrawn) {
        onChangeRef.current();
        setStage("idle");
        notify.info("Already withdrawn", "This reservation was closed and refunded earlier.");
        return;
      }
      setRefund(await refundPreview(connection, new PublicKey(ledger.reservation), ledger.mint ? new PublicKey(ledger.mint) : null));
      setUnsettled(fresh.history.filter((h) => h.status === "EXPIRED" || h.status === "SIGNED").length);
      setStage("confirm");
    } catch (e) {
      setStage("idle");
      reportError(e, { title: "Couldn't start the withdraw" });
    }
  }

  async function confirmWithdraw() {
    if (!publicKey || !sendTransaction) {
      notify.warning("Connect the owner wallet", "Only the wallet that created this reservation can withdraw it.");
      return;
    }
    setStage("working");
    try {
      const signature = await withdrawReservation(
        connection,
        publicKey,
        new PublicKey(ledger.reservation),
        sendTransaction,
        ledger.mint ? new PublicKey(ledger.mint) : null,
      );
      await reconcileWithChain(connection, ledgerRef.current).catch(() => undefined);
      const back = refund.tokens !== null ? `${fmt(refund.tokens)} and ${lamportsToSol(refund.lamports)} SOL` : `${lamportsToSol(refund.lamports)} SOL`;
      notify.success("Withdrawn", `${back} returned to your wallet. Tx ${signature.slice(0, 8)}…`);
      setStage("idle");
      onWithdrawn();
    } catch (e) {
      setStage("confirm");
      reportError(e, {
        title: "Withdraw failed",
        actions: [{ label: "Try again", onClick: () => void confirmWithdraw() }],
      });
    }
  }

  const historyList = [...(ledger.history ?? [])].sort((a, b) => b.createdAt - a.createdAt);

  const balance = ledger.withdrawn ? 0n : locked || ussd || ledger.legacy ? unspent : availableOffline(ledger);
  const balanceLabel = ussd
    ? `${symbol} available over USSD`
    : ledger.legacy
      ? "SOL on an older PAT program"
      : locked
        ? "SOL unspent on-chain (signing disabled here)"
        : "SOL available offline";

  const metrics = ussd
    ? [
        ["Reserved", fmt(BigInt(ledger.capacity))],
        ["Paid so far", fmt(BigInt(ledger.committedOnChain))],
        ["Per-payment cap", fmt(BigInt(ledger.perPaymentCap))],
        ["Phone", ledger.enrolled ? ledger.phoneMasked ?? "Linked" : "Not linked"],
        ["Gateway key", ledger.delegate ? shortKey(ledger.delegate) : "—"],
        ["Token", ledger.mint ? `${symbol} · ${shortKey(ledger.mint)}` : "—"],
      ]
    : [
        ["Capacity", fmt(BigInt(ledger.capacity))],
        ["Committed on-chain", fmt(BigInt(ledger.committedOnChain))],
        ["Pending", `${fmt(pendingTotal(ledger))} (${ledger.pending.length})`],
        ["Per-payment cap", fmt(BigInt(ledger.perPaymentCap))],
      ];

  return (
    <PricingCard.Card className="max-w-none rounded-[22px] bg-white p-1.5 shadow-[0_16px_36px_-24px_rgba(15,15,14,.35)]">
      <PricingCard.Header className={cn("grainy mb-2 rounded-[18px] border-0 p-5", ledger.legacy ? "bg-stone" : phaseTile[phase])} glassEffect={false}>
        <PricingCard.Plan className="mb-10 gap-3">
          <PricingCard.PlanName className="min-w-0 text-ink">
            <Vault />
            <span className="truncate">
              {ussd ? "USSD" : "QR"} reservation <span className="font-mono">{shortKey(ledger.reservation)}</span>
            </span>
          </PricingCard.PlanName>
          <PricingCard.Badge className="shrink-0 border-ink/25 bg-white/55 font-semibold text-ink">{phaseLabel}</PricingCard.Badge>
        </PricingCard.Plan>
        <PricingCard.Price className="flex-wrap gap-x-3">
          <PricingCard.MainPrice className="font-display text-[clamp(52px,6vw,76px)] font-black leading-[0.85] tracking-tighter font-stretch-85%]">
            {fmtNumber(balance)}
          </PricingCard.MainPrice>
          <PricingCard.Period className="text-ink/75">{balanceLabel}</PricingCard.Period>
        </PricingCard.Price>
        <PricingCard.Description className="text-ink/70">
          {ledger.withdrawn
            ? "Closed and refunded to your wallet."
            : ussd
              ? `Pay by USSD until ${when(ledger.expiresAt)} · withdraw after ${when(ledger.settleDeadline)}`
              : `Spend until ${when(ledger.expiresAt)} · settle by ${when(ledger.settleDeadline)}`}
        </PricingCard.Description>
      </PricingCard.Header>

      <PricingCard.Body className="space-y-5">
        {locked && (
          <StatusNote tone="warning">
            Restored from chain. Payments signed on another device or before storage was cleared cannot be seen, so
            signing is disabled for this reservation here. Reserve on this device to spend offline, or withdraw once the
            settle window closes.
          </StatusNote>
        )}

        {ledger.legacy && (
          <StatusNote tone="warning">
            This reservation was made with an older PAT program. It is read-only here: it can&rsquo;t sign payments, and
            this app can&rsquo;t withdraw it.
          </StatusNote>
        )}

        {ussd && phase === "Expiring" && !ledger.withdrawn && (
          <StatusNote>USSD payments have stopped. Withdraw opens 30 minutes after the window ended.</StatusNote>
        )}

        {canEnroll && !ledger.enrolled && (
          <div className="space-y-4 rounded-[18px] bg-yellow/40 p-4">
            <p className="m-0 text-sm font-semibold">No phone is linked yet, so USSD payments can&rsquo;t use this reservation.</p>
            {enrollOpen ? (
              <EnrollPhone
                reservation={ledger.reservation}
                symbol={symbol}
                online={online}
                onEnrolled={() => onChangeRef.current()}
              />
            ) : (
              <PillButton size="sm" text="Link phone" onClick={() => setEnrollOpen(true)} disabled={!online} />
            )}
          </div>
        )}

        {canEnroll && ledger.enrolled && phase === "Active" && <DialCode label={`Pay from ${ledger.phoneMasked ?? "your phone"}`} />}

        <dl className="m-0 grid grid-cols-2 gap-2">
          {metrics.map(([label, value]) => (
            <div key={label} className="rounded-[14px] bg-paper px-4 py-3">
              <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
              <dd className="m-0 mt-1 font-mono text-sm font-medium">{value}</dd>
            </div>
          ))}
        </dl>

        {(stage === "confirm" || stage === "working") && (
          <div className="grainy on-dark space-y-4 rounded-[18px] bg-card-dark p-5 text-white">
            <p className="m-0 text-xs font-semibold uppercase tracking-[0.08em] text-white/60">Withdraw returns</p>
            <p className="m-0 font-display text-5xl font-black leading-[0.85] tracking-tighter font-stretch-85%">
              {refund.tokens !== null ? fmt(refund.tokens) : <>{lamportsToSol(refund.lamports)} <span className="text-xl tracking-normal">SOL</span></>}
            </p>
            {refund.tokens !== null && (
              <p className="m-0 font-mono text-sm text-white/80">+ {lamportsToSol(refund.lamports)} SOL rent</p>
            )}
            <p className="m-0 text-sm leading-relaxed text-white/70">
              {ussd
                ? "Closes this reservation and its vault. Unspent tokens go back to your token account; unused receipt rent and account rent go back to your wallet."
                : "Closes this reservation and returns unspent capacity, unused receipt rent and the reservation account rent to your wallet."}
            </p>
            {unsettled > 0 && (
              <p className="m-0 text-sm text-yellow">
                {unsettled} signed payment{unsettled === 1 ? " was" : "s were"} not settled in time and can no longer be
                paid.
              </p>
            )}
            <div className="flex flex-wrap gap-3">
              <PillButton
                tone="red"
                text={stage === "working" ? "Withdrawing…" : "Confirm withdraw"}
                onClick={() => void confirmWithdraw()}
                disabled={stage === "working"}
              />
              <PillButton tone="light" text="Cancel" onClick={() => setStage("idle")} disabled={stage === "working"} />
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-3">
          <PillButton size="sm" tone="light" text="Refresh from chain" onClick={() => void refresh()} disabled={!online} />
          {!ledger.withdrawn && !ledger.legacy && releasable && isOwner && stage === "idle" && (
            <PillButton
              size="sm"
              text="Withdraw"
              onClick={() => void prepareWithdraw()}
              disabled={!online}
              title={online ? undefined : "Go online to withdraw"}
            />
          )}
          {stage === "checking" && <PillButton size="sm" tone="light" text="Checking…" disabled />}
          {!ledger.withdrawn && !ledger.legacy && !releasable && (
            <span className="text-sm text-muted-foreground">Withdraw opens in {formatDuration(releasesIn(ledger, now))}</span>
          )}
          {!online && <span className="text-sm text-muted-foreground">Offline: showing the local ledger</span>}
        </div>

        <PricingCard.Separator>Transaction history</PricingCard.Separator>

        {historyList.length === 0 ? (
          <p className="m-0 text-sm text-muted-foreground">{ussd ? "No USSD payments yet." : "No local transactions yet."}</p>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-2 p-0">
            {historyList.map((h) => (
              <li key={h.paymentId} className="grid grid-cols-[1fr_auto] items-center gap-x-4 gap-y-1 rounded-[14px] border border-ink/8 px-4 py-3">
                <span className="font-mono text-sm font-semibold">{fmt(BigInt(h.amount))}</span>
                <span className={cn("justify-self-end rounded-full px-2.5 py-0.5 text-[11px] font-semibold tracking-wide", statusPill[h.status])}>
                  {ussd && h.status === "SETTLED" ? "PAID BY USSD" : h.status}
                </span>
                <span className="font-mono text-xs text-muted-foreground">
                  {new Date(h.createdAt * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })} · to{" "}
                  {h.merchant ? shortKey(h.merchant) : "—"}
                </span>
                {(h.failureReason || h.status === "EXPIRED") && (
                  <span className="justify-self-end text-xs text-red">{h.failureReason ?? "settle window closed"}</span>
                )}
                {!ussd && h.status === "SIGNED" && h.payload && (
                  <button
                    type="button"
                    onClick={() =>
                      setShown({ payload: h.payload!, amount: BigInt(h.amount), paymentId: h.paymentId, sequence: h.sequence })
                    }
                    className="cursor-pointer justify-self-end border-0 bg-transparent p-0 text-xs font-semibold text-ink underline underline-offset-4"
                  >
                    Show QR
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
        <PaymentQrDialog payment={shown} onClose={() => setShown(null)} />
      </PricingCard.Body>
    </PricingCard.Card>
  );
}
