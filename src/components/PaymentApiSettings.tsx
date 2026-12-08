import { useCallback, useEffect, useState } from "react";
import {
  CreditCard,
  KeyRound,
  Eye,
  EyeOff,
  CheckCircle2,
  AlertTriangle,
  RefreshCw,
  Copy,
  Check,
  Trash2,
  ShieldCheck,
  Plug,
  Save,
  Wallet,
  ArrowDownLeft,
  ArrowUpRight,
} from "lucide-react";
import { getSupabase } from "../lib/supabaseClient";
import { useLiveRefresh } from "../lib/useLiveRefresh";
import LiveBadge from "./LiveBadge";
import CircularLoader from "./CircularLoader";

interface PaymentSettings {
  configured: boolean;
  enabled: boolean;
  depositsConfigured: boolean;
  depositsEnabled: boolean;
  subscriptionFeeRwf: number;
  depositMessage: string;
  env: "sandbox" | "live";
  baseUrl: string;
  source: "database" | "env" | "none";
  hasSavedToken: boolean;
  hasEnvToken: boolean;
  tokenHint: string;
  customerMessage: string;
  updatedBy: string;
  updatedAt: string | null;
  decryptError: boolean;
  encryptionKeyConfigured: boolean;
}

interface ProviderCap {
  provider: string;
  displayName: string;
  status: string;
  minAmount?: number;
  maxAmount?: number;
  ussdCode?: string;
}

interface TestResult {
  ok: boolean;
  env: "sandbox" | "live";
  baseUrl: string;
  companyName?: string;
  signedRequestsOnly?: boolean;
  enabledOps?: string[];
  depositsReady?: boolean;
  payoutsReady?: boolean;
  depositProviders?: ProviderCap[];
  payoutProviders?: ProviderCap[];
  providers: ProviderCap[];
  rwaBalance?: string | null;
  balances: { country: string; currency: string; balance: string }[];
  warnings?: string[];
  error?: string;
}

interface DepositRecord {
  id: string;
  customer_id: string | null;
  qr_code: string;
  customer_name: string;
  amount_rwf: number;
  currency: string;
  payment_method?: "cash" | "pawapay" | string;
  cash_reference?: string;
  initiated_by?: string;
  phone: string;
  provider: string;
  env: string;
  status: "completed" | "processing" | "failed" | string;
  provider_status: string;
  provider_txn_id: string;
  failure_code: string;
  failure_reason: string;
  created_at: string;
  completed_at: string | null;
}

const SANDBOX_URL = "https://api.sandbox.pawapay.io";
const LIVE_URL = "https://api.pawapay.io";

const providerStatusBadge: Record<string, string> = {
  OPERATIONAL:
    "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800",
  DELAYED:
    "bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-900",
  CLOSED:
    "bg-red-50 text-red-700 border-red-200 dark:bg-red-950/50 dark:text-red-300 dark:border-red-900",
};

const depositStatusBadge: Record<string, string> = {
  completed:
    "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800",
  processing:
    "bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-900",
  failed:
    "bg-red-50 text-red-600 border-red-200 dark:bg-red-950/50 dark:text-red-300 dark:border-red-900",
};

const depositStatusLabel: Record<string, string> = {
  completed: "Paid & Activated",
  processing: "Awaiting PIN",
  failed: "Failed",
};

function shortProvider(code: string, method?: string): string {
  if (method === "cash" || code === "CASH") return "Cash";
  if (code === "MTN_MOMO_RWA") return "MTN MoMo";
  if (code === "AIRTEL_RWA") return "Airtel Money";
  return code.replace(/_RWA$/, "").replace(/_/g, " ");
}

function formatDepositPhone(phone: string, method?: string): string {
  const clean = String(phone || "").trim();
  if (!clean) return "";
  if (method === "cash") return clean;
  return clean.startsWith("+") ? clean : `+${clean}`;
}

