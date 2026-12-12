import { useCallback, useEffect, useRef, useState } from "react";
import {
  KeyRound,
  Eye,
  EyeOff,
  CheckCircle2,
  AlertTriangle,
  RefreshCw,
  Copy,
  Check,
  Trash2,
  Plug,
  Save,
  Wallet,
  ArrowDownLeft,
  ArrowUpRight,
  Edit,
  Plus,
  FileText,
  Download,
  X,
  Power,
  TrendingUp,
} from "lucide-react";
import { jsPDF } from "jspdf";
import autoTable from "jspdf-autotable";
import { getSupabase } from "../lib/supabaseClient";
import { useLiveRefresh } from "../lib/useLiveRefresh";
import LiveBadge from "./LiveBadge";
import CircularLoader from "./CircularLoader";

type PaymentProviderId =
  | "pawapay"
  | "mtn"
  | "airtel"
  | "stripe"
  | "irembopay"
  | "urubutopay"
  | "custom";

interface ProviderFieldConfig {
  id: PaymentProviderId;
  label: string;
  sandboxUrl: string;
  liveUrl: string;
  tokenLabel: string;
  tokenPlaceholder: string;
  userLabel?: string;
  userPlaceholder?: string;
  secretLabel?: string;
  secretPlaceholder?: string;
}

const PROVIDER_CATALOG: ProviderFieldConfig[] = [
  {
    id: "pawapay",
    label: "PawaPay",
    sandboxUrl: "https://api.sandbox.pawapay.io",
    liveUrl: "https://api.pawapay.io",
    tokenLabel: "API Token (Bearer JWT)",
    tokenPlaceholder: "Paste PawaPay token…",
  },
  {
    id: "mtn",
    label: "MTN MoMo",
    sandboxUrl: "https://sandbox.momodeveloper.mtn.com",
    liveUrl: "https://momodeveloper.mtn.com",
    tokenLabel: "Subscription Key (Ocp-Apim-Subscription-Key)",
    tokenPlaceholder: "MTN Primary Subscription Key",
    userLabel: "API User (UUID)",
    userPlaceholder: "e.g. xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
    secretLabel: "API Key / Secret",
    secretPlaceholder: "MTN API User Key / Secret",
  },
  {
    id: "airtel",
    label: "Airtel Money",
    sandboxUrl: "https://openapiuat.airtel.africa",
    liveUrl: "https://openapi.airtel.africa",
    tokenLabel: "Bearer Token (optional)",
    tokenPlaceholder: "Optional static token",
    userLabel: "Client ID",
    userPlaceholder: "Airtel Client ID",
    secretLabel: "Client Secret",
    secretPlaceholder: "Airtel Client Secret",
  },
  {
    id: "stripe",
    label: "Stripe",
    sandboxUrl: "https://api.stripe.com",
    liveUrl: "https://api.stripe.com",
    tokenLabel: "Secret Key *",
    tokenPlaceholder: "sk_test_... or sk_live_...",
    userLabel: "Publishable Key",
    userPlaceholder: "pk_test_... or pk_live_...",
    secretLabel: "Webhook Secret",
    secretPlaceholder: "whsec_...",
  },
  {
    id: "irembopay",
    label: "IremboPay",
    sandboxUrl: "https://api.sandbox.irembopay.com",
    liveUrl: "https://api.irembopay.com",
    tokenLabel: "Secret Key *",
    tokenPlaceholder: "IremboPay Secret Key",
    userLabel: "Public Key / Payment Account ID",
    userPlaceholder: "IremboPay Public Key or Account ID",
  },
  {
    id: "urubutopay",
    label: "UrubutoPay",
    sandboxUrl: "https://sandbox.urubutopay.rw",
    liveUrl: "https://urubutopay.rw",
    tokenLabel: "API Key / Token *",
    tokenPlaceholder: "UrubutoPay API Key",
    userLabel: "Merchant Code",
    userPlaceholder: "UrubutoPay Merchant Code",
    secretLabel: "Secret Key",
    secretPlaceholder: "UrubutoPay Secret Key",
  },
  {
    id: "custom",
    label: "Other / Custom",
    sandboxUrl: "",
    liveUrl: "",
    tokenLabel: "API Key / Bearer Token",
    tokenPlaceholder: "Paste provider API key or token…",
    userLabel: "Client / Merchant ID",
    userPlaceholder: "Optional Merchant or Client ID",
    secretLabel: "API Secret",
    secretPlaceholder: "Optional API Secret",
  },
];

function getProviderMeta(id?: string): ProviderFieldConfig {
  const norm = String(id || "pawapay").trim().toLowerCase() as PaymentProviderId;
  return PROVIDER_CATALOG.find((p) => p.id === norm) || PROVIDER_CATALOG[0];
}

interface PaymentApiEntry {
  id: string;
  name: string;
  provider: PaymentProviderId | string;
  providerLabel?: string;
  apiUser?: string;
  hasSavedSecret?: boolean;
  secretHint?: string;
  customBaseUrl?: string;
  isActive: boolean;
  feePercent: number;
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
  createdAt: string | null;
  decryptError: boolean;
  encryptionKeyConfigured: boolean;
}

