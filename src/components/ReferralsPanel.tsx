import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Users,
  Wallet,
  Clock,
  CheckCircle2,
  Ban,
  Search,
  ChevronDown,
  ChevronUp,
  X,
  RefreshCw,
  BadgeCheck,
} from "lucide-react";
import { getSupabase } from "../lib/supabaseClient";

interface Referred {
  id: string;
  name: string;
  qr_code: string;
  subscription_status?: string;
  status: "waiting" | "earned" | "paid" | "void";
  reward_id: string | null;
  credits: number;
  credit_value_rwf: number;
  earned_at: string | null;
  paid_at: string | null;
  registered_at: string | null;
  deleted?: boolean;
}

interface Payout {
  id: string;
  credits: number;
  amount_rwf: number;
  method: string;
  reference: string;
  note?: string;
  created_at: string;
  paid_by: string;
}

interface Ledger {
  referrer_id: string | null;
  code: string;
  name: string | null;
  phone: string | null;
  referred: Referred[];
  waiting: number;
  earned_credits: number;
  paid_credits: number;
  balance_credits: number;
  balance_rwf: number;
  paid_rwf: number;
  payouts: Payout[];
}

interface Summary {
  settings: { credit_value_rwf: number; credits_per_referral: number };
  totals: {
    referrers: number;
    referred: number;
    waiting: number;
    earned_credits: number;
    paid_credits: number;
    balance_credits: number;
    balance_rwf: number;
    paid_rwf: number;
  };
  referrers: Ledger[];
}

const rwf = (n: number) => `${Math.round(n).toLocaleString()} RWF`;

const badge: Record<string, string> = {
  waiting:
    "bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700",
  earned:
    "bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/50 dark:text-blue-300 dark:border-blue-900",
  paid: "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800",
  void: "bg-red-50 text-red-600 border-red-200 dark:bg-red-950/50 dark:text-red-300 dark:border-red-900",
};

const statusLabel: Record<string, string> = {
  waiting: "Waiting for 1st payment",
  earned: "Earned",
  paid: "Paid out",
  void: "Voided",
};

const methodLabels: Record<string, string> = {
  cash: "Cash",
  momo: "MTN MoMo",
  airtel: "Airtel Money",
  bank: "Bank Transfer",
  legacy: "Legacy",
};

function computeFifoRwf(ledger: Ledger, creditsToPay: number, fallbackUnit: number): number | null {
  if (!Number.isInteger(creditsToPay) || creditsToPay <= 0 || creditsToPay > ledger.balance_credits) {
    return null;
  }
  const earned = ledger.referred
    .filter((r) => r.status === "earned" && r.credits > 0)
    .sort((a, b) => (a.earned_at || "").localeCompare(b.earned_at || ""));
  let remaining = creditsToPay;
  let total = 0;
  for (const r of earned) {
    if (remaining <= 0) break;
    if (r.credits > remaining) return null;
    remaining -= r.credits;
    total += r.credits * (r.credit_value_rwf || fallbackUnit);
  }
  return remaining === 0 ? total : null;
}