export default function PaymentApiSettings() {
  const [settings, setSettings] = useState<PaymentSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");

  // Form inputs
  const [env, setEnv] = useState<"sandbox" | "live">("sandbox");
  const [enabled, setEnabled] = useState(true);
  const [depositsEnabled, setDepositsEnabled] = useState(true);
  const [subscriptionFee, setSubscriptionFee] = useState("1000");
  const [depositMessage, setDepositMessage] = useState("Mi Advantage Card");
  const [apiToken, setApiToken] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [customerMessage, setCustomerMessage] = useState("Mi Advantage Referral");

  // Deposits log
  const [deposits, setDeposits] = useState<DepositRecord[]>([]);
  const [loadingDeposits, setLoadingDeposits] = useState(false);
  const [refreshingDepositId, setRefreshingDepositId] = useState<string | null>(null);

  // Action states
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [notice, setNotice] = useState<{ type: "ok" | "err"; text: string } | null>(null);
  const [testResult, setTestResult] = useState<TestResult | null>(null);
  const [copiedCallback, setCopiedCallback] = useState(false);

  const callbackUrl =
    typeof window !== "undefined"
      ? `${window.location.origin}/api/pawapay/callback`
      : "/api/pawapay/callback";

  const authHeaders = () => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const token = getSupabase().getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    return headers;
  };

  const apiBase = import.meta.env.VITE_API_URL || "";

  const loadDeposits = useCallback(async (opts?: { silent?: boolean; reconcile?: boolean }) => {
    const silent = Boolean(opts?.silent);
    const reconcile = Boolean(opts?.reconcile);
    if (!silent) setLoadingDeposits(true);
    try {
      const url = `${apiBase}/api/db/settings/payment/deposits?limit=30${reconcile ? "&reconcile=1" : ""}`;
      const res = await fetch(url, {
        headers: authHeaders(),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && Array.isArray(data.deposits)) {
        setDeposits((prev) => {
          const keyOf = (rows: DepositRecord[]) =>
            rows.map((r) => `${r.id}:${r.status}:${r.provider_status}:${r.qr_code}:${r.provider_txn_id}`).join("|");
          return keyOf(prev) === keyOf(data.deposits) ? prev : data.deposits;
        });
      }
    } catch { /* non-fatal */ } finally {
      if (!silent) setLoadingDeposits(false);
    }
  }, [apiBase]);

  const depositsLive = useLiveRefresh(
    () => loadDeposits({ silent: true }),
    { intervalMs: 2000, enabled: !loading },
  );

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError("");
    try {
      const res = await fetch(`${apiBase}/api/db/settings/payment`, {
        headers: authHeaders(),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setLoadError(data.error || "Could not load Payment API settings.");
        return;
      }
      setSettings(data);
      setEnv(data.env === "live" ? "live" : "sandbox");
      setEnabled(Boolean(data.enabled));
      setDepositsEnabled(data.depositsEnabled !== false);
      setSubscriptionFee(String(data.subscriptionFeeRwf ?? 1000));
      setDepositMessage(data.depositMessage || "Mi Advantage Card");
      setCustomerMessage(data.customerMessage || "Mi Advantage Referral");
    } catch (e: any) {
      setLoadError(e?.message || "Network error loading Payment API settings.");
    } finally {
      setLoading(false);
    }
  }, [apiBase]);

  useEffect(() => {
    void load();
    void loadDeposits();
  }, [load, loadDeposits]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setNotice(null);

    const trimmedMsg = customerMessage.trim();
    if (trimmedMsg && (trimmedMsg.length < 4 || trimmedMsg.length > 22 || !/^[A-Za-z0-9 ]+$/.test(trimmedMsg))) {
      setNotice({
        type: "err",
        text: "Payout statement message must be 4–22 characters using only letters, numbers, and spaces.",
      });
      return;
    }

    const trimmedDepMsg = depositMessage.trim();
    if (trimmedDepMsg && (trimmedDepMsg.length < 4 || trimmedDepMsg.length > 22 || !/^[A-Za-z0-9 ]+$/.test(trimmedDepMsg))) {
      setNotice({
        type: "err",
        text: "Deposit statement message must be 4–22 characters using only letters, numbers, and spaces.",
      });
      return;
    }

    const feeNum = Number(subscriptionFee);
    if (!Number.isInteger(feeNum) || feeNum < 5 || feeNum > 1_500_000) {
      setNotice({
        type: "err",
        text: "Card subscription fee must be a whole number between 5 and 1,500,000 RWF (Airtel Money minimum is 100 RWF).",
      });
      return;
    }

    if (
      env === "live" &&
      (enabled || depositsEnabled) &&
      settings?.env !== "live" &&
      (apiToken.trim() || settings?.hasSavedToken || settings?.hasEnvToken)
    ) {
      const ok = confirm(
        "Switch PawaPay to LIVE mode?\n\nCard deposits and referral payouts will use real RWF mobile-money transactions via PawaPay.",
      );
      if (!ok) return;
    }

    setSaving(true);
    try {
      const res = await fetch(`${apiBase}/api/db/settings/payment`, {
        method: "PUT",
        headers: authHeaders(),
        body: JSON.stringify({
          env,
          enabled,
          deposits_enabled: depositsEnabled,
          subscription_fee_rwf: feeNum,
          deposit_message: trimmedDepMsg || "Mi Advantage Card",
          api_token: apiToken.trim() || undefined,
          customer_message: trimmedMsg || "Mi Advantage Referral",
        }),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) {
        setNotice({ type: "err", text: out.error || "Could not save Payment API settings." });
        return;
      }
      if (out.settings) {
        setSettings(out.settings);
        setEnv(out.settings.env === "live" ? "live" : "sandbox");
        setEnabled(Boolean(out.settings.enabled));
        setDepositsEnabled(out.settings.depositsEnabled !== false);
        setSubscriptionFee(String(out.settings.subscriptionFeeRwf ?? feeNum));
        setDepositMessage(out.settings.depositMessage || "Mi Advantage Card");
        setCustomerMessage(out.settings.customerMessage || "Mi Advantage Referral");
      }
      setApiToken("");
      setShowToken(false);
      setTestResult(null);
      setNotice({
        type: "ok",
        text: out.tokenUpdated
          ? `Payment API token saved (encrypted) for ${env.toUpperCase()} mode. Card fee: ${feeNum.toLocaleString()} RWF.`
          : `Payment API settings saved (${env.toUpperCase()} mode · card fee ${feeNum.toLocaleString()} RWF · deposits ${depositsEnabled ? "on" : "paused"} · payouts ${enabled ? "on" : "paused"}).`,
      });
    } catch (e: any) {
      setNotice({ type: "err", text: e?.message || "Network error saving settings." });
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setNotice(null);
    setTestResult(null);
    if (!apiToken.trim() && !settings?.hasSavedToken && !settings?.hasEnvToken) {
      setNotice({ type: "err", text: "Paste a PawaPay API token first before testing the connection." });
      return;
    }
    setTesting(true);
    try {
      const res = await fetch(`${apiBase}/api/db/settings/payment/test`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({
          env,
          api_token: apiToken.trim() || undefined,
        }),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) {
        setNotice({ type: "err", text: out.error || "Connection test failed." });
        return;
      }
      setTestResult(out);
    } catch (e: any) {
      setNotice({ type: "err", text: e?.message || "Network error testing PawaPay connection." });
    } finally {
      setTesting(false);
    }
  };

  const handleClearToken = async () => {
    const ok = confirm(
      "Remove the saved PawaPay API token from the dashboard?\n\nAutomatic mobile-money deposits and payouts will stop until a new token is added (unless a server environment variable fallback is set).",
    );
    if (!ok) return;
    setNotice(null);
    setTestResult(null);
    setClearing(true);
    try {
      const res = await fetch(`${apiBase}/api/db/settings/payment/token`, {
        method: "DELETE",
        headers: authHeaders(),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) {
        setNotice({ type: "err", text: out.error || "Could not remove saved token." });
        return;
      }
      if (out.settings) setSettings(out.settings);
      setApiToken("");
      setNotice({
        type: "ok",
        text: out.settings?.hasEnvToken
          ? "Dashboard token removed. Server environment fallback token is still present."
          : "Saved PawaPay API token removed.",
      });
    } catch (e: any) {
      setNotice({ type: "err", text: e?.message || "Network error removing token." });
    } finally {
      setClearing(false);
    }
  };

  const handleRefreshDeposit = async (id: string) => {
    setRefreshingDepositId(id);
    try {
      const res = await fetch(`${apiBase}/api/db/settings/payment/deposits/${id}/refresh`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({}),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) {
        setNotice({ type: "err", text: out.error || "Could not refresh deposit status." });
      } else {
        setNotice({
          type: out.status === "failed" ? "err" : "ok",
          text:
            out.status === "completed"
              ? "Deposit confirmed! Member card activated and referral credit settled."
              : out.status === "failed"
                ? `Deposit failed: ${out.failure_reason || "rejected by provider."}`
                : "Deposit is still awaiting customer Mobile Money PIN approval.",
        });
      }
      await loadDeposits();
    } finally {
      setRefreshingDepositId(null);
    }
  };

  const handleCopyCallback = async () => {
    try {
      await navigator.clipboard.writeText(callbackUrl);
      setCopiedCallback(true);
      setTimeout(() => setCopiedCallback(false), 2500);
    } catch {
      setNotice({ type: "err", text: "Copy failed — please copy the callback URL manually." });
    }
  };

  if (loading && !settings) {
    return (
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm p-10">
        <CircularLoader
          size="lg"
          label="Loading Payment API settings…"
          sublabel="Checking saved PawaPay configuration"
        />
      </div>
    );
  }

  if (loadError && !settings) {
    return (
      <div className="bg-white dark:bg-slate-900 border border-red-200 dark:border-red-900 rounded-2xl shadow-sm p-6 space-y-3">
        <div className="text-sm font-bold text-red-700 dark:text-red-300 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" /> {loadError}
        </div>
        <button
          type="button"
          onClick={() => void load()}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 text-white text-xs font-bold cursor-pointer"
        >
          <RefreshCw className="w-3.5 h-3.5" /> Retry
        </button>
      </div>
    );
  }

  const busy = saving || testing || clearing;
  const hasAnyToken = Boolean(apiToken.trim() || settings?.hasSavedToken || settings?.hasEnvToken);
  const anyServiceActive = Boolean(settings && (settings.configured || settings.depositsConfigured));
  const testDepProviders = testResult?.depositProviders || [];
  const testPayProviders = testResult?.payoutProviders || testResult?.providers || [];
  const testWarnings = testResult?.warnings || [];
  const testHasWarnings = Boolean(testResult?.ok && testWarnings.length > 0);
  const nonZeroOtherBalances = (testResult?.balances || []).filter(
    (b) => !(b.country === "RWA" && b.currency === "RWF") && Number(b.balance) > 0,
  );

  return (
    <div className="space-y-6" id="admin-payment-api-panel">
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm p-4 sm:p-6 lg:p-8">
        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3 pb-5 border-b border-slate-100 dark:border-slate-800">
          <div className="min-w-0">
            <h3 className="text-base sm:text-lg font-bold text-slate-800 dark:text-slate-100 flex items-center gap-2">
              <CreditCard className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0" />
              <span>Payment API Settings</span>
            </h3>
            <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 mt-1">
              Manage your <b>PawaPay Merchant API v2</b> token, card registration <b>deposits</b>, and referral <b>payouts</b> directly from the dashboard.
            </p>
          </div>
          <button
            type="button"
            disabled={loading || busy}
            onClick={() => {
              void load();
              void loadDeposits();
            }}
            className="self-start shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} /> Refresh
          </button>
        </div>

        {/* Current Status Summary */}
        {settings && (
          <div
            className={`mt-5 rounded-xl border p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
              settings.decryptError
                ? "bg-red-50 border-red-200 dark:bg-red-950/40 dark:border-red-900"
                : anyServiceActive && settings.env === "live"
                  ? "bg-emerald-50/70 border-emerald-200 dark:bg-emerald-950/40 dark:border-emerald-800"
                  : anyServiceActive
                    ? "bg-amber-50/70 border-amber-200 dark:bg-amber-950/40 dark:border-amber-900"
                    : "bg-slate-50 border-slate-200 dark:bg-slate-950/60 dark:border-slate-800"
            }`}
          >
            <div className="space-y-1 min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className={`w-2 h-2 rounded-full shrink-0 ${
                    settings.decryptError
                      ? "bg-red-500"
                      : anyServiceActive && settings.env === "live"
                        ? "bg-emerald-500"
                        : anyServiceActive
                          ? "bg-amber-500"
                          : "bg-slate-400"
                  }`}
                />
                <span className="text-xs sm:text-sm font-bold text-slate-800 dark:text-slate-100">
                  {settings.decryptError
                    ? "Saved token needs to be re-entered"
                    : anyServiceActive
                      ? settings.env === "live"
                        ? "Connected — PawaPay LIVE (Real Money)"
                        : "Connected — PawaPay SANDBOX (Test Mode)"
                      : settings.hasSavedToken || settings.hasEnvToken
                        ? "Paused — Token saved, automatic payments disabled"
                        : "Not Configured — Manual payments only"}
                </span>
                {settings.source !== "none" && (
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-white/80 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300">
                    {settings.source === "database" ? "Dashboard (encrypted)" : "Server env variable"}
                  </span>
                )}
              </div>
              <p className="text-[11px] text-slate-600 dark:text-slate-400 break-words">
                {settings.decryptError ? (
                  "The encryption key changed since this token was saved. Paste your PawaPay API token below and click Save."
                ) : settings.tokenHint ? (
                  <>
                    Active token: <span className="font-mono font-semibold">{settings.tokenHint}</span>
                    {" · "}Card fee: <b>{settings.subscriptionFeeRwf.toLocaleString()} RWF</b>
                    {settings.updatedAt && (
                      <>
                        {" · "}Updated {new Date(settings.updatedAt).toLocaleString()}
                        {settings.updatedBy ? ` by ${settings.updatedBy}` : ""}
                      </>
                    )}
                  </>
                ) : (
                  "Paste your PawaPay API v2 token below to enable instant card subscription deposits and referral payouts."
                )}
              </p>
            </div>
          </div>
        )}

        {notice && (
          <div
            className={`mt-4 px-3.5 py-2.5 rounded-xl text-xs font-semibold border flex items-start gap-2 ${
              notice.type === "ok"
                ? "bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800"
                : "bg-red-50 text-red-700 border-red-200 dark:bg-red-950/50 dark:text-red-300 dark:border-red-900"
            }`}
          >
            {notice.type === "ok" ? (
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
            ) : (
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            )}
            <span className="break-words">{notice.text}</span>
          </div>
        )}

        {/* Settings Form */}
        <form onSubmit={handleSave} className="mt-6 space-y-6">
          {/* Feature Toggles */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="flex items-center justify-between gap-4 p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/40">
              <div className="min-w-0">
                <div className="text-xs sm:text-sm font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
                  <ArrowDownLeft className="w-4 h-4 text-emerald-600 shrink-0" />
                  <span>Card Registration Deposits</span>
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                  Collect subscription fees via MTN MoMo &amp; Airtel Money PIN prompt on <code className="text-[10px]">/join</code> and auto-activate cards.
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={depositsEnabled}
                onClick={() => setDepositsEnabled((v) => !v)}
                className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors cursor-pointer ${
                  depositsEnabled ? "bg-emerald-600" : "bg-slate-300 dark:bg-slate-700"
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${
                    depositsEnabled ? "translate-x-6" : "translate-x-1"
                  }`}
                />
              </button>
            </div>

            <div className="flex items-center justify-between gap-4 p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/40">
              <div className="min-w-0">
                <div className="text-xs sm:text-sm font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
                  <ArrowUpRight className="w-4 h-4 text-blue-600 shrink-0" />
                  <span>Referral Payouts</span>
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                  Send referral rewards directly to wallets (requires PawaPay Payouts enabled + funded RWF wallet).
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={enabled}
                onClick={() => setEnabled((v) => !v)}
                className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors cursor-pointer ${
                  enabled ? "bg-emerald-600" : "bg-slate-300 dark:bg-slate-700"
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${
                    enabled ? "translate-x-6" : "translate-x-1"
                  }`}
                />
              </button>
            </div>
          </div>

          {/* Environment Selection */}
          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 mb-2">
              API Environment
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <button
                type="button"
                onClick={() => {
                  setEnv("sandbox");
                  setTestResult(null);
                }}
                className={`text-left p-4 rounded-xl border transition-all cursor-pointer ${
                  env === "sandbox"
                    ? "border-amber-500 bg-amber-50/70 dark:bg-amber-950/40 ring-2 ring-amber-500/20"
                    : "border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/40"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-bold text-slate-800 dark:text-slate-100">
                    Sandbox (Test Mode)
                  </span>
                  {env === "sandbox" && (
                    <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-600 text-white">
                      Selected
                    </span>
                  )}
                </div>
                <div className="font-mono text-[10px] text-slate-500 dark:text-slate-400 mt-1 break-all">
                  {SANDBOX_URL}
                </div>
                <p className="text-[11px] text-slate-600 dark:text-slate-400 mt-1.5">
                  Safe test environment — no real money moves. Requires a Sandbox token.
                </p>
              </button>

              <button
                type="button"
                onClick={() => {
                  setEnv("live");
                  setTestResult(null);
                }}
                className={`text-left p-4 rounded-xl border transition-all cursor-pointer ${
                  env === "live"
                    ? "border-emerald-600 bg-emerald-50/70 dark:bg-emerald-950/40 ring-2 ring-emerald-500/20"
                    : "border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/40"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-bold text-slate-800 dark:text-slate-100">
                    Live (Production)
                  </span>
                  {env === "live" && (
                    <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-600 text-white">
                      Selected
                    </span>
                  )}
                </div>
                <div className="font-mono text-[10px] text-slate-500 dark:text-slate-400 mt-1 break-all">
                  {LIVE_URL}
                </div>
                <p className="text-[11px] text-slate-600 dark:text-slate-400 mt-1.5">
                  Real RWF mobile-money deposits &amp; payouts on MTN MoMo and Airtel Money.
                </p>
              </button>
            </div>
          </div>

          {/* API Token Field */}
          <div>
            <label
              htmlFor="pawapay-api-token-input"
              className="block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 mb-1.5"
            >
              <span className="inline-flex items-center gap-1.5">
                <KeyRound className="w-3.5 h-3.5 text-emerald-600" />
                PawaPay API Token (Bearer JWT)
              </span>
            </label>
            <div className="relative">
              <input
                id="pawapay-api-token-input"
                type={showToken ? "text" : "password"}
                value={apiToken}
                onChange={(e) => {
                  setApiToken(e.target.value);
                  setTestResult(null);
                }}
                autoComplete="new-password"
                spellCheck={false}
                placeholder={
                  settings?.hasSavedToken
                    ? `Saved (${settings.tokenHint}) — leave blank to keep current token`
                    : settings?.hasEnvToken
                      ? `Using env token (${settings.tokenHint}) — paste here to override`
                      : `Paste your PawaPay ${env} API token…`
                }
                className="w-full pl-3.5 pr-11 py-2.5 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-xl text-sm font-mono focus:outline-none focus:ring-2 focus:ring-emerald-500"
              />
              <button
                type="button"
                onClick={() => setShowToken((v) => !v)}
                title={showToken ? "Hide token" : "Show token"}
                aria-label={showToken ? "Hide API token" : "Show API token"}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
              >
                {showToken ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1.5">
              Generated in PawaPay Dashboard → System Configuration → API Tokens. Leading <code className="px-1 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-[10px]">Bearer</code> is stripped automatically. Stored encrypted with AES-256-GCM and never shown again after saving.
            </p>
          </div>

          {/* Subscription Fee + Statement Messages */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label
                htmlFor="pawapay-subscription-fee"
                className="block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 mb-1.5"
              >
                Card Subscription Fee (RWF) *
              </label>
              <input
                id="pawapay-subscription-fee"
                type="number"
                min={5}
                max={1500000}
                step={1}
                required
                value={subscriptionFee}
                onChange={(e) => setSubscriptionFee(e.target.value)}
                className="w-full px-3.5 py-2 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-xl text-sm font-bold focus:outline-none focus:ring-2 focus:ring-emerald-500"
              />
              <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                Enforced server-side on <code className="text-[10px]">/join</code>. Use ≥ 100 RWF to support both MTN &amp; Airtel Money.
              </p>
            </div>

            <div>
              <label
                htmlFor="pawapay-deposit-message"
                className="block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 mb-1.5"
              >
                Deposit SMS Message
              </label>
              <input
                id="pawapay-deposit-message"
                type="text"
                maxLength={22}
                value={depositMessage}
                onChange={(e) => setDepositMessage(e.target.value)}
                placeholder="Mi Advantage Card"
                className="w-full px-3.5 py-2 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
              />
              <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                4–22 alphanumeric/spaces ({depositMessage.trim().length}/22).
              </p>
            </div>

            <div>
              <label
                htmlFor="pawapay-customer-message"
                className="block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 mb-1.5"
              >
                Payout SMS Message
              </label>
              <input
                id="pawapay-customer-message"
                type="text"
                maxLength={22}
                value={customerMessage}
                onChange={(e) => setCustomerMessage(e.target.value)}
                placeholder="Mi Advantage Referral"
                className="w-full px-3.5 py-2 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
              />
              <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                4–22 alphanumeric/spaces ({customerMessage.trim().length}/22).
              </p>
            </div>
          </div>

          {/* Action Buttons */}
          <div className="flex flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center gap-2.5 pt-2 border-t border-slate-100 dark:border-slate-800">
            <button
              type="submit"
              disabled={busy}
              className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-sm disabled:opacity-50 cursor-pointer"
            >
              <Save className="w-4 h-4" />
              {saving ? "Saving…" : "Save Payment API Settings"}
            </button>

            <button
              type="button"
              disabled={busy || !hasAnyToken}
              onClick={() => void handleTest()}
              className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs font-bold disabled:opacity-40 cursor-pointer"
            >
              <Plug className="w-4 h-4" />
              {testing
                ? "Testing connection…"
                : apiToken.trim()
                  ? "Test Entered Token"
                  : "Test Saved Connection"}
            </button>

            {settings?.hasSavedToken && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleClearToken()}
                className="sm:ml-auto inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 rounded-xl border border-red-200 dark:border-red-900 bg-red-50/70 dark:bg-red-950/40 hover:bg-red-100 dark:hover:bg-red-950/70 text-red-600 dark:text-red-400 text-xs font-bold disabled:opacity-50 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                {clearing ? "Removing…" : "Remove Saved Token"}
              </button>
            )}
          </div>
        </form>

        {/* Live Connection Test Result */}
        {testResult && (
          <div
            className={`mt-5 rounded-xl border p-4 space-y-3 text-xs ${
              !testResult.ok
                ? "bg-red-50 border-red-200 dark:bg-red-950/40 dark:border-red-900"
                : testHasWarnings
                  ? "bg-amber-50/70 border-amber-200 dark:bg-amber-950/30 dark:border-amber-900"
                  : "bg-emerald-50/60 border-emerald-200 dark:bg-emerald-950/30 dark:border-emerald-800"
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div
                className={`font-bold flex items-center gap-2 ${
                  !testResult.ok
                    ? "text-red-700 dark:text-red-300"
                    : testHasWarnings
                      ? "text-amber-800 dark:text-amber-300"
                      : "text-emerald-800 dark:text-emerald-300"
                }`}
              >
                {testResult.ok && !testHasWarnings ? (
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                ) : (
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                )}
                <span>
                  {!testResult.ok
                    ? `Connection failed (${testResult.env.toUpperCase()})`
                    : testHasWarnings
                      ? `Token authenticated (${testResult.env.toUpperCase()}${testResult.companyName ? ` — ${testResult.companyName}` : ""}) — partial capabilities`
                      : `Connection verified (${testResult.env.toUpperCase()}${testResult.companyName ? ` — ${testResult.companyName}` : ""})`}
                </span>
              </div>
              <span className="font-mono text-[10px] text-slate-500 break-all">{testResult.baseUrl}</span>
            </div>

            {!testResult.ok && testResult.error && (
              <p className="text-red-700 dark:text-red-300 break-words">{testResult.error}</p>
            )}

            {testResult.ok && testWarnings.length > 0 && (
              <div className="space-y-1.5">
                {testWarnings.map((w, idx) => (
                  <div
                    key={idx}
                    className="rounded-lg bg-amber-100/70 dark:bg-amber-950/60 border border-amber-200 dark:border-amber-800 px-3 py-2 text-[11px] font-medium text-amber-900 dark:text-amber-200"
                  >
                    {w}
                  </div>
                ))}
              </div>
            )}

            {testResult.ok && (
              <div className="grid grid-cols-1 lg:grid-cols-3 gap-3 pt-1">
                {/* Deposits */}
                <div className="rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3">
                  <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-1.5 flex items-center justify-between">
                    <span className="flex items-center gap-1">
                      <ArrowDownLeft className="w-3 h-3 text-emerald-600" /> Rwanda Deposits
                    </span>
                    <span className={testDepProviders.length > 0 ? "text-emerald-600" : "text-amber-600"}>
                      {testDepProviders.length > 0 ? "READY" : "OFF"}
                    </span>
                  </div>
                  {testDepProviders.length === 0 ? (
                    <div className="text-slate-400">Not enabled for Rwanda on this account.</div>
                  ) : (
                    <div className="space-y-1.5">
                      {testDepProviders.map((p) => (
                        <div key={p.provider} className="space-y-0.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-semibold text-slate-800 dark:text-slate-100">
                              {p.displayName}{" "}
                              <span className="font-mono text-[10px] text-slate-400">({p.provider})</span>
                            </span>
                            <span
                              className={`px-1.5 py-0.5 rounded-full border text-[10px] font-bold ${
                                providerStatusBadge[p.status] || providerStatusBadge.DELAYED
                              }`}
                            >
                              {p.status}
                            </span>
                          </div>
                          {(p.minAmount !== undefined || p.maxAmount !== undefined) && (
                            <div className="text-[10px] text-slate-400">
                              Limits: {p.minAmount?.toLocaleString() ?? "—"} – {p.maxAmount?.toLocaleString() ?? "—"} RWF
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Payouts */}
                <div className="rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3">
                  <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-1.5 flex items-center justify-between">
                    <span className="flex items-center gap-1">
                      <ArrowUpRight className="w-3 h-3 text-blue-600" /> Rwanda Payouts
                    </span>
                    <span className={testPayProviders.length > 0 ? "text-emerald-600" : "text-amber-600"}>
                      {testPayProviders.length > 0 ? "READY" : "NOT ENABLED"}
                    </span>
                  </div>
                  {testPayProviders.length === 0 ? (
                    <div className="text-slate-400">
                      Not enabled for Rwanda yet. Request activation from PawaPay support.
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      {testPayProviders.map((p) => (
                        <div key={p.provider} className="space-y-0.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-semibold text-slate-800 dark:text-slate-100">
                              {p.displayName}{" "}
                              <span className="font-mono text-[10px] text-slate-400">({p.provider})</span>
                            </span>
                            <span
                              className={`px-1.5 py-0.5 rounded-full border text-[10px] font-bold ${
                                providerStatusBadge[p.status] || providerStatusBadge.DELAYED
                              }`}
                            >
                              {p.status}
                            </span>
                          </div>
                          {(p.minAmount !== undefined || p.maxAmount !== undefined) && (
                            <div className="text-[10px] text-slate-400">
                              Limits: {p.minAmount?.toLocaleString() ?? "—"} – {p.maxAmount?.toLocaleString() ?? "—"} RWF
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Wallet Balance (Rwanda pinned) */}
                <div className="rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3">
                  <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-1.5 flex items-center gap-1">
                    <Wallet className="w-3 h-3" /> Rwanda Wallet (RWF)
                  </div>
                  {testResult.rwaBalance !== undefined && testResult.rwaBalance !== null ? (
                    <div>
                      <div className="text-lg font-black text-slate-800 dark:text-slate-100">
                        {Number(testResult.rwaBalance).toLocaleString()} RWF
                      </div>
                      <div className="text-[10px] text-slate-400 mt-0.5">
                        {Number(testResult.rwaBalance) <= 0
                          ? "Deposit collections fill this wallet automatically."
                          : "Available balance in your PawaPay RWF wallet."}
                      </div>
                      {nonZeroOtherBalances.length > 0 && (
                        <div className="mt-2 pt-2 border-t border-slate-100 dark:border-slate-800 space-y-0.5 text-[10px]">
                          {nonZeroOtherBalances.map((b) => (
                            <div key={`${b.country}-${b.currency}`} className="flex justify-between">
                              <span className="text-slate-400">{b.country}</span>
                              <span className="font-semibold">
                                {Number(b.balance).toLocaleString()} {b.currency}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  ) : testResult.balances.length === 0 ? (
                    <div className="text-slate-400">
                      Not returned (check if token has wallet balance permission).
                    </div>
                  ) : (
                    <div className="space-y-1">
                      {testResult.balances.slice(0, 4).map((b) => (
                        <div key={`${b.country}-${b.currency}`} className="flex justify-between">
                          <span className="text-slate-500">{b.country} ({b.currency})</span>
                          <span className="font-bold">{Number(b.balance).toLocaleString()} {b.currency}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {testResult.ok && apiToken.trim() && (
              <p className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                Token works — click <b>Save Payment API Settings</b> above to store it.
              </p>
            )}
          </div>
        )}
      </div>

      {/* Recent Card Subscription Deposits Log */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm overflow-hidden">
        <div className="p-4 sm:p-5 border-b border-slate-100 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h4 className="text-xs sm:text-sm font-bold uppercase tracking-wider text-slate-800 dark:text-slate-100 flex items-center gap-2">
              <ArrowDownLeft className="w-4 h-4 text-emerald-600" />
              Recent Card Payments &amp; Deposits ({deposits.length})
            </h4>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              Includes admin-issued cards (Cash &amp; PawaPay) and <code className="text-[10px]">/join</code> self-registration deposits. Failed PawaPay prompts never save a card.
            </p>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <LiveBadge live={depositsLive} />
            <button
              type="button"
              disabled={loadingDeposits}
              onClick={() => void loadDeposits({ reconcile: true })}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 active:scale-95 transition-all cursor-pointer"
            >
              {loadingDeposits ? (
                <CircularLoader inline size="xs" tone="emerald" label="Refreshing…" />
              ) : (
                <>
                  <RefreshCw className="w-3.5 h-3.5" /> Refresh Log
                </>
              )}
            </button>
          </div>
        </div>

        {deposits.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-400">
            No card registration payments yet. Cash and PawaPay payments from QR Cards or <code className="text-[11px]">/join</code> appear here.
          </div>
        ) : (
          <>
            {/* Mobile cards */}
            <div className="md:hidden divide-y divide-slate-100 dark:divide-slate-800 text-xs">
              {deposits.map((d) => {
                const isCash = d.payment_method === "cash" || d.provider === "CASH";
                const phoneDisplay = formatDepositPhone(d.phone, isCash ? "cash" : "pawapay");
                const cardLabel = d.qr_code
                  ? d.qr_code
                  : d.status === "processing"
                    ? "Not saved until paid"
                    : d.status === "failed"
                      ? "Card not saved"
                      : "—";
                const refText = isCash
                  ? d.cash_reference
                    ? `Receipt: ${d.cash_reference}`
                    : "Cash received"
                  : d.provider_txn_id
                    ? `Txn: ${d.provider_txn_id}`
                    : "";
                return (
                  <div key={d.id} className="p-3.5 space-y-1.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="font-bold text-slate-800 dark:text-slate-100 break-words">
                          {d.customer_name || d.qr_code || "Pending member"}
                        </div>
                        <div className={`font-mono text-[10px] ${d.qr_code ? "text-emerald-700 dark:text-emerald-400" : "text-slate-400 italic"}`}>
                          {cardLabel}{phoneDisplay ? ` • ${phoneDisplay}` : ""}
                        </div>
                      </div>
                      <span className="font-bold text-slate-800 dark:text-slate-100 shrink-0">
                        {Number(d.amount_rwf).toLocaleString()} RWF
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-[10px] text-slate-500">
                      <span>{new Date(d.created_at).toLocaleString()}</span>
                      <span
                        className={`px-1.5 py-0.5 rounded border font-bold ${
                          isCash
                            ? "bg-slate-100 text-slate-700 border-slate-300 dark:bg-slate-800 dark:text-slate-200 dark:border-slate-700"
                            : "bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/50 dark:text-blue-300 dark:border-blue-900"
                        }`}
                      >
                        {shortProvider(d.provider, d.payment_method)}
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded-full border font-bold ${
                          depositStatusBadge[d.status] || depositStatusBadge.processing
                        }`}
                      >
                        {depositStatusLabel[d.status] || d.status}
                      </span>
                    </div>
                    {d.initiated_by && (
                      <div className="text-[10px] text-slate-400 break-all">
                        By: {d.initiated_by}
                      </div>
                    )}
                    {refText && (
                      <div className="font-mono text-[10px] text-slate-400 break-all">
                        {refText}
                      </div>
                    )}
                    {d.status === "failed" && d.failure_reason && (
                      <div className="text-[10px] text-red-600 dark:text-red-400">{d.failure_reason}</div>
                    )}
                    {d.status === "processing" && !isCash && (
                      <button
                        type="button"
                        disabled={refreshingDepositId === d.id}
                        onClick={() => void handleRefreshDeposit(d.id)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-slate-200 dark:border-slate-700 text-[10px] font-bold text-slate-600 dark:text-slate-300 cursor-pointer"
                      >
                        <RefreshCw className={`w-3 h-3 ${refreshingDepositId === d.id ? "animate-spin" : ""}`} />
                        Check status
                      </button>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Desktop table */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-50 dark:bg-slate-800/70 text-[10px] uppercase tracking-wider text-slate-500 font-bold border-b border-slate-200 dark:border-slate-800">
                  <tr>
                    <th className="p-3">Date &amp; Time</th>
                    <th className="p-3">Member &amp; Card</th>
                    <th className="p-3">Method &amp; Phone</th>
                    <th className="p-3">Status</th>
                    <th className="p-3">Reference</th>
                    <th className="p-3 text-right">Amount</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {deposits.map((d) => {
                    const isCash = d.payment_method === "cash" || d.provider === "CASH";
                    const phoneDisplay = formatDepositPhone(d.phone, isCash ? "cash" : "pawapay");
                    return (
                      <tr key={d.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                        <td className="p-3 whitespace-nowrap text-slate-500">
                          <div>{new Date(d.created_at).toLocaleString()}</div>
                          {d.initiated_by && (
                            <div className="text-[10px] text-slate-400 truncate max-w-[170px]" title={d.initiated_by}>
                              {d.initiated_by}
                            </div>
                          )}
                        </td>
                        <td className="p-3">
                          <div className="font-bold text-slate-800 dark:text-slate-100">{d.customer_name || "—"}</div>
                          {d.qr_code ? (
                            <div className="font-mono text-[10px] text-emerald-700 dark:text-emerald-400">{d.qr_code}</div>
                          ) : (
                            <div className="text-[10px] italic text-slate-400">
                              {d.status === "processing" ? "(not saved until paid)" : "(card not saved)"}
                            </div>
                          )}
                        </td>
                        <td className="p-3">
                          <span
                            className={`inline-block px-1.5 py-0.5 rounded border text-[10px] font-bold ${
                              isCash
                                ? "bg-slate-100 text-slate-700 border-slate-300 dark:bg-slate-800 dark:text-slate-200 dark:border-slate-700"
                                : "bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/50 dark:text-blue-300 dark:border-blue-900"
                            }`}
                          >
                            {shortProvider(d.provider, d.payment_method)}
                          </span>
                          {phoneDisplay && (
                            <div className="font-mono text-[10px] text-slate-400 mt-0.5">{phoneDisplay}</div>
                          )}
                        </td>
                        <td className="p-3">
                          <span
                            className={`inline-block px-2 py-0.5 rounded-full border text-[10px] font-bold ${
                              depositStatusBadge[d.status] || depositStatusBadge.processing
                            }`}
                          >
                            {depositStatusLabel[d.status] || d.status}
                          </span>
                          {d.status === "failed" && d.failure_reason && (
                            <span className="block text-[10px] text-red-600 dark:text-red-400 max-w-[240px] mt-0.5">
                              {d.failure_reason}
                            </span>
                          )}
                          {d.status === "processing" && !isCash && (
                            <button
                              type="button"
                              disabled={refreshingDepositId === d.id}
                              onClick={() => void handleRefreshDeposit(d.id)}
                              className="mt-1 inline-flex items-center gap-1 text-[10px] font-bold text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 cursor-pointer"
                            >
                              <RefreshCw className={`w-3 h-3 ${refreshingDepositId === d.id ? "animate-spin" : ""}`} />
                              Check status
                            </button>
                          )}
                        </td>
                        <td className="p-3 font-mono text-[10px] text-slate-500">
                          {isCash
                            ? d.cash_reference || "CASH_RECEIVED"
                            : d.provider_txn_id || d.provider_status || "—"}
                        </td>
                        <td className="p-3 text-right font-bold whitespace-nowrap text-slate-800 dark:text-slate-100">
                          {Number(d.amount_rwf).toLocaleString()} RWF
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>

      {/* Callback URL & Security Info */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm p-4 sm:p-5 space-y-2.5">
          <h4 className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200">
            Callback URL (Deposits &amp; Payouts)
          </h4>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            This single URL handles <b>both Deposits and Payouts</b>. Paste it in PawaPay Dashboard under <b>System Configuration → Callback URLs</b> for Deposits (and Payouts once enabled).
          </p>
          <div className="flex items-center gap-2">
            <input
              type="text"
              readOnly
              value={callbackUrl}
              className="min-w-0 flex-1 px-3 py-2 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 font-mono text-[11px] text-slate-700 dark:text-slate-200"
            />
            <button
              type="button"
              onClick={() => void handleCopyCallback()}
              className="shrink-0 inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-900 dark:bg-emerald-600 dark:hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer"
            >
              {copiedCallback ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              {copiedCallback ? "Copied" : "Copy"}
            </button>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm p-4 sm:p-5 space-y-2">
          <h4 className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
            <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0" />
            Security &amp; Access Control
          </h4>
          <ul className="text-xs text-slate-500 dark:text-slate-400 space-y-1 list-disc list-inside">
            <li>Token encrypted at rest with <b>AES-256-GCM</b> in a server-only table isolated from public APIs.</li>
            <li>Card deposit amounts are enforced strictly server-side — shoppers cannot alter the fee.</li>
            <li>Callbacks are always re-verified directly against PawaPay before activating cards or releasing credits.</li>
            <li>Only <b>Administrators</b> and <b>Super Administrators</b> can view, test, or modify API credentials.</li>
          </ul>
          {settings && !settings.encryptionKeyConfigured && (
            <p className="text-[11px] text-slate-400 pt-1">
              Tip: set an optional <code className="px-1 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-[10px]">SETTINGS_ENCRYPTION_KEY</code> in Render so encrypted tokens stay independent of database password rotations.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