interface PaymentFinancialSummary {
  total_collected_rwf: number;
  pawapay_collected_rwf: number;
  cash_collected_rwf: number;
  cards_sold_count: number;
  processing_deposits_count: number;
  processing_deposits_rwf: number;
  api_payouts_rwf: number;
  cash_payouts_rwf: number;
  total_payouts_rwf: number;
  api_payouts_count: number;
  fee_percent: number;
  api_service_fees_rwf: number;
  total_paid_via_api_rwf: number;
  current_balance_rwf: number;
  api_net_balance_rwf: number;
  wallet_balance_rwf: number | null;
  active_api: {
    id: string;
    name: string;
    env: "sandbox" | "live";
    fee_percent: number;
    configured: boolean;
  };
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

interface PayoutRecord {
  id: string;
  referrer_id: string;
  referrer_name?: string;
  referrer_code?: string;
  credits: number;
  amount_rwf: number;
  method: string;
  reference: string;
  status: string;
  provider: string;
  phone: string;
  provider_txn_id: string;
  paid_by: string;
  created_at: string;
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
  const m = String(method || "").toLowerCase();
  if (m === "cash" || code === "CASH") return "Cash";
  if (code === "MTN_MOMO_RWA") return "MTN MoMo";
  if (code === "AIRTEL_RWA") return "Airtel Money";
  if (!code) return m ? m.toUpperCase() : "API";
  return code.replace(/_RWA$/, "").replace(/_/g, " ");
}

function formatPhone(phone: string, method?: string): string {
  const clean = String(phone || "").trim();
  if (!clean) return "";
  if (String(method || "").toLowerCase() === "cash") return clean;
  return clean.startsWith("+") ? clean : `+${clean}`;
}

const hasLiveWalletBalance = (s: PaymentFinancialSummary | null | undefined): boolean =>
  s?.wallet_balance_rwf !== null && s?.wallet_balance_rwf !== undefined;

const getPaidToApiServicesRwf = (s: PaymentFinancialSummary | null | undefined): number => {
  if (!s) return 0;
  if (hasLiveWalletBalance(s)) {
    return Math.round(((s.total_collected_rwf ?? 0) - Number(s.wallet_balance_rwf)) * 100) / 100;
  }
  return s.total_paid_via_api_rwf ?? 0;
};

export default function PaymentApiSettings() {
  const [apis, setApis] = useState<PaymentApiEntry[]>([]);
  const [summary, setSummary] = useState<PaymentFinancialSummary | null>(null);
  const [deposits, setDeposits] = useState<DepositRecord[]>([]);
  const [payouts, setPayouts] = useState<PayoutRecord[]>([]);

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [loadingLedger, setLoadingLedger] = useState(false);
  const [loadingWallet, setLoadingWallet] = useState(false);
  const [refreshingDepositId, setRefreshingDepositId] = useState<string | null>(null);
  const [ledgerTab, setLedgerTab] = useState<"deposits" | "payouts">("deposits");

  // Feedback & table-level connection test banner
  const [notice, setNotice] = useState<{ type: "ok" | "err"; text: string } | null>(null);
  const [rowTestTarget, setRowTestTarget] = useState<{ id: string; name: string } | null>(null);
  const [testingRowId, setTestingRowId] = useState<string | null>(null);
  const [activatingId, setActivatingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [copiedCallback, setCopiedCallback] = useState(false);

  // Add/Edit Modal state (forms are never exposed inline)
  const [apiModalOpen, setApiModalOpen] = useState(false);
  const [editingApi, setEditingApi] = useState<PaymentApiEntry | null>(null);
  const [formProvider, setFormProvider] = useState<PaymentProviderId>("pawapay");
  const [formProviderLabel, setFormProviderLabel] = useState("");
  const [formBaseUrl, setFormBaseUrl] = useState("");
  const [formApiUser, setFormApiUser] = useState("");
  const [formApiSecret, setFormApiSecret] = useState("");
  const [showSecret, setShowSecret] = useState(false);
  const [formName, setFormName] = useState("");
  const [formEnv, setFormEnv] = useState<"sandbox" | "live">("live");
  const [formEnabled, setFormEnabled] = useState(true);
  const [formDepositsEnabled, setFormDepositsEnabled] = useState(true);
  const [formSubscriptionFee, setFormSubscriptionFee] = useState("1000");
  const [formFeePercent, setFormFeePercent] = useState("0");
  const [formDepositMessage, setFormDepositMessage] = useState("Mi Advantage Card");
  const [formCustomerMessage, setFormCustomerMessage] = useState("Mi Advantage Referral");
  const [formToken, setFormToken] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [formIsActive, setFormIsActive] = useState(false);
  const [savingApi, setSavingApi] = useState(false);
  const [testingModal, setTestingModal] = useState(false);
  const [clearingToken, setClearingToken] = useState(false);
  const [modalNotice, setModalNotice] = useState<{ type: "ok" | "err"; text: string } | null>(null);
  const [testResult, setTestResult] = useState<TestResult | null>(null);

  // Online PDF View state
  const [pdfPreviewUrl, setPdfPreviewUrl] = useState<string | null>(null);
  const pdfBlobUrlRef = useRef<string | null>(null);
  const lastLedgerTotalsRef = useRef<{ collected: number; payouts: number; apiId: string } | null>(null);

  const callbackUrl =
    typeof window !== "undefined"
      ? `${window.location.origin}/api/pawapay/callback`
      : "/api/pawapay/callback";

  const apiBase = import.meta.env.VITE_API_URL || "";

  const authHeaders = () => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const token = getSupabase().getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    return headers;
  };

  useEffect(() => {
    return () => {
      if (pdfBlobUrlRef.current) {
        URL.revokeObjectURL(pdfBlobUrlRef.current);
        pdfBlobUrlRef.current = null;
      }
    };
  }, []);

  const loadAll = useCallback(
    async (opts?: { silent?: boolean; reconcile?: boolean; wallet?: boolean }) => {
      const silent = Boolean(opts?.silent);
      const reconcile = Boolean(opts?.reconcile);
      const wallet = Boolean(opts?.wallet);
      if (!silent) setLoadingLedger(true);
      if (wallet) setLoadingWallet(true);

      try {
        const [apisRes, sumRes, depRes] = await Promise.all([
          fetch(`${apiBase}/api/db/settings/payment/apis`, { headers: authHeaders() }),
          fetch(`${apiBase}/api/db/settings/payment/summary${wallet ? "?wallet=1" : ""}`, {
            headers: authHeaders(),
          }),
          fetch(`${apiBase}/api/db/settings/payment/deposits?limit=40${reconcile ? "&reconcile=1" : ""}`, {
            headers: authHeaders(),
          }),
        ]);

        const apisJson = await apisRes.json().catch(() => ({}));
        if (!apisRes.ok) {
          if (!silent) setLoadError(apisJson.error || "Could not load Payment APIs.");
          return;
        }
        setLoadError("");
        if (Array.isArray(apisJson.apis)) {
          setApis((prev) => {
            const keyOf = (rows: PaymentApiEntry[]) =>
              rows
                .map(
                  (r) =>
                    `${r.id}:${r.name}:${r.provider}:${r.providerLabel || ""}:${r.env}:${r.isActive}:${r.feePercent}:${r.subscriptionFeeRwf}:${r.tokenHint}:${r.secretHint || ""}:${r.enabled}:${r.depositsEnabled}:${r.updatedAt}`,
                )
                .join("|");
            return keyOf(prev) === keyOf(apisJson.apis) ? prev : apisJson.apis;
          });
        }

        const sumJson = await sumRes.json().catch(() => ({}));
        if (sumRes.ok && sumJson.summary) {
          const nextSummary: PaymentFinancialSummary = sumJson.summary;
          const prevTotals = lastLedgerTotalsRef.current;
          const nextTotals = {
            collected: nextSummary.total_collected_rwf ?? 0,
            payouts: nextSummary.total_payouts_rwf ?? 0,
            apiId: nextSummary.active_api?.id || "",
          };
          const ledgerChanged =
            prevTotals !== null &&
            (prevTotals.collected !== nextTotals.collected ||
              prevTotals.payouts !== nextTotals.payouts ||
              prevTotals.apiId !== nextTotals.apiId);
          lastLedgerTotalsRef.current = nextTotals;

          setSummary((prev) => {
            // Preserve previously fetched live wallet balance during silent 2s polls
            const resolvedWallet =
              nextSummary.wallet_balance_rwf !== null
                ? nextSummary.wallet_balance_rwf
                : wallet
                  ? null
                  : (prev?.wallet_balance_rwf ?? null);
            const resolvedPaid =
              resolvedWallet !== null && resolvedWallet !== undefined
                ? Math.round(((nextSummary.total_collected_rwf ?? 0) - resolvedWallet) * 100) / 100
                : nextSummary.total_paid_via_api_rwf;
            return {
              ...nextSummary,
              wallet_balance_rwf: resolvedWallet,
              total_paid_via_api_rwf: resolvedPaid,
            };
          });
          if (ledgerChanged && !wallet) {
            void loadAll({ silent: true, wallet: true });
          }
          if (Array.isArray(sumJson.recent_payouts)) {
            setPayouts((prev) => {
              const keyOf = (rows: PayoutRecord[]) =>
                rows.map((p) => `${p.id}:${p.status}:${p.amount_rwf}:${p.provider_txn_id}`).join("|");
              return keyOf(prev) === keyOf(sumJson.recent_payouts) ? prev : sumJson.recent_payouts;
            });
          }
        }

        const depJson = await depRes.json().catch(() => ({}));
        if (depRes.ok && Array.isArray(depJson.deposits)) {
          setDeposits((prev) => {
            const keyOf = (rows: DepositRecord[]) =>
              rows.map((r) => `${r.id}:${r.status}:${r.provider_status}:${r.qr_code}:${r.provider_txn_id}`).join("|");
            return keyOf(prev) === keyOf(depJson.deposits) ? prev : depJson.deposits;
          });
        }
      } catch (e: any) {
        if (!silent) setLoadError(e?.message || "Network error loading Payments.");
      } finally {
        setLoading(false);
        if (!silent) setLoadingLedger(false);
        if (wallet) setLoadingWallet(false);
      }
    },
    [apiBase],
  );

  useEffect(() => {
    void loadAll({ wallet: true });
  }, [loadAll]);

  const paymentsLive = useLiveRefresh(
    () => loadAll({ silent: true }),
    { intervalMs: 2000, enabled: !loading, pause: apiModalOpen || Boolean(pdfPreviewUrl) },
  );

  const openAddApiModal = () => {
    setEditingApi(null);
    setFormProvider("pawapay");
    setFormProviderLabel("");
    setFormBaseUrl("");
    setFormApiUser("");
    setFormApiSecret("");
    setShowSecret(false);
    setFormName("");
    setFormEnv("sandbox");
    setFormEnabled(true);
    setFormDepositsEnabled(true);
    setFormSubscriptionFee(String(apis.find((a) => a.isActive)?.subscriptionFeeRwf ?? 1000));
    setFormFeePercent("0");
    setFormDepositMessage("Mi Advantage Card");
    setFormCustomerMessage("Mi Advantage Referral");
    setFormToken("");
    setShowToken(false);
    setFormIsActive(apis.length === 0);
    setModalNotice(null);
    setTestResult(null);
    setApiModalOpen(true);
  };

  const openEditApiModal = (api: PaymentApiEntry) => {
    const prov = getProviderMeta(api.provider).id;
    setEditingApi(api);
    setFormProvider(prov);
    setFormProviderLabel(api.providerLabel || "");
    setFormBaseUrl(api.customBaseUrl || "");
    setFormApiUser(api.apiUser || "");
    setFormApiSecret("");
    setShowSecret(false);
    setFormName(api.name);
    setFormEnv(api.env === "live" ? "live" : "sandbox");
    setFormEnabled(Boolean(api.enabled));
    setFormDepositsEnabled(Boolean(api.depositsEnabled));
    setFormSubscriptionFee(String(api.subscriptionFeeRwf ?? 1000));
    setFormFeePercent(String(api.feePercent ?? 0));
    setFormDepositMessage(api.depositMessage || "Mi Advantage Card");
    setFormCustomerMessage(api.customerMessage || "Mi Advantage Referral");
    setFormToken("");
    setShowToken(false);
    setFormIsActive(Boolean(api.isActive));
    setModalNotice(null);
    setTestResult(null);
    setApiModalOpen(true);
  };

  const closeApiModal = () => {
    setApiModalOpen(false);
    setEditingApi(null);
    setFormToken("");
    setFormApiSecret("");
    setShowToken(false);
    setShowSecret(false);
    setModalNotice(null);
  };

  const handleSelectProvider = (next: PaymentProviderId) => {
    const prevMeta = getProviderMeta(formProvider);
    const nextMeta = getProviderMeta(next);
    setFormProvider(next);
    setTestResult(null);
    setModalNotice(null);
    if (!editingApi && (!formName.trim() || formName.trim().startsWith(prevMeta.label))) {
      setFormName(`${next === "custom" ? "Custom API" : nextMeta.label} ${formEnv === "live" ? "Live" : "Sandbox"}`);
    }
  };

  const handleSaveApi = async (e: React.FormEvent) => {
    e.preventDefault();
    setModalNotice(null);
    setNotice(null);

    const trimmedName = formName.trim();
    if (trimmedName.length < 2 || trimmedName.length > 120) {
      setModalNotice({ type: "err", text: "API Name must be 2–120 characters." });
      return;
    }

    if (formProvider === "custom" && !formBaseUrl.trim()) {
      setModalNotice({ type: "err", text: "Custom Provider requires an https:// Base URL." });
      return;
    }

    const trimmedDepMsg = formDepositMessage.trim();
    if (trimmedDepMsg && (trimmedDepMsg.length < 4 || trimmedDepMsg.length > 22 || !/^[A-Za-z0-9 ]+$/.test(trimmedDepMsg))) {
      setModalNotice({
        type: "err",
        text: "Deposit SMS message must be 4–22 alphanumeric/space characters.",
      });
      return;
    }

    const trimmedPayMsg = formCustomerMessage.trim();
    if (trimmedPayMsg && (trimmedPayMsg.length < 4 || trimmedPayMsg.length > 22 || !/^[A-Za-z0-9 ]+$/.test(trimmedPayMsg))) {
      setModalNotice({
        type: "err",
        text: "Payout SMS message must be 4–22 alphanumeric/space characters.",
      });
      return;
    }

    const feeNum = Number(formSubscriptionFee);
    if (!Number.isInteger(feeNum) || feeNum < 5 || feeNum > 1_500_000) {
      setModalNotice({
        type: "err",
        text: "Card fee must be a whole number between 5 and 1,500,000 RWF.",
      });
      return;
    }

    const feePctNum = Number(formFeePercent === "" ? "0" : formFeePercent);
    if (!Number.isFinite(feePctNum) || feePctNum < 0 || feePctNum > 100) {
      setModalNotice({ type: "err", text: "API Fee (%) must be between 0 and 100." });
      return;
    }

    if (
      formEnv === "live" &&
      (formEnabled || formDepositsEnabled) &&
      (!editingApi || editingApi.env !== "live") &&
      (formToken.trim() || formApiSecret.trim() || editingApi?.hasSavedToken || editingApi?.hasSavedSecret || editingApi?.hasEnvToken)
    ) {
      const ok = confirm(
        `Save "${trimmedName}" for LIVE mode?\n\nReal RWF transactions will use this configuration when active.`,
      );
      if (!ok) return;
    }

    setSavingApi(true);
    try {
      const isEdit = Boolean(editingApi);
      const url = isEdit
        ? `${apiBase}/api/db/settings/payment/apis/${encodeURIComponent(editingApi!.id)}`
        : `${apiBase}/api/db/settings/payment/apis`;
      const res = await fetch(url, {
        method: isEdit ? "PUT" : "POST",
        headers: authHeaders(),
        body: JSON.stringify({
          name: trimmedName,
          provider: formProvider,
          provider_label: formProvider === "custom" ? formProviderLabel.trim() : getProviderMeta(formProvider).label,
          base_url: formBaseUrl.trim(),
          api_user: formApiUser.trim(),
          api_secret: formApiSecret.trim() || undefined,
          env: formEnv,
          enabled: formEnabled,
          deposits_enabled: formDepositsEnabled,
          subscription_fee_rwf: feeNum,
          fee_percent: feePctNum,
          deposit_message: trimmedDepMsg || "Mi Advantage Card",
          customer_message: trimmedPayMsg || "Mi Advantage Referral",
          api_token: formToken.trim() || undefined,
          is_active: formIsActive,
        }),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) {
        setModalNotice({ type: "err", text: out.error || "Could not save Payment API." });
        return;
      }

      closeApiModal();
      setNotice({
        type: "ok",
        text: isEdit
          ? `Updated "${out.api?.name || trimmedName}" (${formEnv.toUpperCase()} · ${feePctNum}% API fee).`
          : `Added "${out.api?.name || trimmedName}" (${formEnv.toUpperCase()}).`,
      });
      await loadAll({ silent: true, wallet: true });
    } catch (e: any) {
      setModalNotice({ type: "err", text: e?.message || "Network error saving API." });
    } finally {
      setSavingApi(false);
    }
  };

  const handleTestModal = async () => {
    setModalNotice(null);
    setTestResult(null);
    if (!hasAnyModalToken) {
      setModalNotice({ type: "err", text: "Enter provider credentials first to test connection." });
      return;
    }
    setTestingModal(true);
    try {
      const url = editingApi
        ? `${apiBase}/api/db/settings/payment/apis/${encodeURIComponent(editingApi.id)}/test`
        : `${apiBase}/api/db/settings/payment/test`;
      const res = await fetch(url, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({
          provider: formProvider,
          base_url: formBaseUrl.trim() || undefined,
          api_user: formApiUser.trim() || undefined,
          api_secret: formApiSecret.trim() || undefined,
          env: formEnv,
          api_token: formToken.trim() || undefined,
        }),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) {
        setModalNotice({ type: "err", text: out.error || "Connection test failed." });
        return;
      }
      setTestResult(out);
      setRowTestTarget({ id: editingApi?.id || "draft", name: formName.trim() || getProviderMeta(formProvider).label });
    } catch (e: any) {
      setModalNotice({ type: "err", text: e?.message || "Network error testing API." });
    } finally {
      setTestingModal(false);
    }
  };

  const handleTestRow = async (api: PaymentApiEntry) => {
    setNotice(null);
    setTestResult(null);
    setTestingRowId(api.id);
    try {
      const res = await fetch(`${apiBase}/api/db/settings/payment/apis/${encodeURIComponent(api.id)}/test`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ env: api.env }),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) {
        setNotice({ type: "err", text: out.error || `Connection test failed for ${api.name}.` });
        return;
      }
      setRowTestTarget({ id: api.id, name: api.name });
      setTestResult(out);
      if (out.ok && out.rwaBalance !== null && out.rwaBalance !== undefined && api.isActive) {
        setSummary((prev) => {
          if (!prev) return prev;
          const nextWallet = Number(out.rwaBalance);
          return {
            ...prev,
            wallet_balance_rwf: nextWallet,
            total_paid_via_api_rwf:
              Math.round(((prev.total_collected_rwf ?? 0) - nextWallet) * 100) / 100,
          };
        });
      }
    } catch (e: any) {
      setNotice({ type: "err", text: e?.message || "Network error testing API." });
    } finally {
      setTestingRowId(null);
    }
  };

