import { useCallback, useEffect, useRef, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { chainNow, PAYMENT_SPACE } from "../lib/pat";
import { loadCachedHistory, syncWalletHistory, type WalletHistory } from "../lib/chainHistory";
import { mergeChainIntoLedgers } from "../lib/ledger";
import { tokenMeta } from "../lib/tokens";

export function useWalletHistory(online: boolean, onLedgersChanged: () => void) {
  const { connection } = useConnection();
  const { publicKey } = useWallet();
  const wallet = publicKey?.toBase58() ?? null;

  const [history, setHistory] = useState<WalletHistory | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);

  const run = useRef(0);
  const changed = useRef(onLedgersChanged);

  useEffect(() => {
    changed.current = onLedgersChanged;
  }, [onLedgersChanged]);

  const runSync = useCallback(
    async (id: number, targetWallet: string, isOnline: boolean) => {
      const cached = await loadCachedHistory(targetWallet);
      if (id !== run.current) return;
      setHistory(cached);
      if (!isOnline) {
        setReady(true);
        return;
      }

      setLoading(true);
      setError(null);
      try {
        const fresh = await syncWalletHistory(connection, targetWallet);
        const clockOffset = (await chainNow(connection)) - Math.floor(Date.now() / 1000);
        const paymentRent = await connection
          .getMinimumBalanceForRentExemption(PAYMENT_SPACE)
          .then(String)
          .catch(() => undefined);
        await mergeChainIntoLedgers(targetWallet, fresh, { clockOffset, paymentRent, tokens: tokenMeta });
        if (id !== run.current) return;
        setHistory(fresh);
        changed.current();
      } catch (e) {
        if (id === run.current) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (id === run.current) {
          setLoading(false);
          setReady(true);
        }
      }
    },
    [connection]
  );

  const refresh = useCallback(async () => {
    const id = ++run.current;
    if (!wallet) return;
    await runSync(id, wallet, online);
  }, [runSync, wallet, online]);

  useEffect(() => {
    const id = ++run.current;
    if (!wallet) {
      const timer = window.setTimeout(() => {
        if (id !== run.current) return;
        setHistory(null);
        setReady(false);
      }, 0);
      return () => window.clearTimeout(timer);
    }
    void runSync(id, wallet, online);
  }, [runSync, wallet, online]);

  return { history, loading, error, ready, refresh };
}
