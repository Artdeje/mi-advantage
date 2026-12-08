import { useCallback, useEffect, useRef, useState } from "react";
import { Wallet } from "lucide-react";
import { useLiveRefresh } from "../lib/useLiveRefresh";
import LiveBadge from "./LiveBadge";
import CircularLoader from "./CircularLoader";

export interface MemberEarningsData {
  referral_token?: string;
  member?: { name: string; qr_code: string };
  settings: { credit_value_rwf: number; credits_per_referral: number };
  balance_credits: number;
  balance_rwf: number;
  earned_credits: number;
  paid_credits: number;
  paid_rwf: number;
  waiting: number;
  referred: {
    name: string;
    status: "waiting" | "earned" | "paid" | "void";
    credits: number;
    credit_value_rwf?: number;
    earned_at?: string | null;
    registered_at?: string | null;
  }[];
  payouts?: {
    id?: string;
    credits: number;
    amount_rwf: number;
    method: string;
    reference?: string;
    created_at: string;
  }[];
}

const statusLabel: Record<string, string> = {
  waiting: "Waiting for 1st payment",
  earned: "Earned",
  paid: "Paid to you",
  void: "Voided",
};

const statusBadge: Record<string, string> = {
  waiting: "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300",
  earned: "bg-blue-50 text-blue-700 dark:bg-blue-950/50 dark:text-blue-300",
  paid: "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300",
  void: "bg-red-50 text-red-600 dark:bg-red-950/50 dark:text-red-300",
};

