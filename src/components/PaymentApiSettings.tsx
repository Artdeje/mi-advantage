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
} from "lucide-react";
import { getSupabase } from "../lib/supabaseClient";

interface PaymentSettings {
  configured: boolean;
  enabled: boolean;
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

interface TestResult {
  ok: boolean;
  env: "sandbox" | "live";
  baseUrl: string;
  companyName?: string;
  providers: { provider: string; displayName: string; status: string }[];
  balances: { country: string; currency: string; balance: string }[];
  error?: string;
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

export default function PaymentApiSettings() {
  const [settings, setSettings] = useState<PaymentSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");

  // Form inputs
  const [env, setEnv] = useState<"sandbox" | "live">("sandbox");
  const [enabled, setEnabled] = useState(true);
  const [apiToken, setApiToken] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [customerMessage, setCustomerMessage] = useState("Mi Advantage Referral");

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
      setCustomerMessage(data.customerMessage || "Mi Advantage Referral");
    } catch (e: any) {
      setLoadError(e?.message || "Network error loading Payment API settings.");
    } finally {
      setLoading(false);
    }
  }, [apiBase]);

  useEffect(() => {
    void load();
  }, [load]);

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

    if (env === "live" && enabled && (apiToken.trim() || settings?.hasSavedToken || settings?.hasEnvToken)) {
      const ok = confirm(
        "Switch PawaPay to LIVE mode?\n\nOnce enabled in LIVE mode, referral payouts triggered from the Referrers page will send REAL RWF from your PawaPay merchant wallet.",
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
        setCustomerMessage(out.settings.customerMessage || "Mi Advantage Referral");
      }
      setApiToken("");
      setShowToken(false);
      setTestResult(null);
      setNotice({
        type: "ok",
        text: out.tokenUpdated
          ? `Payment API token saved (encrypted) for ${env.toUpperCase()} mode.`
          : `Payment API settings saved (${env.toUpperCase()} mode, payouts ${enabled ? "enabled" : "paused"}).`,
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
      "Remove the saved PawaPay API token from the dashboard?\n\nAutomatic mobile-money payouts will stop until a new token is added (unless a server environment variable fallback is set).",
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
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm p-8 text-center text-sm text-slate-500">
        Loading Payment API settings…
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
              Manage your <b>PawaPay Merchant API v2</b> token and environment directly from the dashboard to send referral payouts to MTN MoMo and Airtel Money without editing code.
            </p>
          </div>
          <button
            type="button"
            disabled={loading || busy}
            onClick={() => void load()}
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
                : settings.configured && settings.env === "live"
                  ? "bg-emerald-50/70 border-emerald-200 dark:bg-emerald-950/40 dark:border-emerald-800"
                  : settings.configured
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
                      : settings.configured && settings.env === "live"
                        ? "bg-emerald-500"
                        : settings.configured
                          ? "bg-amber-500"
                          : "bg-slate-400"
                  }`}
                />
                <span className="text-xs sm:text-sm font-bold text-slate-800 dark:text-slate-100">
                  {settings.decryptError
                    ? "Saved token needs to be re-entered"
                    : settings.configured
                      ? settings.env === "live"
                        ? "Connected — PawaPay LIVE (Real Money)"
                        : "Connected — PawaPay SANDBOX (Test Mode)"
                      : settings.hasSavedToken || settings.hasEnvToken
                        ? "Paused — Token saved, payouts disabled"
                        : "Not Configured — Manual payouts only"}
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
                    {settings.updatedAt && (
                      <>
                        {" · "}Updated {new Date(settings.updatedAt).toLocaleString()}
                        {settings.updatedBy ? ` by ${settings.updatedBy}` : ""}
                      </>
                    )}
                  </>
                ) : (
                  "Paste your PawaPay API v2 token below to enable direct mobile-money payouts on the Referrers page."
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
          {/* Enable / Pause Toggle */}
          <div className="flex items-center justify-between gap-4 p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/40">
            <div className="min-w-0">
              <div className="text-xs sm:text-sm font-bold text-slate-800 dark:text-slate-100">
                Enable Automatic PawaPay Payouts
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                Turn off to temporarily pause mobile-money transfers without deleting your saved token. Manual payouts remain available.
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
                  Safe test environment — no real money moves. Use your PawaPay Sandbox token.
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
                  Sends real RWF from your PawaPay wallet to MTN MoMo &amp; Airtel Money accounts.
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
              Generated in PawaPay Dashboard → System Configuration → API Tokens. A leading <code className="px-1 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-[10px]">Bearer</code> prefix is stripped automatically. Stored encrypted with AES-256-GCM and never shown again after saving.
            </p>
          </div>

          {/* Payout Statement Message */}
          <div className="max-w-md">
            <label
              htmlFor="pawapay-customer-message"
              className="block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 mb-1.5"
            >
              Payout SMS Statement Message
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
              4–22 letters, numbers, or spaces ({customerMessage.trim().length}/22). Appears on the referrer&apos;s mobile-money receipt.
            </p>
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
              testResult.ok
                ? "bg-emerald-50/60 border-emerald-200 dark:bg-emerald-950/30 dark:border-emerald-800"
                : "bg-red-50 border-red-200 dark:bg-red-950/40 dark:border-red-900"
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div
                className={`font-bold flex items-center gap-2 ${
                  testResult.ok
                    ? "text-emerald-800 dark:text-emerald-300"
                    : "text-red-700 dark:text-red-300"
                }`}
              >
                {testResult.ok ? (
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                ) : (
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                )}
                <span>
                  {testResult.ok
                    ? `Connection verified (${testResult.env.toUpperCase()}${testResult.companyName ? ` — ${testResult.companyName}` : ""})`
                    : `Connection failed (${testResult.env.toUpperCase()})`}
                </span>
              </div>
              <span className="font-mono text-[10px] text-slate-500 break-all">{testResult.baseUrl}</span>
            </div>

            {!testResult.ok && testResult.error && (
              <p className="text-red-700 dark:text-red-300 break-words">{testResult.error}</p>
            )}

            {testResult.ok && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                <div className="rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3">
                  <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-1.5">
                    Rwanda Payout Providers
                  </div>
                  {testResult.providers.length === 0 ? (
                    <div className="text-slate-400">No Rwanda (RWA) payout providers enabled on this account yet.</div>
                  ) : (
                    <div className="space-y-1.5">
                      {testResult.providers.map((p) => (
                        <div key={p.provider} className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-slate-800 dark:text-slate-100">
                            {p.displayName}{" "}
                            <span className="font-mono text-[10px] text-slate-400">({p.provider})</span>
                          </span>
                          <span
                            className={`px-2 py-0.5 rounded-full border text-[10px] font-bold ${
                              providerStatusBadge[p.status] || providerStatusBadge.DELAYED
                            }`}
                          >
                            {p.status}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3">
                  <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-1.5 flex items-center gap-1">
                    <Wallet className="w-3 h-3" /> Wallet Balances
                  </div>
                  {testResult.balances.length === 0 ? (
                    <div className="text-slate-400">
                      Not returned (check if your token has wallet balance permission).
                    </div>
                  ) : (
                    <div className="space-y-1">
                      {testResult.balances.map((b) => (
                        <div key={`${b.country}-${b.currency}`} className="flex items-center justify-between gap-2">
                          <span className="text-slate-500">
                            {b.country} ({b.currency})
                          </span>
                          <span className="font-bold text-slate-800 dark:text-slate-100">
                            {Number(b.balance).toLocaleString()} {b.currency}
                          </span>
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

      {/* Callback URL & Security Info */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm p-4 sm:p-5 space-y-2.5">
          <h4 className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200">
            Payout Callback URL (Webhook)
          </h4>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Paste this URL in your PawaPay Dashboard under <b>System Configuration → Callback URLs → Payouts</b> so completed or failed transfers update automatically.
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
            <li>Encrypted at rest with <b>AES-256-GCM</b> in a server-only table isolated from public APIs.</li>
            <li>The raw token is never returned to the browser, written to logs, or exposed to shops/managers.</li>
            <li>Only <b>Administrators</b> and <b>Super Administrators</b> can view, test, or update these credentials.</li>
            <li>Callbacks are always re-verified directly against PawaPay before releasing or finalizing credits.</li>
          </ul>
          {settings && !settings.encryptionKeyConfigured && (
            <p className="text-[11px] text-slate-400 pt-1">
              Tip: set an optional <code className="px-1 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-[10px]">SETTINGS_ENCRYPTION_KEY</code> in Render environment variables so encrypted tokens stay independent of database password rotations.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