export default function ReferralsPanel() {
  const [data, setData] = useState<Summary | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState<{ type: "ok" | "err"; text: string } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);

  // Settings form
  const [valueInput, setValueInput] = useState("");
  const [perInput, setPerInput] = useState("");
  const [settingsLoaded, setSettingsLoaded] = useState(false);

  // Payout modal state
  const [payoutTarget, setPayoutTarget] = useState<Ledger | null>(null);
  const [payoutCredits, setPayoutCredits] = useState("");
  const [payoutMethod, setPayoutMethod] = useState("cash");
  const [payoutRef, setPayoutRef] = useState("");
  const [payoutNote, setPayoutNote] = useState("");
  const [payoutError, setPayoutError] = useState("");

  const flash = (type: "ok" | "err", text: string) => {
    setNotice({ type, text });
    setTimeout(() => setNotice((n) => (n?.text === text ? null : n)), 5000);
  };

  const load = useCallback(async () => {
    const { data: d, error: e } = await getSupabase().get<Summary>("/api/db/referrals/summary");
    if (e || !d) {
      setError(e?.message || "Could not load referrals.");
      return;
    }
    setError("");
    setData(d);
    if (!settingsLoaded) {
      setValueInput(String(d.settings.credit_value_rwf));
      setPerInput(String(d.settings.credits_per_referral));
      setSettingsLoaded(true);
    }
  }, [settingsLoaded]);

  useEffect(() => {
    void load();
    const t = setInterval(load, 10000);
    return () => clearInterval(t);
  }, [load]);

  const send = async (path: string, body: unknown, method = "POST") => {
    setBusy(true);
    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      const token = getSupabase().getToken();
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch(`${import.meta.env.VITE_API_URL || ""}${path}`, {
        method,
        headers,
        body: JSON.stringify(body),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) {
        return { ok: false, error: out.error || "Request failed", data: out };
      }
      await load();
      return { ok: true, error: null as string | null, data: out };
    } catch (e: any) {
      return { ok: false, error: e?.message || "Network error", data: null };
    } finally {
      setBusy(false);
    }
  };

  const openPayoutModal = (l: Ledger) => {
    setPayoutTarget(l);
    setPayoutCredits(String(l.balance_credits));
    setPayoutMethod("cash");
    setPayoutRef("");
    setPayoutNote("");
    setPayoutError("");
  };

  const submitPayout = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!payoutTarget?.referrer_id) return;
    const credits = Number(payoutCredits);
    if (!Number.isInteger(credits) || credits <= 0) {
      setPayoutError("Enter a whole number of credits (at least 1).");
      return;
    }
    if (credits > payoutTarget.balance_credits) {
      setPayoutError(`Cannot exceed available balance (${payoutTarget.balance_credits} credits).`);
      return;
    }
    setPayoutError("");
    const res = await send("/api/db/referrals/payouts", {
      referrer_id: payoutTarget.referrer_id,
      credits,
      method: payoutMethod,
      reference: payoutRef.trim(),
      note: payoutNote.trim(),
    });
    if (!res.ok) {
      setPayoutError(res.error || "Could not record payout.");
      return;
    }
    const paidAmount = res.data?.amount_rwf ?? credits * (data?.settings.credit_value_rwf || 500);
    flash(
      "ok",
      `Recorded payout of ${credits} credit(s) (${rwf(paidAmount)}) to ${payoutTarget.name || payoutTarget.code}.`,
    );
    setPayoutTarget(null);
  };

  const handleConfirmFirstPayment = async (r: Referred) => {
    if (
      !confirm(
        `Confirm 1st subscription payment for ${r.name} (${r.qr_code})? This activates their 1-year card and awards the referral credit immediately.`,
      )
    ) {
      return;
    }
    const res = await send(`/api/db/referrals/confirm-subscription/${r.id}`, {});
    if (!res.ok) {
      flash("err", res.error || "Could not confirm payment.");
      return;
    }
    flash("ok", `Confirmed 1st payment for ${r.name} and updated the referrer's balance.`);
  };

  const handleVoidReward = async (r: Referred) => {
    if (!r.reward_id) return;
    if (!confirm(`Void the unpaid credit earned from ${r.name}? This removes it from the referrer's available balance.`)) {
      return;
    }
    const res = await send(`/api/db/referrals/${r.reward_id}/void`, {});
    if (!res.ok) {
      flash("err", res.error || "Could not void reward.");
      return;
    }
    flash("ok", `Voided credit from ${r.name}.`);
  };

  const saveSettings = async () => {
    const v = Number(valueInput);
    const p = Number(perInput);
    if (!Number.isInteger(v) || v <= 0 || !Number.isInteger(p) || p <= 0) {
      flash("err", "Credit value and credits per referral must be positive whole numbers.");
      return;
    }
    const res = await send("/api/db/referrals/settings", { credit_value_rwf: v, credits_per_referral: p }, "PUT");
    if (!res.ok) {
      flash("err", res.error || "Could not save settings.");
      return;
    }
    flash("ok", `Saved: 1 credit = ${rwf(v)}, ${p} credit(s) per referral (applies to new rewards).`);
  };

  const filteredReferrers = useMemo(() => {
    if (!data) return [];
    const q = search.trim().toLowerCase();
    if (!q) return data.referrers;
    return data.referrers.filter(
      (l) =>
        l.code.toLowerCase().includes(q) ||
        (l.name || "").toLowerCase().includes(q) ||
        (l.phone || "").toLowerCase().includes(q) ||
        l.referred.some((r) => r.name.toLowerCase().includes(q) || r.qr_code.toLowerCase().includes(q)),
    );
  }, [data, search]);

  if (error) return <div className="p-6 text-sm text-red-600">{error}</div>;
  if (!data) return <div className="p-10 text-center text-slate-400 text-sm">Loading referrals…</div>;

  const { totals: t, settings: s } = data;
  const previewRwf = payoutTarget
    ? computeFifoRwf(payoutTarget, Number(payoutCredits), s.credit_value_rwf)
    : null;

  const statCard = (title: string, value: string, sub: string, cls: string, Icon: any) => (
    <div className={`border rounded-xl p-4 ${cls}`}>
      <span className="text-[10px] uppercase tracking-wider font-bold text-slate-500 dark:text-slate-400 flex items-center gap-1">
        <Icon className="w-3 h-3" />
        {title}
      </span>
      <span className="text-2xl font-bold block mt-1">{value}</span>
      <span className="text-[11px] text-slate-500 dark:text-slate-400">{sub}</span>
    </div>
  );

  return (
    <div className="space-y-6" id="admin-referrers-panel">
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm p-6">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
          <div>
            <h3 className="text-base font-bold text-slate-800 dark:text-slate-100 flex items-center gap-2 uppercase tracking-wider">
              <Users className="w-5 h-5 text-emerald-600" /> Referrals, Credits &amp; Payouts
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              A referrer earns{" "}
              <b>
                {s.credits_per_referral} credit{s.credits_per_referral > 1 ? "s" : ""}
              </b>{" "}
              (1 credit = <b>{rwf(s.credit_value_rwf)}</b>) as soon as the referred member pays their{" "}
              <b>first subscription</b>. Record a cash payout to pay the referrer and deduct from their balance.
            </p>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={() => void load()}
            className="self-start inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800"
          >
            <RefreshCw className="w-3.5 h-3.5" /> Refresh
          </button>
        </div>

        {notice && (
          <div
            className={`mt-4 px-3.5 py-2.5 rounded-xl text-xs font-semibold border ${
              notice.type === "ok"
                ? "bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800"
                : "bg-red-50 text-red-700 border-red-200 dark:bg-red-950/50 dark:text-red-300 dark:border-red-900"
            }`}
          >
            {notice.text}
          </div>
        )}

        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mt-5">
          {statCard(
            "Active Referrers",
            String(t.referrers),
            `${t.referred} referred member${t.referred === 1 ? "" : "s"}`,
            "bg-emerald-50/50 border-emerald-100 dark:bg-emerald-950/40 dark:border-emerald-900",
            Users,
          )}
          {statCard(
            "Waiting 1st Payment",
            String(t.waiting),
            "unpaid — no credit yet",
            "bg-slate-50 border-slate-200 dark:bg-slate-900 dark:border-slate-800",
            Clock,
          )}
          {statCard(
            "Outstanding Balance",
            rwf(t.balance_rwf),
            `${t.balance_credits} credit${t.balance_credits === 1 ? "" : "s"} owed`,
            "bg-amber-50/60 border-amber-100 dark:bg-amber-950/40 dark:border-amber-900",
            Wallet,
          )}
          {statCard(
            "Total Paid Out",
            rwf(t.paid_rwf),
            `${t.paid_credits} credit${t.paid_credits === 1 ? "" : "s"} settled`,
            "bg-blue-50/50 border-blue-100 dark:bg-blue-950/40 dark:border-blue-900",
            CheckCircle2,
          )}
        </div>

        <div className="flex flex-wrap items-end justify-between gap-4 mt-5 pt-4 border-t border-slate-100 dark:border-slate-800">
          <div className="flex flex-wrap items-end gap-3 text-xs">
            <label className="font-bold text-slate-600 dark:text-slate-300">
              1 credit (RWF)
              <input
                type="number"
                min={1}
                value={valueInput}
                onChange={(e) => setValueInput(e.target.value)}
                className="block mt-1 w-28 px-2.5 py-1.5 border border-slate-300 dark:border-slate-700 dark:bg-slate-900 rounded-lg"
              />
            </label>
            <label className="font-bold text-slate-600 dark:text-slate-300">
              Credits per referral
              <input
                type="number"
                min={1}
                value={perInput}
                onChange={(e) => setPerInput(e.target.value)}
                className="block mt-1 w-28 px-2.5 py-1.5 border border-slate-300 dark:border-slate-700 dark:bg-slate-900 rounded-lg"
              />
            </label>
            <button
              type="button"
              disabled={busy}
              onClick={() => void saveSettings()}
              className="px-3.5 py-2 bg-slate-800 hover:bg-slate-900 dark:bg-emerald-600 dark:hover:bg-emerald-700 text-white rounded-lg font-bold disabled:opacity-50"
            >
              Save Rate
            </button>
            <span className="text-slate-400">Applies to future rewards; already-earned credits keep their value.</span>
          </div>

          <div className="relative w-full sm:w-60">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search referrer or member…"
              className="w-full pl-8 pr-3 py-1.5 text-xs border border-slate-200 dark:border-slate-700 dark:bg-slate-900 rounded-lg"
            />
          </div>
        </div>
      </div>

      {filteredReferrers.length === 0 ? (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-10 text-center text-slate-400 text-sm">
          {data.referrers.length === 0
            ? "No referrals yet. When a member registers with a referrer Card ID, they will appear here."
            : "No referrers match your search."}
        </div>
      ) : (
        <div className="space-y-3">
          {filteredReferrers.map((l) => {
            const isOpen = open === l.code;
            return (
              <div
                key={l.code}
                className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden shadow-xs"
              >
                <div
                  className="p-4 flex flex-col md:flex-row md:items-center gap-3 justify-between cursor-pointer hover:bg-slate-50/70 dark:hover:bg-slate-800/40 transition-colors"
                  onClick={() => setOpen(isOpen ? null : l.code)}
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono font-bold text-emerald-700 dark:text-emerald-300 text-sm">
                        {l.code}
                      </span>
                      <span className="text-sm font-semibold text-slate-800 dark:text-slate-100">
                        {l.name || "Unregistered referrer card"}
                      </span>
                      {l.phone && <span className="text-xs text-slate-400">{l.phone}</span>}
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                      {l.referred.length} referred • {l.waiting} waiting • {l.earned_credits} earned •{" "}
                      {l.paid_credits} paid ({rwf(l.paid_rwf)})
                    </div>
                  </div>
                  <div className="flex items-center gap-3 shrink-0">
                    <div className="text-right">
                      <div className="text-lg font-bold text-amber-700 dark:text-amber-300">
                        {rwf(l.balance_rwf)}
                      </div>
                      <div className="text-[11px] text-slate-500">
                        {l.balance_credits} credit{l.balance_credits === 1 ? "" : "s"} available
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={busy || l.balance_credits <= 0 || !l.referrer_id}
                      onClick={(e) => {
                        e.stopPropagation();
                        openPayoutModal(l);
                      }}
                      className="px-3 py-2 rounded-lg text-xs font-bold bg-emerald-600 hover:bg-emerald-700 text-white disabled:opacity-40"
                    >
                      Record Payout
                    </button>
                    <span className="text-slate-400">
                      {isOpen ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                    </span>
                  </div>
                </div>

                {isOpen && (
                  <div className="border-t border-slate-100 dark:border-slate-800 p-4 space-y-5 text-xs bg-slate-50/40 dark:bg-slate-950/30">
                    <div>
                      <div className="font-bold uppercase tracking-wider text-slate-500 mb-2">
                        Referred Members ({l.referred.length})
                      </div>
                      <div className="divide-y divide-slate-100 dark:divide-slate-800/80">
                        {l.referred.map((r) => (
                          <div
                            key={r.reward_id || r.id}
                            className="flex flex-wrap items-center justify-between gap-2 py-2"
                          >
                            <div>
                              <span className="font-semibold text-slate-800 dark:text-slate-100">{r.name}</span>{" "}
                              <span className="font-mono text-slate-400">{r.qr_code}</span>
                              {r.deleted && (
                                <span className="ml-1.5 text-[10px] text-slate-400 italic">(member removed)</span>
                              )}
                              {r.earned_at && (
                                <span className="ml-2 text-[10px] text-slate-400">
                                  earned {new Date(r.earned_at).toLocaleDateString()}
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-2">
                              <span className={`px-2 py-0.5 rounded-full border text-[10px] font-bold ${badge[r.status]}`}>
                                {statusLabel[r.status]}
                                {r.status === "earned" || r.status === "paid"
                                  ? ` · +${r.credits} (${rwf(r.credits * r.credit_value_rwf)})`
                                  : ""}
                              </span>
                              {r.status === "waiting" && !r.deleted && l.referrer_id && (
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => void handleConfirmFirstPayment(r)}
                                  className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white text-[10px] font-bold disabled:opacity-50"
                                >
                                  <BadgeCheck className="w-3 h-3" /> Confirm 1st payment
                                </button>
                              )}
                              {r.status === "earned" && r.reward_id && (
                                <button
                                  type="button"
                                  disabled={busy}
                                  title="Void this unpaid credit"
                                  onClick={() => void handleVoidReward(r)}
                                  className="p-1 rounded hover:bg-red-50 dark:hover:bg-red-950/50 text-red-500"
                                >
                                  <Ban className="w-3.5 h-3.5" />
                                </button>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>

                    <div>
                      <div className="font-bold uppercase tracking-wider text-slate-500 mb-2">
                        Payout History ({l.payouts.length})
                      </div>
                      {l.payouts.length === 0 ? (
                        <div className="text-slate-400">No payouts recorded yet.</div>
                      ) : (
                        <div className="divide-y divide-slate-100 dark:divide-slate-800/80">
                          {l.payouts.map((p) => (
                            <div key={p.id} className="flex flex-wrap justify-between gap-2 py-2">
                              <div>
                                <span className="font-medium text-slate-700 dark:text-slate-200">
                                  {new Date(p.created_at).toLocaleString()}
                                </span>
                                {" • "}
                                <span className="font-semibold">
                                  {methodLabels[p.method] || p.method}
                                </span>
                                {p.reference ? ` • Ref: ${p.reference}` : ""}
                                {p.note ? ` • ${p.note}` : ""}
                                <span className="text-slate-400"> (by {p.paid_by})</span>
                              </div>
                              <b className="text-emerald-700 dark:text-emerald-300">
                                {p.credits} credit{p.credits === 1 ? "" : "s"} = {rwf(p.amount_rwf)}
                              </b>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Record Payout Modal */}
      {payoutTarget && (
        <div
          className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 z-50"
          onClick={() => !busy && setPayoutTarget(null)}
        >
          <form
            onSubmit={submitPayout}
            onClick={(e) => e.stopPropagation()}
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl max-w-md w-full p-6 space-y-4"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h4 className="text-base font-bold text-slate-800 dark:text-slate-100">Record Referral Payout</h4>
                <p className="text-xs text-slate-500 mt-0.5">
                  <span className="font-mono font-bold text-emerald-700 dark:text-emerald-300">
                    {payoutTarget.code}
                  </span>{" "}
                  — {payoutTarget.name}
                  {payoutTarget.phone ? ` (${payoutTarget.phone})` : ""}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setPayoutTarget(null)}
                className="p-1 text-slate-400 hover:text-slate-600"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 p-3 flex items-center justify-between text-xs">
              <span className="text-slate-600 dark:text-slate-300 font-medium">Available balance</span>
              <span className="font-bold text-amber-800 dark:text-amber-300">
                {payoutTarget.balance_credits} credit(s) = {rwf(payoutTarget.balance_rwf)}
              </span>
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs">
              <label className="font-bold text-slate-600 dark:text-slate-300">
                Credits to pay *
                <input
                  type="number"
                  min={1}
                  max={payoutTarget.balance_credits}
                  step={1}
                  required
                  value={payoutCredits}
                  onChange={(e) => setPayoutCredits(e.target.value)}
                  className="block mt-1 w-full px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-950 rounded-lg text-sm font-bold"
                />
              </label>
              <label className="font-bold text-slate-600 dark:text-slate-300">
                Payment method *
                <select
                  value={payoutMethod}
                  onChange={(e) => setPayoutMethod(e.target.value)}
                  className="block mt-1 w-full px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-950 rounded-lg text-sm"
                >
                  <option value="cash">Cash</option>
                  <option value="momo">MTN MoMo</option>
                  <option value="airtel">Airtel Money</option>
                  <option value="bank">Bank Transfer</option>
                </select>
              </label>
            </div>

            <div className="rounded-xl bg-slate-50 dark:bg-slate-800/70 p-3 flex items-center justify-between text-xs">
              <span className="text-slate-500 dark:text-slate-400">Cash amount to pay</span>
              <span className="text-base font-black text-emerald-700 dark:text-emerald-300">
                {previewRwf !== null ? rwf(previewRwf) : "—"}
              </span>
            </div>

            <div className="space-y-3 text-xs">
              <label className="block font-bold text-slate-600 dark:text-slate-300">
                Receipt / Transaction reference (optional)
                <input
                  type="text"
                  value={payoutRef}
                  onChange={(e) => setPayoutRef(e.target.value)}
                  placeholder="e.g. MoMo Tx ID or Cash receipt #"
                  className="block mt-1 w-full px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-950 rounded-lg text-sm font-normal"
                />
              </label>
              <label className="block font-bold text-slate-600 dark:text-slate-300">
                Note (optional)
                <input
                  type="text"
                  value={payoutNote}
                  onChange={(e) => setPayoutNote(e.target.value)}
                  placeholder="Optional payout note"
                  className="block mt-1 w-full px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-950 rounded-lg text-sm font-normal"
                />
              </label>
            </div>

            {payoutError && (
              <div className="p-2.5 rounded-lg bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300 font-semibold">
                {payoutError}
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => setPayoutTarget(null)}
                className="px-4 py-2 rounded-lg text-xs font-bold border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={busy || previewRwf === null}
                className="px-4 py-2 rounded-lg text-xs font-bold bg-emerald-600 hover:bg-emerald-700 text-white disabled:opacity-40"
              >
                {busy ? "Recording…" : `Confirm Payout (${previewRwf !== null ? rwf(previewRwf) : ""})`}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