export default function MemberReferralEarnings({
  code,
  pin,
  initialData,
}: {
  code: string;
  pin: string;
  initialData?: MemberEarningsData | null;
}) {
  const [d, setD] = useState<MemberEarningsData | null>(initialData || null);
  const [initialLoading, setInitialLoading] = useState(!initialData);
  const tokenRef = useRef<string>(initialData?.referral_token || "");
  const lastJsonRef = useRef<string>("");

  const fetchEarnings = useCallback(async () => {
    if (!code || (!pin && !tokenRef.current)) return;
    const payload = tokenRef.current
      ? { qr_code: code, referral_token: tokenRef.current, pin }
      : { qr_code: code, pin };
    const res = await fetch(`${import.meta.env.VITE_API_URL || ""}/api/db/auth/referrals`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (res.status === 401 && tokenRef.current && pin) {
      // Token expired after 10 min; clear it so next call re-authenticates once with PIN
      tokenRef.current = "";
      return;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const next: MemberEarningsData = await res.json();
    if (next.referral_token) tokenRef.current = next.referral_token;
    const { referral_token: _ignored, ...comparable } = next;
    const fp = JSON.stringify(comparable);
    if (fp !== lastJsonRef.current) {
      lastJsonRef.current = fp;
      setD(next);
    }
  }, [code, pin]);

  useEffect(() => {
    if (initialData) {
      if (initialData.referral_token) tokenRef.current = initialData.referral_token;
      setD(initialData);
      setInitialLoading(false);
    }
  }, [initialData]);

  useEffect(() => {
    let alive = true;
    if (!code || !pin) {
      setInitialLoading(false);
      return;
    }
    fetchEarnings()
      .catch(() => undefined)
      .finally(() => {
        if (alive) setInitialLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [code, pin, fetchEarnings]);

  const live = useLiveRefresh(fetchEarnings, {
    intervalMs: 2000,
    enabled: Boolean(code && (pin || tokenRef.current)),
  });

  if (initialLoading && !d) {
    return (
      <div className="bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 rounded-3xl p-8 shadow-sm">
        <CircularLoader size="md" label="Loading referral earnings…" />
      </div>
    );
  }
  if (!d) return null;
  const v = d.settings.credit_value_rwf;
  const payouts = d.payouts || [];

  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 rounded-3xl p-5 sm:p-6 md:p-8 shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-3 mb-1">
        <div className="flex items-center gap-3 min-w-0">
          <div className="p-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/50 text-amber-600 border border-amber-100 dark:border-amber-900 shrink-0">
            <Wallet className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <h3 className="text-base font-bold text-slate-800 dark:text-slate-100 break-words">
              {d.member ? `${d.member.name} — Referral Earnings` : "Your referral earnings"}
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              You earn <b>{d.settings.credits_per_referral} credit</b> (1 credit ={" "}
              <b>{v.toLocaleString()} RWF</b>) when a friend you referred pays their first subscription.
            </p>
          </div>
        </div>
        <LiveBadge live={live} />
      </div>

      <div className="grid grid-cols-3 gap-3 mt-4 text-center">
        <div className="rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-100 dark:border-amber-900/60 p-3">
          <div className="text-xl font-bold text-amber-700 dark:text-amber-300">
            {d.balance_rwf.toLocaleString()}
          </div>
          <div className="text-[10px] uppercase font-bold text-slate-500">
            RWF available ({d.balance_credits} cr)
          </div>
        </div>
        <div className="rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-100 dark:border-slate-700 p-3">
          <div className="text-xl font-bold text-slate-800 dark:text-slate-100">{d.earned_credits}</div>
          <div className="text-[10px] uppercase font-bold text-slate-500">
            Credits earned{d.waiting > 0 ? ` • ${d.waiting} waiting` : ""}
          </div>
        </div>
        <div className="rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-100 dark:border-emerald-900/60 p-3">
          <div className="text-xl font-bold text-emerald-700 dark:text-emerald-300">
            {d.paid_rwf.toLocaleString()}
          </div>
          <div className="text-[10px] uppercase font-bold text-slate-500">
            RWF paid ({d.paid_credits} cr)
          </div>
        </div>
      </div>

      {d.referred.length > 0 ? (
        <div className="mt-5">
          <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500 mb-2">
            Referred friends ({d.referred.length})
          </div>
          <ul className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
            {d.referred.map((r, i) => (
              <li key={i} className="flex items-center justify-between gap-2 py-2">
                <div>
                  <span className="font-semibold text-slate-800 dark:text-slate-100">{r.name}</span>
                  {(r.earned_at || r.registered_at) && (
                    <span className="ml-2 text-[10px] text-slate-400">
                      {new Date(r.earned_at || r.registered_at || "").toLocaleDateString()}
                    </span>
                  )}
                </div>
                <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${statusBadge[r.status]}`}>
                  {statusLabel[r.status]}
                  {r.status === "earned" || r.status === "paid"
                    ? ` · +${r.credits} cr (${(r.credits * (r.credit_value_rwf || v)).toLocaleString()} RWF)`
                    : ""}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="mt-4 text-xs text-slate-400 text-center">
          No referrals yet. Share your referral link or QR below — you earn {v.toLocaleString()} RWF when each
          friend pays their first subscription.
        </p>
      )}

      {payouts.length > 0 && (
        <div className="mt-5 pt-4 border-t border-slate-100 dark:border-slate-800">
          <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500 mb-2">
            Payout history ({payouts.length})
          </div>
          <ul className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
            {payouts.map((p, i) => (
              <li key={p.id || i} className="flex items-center justify-between gap-2 py-2">
                <span className="text-slate-600 dark:text-slate-300">
                  {new Date(p.created_at).toLocaleDateString()} • {p.method}
                  {p.reference ? ` • ${p.reference}` : ""}
                </span>
                <span className="font-bold text-emerald-700 dark:text-emerald-300">
                  {p.credits} cr = {p.amount_rwf.toLocaleString()} RWF
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

export function MemberReferralLookup({ joinUrlFor }: { joinUrlFor: (code: string) => string }) {
  const [code, setCode] = useState("");
  const [pin, setPin] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [session, setSession] = useState<{ code: string; pin: string; data: MemberEarningsData } | null>(null);

  const handleLookup = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanCode = code.trim().toUpperCase();
    const cleanPin = pin.trim();
    if (!cleanCode || !cleanPin) {
      setErr("Enter both your Card ID and 4-digit PIN.");
      return;
    }
    setBusy(true);
    setErr("");
    try {
      const res = await fetch(`${import.meta.env.VITE_API_URL || ""}/api/db/auth/referrals`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ qr_code: cleanCode, pin: cleanPin }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErr(body.error || "Could not verify Card ID and PIN.");
        return;
      }
      setSession({ code: cleanCode, pin: cleanPin, data: body });
    } catch {
      setErr("Network error. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  if (session) {
    const shareUrl = joinUrlFor(session.code);
    return (
      <div className="space-y-4">
        <MemberReferralEarnings code={session.code} pin={session.pin} initialData={session.data} />
        <div className="bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 rounded-3xl p-5 shadow-sm flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-xs font-bold text-slate-700 dark:text-slate-200">Your personal referral link</div>
            <div className="text-[11px] font-mono text-slate-500 truncate mt-0.5">{shareUrl}</div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(shareUrl);
                  setCopied(true);
                  setTimeout(() => setCopied(false), 2000);
                } catch { /* ignore */ }
              }}
              className="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold"
            >
              {copied ? "Copied!" : "Copy referral link"}
            </button>
            <button
              type="button"
              onClick={() => {
                setSession(null);
                setPin("");
              }}
              className="px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 text-xs font-bold"
            >
              Sign out
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <form
      onSubmit={handleLookup}
      className="bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 rounded-3xl p-6 md:p-8 shadow-sm space-y-4"
    >
      <div className="flex items-center gap-3">
        <div className="p-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/50 text-amber-600 border border-amber-100 dark:border-amber-900">
          <Wallet className="w-5 h-5" />
        </div>
        <div>
          <h3 className="text-base font-bold text-slate-800 dark:text-slate-100">
            Already a member? Check your referral credits
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Enter your Card ID and 4-digit PIN to see your credit balance (in RWF), referred friends, and payout history.
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div>
          <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">
            Card ID
          </label>
          <input
            type="text"
            value={code}
            onChange={(e) => setCode(e.target.value.toUpperCase())}
            placeholder="e.g. CUST-001"
            className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-sm font-mono font-semibold"
          />
        </div>
        <div>
          <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">
            4-digit PIN
          </label>
          <input
            type="password"
            inputMode="numeric"
            maxLength={4}
            value={pin}
            onChange={(e) => setPin(e.target.value.replace(/\D/g, "").slice(0, 4))}
            placeholder="••••"
            className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-sm font-mono font-semibold tracking-widest"
          />
        </div>
        <div className="flex items-end">
          <button
            type="submit"
            disabled={busy}
            className="w-full py-2.5 px-4 bg-slate-800 hover:bg-slate-900 dark:bg-emerald-600 dark:hover:bg-emerald-700 text-white rounded-xl text-xs font-bold uppercase tracking-wider disabled:opacity-50"
          >
            {busy ? "Checking…" : "View my credits"}
          </button>
        </div>
      </div>

      {err && (
        <div className="rounded-xl bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 px-3 py-2 text-xs text-red-700 dark:text-red-300 font-semibold">
          {err}
        </div>
      )}
    </form>
  );
}
