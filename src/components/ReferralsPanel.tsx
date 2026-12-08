import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  Calendar,
  TrendingUp,
  Download,
  BarChart3,
} from "lucide-react";
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
} from "recharts";
import { getSupabase } from "../lib/supabaseClient";
import { useLiveRefresh } from "../lib/useLiveRefresh";
import LiveBadge from "./LiveBadge";
import CircularLoader from "./CircularLoader";

interface Referred {
  id: string;
  name: string;
  qr_code: string;
  referrer_id?: string | null;
  referrer_code?: string;
  referrer_name?: string;
  subscription_status?: string;
  status: "waiting" | "earned" | "paid" | "void";
  reward_id: string | null;
  credits: number;
  credit_value_rwf: number;
  rwf_value?: number;
  earned_at: string | null;
  paid_at: string | null;
  registered_at: string | null;
  deleted?: boolean;
}

interface UnpaidReward {
  id: string;
  credits: number;
  credit_value_rwf: number;
  earned_at: string | null;
}

interface Payout {
  id: string;
  referrer_id?: string;
  referrer_code?: string;
  referrer_name?: string;
  referrer_phone?: string;
  credits: number;
  amount_rwf: number;
  method: string;
  reference: string;
  note?: string;
  created_at: string;
  paid_by: string;
  status?: "completed" | "processing" | "failed" | string;
  phone?: string;
  provider?: string;
  provider_status?: string;
  failure_reason?: string;
}

interface PawapayStatus {
  configured: boolean;
  payoutsReady?: boolean;
  depositsReady?: boolean;
  enabled?: boolean;
  hasSavedToken?: boolean;
  env: "sandbox" | "live";
  source?: "database" | "env" | "none";
  enabledOps?: string[];
  providers: { provider: string; displayName: string; status: string; minAmount?: number; maxAmount?: number }[];
  rwaBalance?: string | null;
  balances: { country: string; currency: string; balance: string }[];
  error?: string;
}

interface Ledger {
  referrer_id: string | null;
  code: string;
  name: string | null;
  phone: string | null;
  referred: Referred[];
  unpaid_rewards: UnpaidReward[];
  waiting: number;
  earned_credits: number;
  paid_credits: number;
  balance_credits: number;
  balance_rwf: number;
  paid_rwf: number;
  period_referred: number;
  period_qualified: number;
  period_waiting: number;
  period_earned_credits: number;
  period_earned_rwf: number;
  period_paid_credits: number;
  period_paid_rwf: number;
  payouts: Payout[];
}

interface TimelinePoint {
  date: string;
  referred: number;
  qualified: number;
  earned_rwf: number;
  paid_rwf: number;
}

interface Summary {
  filter: { from: string | null; to: string | null; active: boolean };
  settings: { credit_value_rwf: number; credits_per_referral: number };
  permissions?: {
    role: string;
    can_payout: boolean;
    can_confirm_payment: boolean;
    can_void: boolean;
    can_edit_settings: boolean;
  };
  totals: {
    referrers: number;
    referred: number;
    qualified: number;
    conversion_rate: number;
    waiting: number;
    earned_credits: number;
    earned_rwf: number;
    payouts_count: number;
    payouts_pending?: number;
    paid_credits: number;
    paid_rwf: number;
    balance_credits: number;
    balance_rwf: number;
  };
  referrers: Ledger[];
  recent_referrals: Referred[];
  recent_payouts: Payout[];
  timeline: TimelinePoint[];
}

type DatePreset = "all" | "today" | "7d" | "month" | "quarter" | "year" | "custom";
type SubTab = "referrers" | "activity" | "payouts";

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
  pawapay: "PawaPay Mobile Money",
  legacy: "Legacy",
};

const payoutStatusBadge: Record<string, string> = {
  completed:
    "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800",
  processing:
    "bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-900",
  failed: "bg-red-50 text-red-600 border-red-200 dark:bg-red-950/50 dark:text-red-300 dark:border-red-900",
};

const payoutStatusLabel: Record<string, string> = {
  completed: "Delivered",
  processing: "Processing",
  failed: "Failed — refunded to balance",
};

function PayoutStatusPill({ p }: { p: Payout }) {
  const st = p.status || "completed";
  if (st === "completed" && p.method !== "pawapay") return null;
  return (
    <span
      title={st === "failed" ? p.failure_reason || "" : p.provider_status || ""}
      className={`inline-block px-1.5 py-0.5 rounded-full border text-[10px] font-bold ${payoutStatusBadge[st] || payoutStatusBadge.processing}`}
    >
      {payoutStatusLabel[st] || st}
    </span>
  );
}

function isoDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function presetDates(preset: DatePreset): { from: string; to: string } {
  const now = new Date();
  const today = isoDate(now);
  if (preset === "all") return { from: "", to: "" };
  if (preset === "today") return { from: today, to: today };
  if (preset === "7d") {
    const start = new Date(now);
    start.setDate(start.getDate() - 6);
    return { from: isoDate(start), to: today };
  }
  if (preset === "month") {
    return { from: isoDate(new Date(now.getFullYear(), now.getMonth(), 1)), to: today };
  }
  if (preset === "quarter") {
    const qStartMonth = Math.floor(now.getMonth() / 3) * 3;
    return { from: isoDate(new Date(now.getFullYear(), qStartMonth, 1)), to: today };
  }
  if (preset === "year") {
    return { from: `${now.getFullYear()}-01-01`, to: today };
  }
  return { from: "", to: "" };
}

function computeFifoRwf(ledger: Ledger, creditsToPay: number, fallbackUnit: number): number | null {
  if (!Number.isInteger(creditsToPay) || creditsToPay <= 0 || creditsToPay > ledger.balance_credits) {
    return null;
  }
  // Always use all-time unpaid_rewards (ordered FIFO on server), unaffected by date filter.
  const queue =
    ledger.unpaid_rewards && ledger.unpaid_rewards.length > 0
      ? ledger.unpaid_rewards
      : ledger.referred
          .filter((r) => r.status === "earned" && r.credits > 0)
          .sort((a, b) => (a.earned_at || "").localeCompare(b.earned_at || ""));
  let remaining = creditsToPay;
  let total = 0;
  for (const r of queue) {
    if (remaining <= 0) break;
    if (r.credits > remaining) return null;
    remaining -= r.credits;
    total += r.credits * (r.credit_value_rwf || fallbackUnit);
  }
  return remaining === 0 ? total : null;
}