  const handleActivateApi = async (api: PaymentApiEntry) => {
    if (api.isActive) return;
    if (api.env === "live") {
      const ok = confirm(`Activate "${api.name}" (LIVE)?\n\nAll card deposits and payouts will use this API.`);
      if (!ok) return;
    }
    setNotice(null);
    setActivatingId(api.id);
    try {
      const res = await fetch(`${apiBase}/api/db/settings/payment/apis/${encodeURIComponent(api.id)}/activate`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({}),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) {
        setNotice({ type: "err", text: out.error || "Could not activate API." });
        return;
      }
      setNotice({ type: "ok", text: `"${api.name}" is now active.` });
      await loadAll({ silent: true, wallet: true });
    } finally {
      setActivatingId(null);
    }
  };

  const handleDeleteApi = async (api: PaymentApiEntry) => {
    const ok = confirm(`Delete "${api.name}"?\n\nThis removes the saved API configuration.`);
    if (!ok) return;
    setNotice(null);
    setDeletingId(api.id);
    try {
      const res = await fetch(`${apiBase}/api/db/settings/payment/apis/${encodeURIComponent(api.id)}`, {
        method: "DELETE",
        headers: authHeaders(),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) {
        setNotice({ type: "err", text: out.error || "Could not delete API." });
        return;
      }
      if (rowTestTarget?.id === api.id) {
        setRowTestTarget(null);
        setTestResult(null);
      }
      setNotice({ type: "ok", text: `Deleted "${api.name}".` });
      await loadAll({ silent: true });
    } finally {
      setDeletingId(null);
    }
  };

  const handleClearModalToken = async () => {
    if (!editingApi) return;
    const ok = confirm(`Remove saved API token from "${editingApi.name}"?`);
    if (!ok) return;
    setModalNotice(null);
    setClearingToken(true);
    try {
      const res = await fetch(`${apiBase}/api/db/settings/payment/apis/${encodeURIComponent(editingApi.id)}/token`, {
        method: "DELETE",
        headers: authHeaders(),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) {
        setModalNotice({ type: "err", text: out.error || "Could not remove saved token." });
        return;
      }
      if (out.api) setEditingApi(out.api);
      setFormToken("");
      setModalNotice({ type: "ok", text: "Saved token removed." });
      await loadAll({ silent: true });
    } finally {
      setClearingToken(false);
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
        setNotice({ type: "err", text: out.error || "Could not refresh deposit." });
      } else {
        setNotice({
          type: out.status === "failed" ? "err" : "ok",
          text:
            out.status === "completed"
              ? "Deposit confirmed — card activated."
              : out.status === "failed"
                ? `Deposit failed: ${out.failure_reason || "rejected by provider."}`
                : "Awaiting customer Mobile Money PIN approval.",
        });
      }
      await loadAll({ silent: true, wallet: true });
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
      setNotice({ type: "err", text: "Copy failed — copy URL manually." });
    }
  };

  const buildPaymentsPdfDoc = () => {
    const doc = new jsPDF();
    const s = summary;

    // Header band
    doc.setFillColor(5, 150, 105);
    doc.rect(0, 0, 210, 36, "F");
    doc.setTextColor(255, 255, 255);
    doc.setFontSize(18);
    doc.setFont("helvetica", "bold");
    doc.text("MI ADVANTAGE — PAYMENTS REPORT", 14, 17);
    doc.setFontSize(9.5);
    doc.setFont("helvetica", "normal");
    doc.text(
      `Generated: ${new Date().toLocaleString()}   |   Active API: ${s?.active_api?.name || "PawaPay"} (${(s?.active_api?.env || "live").toUpperCase()})`,
      14,
      27,
    );

    // Mini Dashboard Financial Summary
    doc.setTextColor(15, 23, 42);
    doc.setFontSize(11);
    doc.setFont("helvetica", "bold");
    doc.text("Financial Summary", 14, 46);

    autoTable(doc, {
      startY: 50,
      head: [["Metric", "Details", "Amount (RWF)"]],
      body: [
        [
          "Collected from Cards Sold",
          `${s?.cards_sold_count || 0} cards (PawaPay: ${(s?.pawapay_collected_rwf || 0).toLocaleString()} | Cash: ${(s?.cash_collected_rwf || 0).toLocaleString()})`,
          `${(s?.total_collected_rwf || 0).toLocaleString()} RWF`,
        ],
        [
          "Paid to API / Services",
          hasLiveWalletBalance(s)
            ? `Collected (${(s?.total_collected_rwf || 0).toLocaleString()}) - Balance (${Number(s?.wallet_balance_rwf).toLocaleString()}) | Payouts: ${(s?.api_payouts_rwf || 0).toLocaleString()}`
            : `API Payouts: ${(s?.api_payouts_rwf || 0).toLocaleString()} | Fee (${s?.fee_percent || 0}%): ${(s?.api_service_fees_rwf || 0).toLocaleString()}`,
          `${getPaidToApiServicesRwf(s).toLocaleString()} RWF`,
        ],
        [
          "Current Balance",
          s?.active_api
            ? `${s.active_api.name} (${s.active_api.env.toUpperCase()})`
            : "Active API Wallet",
          s?.wallet_balance_rwf !== null && s?.wallet_balance_rwf !== undefined
            ? `${s.wallet_balance_rwf.toLocaleString()} RWF`
            : "—",
        ],
      ],
      theme: "grid",
      headStyles: { fillColor: [5, 150, 105], textColor: 255, fontSize: 9, fontStyle: "bold" },
      styles: { fontSize: 8.5, cellPadding: 3 },
      columnStyles: { 2: { halign: "right", fontStyle: "bold" } },
    });

    const depY = ((doc as any).lastAutoTable?.finalY || 92) + 8;
    doc.setFontSize(11);
    doc.setFont("helvetica", "bold");
    doc.text(`Card Payments & Deposits (${deposits.length})`, 14, depY);

    autoTable(doc, {
      startY: depY + 4,
      head: [["Date", "Member", "Card", "Method", "Status", "Amount"]],
      body:
        deposits.length === 0
          ? [["—", "No deposit records", "—", "—", "—", "0 RWF"]]
          : deposits.map((d) => [
              new Date(d.created_at).toLocaleDateString(),
              d.customer_name || "—",
              d.qr_code || "—",
              shortProvider(d.provider, d.payment_method),
              depositStatusLabel[d.status] || d.status,
              `${Number(d.amount_rwf).toLocaleString()} RWF`,
            ]),
      theme: "striped",
      headStyles: { fillColor: [5, 150, 105], textColor: 255, fontSize: 8.5 },
      styles: { fontSize: 8, cellPadding: 2.5 },
      columnStyles: { 5: { halign: "right", fontStyle: "bold" } },
    });

    if (payouts.length > 0) {
      const payY = ((doc as any).lastAutoTable?.finalY || 190) + 8;
      doc.setFontSize(11);
      doc.setFont("helvetica", "bold");
      doc.text(`Referral Payouts (${payouts.length})`, 14, payY);

      autoTable(doc, {
        startY: payY + 4,
        head: [["Date", "Referrer", "Method", "Status", "Amount"]],
        body: payouts.map((p) => [
          new Date(p.created_at).toLocaleDateString(),
          `${p.referrer_name || "—"}${p.referrer_code ? ` (${p.referrer_code})` : ""}`,
          shortProvider(p.provider, p.method),
          String(p.status || "completed").toUpperCase(),
          `${Number(p.amount_rwf).toLocaleString()} RWF`,
        ]),
        theme: "striped",
        headStyles: { fillColor: [37, 99, 235], textColor: 255, fontSize: 8.5 },
        styles: { fontSize: 8, cellPadding: 2.5 },
        columnStyles: { 4: { halign: "right", fontStyle: "bold" } },
      });
    }

    return doc;
  };

  const handleOpenPdfPreview = () => {
    try {
      const doc = buildPaymentsPdfDoc();
      const blob = doc.output("blob");
      if (pdfBlobUrlRef.current) {
        URL.revokeObjectURL(pdfBlobUrlRef.current);
      }
      const url = URL.createObjectURL(blob);
      pdfBlobUrlRef.current = url;
      setPdfPreviewUrl(url);
    } catch (e: any) {
      setNotice({ type: "err", text: e?.message || "Could not generate PDF preview." });
    }
  };

  const handleClosePdfPreview = () => {
    setPdfPreviewUrl(null);
    if (pdfBlobUrlRef.current) {
      URL.revokeObjectURL(pdfBlobUrlRef.current);
      pdfBlobUrlRef.current = null;
    }
  };

  const handleDownloadPdf = () => {
    try {
      const doc = buildPaymentsPdfDoc();
      const stamp = new Date().toISOString().slice(0, 10);
      doc.save(`mi-advantage-payments-${stamp}.pdf`);
    } catch (e: any) {
      setNotice({ type: "err", text: e?.message || "Could not download PDF report." });
    }
  };

  if (loading && apis.length === 0) {
    return (
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm p-10">
        <CircularLoader size="lg" label="Loading Payments…" />
      </div>
    );
  }

  if (loadError && apis.length === 0) {
    return (
      <div className="bg-white dark:bg-slate-900 border border-red-200 dark:border-red-900 rounded-2xl shadow-sm p-6 space-y-3">
        <div className="text-sm font-bold text-red-700 dark:text-red-300 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" /> {loadError}
        </div>
        <button
          type="button"
          onClick={() => void loadAll({ wallet: true })}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 text-white text-xs font-bold cursor-pointer"
        >
          <RefreshCw className="w-3.5 h-3.5" /> Retry
        </button>
      </div>
    );
  }

  const modalBusy = savingApi || testingModal || clearingToken;
  const activeProviderMeta = getProviderMeta(formProvider);
  const hasAnyModalToken = Boolean(
    formToken.trim() ||
    formApiSecret.trim() ||
    (formProvider !== "pawapay" && formApiUser.trim()) ||
    editingApi?.hasSavedToken ||
    editingApi?.hasSavedSecret ||
    editingApi?.hasEnvToken,
  );
  const testDepProviders = testResult?.depositProviders || [];
  const testPayProviders = testResult?.payoutProviders || testResult?.providers || [];
  const testWarnings = testResult?.warnings || [];
  const testHasWarnings = Boolean(testResult?.ok && testWarnings.length > 0);
  const nonZeroOtherBalances = (testResult?.balances || []).filter(
    (b) => !(b.country === "RWA" && b.currency === "RWF") && Number(b.balance) > 0,
  );

  return (
    <div className="space-y-6" id="admin-payments-panel">
      {/* MINI FINANCIAL DASHBOARD + REPORT ACTIONS */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm p-4 sm:p-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-slate-100 dark:border-slate-800">
          <h3 className="text-base sm:text-lg font-bold text-slate-800 dark:text-slate-100 flex items-center gap-2 uppercase tracking-wider">
            <Wallet className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span>Payments</span>
          </h3>

          <div className="flex flex-wrap items-center gap-2">
            <LiveBadge live={paymentsLive} />
            <button
              id="payments-view-pdf-btn"
              type="button"
              onClick={handleOpenPdfPreview}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-emerald-200 dark:border-emerald-800 bg-emerald-50/70 dark:bg-emerald-950/40 hover:bg-emerald-100 dark:hover:bg-emerald-900/50 text-emerald-700 dark:text-emerald-300 text-xs font-bold cursor-pointer active:scale-95 transition-all"
            >
              <FileText className="w-3.5 h-3.5" />
              <span>View PDF</span>
            </button>
            <button
              type="button"
              disabled={loadingLedger}
              onClick={() => void loadAll({ reconcile: true, wallet: true })}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingLedger ? "animate-spin" : ""}`} />
              <span>Refresh</span>
            </button>
          </div>
        </div>

        {/* Mini Dashboard KPI Cards */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5" id="payments-mini-dashboard">
          <div className="rounded-2xl border border-emerald-200/80 dark:border-emerald-900 bg-emerald-50/50 dark:bg-emerald-950/30 p-4 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Collected (Cards Sold)
              </span>
              <ArrowDownLeft className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            </div>
            <div className="text-xl font-black text-slate-900 dark:text-white" id="kpi-collected-amount">
              {(summary?.total_collected_rwf ?? 0).toLocaleString()} RWF
            </div>
            <div className="flex flex-wrap gap-1.5 text-[10px] font-bold text-slate-600 dark:text-slate-300">
              <span className="px-2 py-0.5 rounded-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                {summary?.cards_sold_count ?? 0} cards
              </span>
              <span className="px-2 py-0.5 rounded-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                API: {(summary?.pawapay_collected_rwf ?? 0).toLocaleString()}
              </span>
              <span className="px-2 py-0.5 rounded-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                Cash: {(summary?.cash_collected_rwf ?? 0).toLocaleString()}
              </span>
            </div>
          </div>

          <div className="rounded-2xl border border-amber-200/80 dark:border-amber-900 bg-amber-50/50 dark:bg-amber-950/30 p-4 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Paid to API Services
              </span>
              <ArrowUpRight className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
            </div>
            <div className="text-xl font-black text-slate-900 dark:text-white" id="kpi-paid-api-amount">
              {getPaidToApiServicesRwf(summary).toLocaleString()} RWF
            </div>
            <div className="flex flex-wrap gap-1.5 text-[10px] font-bold text-slate-600 dark:text-slate-300">
              {hasLiveWalletBalance(summary) ? (
                <>
                  <span className="px-2 py-0.5 rounded-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                    {(summary?.total_collected_rwf ?? 0).toLocaleString()} −{" "}
                    {Number(summary?.wallet_balance_rwf).toLocaleString()}
                  </span>
                  <span className="px-2 py-0.5 rounded-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                    Payouts: {(summary?.api_payouts_rwf ?? 0).toLocaleString()}
                  </span>
                </>
              ) : (
                <>
                  <span className="px-2 py-0.5 rounded-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                    Payouts: {(summary?.api_payouts_rwf ?? 0).toLocaleString()}
                  </span>
                  <span className="px-2 py-0.5 rounded-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                    Fee ({summary?.fee_percent ?? 0}%): {(summary?.api_service_fees_rwf ?? 0).toLocaleString()}
                  </span>
                </>
              )}
            </div>
          </div>

          <div className="rounded-2xl border border-blue-200/80 dark:border-blue-900 bg-blue-50/50 dark:bg-blue-950/30 p-4 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                <TrendingUp className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400 shrink-0" />
                <span>Current Balance</span>
              </span>
              <button
                type="button"
                disabled={loadingWallet}
                onClick={() => void loadAll({ silent: true, wallet: true })}
                title="Refresh live API wallet balance"
                aria-label="Refresh Current Balance"
                className="p-1 rounded-md text-slate-500 hover:text-emerald-600 dark:hover:text-emerald-400 cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingWallet ? "animate-spin" : ""}`} />
              </button>
            </div>
            <div className="text-xl font-black text-slate-900 dark:text-white" id="kpi-current-balance">
              {summary?.wallet_balance_rwf !== null && summary?.wallet_balance_rwf !== undefined
                ? `${summary.wallet_balance_rwf.toLocaleString()} RWF`
                : "—"}
            </div>
            <div className="flex flex-wrap gap-1.5 text-[10px] font-bold">
              {summary?.active_api && (
                <>
                  <span className="px-2 py-0.5 rounded-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-200 truncate max-w-[140px]">
                    {summary.active_api.name}
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded-full border uppercase ${
                      summary.active_api.env === "live"
                        ? "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800"
                        : "bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-900"
                    }`}
                  >
                    {summary.active_api.env}
                  </span>
                </>
              )}
              {(summary?.processing_deposits_count ?? 0) > 0 && (
                <span className="px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-950 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-900">
                  {summary?.processing_deposits_count} pending
                </span>
              )}
            </div>
          </div>
        </div>

        {notice && (
          <div
            className={`px-3.5 py-2.5 rounded-xl text-xs font-semibold border flex items-start gap-2 ${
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
      </div>

      {/* NAMED PAYMENT APIS TABLE (No exposed form — click + Add API or Edit icon) */}
      <div
        id="payments-apis-section"
        className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm overflow-hidden"
      >
        <div className="p-4 sm:p-5 border-b border-slate-100 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-xs sm:text-sm font-bold uppercase tracking-wider text-slate-800 dark:text-slate-100 flex items-center gap-2">
            <KeyRound className="w-4 h-4 text-emerald-600 shrink-0" />
            <span>Payment APIs ({apis.length})</span>
          </h4>
          <button
            id="add-payment-api-btn"
            type="button"
            onClick={openAddApiModal}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-slate-900 dark:bg-emerald-600 hover:bg-slate-800 dark:hover:bg-emerald-700 text-white text-xs font-bold uppercase tracking-wider cursor-pointer active:scale-95 transition-all shadow-sm"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Add API</span>
          </button>
        </div>

        {/* Mobile API Cards */}
        <div className="md:hidden divide-y divide-slate-100 dark:divide-slate-800 text-xs">
          {apis.map((api) => (
            <div key={api.id} className="p-4 space-y-2.5">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-bold text-sm text-slate-900 dark:text-white truncate">
                      {api.name}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase border ${
                        api.env === "live"
                          ? "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800"
                          : "bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-900"
                      }`}
                    >
                      {api.env}
                    </span>
                    {api.isActive && (
                      <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-emerald-600 text-white">
                        Active
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400 mt-1">
                    {api.tokenHint ? `Token: ${api.tokenHint}` : "No token"}
                    {" · "}Fee: {api.feePercent}%
                    {" · "}Card: {api.subscriptionFeeRwf.toLocaleString()} RWF
                  </div>
                </div>
                <button
                  id={`edit-api-btn-${api.id}-mobile`}
                  type="button"
                  onClick={() => openEditApiModal(api)}
                  aria-label={`Edit ${api.name}`}
                  title={`Edit ${api.name}`}
                  className="p-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:text-emerald-600 dark:hover:text-emerald-400 cursor-pointer shrink-0"
                >
                  <Edit className="w-4 h-4" />
                </button>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="px-2 py-0.5 rounded border border-slate-200 dark:border-slate-700 text-[10px] font-bold text-slate-600 dark:text-slate-300">
                  Deposits: {api.depositsEnabled ? "ON" : "OFF"}
                </span>
                <span className="px-2 py-0.5 rounded border border-slate-200 dark:border-slate-700 text-[10px] font-bold text-slate-600 dark:text-slate-300">
                  Payouts: {api.enabled ? "ON" : "OFF"}
                </span>
                <button
                  type="button"
                  disabled={testingRowId === api.id || (!api.hasSavedToken && !api.hasSavedSecret && !api.hasEnvToken)}
                  onClick={() => void handleTestRow(api)}
                  className="ml-auto inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 text-[10px] font-bold text-slate-700 dark:text-slate-200 disabled:opacity-40 cursor-pointer"
                >
                  <Plug className="w-3 h-3" />
                  {testingRowId === api.id ? "Testing…" : "Test"}
                </button>
                {!api.isActive && (
                  <button
                    type="button"
                    disabled={activatingId === api.id}
                    onClick={() => void handleActivateApi(api)}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-600 text-white text-[10px] font-bold cursor-pointer"
                  >
                    <Power className="w-3 h-3" />
                    Activate
                  </button>
                )}
                {!api.isActive && apis.length > 1 && (
                  <button
                    type="button"
                    disabled={deletingId === api.id}
                    onClick={() => void handleDeleteApi(api)}
                    aria-label={`Delete ${api.name}`}
                    className="p-1.5 rounded-lg border border-red-200 dark:border-red-900 text-red-600 dark:text-red-400 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>

        {/* Desktop APIs Table */}
        <div className="hidden md:block overflow-x-auto">
          <table className="w-full text-xs text-left" id="payments-apis-table">
            <thead className="bg-slate-50 dark:bg-slate-800/70 text-[10px] uppercase tracking-wider text-slate-500 font-bold border-b border-slate-200 dark:border-slate-800">
              <tr>
                <th className="p-3">API Name</th>
                <th className="p-3">Env</th>
                <th className="p-3">API Fee</th>
                <th className="p-3">Card Fee</th>
                <th className="p-3">Services</th>
                <th className="p-3">Credentials</th>
                <th className="p-3">Status</th>
                <th className="p-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {apis.map((api) => (
                <tr key={api.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                  <td className="p-3 font-bold text-slate-900 dark:text-white">
                    <div>{api.name}</div>
                    <div className="text-[10px] font-mono font-normal text-slate-400">
                      {(api.providerLabel || getProviderMeta(api.provider).label).toUpperCase()}
                    </div>
                  </td>
                  <td className="p-3">
                    <span
                      className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-bold uppercase border ${
                        api.env === "live"
                          ? "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800"
                          : "bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-900"
                      }`}
                    >
                      {api.env}
                    </span>
                  </td>
                  <td className="p-3 font-bold text-slate-700 dark:text-slate-200">
                    {api.feePercent}%
                  </td>
                  <td className="p-3 font-bold text-slate-700 dark:text-slate-200 whitespace-nowrap">
                    {api.subscriptionFeeRwf.toLocaleString()} RWF
                  </td>
                  <td className="p-3">
                    <div className="flex flex-wrap gap-1">
                      <span
                        className={`px-1.5 py-0.5 rounded border text-[10px] font-bold ${
                          api.depositsEnabled
                            ? "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800"
                            : "bg-slate-100 text-slate-500 border-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-700"
                        }`}
                      >
                        Deposits {api.depositsEnabled ? "ON" : "OFF"}
                      </span>
                      <span
                        className={`px-1.5 py-0.5 rounded border text-[10px] font-bold ${
                          api.enabled
                            ? "bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/50 dark:text-blue-300 dark:border-blue-900"
                            : "bg-slate-100 text-slate-500 border-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-700"
                        }`}
                      >
                        Payouts {api.enabled ? "ON" : "OFF"}
                      </span>
                    </div>
                  </td>
                  <td className="p-3 font-mono text-[11px] text-slate-600 dark:text-slate-300">
                    {api.decryptError ? (
                      <span className="text-red-600 font-sans font-bold">Decrypt Error</span>
                    ) : api.tokenHint || api.secretHint ? (
                      <span>{api.tokenHint || api.secretHint}</span>
                    ) : (
                      <span className="text-slate-400 font-sans">Not set</span>
                    )}
                  </td>
                  <td className="p-3">
                    {api.isActive ? (
                      <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-emerald-600 text-white">
                        <span className="w-1.5 h-1.5 rounded-full bg-white" />
                        Active
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
                        Standby
                      </span>
                    )}
                  </td>
                  <td className="p-3">
                    <div className="flex items-center justify-end gap-1.5">
                      <button
                        type="button"
                        disabled={testingRowId === api.id || (!api.hasSavedToken && !api.hasSavedSecret && !api.hasEnvToken)}
                        onClick={() => void handleTestRow(api)}
                        title={`Test ${api.name}`}
                        aria-label={`Test ${api.name}`}
                        className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 disabled:opacity-40 cursor-pointer"
                      >
                        <Plug className={`w-3.5 h-3.5 ${testingRowId === api.id ? "animate-pulse" : ""}`} />
                      </button>
                      {!api.isActive && (
                        <button
                          type="button"
                          disabled={activatingId === api.id}
                          onClick={() => void handleActivateApi(api)}
                          title={`Activate ${api.name}`}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[10px] font-bold cursor-pointer"
                        >
                          <Power className="w-3 h-3" />
                          <span>Use</span>
                        </button>
                      )}
                      <button
                        id={`edit-api-btn-${api.id}`}
                        type="button"
                        onClick={() => openEditApiModal(api)}
                        title={`Edit ${api.name}`}
                        aria-label={`Edit ${api.name}`}
                        className="p-1.5 rounded-lg border border-emerald-200 dark:border-emerald-900 bg-emerald-50/70 dark:bg-emerald-950/40 hover:bg-emerald-100 dark:hover:bg-emerald-900/50 text-emerald-700 dark:text-emerald-300 cursor-pointer"
                      >
                        <Edit className="w-3.5 h-3.5" />
                      </button>
                      {!api.isActive && apis.length > 1 && (
                        <button
                          type="button"
                          disabled={deletingId === api.id}
                          onClick={() => void handleDeleteApi(api)}
                          title={`Delete ${api.name}`}
                          aria-label={`Delete ${api.name}`}
                          className="p-1.5 rounded-lg border border-red-200 dark:border-red-900 bg-red-50/60 dark:bg-red-950/40 hover:bg-red-100 text-red-600 dark:text-red-400 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {/* Inline Test Result Card (only visible after clicking Test) */}
        {testResult && !apiModalOpen && (
          <div
            className={`m-4 rounded-xl border p-4 space-y-3 text-xs ${
              !testResult.ok
                ? "bg-red-50 border-red-200 dark:bg-red-950/40 dark:border-red-900"
                : testHasWarnings
                  ? "bg-amber-50/70 border-amber-200 dark:bg-amber-950/30 dark:border-amber-900"
                  : "bg-emerald-50/60 border-emerald-200 dark:bg-emerald-950/30 dark:border-emerald-800"
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="font-bold flex items-center gap-2 text-slate-800 dark:text-slate-100">
                {testResult.ok && !testHasWarnings ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                ) : (
                  <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                )}
                <span>
                  {rowTestTarget?.name ? `${rowTestTarget.name} · ` : ""}
                  {!testResult.ok
                    ? `Failed (${testResult.env.toUpperCase()})`
                    : `${testResult.env.toUpperCase()}${testResult.companyName ? ` — ${testResult.companyName}` : ""}`}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setTestResult(null)}
                aria-label="Dismiss test result"
                className="p-1 rounded-lg hover:bg-black/5 dark:hover:bg-white/10 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>

            {!testResult.ok && testResult.error && (
              <div className="text-red-700 dark:text-red-300 font-medium">{testResult.error}</div>
            )}

            {testResult.ok && testWarnings.length > 0 && (
              <div className="space-y-1">
                {testWarnings.map((w, idx) => (
                  <div
                    key={idx}
                    className="rounded-lg bg-amber-100/70 dark:bg-amber-950/60 border border-amber-200 dark:border-amber-800 px-3 py-1.5 text-[11px] font-medium text-amber-900 dark:text-amber-200"
                  >
                    {w}
                  </div>
                ))}
              </div>
            )}

            {testResult.ok && (
              <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
                <div className="rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3">
                  <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-1.5 flex items-center justify-between">
                    <span className="flex items-center gap-1">
                      <ArrowDownLeft className="w-3 h-3 text-emerald-600" /> Rwanda Deposits
                    </span>
                    <span className={testDepProviders.length > 0 ? "text-emerald-600" : "text-amber-600"}>
                      {testDepProviders.length > 0 ? "READY" : "OFF"}
                    </span>
                  </div>
                  <div className="space-y-1">
                    {testDepProviders.map((p) => (
                      <div key={p.provider} className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-slate-800 dark:text-slate-100">{p.displayName}</span>
                        <span className={`px-1.5 py-0.5 rounded-full border text-[10px] font-bold ${providerStatusBadge[p.status] || providerStatusBadge.DELAYED}`}>
                          {p.status}
                        </span>
                      </div>
                    ))}
                    {testDepProviders.length === 0 && <div className="text-slate-400">Disabled</div>}
                  </div>
                </div>

                <div className="rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3">
                  <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-1.5 flex items-center justify-between">
                    <span className="flex items-center gap-1">
                      <ArrowUpRight className="w-3 h-3 text-blue-600" /> Rwanda Payouts
                    </span>
                    <span className={testPayProviders.length > 0 ? "text-emerald-600" : "text-amber-600"}>
                      {testPayProviders.length > 0 ? "READY" : "OFF"}
                    </span>
                  </div>
                  <div className="space-y-1">
                    {testPayProviders.map((p) => (
                      <div key={p.provider} className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-slate-800 dark:text-slate-100">{p.displayName}</span>
                        <span className={`px-1.5 py-0.5 rounded-full border text-[10px] font-bold ${providerStatusBadge[p.status] || providerStatusBadge.DELAYED}`}>
                          {p.status}
                        </span>
                      </div>
                    ))}
                    {testPayProviders.length === 0 && <div className="text-slate-400">Disabled</div>}
                  </div>
                </div>

                <div className="rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3">
                  <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-1.5 flex items-center gap-1">
                    <Wallet className="w-3 h-3" /> Rwanda Wallet (RWF)
                  </div>
                  <div className="text-lg font-black text-slate-800 dark:text-slate-100">
                    {testResult.rwaBalance !== null && testResult.rwaBalance !== undefined
                      ? `${Number(testResult.rwaBalance).toLocaleString()} RWF`
                      : "—"}
                  </div>
                  {nonZeroOtherBalances.length > 0 && (
                    <div className="mt-1 space-y-0.5 text-[10px] text-slate-500">
                      {nonZeroOtherBalances.map((b) => (
                        <div key={`${b.country}-${b.currency}`}>
                          {b.country}: {Number(b.balance).toLocaleString()} {b.currency}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* TRANSACTIONS LEDGER: CARD DEPOSITS & API PAYOUTS */}
      <div
        id="payments-ledger-section"
        className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm overflow-hidden"
      >
        <div className="p-4 sm:p-5 border-b border-slate-100 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setLedgerTab("deposits")}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold uppercase tracking-wider cursor-pointer transition-all ${
                ledgerTab === "deposits"
                  ? "bg-emerald-600 text-white shadow-sm"
                  : "bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700"
              }`}
            >
              <ArrowDownLeft className="w-3.5 h-3.5" />
              <span>Card Deposits ({deposits.length})</span>
            </button>
            <button
              type="button"
              onClick={() => setLedgerTab("payouts")}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold uppercase tracking-wider cursor-pointer transition-all ${
                ledgerTab === "payouts"
                  ? "bg-blue-600 text-white shadow-sm"
                  : "bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700"
              }`}
            >
              <ArrowUpRight className="w-3.5 h-3.5" />
              <span>Referral Payouts ({payouts.length})</span>
            </button>
          </div>
          <button
            type="button"
            disabled={loadingLedger}
            onClick={() => void loadAll({ reconcile: true })}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingLedger ? "animate-spin" : ""}`} />
            <span>{loadingLedger ? "Syncing…" : "Sync Ledger"}</span>
          </button>
        </div>

        {ledgerTab === "deposits" ? (
          deposits.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-400">No card payments recorded yet.</div>
          ) : (
            <>
              <div className="md:hidden divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                {deposits.map((d) => {
                  const isCash = d.payment_method === "cash" || d.provider === "CASH";
                  const phoneDisplay = formatPhone(d.phone, isCash ? "cash" : "pawapay");
                  const refText = isCash
                    ? d.cash_reference || "Cash received"
                    : d.provider_txn_id || "";
                  return (
                    <div key={d.id} className="p-3.5 space-y-1.5">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="font-bold text-slate-800 dark:text-slate-100 truncate">
                            {d.customer_name || d.qr_code || "Pending member"}
                          </div>
                          <div className="font-mono text-[10px] text-emerald-700 dark:text-emerald-400">
                            {d.qr_code || d.status}{phoneDisplay ? ` · ${phoneDisplay}` : ""}
                          </div>
                        </div>
                        <span className="font-bold text-slate-800 dark:text-slate-100 shrink-0">
                          {Number(d.amount_rwf).toLocaleString()} RWF
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-[10px] text-slate-500">
                        <span>{new Date(d.created_at).toLocaleString()}</span>
                        <span className="px-1.5 py-0.5 rounded border border-slate-200 dark:border-slate-700 font-bold">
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
                      {refText && <div className="font-mono text-[10px] text-slate-400 break-all">{refText}</div>}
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

              <div className="hidden md:block overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-50 dark:bg-slate-800/70 text-[10px] uppercase tracking-wider text-slate-500 font-bold border-b border-slate-200 dark:border-slate-800">
                    <tr>
                      <th className="p-3">Date</th>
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
                      const phoneDisplay = formatPhone(d.phone, isCash ? "cash" : "pawapay");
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
                            <div className="font-mono text-[10px] text-emerald-700 dark:text-emerald-400">
                              {d.qr_code || "—"}
                            </div>
                          </td>
                          <td className="p-3">
                            <span className="inline-block px-1.5 py-0.5 rounded border border-slate-200 dark:border-slate-700 text-[10px] font-bold">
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
                              <span className="block text-[10px] text-red-600 dark:text-red-400 max-w-[220px] mt-0.5">
                                {d.failure_reason}
                              </span>
                            )}
                            {d.status === "processing" && !isCash && (
                              <button
                                type="button"
                                disabled={refreshingDepositId === d.id}
                                onClick={() => void handleRefreshDeposit(d.id)}
                                className="mt-1 inline-flex items-center gap-1 text-[10px] font-bold text-slate-500 hover:text-slate-800 cursor-pointer"
                              >
                                <RefreshCw className={`w-3 h-3 ${refreshingDepositId === d.id ? "animate-spin" : ""}`} />
                                Check status
                              </button>
                            )}
                          </td>
                          <td className="p-3 font-mono text-[10px] text-slate-500">
                            {isCash ? d.cash_reference || "CASH_RECEIVED" : d.provider_txn_id || d.provider_status || "—"}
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
          )
        ) : payouts.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-400">No referral payouts recorded yet.</div>
        ) : (
          <>
            <div className="md:hidden divide-y divide-slate-100 dark:divide-slate-800 text-xs">
              {payouts.map((p) => (
                <div key={p.id} className="p-3.5 space-y-1.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-bold text-slate-800 dark:text-slate-100 truncate">
                        {p.referrer_name || p.referrer_code || p.referrer_id}
                      </div>
                      <div className="font-mono text-[10px] text-slate-400">
                        {p.referrer_code || "—"}{p.phone ? ` · ${formatPhone(p.phone, p.method)}` : ""}
                      </div>
                    </div>
                    <span className="font-bold text-slate-800 dark:text-slate-100 shrink-0">
                      {Number(p.amount_rwf).toLocaleString()} RWF
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-[10px] text-slate-500">
                    <span>{new Date(p.created_at).toLocaleString()}</span>
                    <span className="px-1.5 py-0.5 rounded border border-slate-200 dark:border-slate-700 font-bold">
                      {shortProvider(p.provider, p.method)}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-full border font-bold uppercase ${
                        depositStatusBadge[p.status] || depositStatusBadge.completed
                      }`}
                    >
                      {p.status || "completed"}
                    </span>
                  </div>
                </div>
              ))}
            </div>

            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-50 dark:bg-slate-800/70 text-[10px] uppercase tracking-wider text-slate-500 font-bold border-b border-slate-200 dark:border-slate-800">
                  <tr>
                    <th className="p-3">Date</th>
                    <th className="p-3">Referrer</th>
                    <th className="p-3">Method &amp; Phone</th>
                    <th className="p-3">Status</th>
                    <th className="p-3">Reference</th>
                    <th className="p-3 text-right">Amount</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {payouts.map((p) => (
                    <tr key={p.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                      <td className="p-3 whitespace-nowrap text-slate-500">
                        <div>{new Date(p.created_at).toLocaleString()}</div>
                        {p.paid_by && (
                          <div className="text-[10px] text-slate-400 truncate max-w-[170px]">{p.paid_by}</div>
                        )}
                      </td>
                      <td className="p-3">
                        <div className="font-bold text-slate-800 dark:text-slate-100">{p.referrer_name || "—"}</div>
                        <div className="font-mono text-[10px] text-emerald-700 dark:text-emerald-400">
                          {p.referrer_code || p.referrer_id}
                        </div>
                      </td>
                      <td className="p-3">
                        <span className="inline-block px-1.5 py-0.5 rounded border border-slate-200 dark:border-slate-700 text-[10px] font-bold">
                          {shortProvider(p.provider, p.method)}
                        </span>
                        {p.phone && (
                          <div className="font-mono text-[10px] text-slate-400 mt-0.5">{formatPhone(p.phone, p.method)}</div>
                        )}
                      </td>
                      <td className="p-3">
                        <span
                          className={`inline-block px-2 py-0.5 rounded-full border text-[10px] font-bold uppercase ${
                            depositStatusBadge[p.status] || depositStatusBadge.completed
                          }`}
                        >
                          {p.status || "completed"}
                        </span>
                      </td>
                      <td className="p-3 font-mono text-[10px] text-slate-500">
                        {p.provider_txn_id || p.reference || "—"}
                      </td>
                      <td className="p-3 text-right font-bold whitespace-nowrap text-slate-800 dark:text-slate-100">
                        {Number(p.amount_rwf).toLocaleString()} RWF
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>

      {/* CALLBACK URL BAR */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center gap-3">
        <h4 className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200 shrink-0">
          Callback URL
        </h4>
        <input
          type="text"
          readOnly
          value={callbackUrl}
          className="min-w-0 flex-1 px-3 py-2 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 font-mono text-[11px] text-slate-700 dark:text-slate-200"
        />
        <button
          type="button"
          onClick={() => void handleCopyCallback()}
          className="shrink-0 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-900 dark:bg-emerald-600 dark:hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer"
        >
          {copiedCallback ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
          {copiedCallback ? "Copied" : "Copy"}
        </button>
      </div>

      {/* ADD / EDIT PAYMENT API MODAL (never exposed inline) */}
      {apiModalOpen && (
        <div
          id="payment-api-modal"
          role="dialog"
          aria-modal="true"
          aria-label={editingApi ? `Edit ${editingApi.name}` : "Add Payment API"}
          className="fixed inset-0 z-50 bg-slate-900/70 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4 mi-fade-in"
        >
          <div className="bg-white dark:bg-slate-900 rounded-t-3xl sm:rounded-2xl max-w-2xl w-full max-h-[92vh] overflow-y-auto shadow-2xl border border-slate-200 dark:border-slate-800 p-5 sm:p-6 pb-safe mi-sheet-up">
            <div className="flex items-center justify-between gap-3 pb-4 border-b border-slate-100 dark:border-slate-800">
              <h3 className="text-base font-bold text-slate-800 dark:text-slate-100 flex items-center gap-2 uppercase tracking-wider">
                <KeyRound className="w-5 h-5 text-emerald-600 shrink-0" />
                <span>{editingApi ? `Edit Payment API` : "Add Payment API"}</span>
              </h3>
              <button
                type="button"
                onClick={closeApiModal}
                aria-label="Close modal"
                className="p-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {modalNotice && (
              <div
                className={`mt-4 px-3.5 py-2.5 rounded-xl text-xs font-semibold border flex items-start gap-2 ${
                  modalNotice.type === "ok"
                    ? "bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800"
                    : "bg-red-50 text-red-700 border-red-200 dark:bg-red-950/50 dark:text-red-300 dark:border-red-900"
                }`}
              >
                {modalNotice.type === "ok" ? (
                  <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                ) : (
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                )}
                <span>{modalNotice.text}</span>
              </div>
            )}

            <form id="payment-api-modal-form" onSubmit={handleSaveApi} className="mt-5 space-y-5">
              {/* Payment Provider Selector */}
              <div>
                <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 mb-2">
                  Payment Provider *
                </label>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {PROVIDER_CATALOG.map((p) => (
                    <button
                      key={p.id}
                      id={`api-provider-${p.id}`}
                      type="button"
                      onClick={() => handleSelectProvider(p.id)}
                      className={`px-3 py-2 rounded-xl border text-xs font-bold text-left transition-all cursor-pointer ${
                        formProvider === p.id
                          ? "border-emerald-600 bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 ring-2 ring-emerald-500/20"
                          : "border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800"
                      }`}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              </div>

              {formProvider === "custom" && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label
                      htmlFor="api-form-provider-label"
                      className="block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 mb-1.5"
                    >
                      Provider Name
                    </label>
                    <input
                      id="api-form-provider-label"
                      type="text"
                      maxLength={120}
                      value={formProviderLabel}
                      onChange={(e) => setFormProviderLabel(e.target.value)}
                      placeholder="e.g. Flutterwave, Paystack"
                      className="w-full px-3.5 py-2.5 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-xl text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="api-form-base-url"
                      className="block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 mb-1.5"
                    >
                      API Base URL *
                    </label>
                    <input
                      id="api-form-base-url"
                      type="url"
                      required
                      value={formBaseUrl}
                      onChange={(e) => setFormBaseUrl(e.target.value)}
                      placeholder="https://api.provider.com"
                      className="w-full px-3.5 py-2.5 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-xl text-sm font-mono focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    />
                  </div>
                </div>
              )}

              {/* Name + Active Switch */}
              <div className="grid grid-cols-1 sm:grid-cols-12 gap-4 items-end">
                <div className="sm:col-span-8">
                  <label
                    htmlFor="api-form-name"
                    className="block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 mb-1.5"
                  >
                    API Name *
                  </label>
                  <input
                    id="api-form-name"
                    type="text"
                    required
                    minLength={2}
                    maxLength={120}
                    value={formName}
                    onChange={(e) => setFormName(e.target.value)}
                    placeholder={`e.g. ${activeProviderMeta.label} Live`}
                    className="w-full px-3.5 py-2.5 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-xl text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                </div>
                <div className="sm:col-span-4 flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40">
                  <span className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200">
                    Active API
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={formIsActive}
                    disabled={Boolean(editingApi?.isActive)}
                    onClick={() => setFormIsActive((v) => !v)}
                    className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors cursor-pointer disabled:opacity-60 ${
                      formIsActive ? "bg-emerald-600" : "bg-slate-300 dark:bg-slate-700"
                    }`}
                  >
                    <span
                      className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${
                        formIsActive ? "translate-x-6" : "translate-x-1"
                      }`}
                    />
                  </button>
                </div>
              </div>

              {/* Environment */}
              <div>
                <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 mb-2">
                  Environment
                </label>
                <div className="grid grid-cols-2 gap-3">
                  <button
                    type="button"
                    onClick={() => {
                      setFormEnv("sandbox");
                      setTestResult(null);
                    }}
                    className={`text-left p-3.5 rounded-xl border transition-all cursor-pointer ${
                      formEnv === "sandbox"
                        ? "border-amber-500 bg-amber-50/70 dark:bg-amber-950/40 ring-2 ring-amber-500/20"
                        : "border-slate-200 dark:border-slate-800"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-bold text-slate-800 dark:text-slate-100">Sandbox</span>
                      {formEnv === "sandbox" && (
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-600 text-white">Selected</span>
                      )}
                    </div>
                    <div className="font-mono text-[10px] text-slate-500 mt-1 truncate">
                      {formBaseUrl.trim() || activeProviderMeta.sandboxUrl || "Custom endpoint"}
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setFormEnv("live");
                      setTestResult(null);
                    }}
                    className={`text-left p-3.5 rounded-xl border transition-all cursor-pointer ${
                      formEnv === "live"
                        ? "border-emerald-600 bg-emerald-50/70 dark:bg-emerald-950/40 ring-2 ring-emerald-500/20"
                        : "border-slate-200 dark:border-slate-800"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-bold text-slate-800 dark:text-slate-100">Live</span>
                      {formEnv === "live" && (
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-600 text-white">Selected</span>
                      )}
                    </div>
                    <div className="font-mono text-[10px] text-slate-500 mt-1 truncate">
                      {formBaseUrl.trim() || activeProviderMeta.liveUrl || "Custom endpoint"}
                    </div>
                  </button>
                </div>
              </div>

              {/* Service Switches */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="flex items-center justify-between gap-3 p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/40">
                  <span className="text-xs font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
                    <ArrowDownLeft className="w-4 h-4 text-emerald-600" />
                    Card Deposits
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={formDepositsEnabled}
                    onClick={() => setFormDepositsEnabled((v) => !v)}
                    className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors cursor-pointer ${
                      formDepositsEnabled ? "bg-emerald-600" : "bg-slate-300 dark:bg-slate-700"
                    }`}
                  >
                    <span
                      className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${
                        formDepositsEnabled ? "translate-x-6" : "translate-x-1"
                      }`}
                    />
                  </button>
                </div>

                <div className="flex items-center justify-between gap-3 p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/40">
                  <span className="text-xs font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
                    <ArrowUpRight className="w-4 h-4 text-blue-600" />
                    Referral Payouts
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={formEnabled}
                    onClick={() => setFormEnabled((v) => !v)}
                    className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors cursor-pointer ${
                      formEnabled ? "bg-emerald-600" : "bg-slate-300 dark:bg-slate-700"
                    }`}
                  >
                    <span
                      className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${
                        formEnabled ? "translate-x-6" : "translate-x-1"
                      }`}
                    />
                  </button>
                </div>
              </div>

              {/* Provider Credentials */}
              <div className="space-y-3">
                {activeProviderMeta.userLabel && (
                  <div>
                    <label
                      htmlFor="api-form-user"
                      className="block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 mb-1.5"
                    >
                      {activeProviderMeta.userLabel}
                    </label>
                    <input
                      id="api-form-user"
                      type="text"
                      value={formApiUser}
                      onChange={(e) => {
                        setFormApiUser(e.target.value);
                        setTestResult(null);
                      }}
                      placeholder={activeProviderMeta.userPlaceholder}
                      className="w-full px-3.5 py-2.5 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-xl text-sm font-mono focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    />
                  </div>
                )}

                <div>
                  <label
                    htmlFor="api-form-token"
                    className="block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 mb-1.5"
                  >
                    {activeProviderMeta.tokenLabel}
                  </label>
                  <div className="relative">
                    <input
                      id="api-form-token"
                      type={showToken ? "text" : "password"}
                      value={formToken}
                      onChange={(e) => {
                        setFormToken(e.target.value);
                        setTestResult(null);
                      }}
                      autoComplete="new-password"
                      spellCheck={false}
                      placeholder={
                        editingApi?.hasSavedToken
                          ? `Saved (${editingApi.tokenHint}) — leave blank to keep`
                          : activeProviderMeta.tokenPlaceholder
                      }
                      className="w-full pl-3.5 pr-11 py-2.5 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-xl text-sm font-mono focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    />
                    <button
                      type="button"
                      onClick={() => setShowToken((v) => !v)}
                      aria-label={showToken ? "Hide API key" : "Show API key"}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1.5 text-slate-400 hover:text-slate-600 cursor-pointer"
                    >
                      {showToken ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                {activeProviderMeta.secretLabel && (
                  <div>
                    <label
                      htmlFor="api-form-secret"
                      className="block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 mb-1.5"
                    >
                      {activeProviderMeta.secretLabel}
                    </label>
                    <div className="relative">
                      <input
                        id="api-form-secret"
                        type={showSecret ? "text" : "password"}
                        value={formApiSecret}
                        onChange={(e) => {
                          setFormApiSecret(e.target.value);
                          setTestResult(null);
                        }}
                        autoComplete="new-password"
                        spellCheck={false}
                        placeholder={
                          editingApi?.hasSavedSecret
                            ? `Saved (${editingApi.secretHint}) — leave blank to keep`
                            : activeProviderMeta.secretPlaceholder
                        }
                        className="w-full pl-3.5 pr-11 py-2.5 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-xl text-sm font-mono focus:outline-none focus:ring-2 focus:ring-emerald-500"
                      />
                      <button
                        type="button"
                        onClick={() => setShowSecret((v) => !v)}
                        aria-label={showSecret ? "Hide API secret" : "Show API secret"}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1.5 text-slate-400 hover:text-slate-600 cursor-pointer"
                      >
                        {showSecret ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Card Fee + API Fee % + SMS Messages */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label
                    htmlFor="api-form-subscription-fee"
                    className="block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 mb-1.5"
                  >
                    Card Fee (RWF) *
                  </label>
                  <input
                    id="api-form-subscription-fee"
                    type="number"
                    min={5}
                    max={1500000}
                    step={1}
                    required
                    value={formSubscriptionFee}
                    onChange={(e) => setFormSubscriptionFee(e.target.value)}
                    className="w-full px-3.5 py-2 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-xl text-sm font-bold focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                </div>
                <div>
                  <label
                    htmlFor="api-form-fee-percent"
                    className="block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 mb-1.5"
                  >
                    API Service Fee (%)
                  </label>
                  <input
                    id="api-form-fee-percent"
                    type="number"
                    min={0}
                    max={100}
                    step={0.01}
                    value={formFeePercent}
                    onChange={(e) => setFormFeePercent(e.target.value)}
                    className="w-full px-3.5 py-2 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-xl text-sm font-bold focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                </div>
                <div>
                  <label
                    htmlFor="api-form-deposit-message"
                    className="block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 mb-1.5"
                  >
                    Deposit SMS ({formDepositMessage.trim().length}/22)
                  </label>
                  <input
                    id="api-form-deposit-message"
                    type="text"
                    maxLength={22}
                    value={formDepositMessage}
                    onChange={(e) => setFormDepositMessage(e.target.value)}
                    className="w-full px-3.5 py-2 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                </div>
                <div>
                  <label
                    htmlFor="api-form-customer-message"
                    className="block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 mb-1.5"
                  >
                    Payout SMS ({formCustomerMessage.trim().length}/22)
                  </label>
                  <input
                    id="api-form-customer-message"
                    type="text"
                    maxLength={22}
                    value={formCustomerMessage}
                    onChange={(e) => setFormCustomerMessage(e.target.value)}
                    className="w-full px-3.5 py-2 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                </div>
              </div>

              {testResult && (
                <div
                  className={`rounded-xl border p-3 text-xs font-semibold ${
                    testResult.ok
                      ? "bg-emerald-50 border-emerald-200 text-emerald-800 dark:bg-emerald-950/40 dark:border-emerald-800 dark:text-emerald-300"
                      : "bg-red-50 border-red-200 text-red-700 dark:bg-red-950/40 dark:border-red-900 dark:text-red-300"
                  }`}
                >
                  {testResult.ok
                    ? `Connected (${testResult.env.toUpperCase()}${testResult.companyName ? ` · ${testResult.companyName}` : ""}) — Wallet: ${testResult.rwaBalance !== null && testResult.rwaBalance !== undefined ? `${Number(testResult.rwaBalance).toLocaleString()} RWF` : "—"}`
                    : testResult.error || "Connection test failed."}
                </div>
              )}

              <div className="flex flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center gap-2.5 pt-3 border-t border-slate-100 dark:border-slate-800">
                <button
                  id="api-form-save-btn"
                  type="submit"
                  disabled={modalBusy}
                  className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-sm disabled:opacity-50 cursor-pointer"
                >
                  <Save className="w-4 h-4" />
                  <span>{savingApi ? "Saving…" : editingApi ? "Update API" : "Save API"}</span>
                </button>
                <button
                  type="button"
                  disabled={modalBusy || !hasAnyModalToken}
                  onClick={() => void handleTestModal()}
                  className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 text-xs font-bold disabled:opacity-40 cursor-pointer"
                >
                  <Plug className="w-4 h-4" />
                  <span>{testingModal ? "Testing…" : "Test Connection"}</span>
                </button>
                {editingApi?.hasSavedToken && (
                  <button
                    type="button"
                    disabled={modalBusy}
                    onClick={() => void handleClearModalToken()}
                    className="sm:ml-auto inline-flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-xl border border-red-200 dark:border-red-900 bg-red-50/70 dark:bg-red-950/40 text-red-600 dark:text-red-400 text-xs font-bold cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Remove Token</span>
                  </button>
                )}
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ONLINE PDF PREVIEW MODAL */}
      {pdfPreviewUrl && (
        <div
          id="payments-pdf-modal"
          role="dialog"
          aria-modal="true"
          aria-label="Payments PDF Report Preview"
          className="fixed inset-0 bg-slate-900/75 backdrop-blur-sm z-50 flex items-center justify-center p-4 mi-fade-in"
        >
          <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-4xl w-full shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden flex flex-col max-h-[90vh]">
            <div className="p-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100 uppercase tracking-wider flex items-center gap-2">
                <FileText className="w-4 h-4 text-emerald-600" />
                <span>Payments Report Preview</span>
              </h3>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleDownloadPdf}
                  className="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-bold cursor-pointer flex items-center gap-1.5"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Download PDF</span>
                </button>
                <button
                  type="button"
                  onClick={handleClosePdfPreview}
                  className="px-3.5 py-2 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-lg text-xs font-bold cursor-pointer"
                >
                  Close
                </button>
              </div>
            </div>
            <div className="p-3 bg-slate-100 dark:bg-slate-950 flex-1 min-h-0">
              <iframe
                src={pdfPreviewUrl}
                title="Payments Report PDF Preview"
                className="w-full h-[68vh] rounded-xl bg-white border border-slate-200 dark:border-slate-800"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