function downloadCsv(filename: string, headers: string[], rows: (string | number)[][]) {
  const esc = (v: string | number) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const csv = [headers.map(esc).join(","), ...rows.map((r) => r.map(esc).join(","))].join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export default function ReferralsPanel({
  onOpenPaymentSettings,
}: {
  onOpenPaymentSettings?: () => void;
} = {}) {
  const [data, setData] = useState<Summary | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState<{ type: "ok" | "err"; text: string } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [subTab, setSubTab] = useState<SubTab>("referrers");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);

  // Date filter
  const [preset, setPreset] = useState<DatePreset>("all");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");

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
  const [payoutPhone, setPayoutPhone] = useState("");
  const [payoutProvider, setPayoutProvider] = useState("");
  const [payoutVerifying, setPayoutVerifying] = useState(false);
  const [payoutVerified, setPayoutVerified] = useState("");

  // PawaPay connection (token configured? sandbox/live? providers, wallet balance)
  const [pawapay, setPawapay] = useState<PawapayStatus | null>(null);

  const flash = (type: "ok" | "err", text: string) => {
    setNotice({ type, text });
    setTimeout(() => setNotice((n) => (n?.text === text ? null : n)), 5000);
  };

  const applyPreset = (p: DatePreset) => {
    setPreset(p);
    if (p === "custom") return;
    const { from, to } = presetDates(p);
    setDateFrom(from);
    setDateTo(to);
  };

  const lastSummaryKeyRef = useRef("");

  const load = useCallback(async (opts?: { silent?: boolean; reconcile?: boolean }) => {
    const silent = Boolean(opts?.silent);
    const reconcile = Boolean(opts?.reconcile);
    if (!silent) setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (dateFrom) qs.set("from", dateFrom);
      if (dateTo) qs.set("to", dateTo);
      if (reconcile) qs.set("reconcile", "1");
      const url = `/api/db/referrals/summary${qs.toString() ? `?${qs.toString()}` : ""}`;
      const { data: d, error: e } = await getSupabase().get<Summary>(url);
      if (e || !d) {
        if (!silent) setError(e?.message || "Could not load referrals.");
        throw new Error(e?.message || "Could not load referrals.");
      }
      setError("");
      const fp = JSON.stringify(d);
      if (fp !== lastSummaryKeyRef.current) {
        lastSummaryKeyRef.current = fp;
        setData(d);
      }
      if (!settingsLoaded) {
        setValueInput(String(d.settings.credit_value_rwf));
        setPerInput(String(d.settings.credits_per_referral));
        setSettingsLoaded(true);
      }
    } finally {
      if (!silent) setLoading(false);
    }
  }, [dateFrom, dateTo, settingsLoaded]);

  useEffect(() => {
    void load().catch(() => undefined);
  }, [load]);

  const referralsLive = useLiveRefresh(
    () => load({ silent: true }),
    {
      intervalMs: 2000,
      enabled: true,
      pause: Boolean(payoutTarget) || busy,
    },
  );

  const loadPawapay = useCallback(async () => {
    const { data: d } = await getSupabase().get<PawapayStatus>("/api/db/referrals/pawapay/status");
    if (d) setPawapay(d);
  }, []);

  useEffect(() => {
    void loadPawapay();
  }, [loadPawapay]);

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

  const payoutsReady = Boolean(
    pawapay?.configured &&
      !pawapay?.error &&
      (pawapay.payoutsReady !== undefined ? pawapay.payoutsReady : (pawapay.providers?.length ?? 0) > 0),
  );

  const openPayoutModal = (l: Ledger) => {
    setPayoutTarget(l);
    setPayoutCredits(String(l.balance_credits));
    setPayoutMethod(payoutsReady ? "pawapay" : "cash");
    setPayoutRef("");
    setPayoutNote("");
    setPayoutError("");
    setPayoutPhone(l.phone || "");
    setPayoutProvider("");
    setPayoutVerified("");
    void loadPawapay();
  };

  // Validates the number with PawaPay and pre-selects the predicted mobile-money provider.
  const verifyPayoutNumber = async () => {
    if (!payoutPhone.trim()) {
      setPayoutError("Enter the referrer's mobile-money number first.");
      return;
    }
    setPayoutVerifying(true);
    setPayoutError("");
    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      const token = getSupabase().getToken();
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch(`${import.meta.env.VITE_API_URL || ""}/api/db/referrals/pawapay/predict`, {
        method: "POST",
        headers,
        body: JSON.stringify({ phone: payoutPhone.trim() }),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) {
        setPayoutVerified("");
        setPayoutError(out.error || "Could not verify this number.");
        return;
      }
      setPayoutProvider(out.provider);
      setPayoutVerified(out.phone);
    } catch (e: any) {
      setPayoutError(e?.message || "Network error");
    } finally {
      setPayoutVerifying(false);
    }
  };

  const refreshPayout = async (p: Payout) => {
    const res = await send(`/api/db/referrals/payouts/${p.id}/refresh`, {});
    if (!res.ok) {
      flash("err", res.error || "Could not refresh payout status.");
      return;
    }
    const st = res.data?.status;
    flash(
      st === "failed" ? "err" : "ok",
      st === "completed"
        ? "Payout delivered."
        : st === "failed"
          ? "Payout failed; credits were returned to the referrer's balance."
          : "Payout is still being processed by the mobile-money provider.",
    );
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

    // ---- Automatic mobile-money payout through PawaPay ----
    if (payoutMethod === "pawapay") {
      if (!payoutPhone.trim()) {
        setPayoutError("Enter the referrer's mobile-money number.");
        return;
      }
      const live = pawapay?.env === "live";
      const ok = confirm(
        `${live ? "LIVE PAYOUT — real money will be sent.\n\n" : "Sandbox test payout (no real money).\n\n"}Send ${previewRwf !== null ? rwf(previewRwf) : ""} to ${payoutPhone.trim()} (${payoutTarget.name || payoutTarget.code}) via PawaPay?`,
      );
      if (!ok) return;
      const res = await send("/api/db/referrals/payouts/pawapay", {
        referrer_id: payoutTarget.referrer_id,
        credits,
        phone: payoutPhone.trim(),
        provider: payoutProvider || undefined,
        note: payoutNote.trim(),
      });
      if (!res.ok) {
        setPayoutError(res.error || "Could not send the payout.");
        void load();
        return;
      }
      flash(
        res.data?.status === "failed" ? "err" : "ok",
        `${res.data?.message || "Payout submitted."} (${credits} credit(s) — ${rwf(res.data?.amount_rwf ?? 0)} to ${res.data?.phone || payoutPhone.trim()})`,
      );
      setPayoutTarget(null);
      return;
    }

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

  const filteredReferralsMade = useMemo(() => {
    if (!data) return [];
    const q = search.trim().toLowerCase();
    return (data.recent_referrals || []).filter((r) => {
      if (statusFilter !== "all" && r.status !== statusFilter) return false;
      if (!q) return true;
      return (
        r.name.toLowerCase().includes(q) ||
        r.qr_code.toLowerCase().includes(q) ||
        (r.referrer_name || "").toLowerCase().includes(q) ||
        (r.referrer_code || "").toLowerCase().includes(q)
      );
    });
  }, [data, search, statusFilter]);

  const filteredPayouts = useMemo(() => {
    if (!data) return [];
    const q = search.trim().toLowerCase();
    if (!q) return data.recent_payouts || [];
    return (data.recent_payouts || []).filter(
      (p) =>
        (p.referrer_name || "").toLowerCase().includes(q) ||
        (p.referrer_code || "").toLowerCase().includes(q) ||
        (p.reference || "").toLowerCase().includes(q) ||
        (p.paid_by || "").toLowerCase().includes(q) ||
        (p.method || "").toLowerCase().includes(q),
    );
  }, [data, search]);

  const exportReferralsCsv = () => {
    const tag = dateFrom || dateTo ? `${dateFrom || "start"}_to_${dateTo || "now"}` : "all-time";
    downloadCsv(
      `referrals-${tag}.csv`,
      ["Registered Date", "Referred Member", "Member Card", "Referrer", "Referrer Card", "Status", "Credits", "Value (RWF)", "Earned Date"],
      filteredReferralsMade.map((r) => [
        r.registered_at ? new Date(r.registered_at).toISOString().slice(0, 10) : "",
        r.name,
        r.qr_code,
        r.referrer_name || "",
        r.referrer_code || "",
        statusLabel[r.status] || r.status,
        r.credits,
        r.rwf_value ?? (r.status !== "void" ? r.credits * r.credit_value_rwf : 0),
        r.earned_at ? new Date(r.earned_at).toISOString().slice(0, 10) : "",
      ]),
    );
  };

  const exportPayoutsCsv = () => {
    const tag = dateFrom || dateTo ? `${dateFrom || "start"}_to_${dateTo || "now"}` : "all-time";
    downloadCsv(
      `referral-payouts-${tag}.csv`,
      ["Date", "Referrer", "Card ID", "Credits", "Amount (RWF)", "Method", "Reference", "Note", "Paid By"],
      filteredPayouts.map((p) => [
        p.created_at ? new Date(p.created_at).toISOString().slice(0, 19).replace("T", " ") : "",
        p.referrer_name || "",
        p.referrer_code || "",
        p.credits,
        p.amount_rwf,
        methodLabels[p.method] || p.method,
        p.reference || "",
        p.note || "",
        p.paid_by || "",
      ]),
    );
  };

  if (error) return <div className="p-6 text-sm text-red-600">{error}</div>;
  if (!data) {
    return (
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm p-12">
        <CircularLoader
          size="lg"
          label="Loading referral metrics…"
          sublabel="Syncing credits, referrals, and payouts"
        />
      </div>
    );
  }

  const { totals: t, settings: s } = data;
  const canEditSettings = data.permissions?.can_edit_settings ?? true;
  const isFiltered = Boolean(data.filter?.active);
  const rangeLabel = isFiltered
    ? `${data.filter.from || "Beginning"} → ${data.filter.to || "Today"}`
    : "All Time";

  const previewRwf = payoutTarget
    ? computeFifoRwf(payoutTarget, Number(payoutCredits), s.credit_value_rwf)
    : null;

  const statCard = (title: string, value: string, sub: string, cls: string, Icon: any) => (
    <div className={`border rounded-xl p-3 sm:p-4 min-w-0 ${cls}`}>
      <span className="text-[10px] uppercase tracking-wider font-bold text-slate-500 dark:text-slate-400 flex items-center gap-1">
        <Icon className="w-3 h-3 shrink-0" />
        <span className="truncate">{title}</span>
      </span>
      <span className="text-base sm:text-xl xl:text-2xl font-bold block mt-1 text-slate-800 dark:text-slate-100 break-words leading-tight">{value}</span>
      <span className="text-[10px] sm:text-[11px] text-slate-500 dark:text-slate-400 block mt-0.5 break-words">{sub}</span>
    </div>
  );

  return (
    <div className="space-y-6" id="admin-referrers-panel">
      {/* HEADER + DATE FILTER + METRICS */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm p-4 sm:p-6">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
          <div>
            <h3 className="text-sm sm:text-base font-bold text-slate-800 dark:text-slate-100 flex items-center gap-2 uppercase tracking-wider">
              <Users className="w-5 h-5 text-emerald-600 shrink-0" /> Referral Work Metrics &amp; Payouts
            </h3>
            {pawapay && (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <span
                  className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border text-[10px] font-bold ${
                    !pawapay.configured
                      ? "bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700"
                      : !payoutsReady
                        ? "bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-900"
                        : pawapay.env === "live"
                          ? "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800"
                          : "bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-900"
                  }`}
                >
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${
                      !pawapay.configured
                        ? "bg-slate-400"
                        : !payoutsReady
                          ? "bg-amber-500"
                          : pawapay.env === "live"
                            ? "bg-emerald-500"
                            : "bg-amber-500"
                    }`}
                  />
                  {!pawapay.configured
                    ? pawapay.enabled === false && pawapay.hasSavedToken
                      ? "PawaPay payouts paused — manual payouts only"
                      : "PawaPay not connected — manual payouts only"
                    : !payoutsReady
                      ? `PawaPay ${pawapay.env.toUpperCase()} · ${pawapay.depositsReady ? "Deposits active — Payouts not enabled yet" : "Payouts not enabled on account"}`
                      : pawapay.env === "live"
                        ? "PawaPay LIVE"
                        : "PawaPay SANDBOX (test money)"}
                  {pawapay.configured && pawapay.balances.some((b) => b.currency === "RWF") &&
                    ` · Wallet ${pawapay.balances
                      .filter((b) => b.currency === "RWF")
                      .map((b) => Number(b.balance).toLocaleString() + " RWF")
                      .join(", ")}`}
                </span>
                {canEditSettings && onOpenPaymentSettings && (
                  <button
                    type="button"
                    onClick={onOpenPaymentSettings}
                    className="text-[11px] font-bold text-emerald-700 dark:text-emerald-400 hover:underline cursor-pointer"
                  >
                    {pawapay.configured ? "Manage Payment API →" : "Configure Payment API →"}
                  </button>
                )}
              </div>
            )}
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              Rate:{" "}
              <b>
                {s.credits_per_referral} credit{s.credits_per_referral > 1 ? "s" : ""} per referral
              </b>{" "}
              (1 credit = <b>{rwf(s.credit_value_rwf)}</b>) awarded when the referred member pays their{" "}
              <b>first subscription</b>. Both administrators and managers can monitor metrics, confirm payments, and record payouts.
            </p>
          </div>
          <div className="self-start shrink-0 flex items-center gap-2 flex-wrap">
            <LiveBadge live={referralsLive} />
            <button
              type="button"
              disabled={busy || loading}
              onClick={() => void load({ reconcile: true }).catch(() => undefined)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 active:scale-95 transition-all cursor-pointer"
            >
              {loading ? (
                <CircularLoader inline size="xs" tone="emerald" label="Refreshing…" />
              ) : (
                <>
                  <RefreshCw className="w-3.5 h-3.5" /> Refresh
                </>
              )}
            </button>
          </div>
        </div>

        {/* DATE FILTER BAR */}
        <div className="mt-5 p-3.5 rounded-xl bg-slate-50 dark:bg-slate-950/60 border border-slate-200/80 dark:border-slate-800 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
            <span className="inline-flex items-center gap-1 text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mr-1">
              <Calendar className="w-3.5 h-3.5 text-emerald-600" /> Date:
            </span>
            {(
              [
                ["all", "All Time"],
                ["today", "Today"],
                ["7d", "Last 7 Days"],
                ["month", "This Month"],
                ["quarter", "Quarter"],
                ["year", "This Year"],
                ["custom", "Custom"],
              ] as [DatePreset, string][]
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => applyPreset(key)}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition-colors ${
                  preset === key
                    ? "bg-emerald-600 text-white shadow-xs"
                    : "bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-1 min-[480px]:grid-cols-2 sm:flex sm:flex-wrap items-center gap-2 text-xs">
            <label className="flex items-center gap-2 font-semibold text-slate-600 dark:text-slate-300 min-w-0 w-full sm:w-auto">
              <span className="text-[11px] text-slate-400">From</span>
              <input
                type="date"
                value={dateFrom}
                onChange={(e) => {
                  setPreset("custom");
                  setDateFrom(e.target.value);
                }}
                className="min-w-0 flex-1 sm:flex-none w-full sm:w-auto px-2 py-1.5 sm:py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
              />
            </label>
            <label className="flex items-center gap-2 font-semibold text-slate-600 dark:text-slate-300 min-w-0 w-full sm:w-auto">
              <span className="text-[11px] text-slate-400">To</span>
              <input
                type="date"
                value={dateTo}
                onChange={(e) => {
                  setPreset("custom");
                  setDateTo(e.target.value);
                }}
                className="min-w-0 flex-1 sm:flex-none w-full sm:w-auto px-2 py-1.5 sm:py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
              />
            </label>
            {isFiltered && (
              <button
                type="button"
                onClick={() => applyPreset("all")}
                className="min-[480px]:col-span-2 sm:col-span-1 justify-center inline-flex items-center gap-1 px-2 py-1.5 sm:py-1 rounded-lg bg-slate-200/70 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-[11px] font-bold hover:bg-slate-200"
              >
                <X className="w-3 h-3" /> Clear
              </button>
            )}
          </div>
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

        {/* 6 WORK METRIC KPI CARDS */}
        <div className="grid grid-cols-2 md:grid-cols-3 2xl:grid-cols-6 gap-2.5 sm:gap-3 mt-5">
          {statCard(
            "People Referred",
            String(t.referred),
            `${t.referrers} active referrer${t.referrers === 1 ? "" : "s"} (${rangeLabel})`,
            "bg-emerald-50/50 border-emerald-100 dark:bg-emerald-950/40 dark:border-emerald-900",
            Users,
          )}
          {statCard(
            "Paid Referrals",
            String(t.qualified),
            `${t.conversion_rate}% paid conversion`,
            "bg-teal-50/50 border-teal-100 dark:bg-teal-950/40 dark:border-teal-900",
            TrendingUp,
          )}
          {statCard(
            "Waiting Payment",
            String(t.waiting),
            "unpaid — no credit yet",
            "bg-slate-50 border-slate-200 dark:bg-slate-900 dark:border-slate-800",
            Clock,
          )}
          {statCard(
            "Credits Earned",
            rwf(t.earned_rwf),
            `${t.earned_credits} credit${t.earned_credits === 1 ? "" : "s"} earned`,
            "bg-indigo-50/50 border-indigo-100 dark:bg-indigo-950/40 dark:border-indigo-900",
            BadgeCheck,
          )}
          {statCard(
            "Payouts Made",
            rwf(t.paid_rwf),
            `${t.payouts_count} payout${t.payouts_count === 1 ? "" : "s"} (${t.paid_credits} cr)`,
            "bg-blue-50/50 border-blue-100 dark:bg-blue-950/40 dark:border-blue-900",
            CheckCircle2,
          )}
          {statCard(
            "Unpaid Balance",
            rwf(t.balance_rwf),
            `${t.balance_credits} cr currently owed`,
            "bg-amber-50/60 border-amber-100 dark:bg-amber-950/40 dark:border-amber-900",
            Wallet,
          )}
        </div>

        {/* RATE SETTINGS (ADMIN ONLY) + SEARCH */}
        <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-end justify-between gap-4 mt-5 pt-4 border-t border-slate-100 dark:border-slate-800">
          {canEditSettings ? (
            <div className="grid grid-cols-2 sm:flex sm:flex-wrap items-end gap-3 text-xs w-full sm:w-auto">
              <label className="font-bold text-slate-600 dark:text-slate-300">
                1 credit (RWF)
                <input
                  type="number"
                  min={1}
                  value={valueInput}
                  onChange={(e) => setValueInput(e.target.value)}
                  className="block mt-1 w-full sm:w-28 px-2.5 py-1.5 border border-slate-300 dark:border-slate-700 dark:bg-slate-900 rounded-lg"
                />
              </label>
              <label className="font-bold text-slate-600 dark:text-slate-300">
                Credits / referral
                <input
                  type="number"
                  min={1}
                  value={perInput}
                  onChange={(e) => setPerInput(e.target.value)}
                  className="block mt-1 w-full sm:w-28 px-2.5 py-1.5 border border-slate-300 dark:border-slate-700 dark:bg-slate-900 rounded-lg"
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
              <span className="text-slate-400 col-span-2 sm:col-span-1">Applies to future rewards only.</span>
            </div>
          ) : (
            <div className="text-xs text-slate-500 dark:text-slate-400">
              Manager view: you can monitor referral metrics, filter by date, confirm 1st payments, and record payouts.
            </div>
          )}

          <div className="relative w-full sm:w-64">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search referrer, member, ref…"
              className="w-full pl-8 pr-3 py-1.5 text-xs border border-slate-200 dark:border-slate-700 dark:bg-slate-900 rounded-lg"
            />
          </div>
        </div>
      </div>

      {/* REFERRAL ACTIVITY TIMELINE CHART */}
      {data.timeline && data.timeline.length > 0 && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm p-4 sm:p-6">
          <div className="flex flex-wrap items-center justify-between gap-1 mb-3">
            <h4 className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200 flex items-center gap-2">
              <BarChart3 className="w-4 h-4 text-emerald-600" />
              Referral Activity Trend ({rangeLabel})
            </h4>
            <span className="text-[11px] text-slate-400">{data.timeline.length} active day(s)</span>
          </div>
          <div className="h-52 w-full text-xs">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={data.timeline} margin={{ left: -22, right: 4, top: 4 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                <XAxis dataKey="date" stroke="#64748b" fontSize={10} tickLine={false} interval="preserveStartEnd" minTickGap={24} />
                <YAxis allowDecimals={false} stroke="#64748b" fontSize={10} tickLine={false} />
                <Tooltip
                  contentStyle={{
                    backgroundColor: "#ffffff",
                    borderColor: "#e2e8f0",
                    borderRadius: "12px",
                    color: "#1e293b",
                    fontSize: "12px",
                  }}
                />
                <Legend wrapperStyle={{ fontSize: "11px" }} />
                <Bar dataKey="referred" name="People Referred" fill="#059669" radius={[4, 4, 0, 0]} maxBarSize={48} />
                <Bar dataKey="qualified" name="Qualified (1st Paid)" fill="#3b82f6" radius={[4, 4, 0, 0]} maxBarSize={48} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}

      {/* SUB-TAB NAVIGATION */}
      <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center justify-between gap-3">
        <div className="flex w-full sm:w-auto rounded-xl bg-slate-100 dark:bg-slate-900 p-1 border border-slate-200 dark:border-slate-800 text-[11px] sm:text-xs font-bold overflow-x-auto">
          <button
            type="button"
            onClick={() => setSubTab("referrers")}
            className={`flex-1 sm:flex-none whitespace-nowrap px-2.5 sm:px-3.5 py-2 sm:py-1.5 rounded-lg transition-colors ${
              subTab === "referrers"
                ? "bg-white dark:bg-slate-800 text-emerald-700 dark:text-emerald-300 shadow-xs"
                : "text-slate-600 dark:text-slate-400"
            }`}
          >
            <span className="sm:hidden">Referrers</span><span className="hidden sm:inline">Referrers &amp; Payouts</span> ({filteredReferrers.length})
          </button>
          <button
            type="button"
            onClick={() => setSubTab("activity")}
            className={`flex-1 sm:flex-none whitespace-nowrap px-2.5 sm:px-3.5 py-2 sm:py-1.5 rounded-lg transition-colors ${
              subTab === "activity"
                ? "bg-white dark:bg-slate-800 text-emerald-700 dark:text-emerald-300 shadow-xs"
                : "text-slate-600 dark:text-slate-400"
            }`}
          >
            <span className="sm:hidden">Referrals</span><span className="hidden sm:inline">Referrals Made</span> ({filteredReferralsMade.length})
          </button>
          <button
            type="button"
            onClick={() => setSubTab("payouts")}
            className={`flex-1 sm:flex-none whitespace-nowrap px-2.5 sm:px-3.5 py-2 sm:py-1.5 rounded-lg transition-colors ${
              subTab === "payouts"
                ? "bg-white dark:bg-slate-800 text-emerald-700 dark:text-emerald-300 shadow-xs"
                : "text-slate-600 dark:text-slate-400"
            }`}
          >
            <span className="sm:hidden">Payouts</span><span className="hidden sm:inline">Payouts Log</span> ({filteredPayouts.length})
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {subTab === "activity" && (
            <>
              <select
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
                className="px-2.5 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
              >
                <option value="all">All Statuses</option>
                <option value="waiting">Waiting 1st payment</option>
                <option value="earned">Earned (Unpaid)</option>
                <option value="paid">Paid out</option>
                <option value="void">Voided</option>
              </select>
              <button
                type="button"
                onClick={exportReferralsCsv}
                disabled={filteredReferralsMade.length === 0}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-900 text-white text-xs font-bold disabled:opacity-40"
              >
                <Download className="w-3.5 h-3.5" /> Export CSV
              </button>
            </>
          )}
          {subTab === "payouts" && (
            <button
              type="button"
              onClick={exportPayoutsCsv}
              disabled={filteredPayouts.length === 0}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-900 text-white text-xs font-bold disabled:opacity-40"
            >
              <Download className="w-3.5 h-3.5" /> Export CSV
            </button>
          )}
        </div>
      </div>

      {/* VIEW 1: REFERRERS & PAYOUTS */}
      {subTab === "referrers" &&
        (filteredReferrers.length === 0 ? (
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-10 text-center text-slate-400 text-sm">
            {isFiltered
              ? `No referral activity between ${data.filter.from || "start"} and ${data.filter.to || "today"}.`
              : data.referrers.length === 0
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
                    className="p-3 sm:p-4 flex flex-col md:flex-row md:items-center gap-3 justify-between cursor-pointer hover:bg-slate-50/70 dark:hover:bg-slate-800/40 transition-colors"
                    onClick={() => setOpen(isOpen ? null : l.code)}
                  >
                    <div className="min-w-0 w-full md:w-auto">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span className="font-mono font-bold text-emerald-700 dark:text-emerald-300 text-sm">
                          {l.code}
                        </span>
                        <span className="text-sm font-semibold text-slate-800 dark:text-slate-100">
                          {l.name || "Unregistered referrer card"}
                        </span>
                        {l.phone && <span className="text-xs text-slate-400">{l.phone}</span>}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                        {isFiltered ? (
                          <>
                            In range: <b>{l.period_referred}</b> referred • <b>{l.period_qualified}</b> paid (
                            {rwf(l.period_earned_rwf)}) • <b>{rwf(l.period_paid_rwf)}</b> paid out
                          </>
                        ) : (
                          <>
                            {l.referred.length} referred • {l.waiting} waiting • {l.earned_credits} earned •{" "}
                            {l.paid_credits} paid ({rwf(l.paid_rwf)})
                          </>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center justify-between md:justify-end gap-3 w-full md:w-auto md:shrink-0">
                      <div className="text-left md:text-right min-w-0">
                        <div className="text-base sm:text-lg font-bold text-amber-700 dark:text-amber-300">
                          {rwf(l.balance_rwf)}
                        </div>
                        <div className="text-[11px] text-slate-500">
                          {l.balance_credits} credit{l.balance_credits === 1 ? "" : "s"} available to pay
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={busy || l.balance_credits <= 0 || !l.referrer_id}
                        onClick={(e) => {
                          e.stopPropagation();
                          openPayoutModal(l);
                        }}
                        className="ml-auto md:ml-0 shrink-0 px-3 py-2 rounded-lg text-xs font-bold bg-emerald-600 hover:bg-emerald-700 text-white disabled:opacity-40"
                      >
                        {payoutsReady ? "Pay Out" : "Record Payout"}
                      </button>
                      <span className="text-slate-400">
                        {isOpen ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                      </span>
                    </div>
                  </div>

                  {isOpen && (
                    <div className="border-t border-slate-100 dark:border-slate-800 p-3 sm:p-4 space-y-5 text-xs bg-slate-50/40 dark:bg-slate-950/30">
                      <div>
                        <div className="font-bold uppercase tracking-wider text-slate-500 mb-2">
                          Referred Members {isFiltered ? `(${rangeLabel})` : ""} — {l.referred.length}
                        </div>
                        {l.referred.length === 0 ? (
                          <div className="text-slate-400">No referred members in this date range.</div>
                        ) : (
                          <div className="divide-y divide-slate-100 dark:divide-slate-800/80">
                            {l.referred.map((r) => (
                              <div
                                key={r.reward_id || r.id}
                                className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center justify-between gap-1.5 sm:gap-2 py-2.5"
                              >
                                <div className="min-w-0 break-words">
                                  <span className="font-semibold text-slate-800 dark:text-slate-100">{r.name}</span>{" "}
                                  <span className="font-mono text-slate-400">{r.qr_code}</span>
                                  {r.deleted && (
                                    <span className="ml-1.5 text-[10px] text-slate-400 italic">(member removed)</span>
                                  )}
                                  {r.registered_at && (
                                    <span className="ml-2 text-[10px] text-slate-400">
                                      joined {new Date(r.registered_at).toLocaleDateString()}
                                    </span>
                                  )}
                                  {r.earned_at && (
                                    <span className="ml-2 text-[10px] text-emerald-600 dark:text-emerald-400">
                                      paid {new Date(r.earned_at).toLocaleDateString()}
                                    </span>
                                  )}
                                </div>
                                <div className="flex items-center gap-2">
                                  <span className={`px-2 py-0.5 rounded-full border text-[10px] font-bold ${badge[r.status]}`}>
                                    {r.status === "waiting" && r.subscription_status === "pending_verification"
                                      ? "Payment submitted — verify"
                                      : statusLabel[r.status]}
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
                        )}
                      </div>

                      <div>
                        <div className="font-bold uppercase tracking-wider text-slate-500 mb-2">
                          Payout History {isFiltered ? `(${rangeLabel})` : ""} — {l.payouts.length}
                        </div>
                        {l.payouts.length === 0 ? (
                          <div className="text-slate-400">No payouts recorded in this date range.</div>
                        ) : (
                          <div className="divide-y divide-slate-100 dark:divide-slate-800/80">
                            {l.payouts.map((p) => (
                              <div key={p.id} className="flex flex-col sm:flex-row sm:flex-wrap justify-between gap-1.5 sm:gap-2 py-2.5">
                                <div className="min-w-0 break-words">
                                  <span className="font-medium text-slate-700 dark:text-slate-200">
                                    {new Date(p.created_at).toLocaleString()}
                                  </span>
                                  {" • "}
                                  <span className="font-semibold">{methodLabels[p.method] || p.method}</span>
                                  {p.reference ? ` • Ref: ${p.reference}` : ""}
                                  {p.note ? ` • ${p.note}` : ""}
                                  <span className="text-slate-400"> (by {p.paid_by})</span>
                                  {p.phone ? <span className="text-slate-500"> • {p.phone}{p.provider ? ` (${p.provider.replace(/_RWA$/, "").replace(/_/g, " ")})` : ""}</span> : null}
                                </div>
                                <div className="flex flex-wrap items-center gap-2">
                                  <PayoutStatusPill p={p} />
                                  {p.status === "processing" && (
                                    <button
                                      type="button"
                                      disabled={busy}
                                      onClick={() => void refreshPayout(p)}
                                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-slate-200 dark:border-slate-700 text-[10px] font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
                                    >
                                      <RefreshCw className="w-3 h-3" /> Check status
                                    </button>
                                  )}
                                  <b className={p.status === "failed" ? "text-slate-400 line-through" : "text-emerald-700 dark:text-emerald-300"}>
                                    {p.credits} credit{p.credits === 1 ? "" : "s"} = {rwf(p.amount_rwf)}
                                  </b>
                                </div>
                                {p.status === "failed" && p.failure_reason && (
                                  <div className="w-full text-[10px] text-red-600 dark:text-red-400">Reason: {p.failure_reason}</div>
                                )}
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
        ))}

      {/* VIEW 2: ALL REFERRALS MADE (DATE-FILTERED TABLE) */}
      {subTab === "activity" && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm overflow-hidden">
          {filteredReferralsMade.length === 0 ? (
            <div className="p-10 text-center text-slate-400 text-sm">
              No referrals found for {rangeLabel}.
            </div>
          ) : (
            <>
            <div className="md:hidden divide-y divide-slate-100 dark:divide-slate-800">
              {filteredReferralsMade.map((r) => (
                <div key={r.reward_id || r.id} className="p-3.5 space-y-2 text-xs">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-bold text-slate-800 dark:text-slate-100 break-words">{r.name}</div>
                      <div className="font-mono text-[10px] text-slate-400">
                        {r.qr_code}
                        {r.deleted ? " • removed" : ""}
                      </div>
                    </div>
                    <span className={`shrink-0 px-2 py-0.5 rounded-full border text-[10px] font-bold ${badge[r.status]}`}>
                      {statusLabel[r.status]}
                    </span>
                  </div>
                  <div className="flex flex-wrap justify-between gap-x-3 gap-y-1 text-[11px] text-slate-500">
                    <span>
                      By <b className="text-slate-700 dark:text-slate-200">{r.referrer_name}</b>{" "}
                      <span className="font-mono text-emerald-700 dark:text-emerald-400">{r.referrer_code}</span>
                    </span>
                    <span>{r.registered_at ? new Date(r.registered_at).toLocaleDateString() : "—"}</span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-emerald-700 dark:text-emerald-300">
                      {r.status === "earned" || r.status === "paid" ? `+${r.credits} cr (${rwf(r.credits * r.credit_value_rwf)})` : "—"}
                    </span>
                    <div className="flex items-center gap-2">
                      {r.status === "waiting" && !r.deleted && r.referrer_id && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleConfirmFirstPayment(r)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white text-[10px] font-bold disabled:opacity-50"
                        >
                          <BadgeCheck className="w-3 h-3" /> Confirm 1st payment
                        </button>
                      )}
                      {r.status === "earned" && r.reward_id && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleVoidReward(r)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-red-600 border border-red-200 dark:border-red-900 text-[10px] font-bold"
                        >
                          <Ban className="w-3 h-3" /> Void
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-50 dark:bg-slate-800/70 text-[10px] uppercase tracking-wider text-slate-500 font-bold border-b border-slate-200 dark:border-slate-800">
                  <tr>
                    <th className="p-3">Date</th>
                    <th className="p-3">Referred Member</th>
                    <th className="p-3">Referred By</th>
                    <th className="p-3">Status</th>
                    <th className="p-3 text-right">Reward</th>
                    <th className="p-3 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {filteredReferralsMade.map((r) => (
                    <tr key={r.reward_id || r.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                      <td className="p-3 whitespace-nowrap text-slate-500">
                        {r.registered_at ? new Date(r.registered_at).toLocaleDateString() : "—"}
                        {r.earned_at && (
                          <span className="block text-[10px] text-emerald-600 dark:text-emerald-400">
                            Paid {new Date(r.earned_at).toLocaleDateString()}
                          </span>
                        )}
                      </td>
                      <td className="p-3">
                        <div className="font-bold text-slate-800 dark:text-slate-100">{r.name}</div>
                        <div className="font-mono text-[10px] text-slate-400">
                          {r.qr_code}
                          {r.deleted ? " • removed" : ""}
                        </div>
                      </td>
                      <td className="p-3">
                        <div className="font-semibold text-slate-700 dark:text-slate-200">{r.referrer_name}</div>
                        <div className="font-mono text-[10px] text-emerald-700 dark:text-emerald-400">
                          {r.referrer_code}
                        </div>
                      </td>
                      <td className="p-3">
                        <span className={`px-2 py-0.5 rounded-full border text-[10px] font-bold ${badge[r.status]}`}>
                          {statusLabel[r.status]}
                        </span>
                      </td>
                      <td className="p-3 text-right font-bold whitespace-nowrap">
                        {r.status === "earned" || r.status === "paid" ? (
                          <span className="text-emerald-700 dark:text-emerald-300">
                            +{r.credits} cr ({rwf(r.credits * r.credit_value_rwf)})
                          </span>
                        ) : (
                          <span className="text-slate-400">—</span>
                        )}
                      </td>
                      <td className="p-3 text-right whitespace-nowrap">
                        {r.status === "waiting" && !r.deleted && r.referrer_id && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleConfirmFirstPayment(r)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white text-[10px] font-bold disabled:opacity-50"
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
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-red-600 hover:bg-red-50 dark:hover:bg-red-950/40 text-[10px] font-bold"
                          >
                            <Ban className="w-3 h-3" /> Void
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            </>
          )}
        </div>
      )}

      {/* VIEW 3: PAYOUTS LOG (DATE-FILTERED TABLE) */}
      {subTab === "payouts" && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm overflow-hidden">
          {filteredPayouts.length === 0 ? (
            <div className="p-10 text-center text-slate-400 text-sm">
              No payouts recorded for {rangeLabel}.
            </div>
          ) : (
            <>
            <div className="md:hidden divide-y divide-slate-100 dark:divide-slate-800">
              {filteredPayouts.map((p) => (
                <div key={p.id} className="p-3.5 space-y-1.5 text-xs">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-bold text-slate-800 dark:text-slate-100 break-words">{p.referrer_name}</div>
                      <div className="font-mono text-[10px] text-emerald-700 dark:text-emerald-400">{p.referrer_code}</div>
                    </div>
                    <b className={`shrink-0 text-sm ${p.status === "failed" ? "text-slate-400 line-through" : "text-emerald-700 dark:text-emerald-300"}`}>
                      {rwf(p.amount_rwf)}
                    </b>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-slate-500">
                    <span>{new Date(p.created_at).toLocaleString()}</span>
                    <span>•</span>
                    <span className="font-semibold text-slate-700 dark:text-slate-200">{methodLabels[p.method] || p.method}</span>
                    <span>• {p.credits} cr</span>
                    <PayoutStatusPill p={p} />
                  </div>
                  {(p.phone || p.reference || p.note) && (
                    <div className="text-[10px] text-slate-400 break-words">
                      {p.phone ? `${p.phone} ` : ""}
                      {p.reference ? `• Ref: ${p.reference} ` : ""}
                      {p.note ? `• ${p.note}` : ""}
                    </div>
                  )}
                  {p.status === "failed" && p.failure_reason && (
                    <div className="text-[10px] text-red-600 dark:text-red-400">Reason: {p.failure_reason}</div>
                  )}
                  {p.status === "processing" && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void refreshPayout(p)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-slate-200 dark:border-slate-700 text-[10px] font-bold text-slate-600 dark:text-slate-300 disabled:opacity-50"
                    >
                      <RefreshCw className="w-3 h-3" /> Check status
                    </button>
                  )}
                  <div className="text-[10px] text-slate-400">by {p.paid_by}</div>
                </div>
              ))}
            </div>
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-50 dark:bg-slate-800/70 text-[10px] uppercase tracking-wider text-slate-500 font-bold border-b border-slate-200 dark:border-slate-800">
                  <tr>
                    <th className="p-3">Date &amp; Time</th>
                    <th className="p-3">Referrer</th>
                    <th className="p-3">Method &amp; Reference</th>
                    <th className="p-3">Status</th>
                    <th className="p-3">Recorded By</th>
                    <th className="p-3 text-right">Credits</th>
                    <th className="p-3 text-right">Amount Paid</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {filteredPayouts.map((p) => (
                    <tr key={p.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                      <td className="p-3 whitespace-nowrap text-slate-600 dark:text-slate-300">
                        {new Date(p.created_at).toLocaleString()}
                      </td>
                      <td className="p-3">
                        <div className="font-bold text-slate-800 dark:text-slate-100">{p.referrer_name}</div>
                        <div className="font-mono text-[10px] text-emerald-700 dark:text-emerald-400">
                          {p.referrer_code}
                          {p.referrer_phone ? ` • ${p.referrer_phone}` : ""}
                        </div>
                      </td>
                      <td className="p-3">
                        <span className="font-semibold text-slate-700 dark:text-slate-200">
                          {methodLabels[p.method] || p.method}
                        </span>
                        {p.reference && <span className="block text-[10px] text-slate-500">Ref: {p.reference}</span>}
                        {p.phone && (
                          <span className="block text-[10px] text-slate-500">
                            {p.phone}
                            {p.provider ? ` (${p.provider.replace(/_RWA$/, "").replace(/_/g, " ")})` : ""}
                          </span>
                        )}
                        {p.note && <span className="block text-[10px] text-slate-400">{p.note}</span>}
                      </td>
                      <td className="p-3">
                        <PayoutStatusPill p={p} />
                        {p.status === "failed" && p.failure_reason && (
                          <span className="block text-[10px] text-red-600 dark:text-red-400 max-w-[180px]">{p.failure_reason}</span>
                        )}
                        {p.status === "processing" && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void refreshPayout(p)}
                            className="mt-1 inline-flex items-center gap-1 text-[10px] font-bold text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
                          >
                            <RefreshCw className="w-3 h-3" /> Check status
                          </button>
                        )}
                      </td>
                      <td className="p-3 text-slate-500">{p.paid_by}</td>
                      <td className="p-3 text-right font-bold">{p.credits} cr</td>
                      <td className={`p-3 text-right font-bold whitespace-nowrap ${p.status === "failed" ? "text-slate-400 line-through" : "text-emerald-700 dark:text-emerald-300"}`}>
                        {rwf(p.amount_rwf)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            </>
          )}
        </div>
      )}

      {/* PAYOUT MODAL (PawaPay automatic OR manual record) */}
      {payoutTarget && (
        <div
          className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-end sm:items-center justify-center sm:p-4 z-50"
          onClick={() => !busy && setPayoutTarget(null)}
        >
          <form
            onSubmit={submitPayout}
            onClick={(e) => e.stopPropagation()}
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-t-2xl sm:rounded-2xl shadow-2xl max-w-md w-full max-h-[92vh] overflow-y-auto p-4 sm:p-6 space-y-4"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h4 className="text-base font-bold text-slate-800 dark:text-slate-100">
                  {payoutMethod === "pawapay" ? "Send Referral Payout" : "Record Referral Payout"}
                </h4>
                <p className="text-xs text-slate-500 mt-0.5 break-words">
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
                className="p-1 text-slate-400 hover:text-slate-600 shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 p-3 flex flex-wrap items-center justify-between gap-1 text-xs">
              <span className="text-slate-600 dark:text-slate-300 font-medium">Available balance</span>
              <span className="font-bold text-amber-800 dark:text-amber-300">
                {payoutTarget.balance_credits} credit(s) = {rwf(payoutTarget.balance_rwf)}
              </span>
            </div>

            <div className="grid grid-cols-1 min-[420px]:grid-cols-2 gap-3 text-xs">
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
                  <option value="pawapay" disabled={!payoutsReady}>
                    {payoutsReady
                      ? "PawaPay Mobile Money (send now)"
                      : pawapay?.configured
                        ? "PawaPay (payouts not enabled on account)"
                        : "PawaPay (not connected)"}
                  </option>
                  <optgroup label="Record a manual payment">
                    <option value="cash">Cash</option>
                    <option value="momo">MTN MoMo (manual)</option>
                    <option value="airtel">Airtel Money (manual)</option>
                    <option value="bank">Bank Transfer</option>
                  </optgroup>
                </select>
              </label>
            </div>

            {!payoutsReady && (
              <div className="flex items-center justify-between gap-2 text-[11px] text-slate-600 dark:text-slate-300 bg-amber-50/70 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900 rounded-lg px-3 py-2">
                <span>
                  {pawapay?.configured
                    ? pawapay.error
                      ? pawapay.error
                      : `Rwanda Payouts aren't activated on your PawaPay ${pawapay.env.toUpperCase()} account yet (record a manual payout for now).`
                    : pawapay?.enabled === false && pawapay?.hasSavedToken
                      ? "PawaPay payouts are paused."
                      : "Add your PawaPay API token to pay directly to MoMo/Airtel."}
                </span>
                {canEditSettings && onOpenPaymentSettings && (
                  <button
                    type="button"
                    onClick={() => {
                      setPayoutTarget(null);
                      onOpenPaymentSettings();
                    }}
                    className="shrink-0 font-bold text-emerald-700 dark:text-emerald-400 hover:underline cursor-pointer"
                  >
                    Open Settings →
                  </button>
                )}
              </div>
            )}

            <div className="rounded-xl bg-slate-50 dark:bg-slate-800/70 p-3 flex flex-wrap items-center justify-between gap-1 text-xs">
              <span className="text-slate-500 dark:text-slate-400">
                {payoutMethod === "pawapay" ? "Amount sent to wallet" : "Cash amount to pay"}
              </span>
              <span className="text-base font-black text-emerald-700 dark:text-emerald-300">
                {previewRwf !== null ? rwf(previewRwf) : "—"}
              </span>
            </div>

            {payoutMethod === "pawapay" ? (
              <div className="space-y-3 text-xs">
                <div
                  className={`p-2.5 rounded-lg border text-[11px] font-semibold ${
                    pawapay?.env === "live"
                      ? "bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-900 text-red-700 dark:text-red-300"
                      : "bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-900 text-amber-800 dark:text-amber-300"
                  }`}
                >
                  {pawapay?.env === "live"
                    ? "LIVE mode — this sends real money from your PawaPay wallet to the referrer's mobile-money account."
                    : "Sandbox mode — test payout only, no real money moves."}
                </div>

                <label className="block font-bold text-slate-600 dark:text-slate-300">
                  Mobile-money number *
                  <div className="mt-1 flex gap-2">
                    <input
                      type="tel"
                      inputMode="tel"
                      required
                      value={payoutPhone}
                      onChange={(e) => {
                        setPayoutPhone(e.target.value);
                        setPayoutVerified("");
                        setPayoutProvider("");
                      }}
                      onBlur={() => {
                        if (payoutPhone.trim() && !payoutVerified) void verifyPayoutNumber();
                      }}
                      placeholder="e.g. 0788 123 456"
                      className="min-w-0 flex-1 px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-950 rounded-lg text-sm font-normal"
                    />
                    <button
                      type="button"
                      disabled={payoutVerifying || busy}
                      onClick={() => void verifyPayoutNumber()}
                      className="shrink-0 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
                    >
                      {payoutVerifying ? "Checking…" : "Verify"}
                    </button>
                  </div>
                </label>

                {payoutVerified && (
                  <div className="p-2 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-emerald-800 dark:text-emerald-300 font-semibold">
                    ✓ Valid number +{payoutVerified}
                  </div>
                )}

                <label className="block font-bold text-slate-600 dark:text-slate-300">
                  Mobile-money provider
                  <select
                    value={payoutProvider}
                    onChange={(e) => setPayoutProvider(e.target.value)}
                    className="block mt-1 w-full px-3 py-2 border border-slate-300 dark:border-slate-700 dark:bg-slate-950 rounded-lg text-sm font-normal"
                  >
                    <option value="">Auto-detect from the number</option>
                    {(pawapay?.providers || []).map((pr) => (
                      <option key={pr.provider} value={pr.provider} disabled={pr.status === "CLOSED"}>
                        {pr.displayName}
                        {pr.status === "DELAYED" ? " (delayed)" : pr.status === "CLOSED" ? " (unavailable)" : ""}
                      </option>
                    ))}
                  </select>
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
                <p className="text-[10px] text-slate-400">
                  The credits are reserved immediately. If the payout fails, they are returned to the referrer&apos;s balance automatically.
                </p>
              </div>
            ) : (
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
            )}

            {payoutError && (
              <div className="p-2.5 rounded-lg bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300 font-semibold">
                {payoutError}
              </div>
            )}

            <div className="flex flex-col-reverse min-[420px]:flex-row items-stretch min-[420px]:items-center justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => setPayoutTarget(null)}
                className="px-4 py-2.5 rounded-lg text-xs font-bold border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={busy || previewRwf === null}
                className="px-4 py-2.5 rounded-lg text-xs font-bold bg-emerald-600 hover:bg-emerald-700 text-white disabled:opacity-40"
              >
                {busy
                  ? payoutMethod === "pawapay" ? "Sending…" : "Recording…"
                  : payoutMethod === "pawapay"
                    ? `Send ${previewRwf !== null ? rwf(previewRwf) : ""} via PawaPay`
                    : `Confirm Payout (${previewRwf !== null ? rwf(previewRwf) : ""})`}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

export function ReferralMetricsStrip({ onOpenReferrals }: { onOpenReferrals: () => void }) {
  const [summary, setSummary] = useState<Summary | null>(null);
  const lastFpRef = useRef("");

  const load = useCallback(async () => {
    const { data, error } = await getSupabase().get<Summary>("/api/db/referrals/summary");
    if (error || !data) throw new Error(error?.message || "Failed to sync referral metrics");
    const fp = JSON.stringify(data.totals) + ":" + JSON.stringify(data.settings);
    if (fp !== lastFpRef.current) {
      lastFpRef.current = fp;
      setSummary(data);
    }
  }, []);

  useEffect(() => {
    void load().catch(() => undefined);
  }, [load]);

  useLiveRefresh(load, { intervalMs: 2000, enabled: true });

  if (!summary) return null;
  const { totals: t, settings: s } = summary;

  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm p-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-4">
        <div>
          <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100 uppercase tracking-wider flex items-center gap-2">
            <Users className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
            <span>Referral Program Work Metrics</span>
          </h3>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            1 credit = {rwf(s.credit_value_rwf)} • earned on referred member&apos;s 1st paid subscription
          </p>
        </div>
        <button
          type="button"
          onClick={onOpenReferrals}
          className="self-start sm:self-auto px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer"
        >
          Filter by Date &amp; Make Payouts →
        </button>
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3 text-xs">
        <div className="rounded-xl bg-emerald-50/50 dark:bg-emerald-950/40 border border-emerald-100 dark:border-emerald-900 p-3">
          <span className="text-[10px] uppercase font-bold text-slate-500 block">All People Referred</span>
          <span className="text-lg font-bold text-slate-800 dark:text-slate-100">{t.referred}</span>
          <span className="block text-[10px] text-slate-500">{t.referrers} active referrers</span>
        </div>
        <div className="rounded-xl bg-teal-50/50 dark:bg-teal-950/40 border border-teal-100 dark:border-teal-900 p-3">
          <span className="text-[10px] uppercase font-bold text-slate-500 block">Paid Referrals</span>
          <span className="text-lg font-bold text-slate-800 dark:text-slate-100">{t.qualified}</span>
          <span className="block text-[10px] text-slate-500">{t.conversion_rate}% conversion • {t.waiting} waiting</span>
        </div>
        <div className="rounded-xl bg-indigo-50/50 dark:bg-indigo-950/40 border border-indigo-100 dark:border-indigo-900 p-3">
          <span className="text-[10px] uppercase font-bold text-slate-500 block">Credits Earned</span>
          <span className="text-lg font-bold text-slate-800 dark:text-slate-100">{rwf(t.earned_rwf)}</span>
          <span className="block text-[10px] text-slate-500">{t.earned_credits} total credits</span>
        </div>
        <div className="rounded-xl bg-blue-50/50 dark:bg-blue-950/40 border border-blue-100 dark:border-blue-900 p-3">
          <span className="text-[10px] uppercase font-bold text-slate-500 block">Payouts Made</span>
          <span className="text-lg font-bold text-slate-800 dark:text-slate-100">{rwf(t.paid_rwf)}</span>
          <span className="block text-[10px] text-slate-500">{t.payouts_count} payout(s)</span>
        </div>
        <div className="rounded-xl bg-amber-50/60 dark:bg-amber-950/40 border border-amber-100 dark:border-amber-900 p-3">
          <span className="text-[10px] uppercase font-bold text-slate-500 block">Unpaid Balance</span>
          <span className="text-lg font-bold text-amber-700 dark:text-amber-300">{rwf(t.balance_rwf)}</span>
          <span className="block text-[10px] text-slate-500">{t.balance_credits} credits owed</span>
        </div>
      </div>
    </div>
  );
}
