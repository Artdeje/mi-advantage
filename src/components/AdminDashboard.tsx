import React, { useState, useEffect, useRef } from "react";
import { useNavigate } from "react-router-dom";
import {
  db,
  getCustomerCardStatus,
  buildShopUrl,
  buildCardUrl,
  BUSINESS_TYPES,
  BUSINESS_TYPE_LABELS,
  DISCOUNT_SCOPES,
  DISCOUNT_SCOPE_LABELS,
} from "../lib/supabase";
import { getSupabase } from "../lib/supabaseClient";
import { safeDocumentHref } from "../lib/escapeHtml";
import { Shop, Customer, Sale, AuditLog, Customization, Admin, LocationItem } from "../types";
import { RWANDA_CITIES, RWANDA_PROVINCES, findRwandaProvince } from "../lib/rwandaCities";
import {
  Plus,
  Edit,
  Trash2,
  QrCode,
  Shield,
  Store,
  Users,
  BarChart3,
  Settings,
  Search,
  Download,
  Trash,
  CheckCircle2,
  SlidersHorizontal,
  ImageIcon,
  Palette,
  FileText,
  ArrowUpDown,
  Mail,
  Filter,
  Printer,


  RefreshCw,
  AlertTriangle,
  Wallet,
  UserPlus,
  UserMinus,
  Clock,
  XCircle,
  DollarSign,
  ShoppingBag,
  Tag,
  Lock,
  LogIn,
  LogOut,
  Eye,
  EyeOff,
  History,
  ChevronLeft,
  ChevronRight,
  Menu,
  MapPin,
  X,
} from "./AdminIcons";
import { Banknote, Smartphone, ArrowLeft, Phone } from "lucide-react";
import {
  BarChart,
  Bar,
  LineChart,
  Line,
  PieChart,
  Pie,
  Cell,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ResponsiveContainer,
} from "recharts";
import { jsPDF } from "jspdf";
import autoTable from "jspdf-autotable";
import { readImageAsDataUrl } from "../lib/imageUtil";
import { useLiveRefresh } from "../lib/useLiveRefresh";
import { QRCodeCanvas } from "qrcode.react";
import ThemeToggle from "./ThemeToggle";
import LiveBadge from "./LiveBadge";
import CircularLoader from "./CircularLoader";
import ReferralsPanel, { ReferralMetricsStrip } from "./ReferralsPanel";
import PaymentApiSettings from "./PaymentApiSettings";
import SmtpSettingsCard from "./SmtpSettingsCard";
import ShopCounterQr, { downloadShopQrSvg, printShopQrSvg } from "./ShopCounterQr";
import {
  MemberCard,
  deriveCardBrand,
  deriveCardNumber,
  formatCardExpiry,
  cardQrImageUrl,
  buildCardFrontSvg,
  buildCardBackSvg,
  BrandMonogram,
  type CardFace,
} from "./MemberCard";
import {
  resolveCardLabels,
  cardLabelUpdates,
  DEFAULT_CARD_LABELS,
  type CardLabels,
} from "../lib/cardLabels";

// Constants for charts
const COLORS = [
  "#10b981",
  "#3b82f6",
  "#f59e0b",
  "#8b5cf6",
  "#ec4899",
  "#06b6d4",
];

// Neutral fallback used by the Branding tab's live card preview when no members exist yet.
const CARD_PREVIEW_CUSTOMER: Customer = {
  id: "card-preview",
  name: "",
  phone: "",
  qr_code: "",
  created_at: "",
};

// --- Live-refresh helpers -------------------------------------------------

// Append only rows we have never seen, keeping the list in created_at order.
function mergeNewRows<T extends { id: string; created_at?: string }>(
  prev: T[],
  incoming: T[],
  desc = true,
): T[] {
  if (!incoming.length) return prev;
  const seen = new Set(prev.map((r) => r.id));
  const fresh = incoming.filter((r) => !seen.has(r.id));
  if (!fresh.length) return prev;
  const out = [...fresh, ...prev];
  out.sort((a, b) =>
    desc
      ? String(b.created_at || "").localeCompare(String(a.created_at || ""))
      : String(a.created_at || "").localeCompare(String(b.created_at || "")),
  );
  return out;
}

// Cheap fingerprint used to skip setState when a poll returned identical data.
function rowsKey<T extends { id: string }>(rows: T[], fields: (keyof T)[]): string {
  return rows
    .map((r) => [r.id, ...fields.map((f) => String((r as any)[f] ?? ""))].join(":"))
    .join("|");
}

const SALES_KEY_FIELDS: (keyof Sale)[] = [
  "amount_before_discount",
  "discount_percent",
  "discount_applied",
  "final_amount",
  "customer_name",
];
const SHOP_KEY_FIELDS: (keyof Shop)[] = [
  "shop_name",
  "discount_percent",
  "status",
  "business_type",
  "discount_scope",
  "location",
  "profile_picture",
  "description",
];
const CUSTOMER_KEY_FIELDS: (keyof Customer)[] = [
  "name",
  "phone",
  "email",
  "referee_number",
  "card_status",
  "valid_until",
  "credit_status",
  "subscription_status",
];
const LOG_KEY_FIELDS: (keyof AuditLog)[] = ["action", "details"];

// One editable branding feature: read-only until its pencil button is clicked,
// then the fields unlock and a Save action appears. Every save is routed
// through a confirmation dialog before it reaches the database.
function BrandingSection({
  title,
  editing,
  onEdit,
  onCancel,
  onSave,
  children,
  className = "",
}: {
  title: string;
  description?: string;
  editing: boolean;
  onEdit: () => void;
  onCancel: () => void;
  onSave: () => void;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section
      className={`rounded-2xl border p-4 transition-colors ${
        editing
          ? "border-emerald-300 dark:border-emerald-700 bg-emerald-50/40 dark:bg-emerald-950/10"
          : "border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/40"
      } ${className}`}
    >
      <div className="flex items-start justify-between gap-3 mb-3">
        <div className="min-w-0">
          <h4 className="text-sm font-bold text-slate-700 dark:text-slate-200">{title}</h4>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {editing ? (
            <span className="text-[10px] font-bold uppercase tracking-wider text-emerald-600 dark:text-emerald-400">
              Editing
            </span>
          ) : (
            <button
              type="button"
              onClick={onEdit}
              aria-label={`Edit ${title}`}
              title={`Edit ${title}`}
              className="p-2 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-500 dark:text-slate-300 hover:text-emerald-600 dark:hover:text-emerald-400 hover:border-emerald-400 dark:hover:border-emerald-600 cursor-pointer transition-colors"
            >
              <Edit className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>
      <fieldset
        disabled={!editing}
        className={`min-w-0 border-0 p-0 m-0 transition-opacity ${
          editing ? "opacity-100" : "opacity-70"
        }`}
      >
        {children}
      </fieldset>
      {editing && (
        <div className="flex items-center justify-end gap-2 mt-3">
          <button
            type="button"
            onClick={onCancel}
            className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 text-[10px] font-bold uppercase tracking-wider cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onSave}
            className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[10px] font-bold uppercase tracking-wider cursor-pointer transition-colors"
          >
            Save
          </button>
        </div>
      )}
    </section>
  );
}

export default function AdminDashboard({
  onCustomizationChange,
  onLogout,
  onReady,
}: {
  onCustomizationChange?: () => void;
  onLogout?: () => void;
  onReady?: () => void;
}) {
  const navigate = useNavigate();

  // Determine initial tab from URL path
  const getInitialTab = () => {
    const path = window.location.pathname;
    if (path.includes("/admins")) return "admins";
    if (path.includes("/partners")) return "shops";
    if (path.includes("/customers")) return "qrs";
    if (path.includes("/referrers")) return "referrers";
    if (path.includes("/geolocation")) return "geolocation";
    if (path.includes("/reports")) return "reports";
    if (path.includes("/customize")) return "customization";
    if (path.includes("/payments")) return "payments";
    if (path.includes("/logs")) return "audits";
    return "analytics";
  };

  // Navigation Tabs inside Admin
  const [activeTab, setActiveTab] = useState<
    | "analytics"
    | "shops"
    | "qrs"
    | "referrers"
    | "geolocation"
    | "reports"
    | "customization"
    | "payments"
    | "audits"
    | "admins"
  >(getInitialTab());

  // DB States
  const [shops, setShops] = useState<Shop[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [sales, setSales] = useState<Sale[]>([]);
  const [logs, setLogs] = useState<AuditLog[]>([]);
  const [locations, setLocations] = useState<LocationItem[]>([]);
  const [customization, setCustomization] = useState<Customization | null>(
    null,
  );
  const [adminsList, setAdminsList] = useState<Admin[]>([]);
  const [currentAdminRole, setCurrentAdminRole] = useState<'super_admin' | 'admin' | 'manager'>('admin');
  const [initialLoading, setInitialLoading] = useState(true);

  // Geolocation CRUD Form states (modal protected)
  const [geoModalOpen, setGeoModalOpen] = useState(false);
  const [isEditingLocation, setIsEditingLocation] = useState<string | null>(null);
  const [geoCityChoice, setGeoCityChoice] = useState<string>(RWANDA_CITIES[0]?.name || "Kigali");
  const [geoCustomName, setGeoCustomName] = useState("");
  const [geoProvince, setGeoProvince] = useState<string>(RWANDA_CITIES[0]?.province || "Kigali City");
  const [geoIsActive, setGeoIsActive] = useState(true);
  const [geoMsg, setGeoMsg] = useState("");
  const [geoListMsg, setGeoListMsg] = useState("");
  const [geoSaving, setGeoSaving] = useState(false);

  // Analytics Location Card Usage Performance Modal
  const [locationPerfModalOpen, setLocationPerfModalOpen] = useState(false);
  const [focusedLocationName, setFocusedLocationName] = useState<string | null>(null);

  // Admin Account CRUD Form state (hidden modal unless Add/Edit is triggered)
  const [adminModalOpen, setAdminModalOpen] = useState(false);
  const [smtpModalOpen, setSmtpModalOpen] = useState(false);
  const [isEditingAdmin, setIsEditingAdmin] = useState<string | null>(null); // admin ID or null for creation
  const [adminFormName, setAdminFormName] = useState("");
  const [adminFormEmail, setAdminFormEmail] = useState("");
  const [adminFormPassword, setAdminFormPassword] = useState("");
  const [adminFormRole, setAdminFormRole] = useState<'super_admin' | 'admin' | 'manager'>('admin');
  const [adminMsg, setAdminMsg] = useState("");
  const [adminListMsg, setAdminListMsg] = useState<{ type: "ok" | "warn" | "err"; text: string } | null>(null);
  const [resendingAdminEmail, setResendingAdminEmail] = useState<string | null>(null);



  // Shop Form CRUD states
  const [isEditingShop, setIsEditingShop] = useState<string | null>(null); // shop ID or null for creation
  const [shopName, setShopName] = useState("");
  const [shopDiscount, setShopDiscount] = useState<number | "">("");
  const [shopEmail, setShopEmail] = useState("");
  const [shopDescription, setShopDescription] = useState("");
  const [shopBusinessType, setShopBusinessType] = useState("retail");
  const [shopDiscountScope, setShopDiscountScope] = useState("all");
  const [shopLocation, setShopLocation] = useState("");
  const [shopPassword, setShopPassword] = useState("");
  const [shopMsg, setShopMsg] = useState("");

  // Customer Form states (Admin custom generation)
  const [isEditingCustomer, setIsEditingCustomer] = useState<string | null>(
    null,
  ); // customer ID or null for creation
  const [custName, setCustName] = useState("");
  const [custEmail, setCustEmail] = useState("");
  const [custPhone, setCustPhone] = useState("");
  const [custValidUntil, setCustValidUntil] = useState(() =>
    new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString().split("T")[0],
  );
  const [custValidTime, setCustValidTime] = useState("");
  const [custReferee, setCustReferee] = useState("");
  const [custPin, setCustPin] = useState("");
  const [custMsg, setCustMsg] = useState("");
  const [cardDepositConfig, setCardDepositConfig] = useState<{
    loaded: boolean;
    enabled: boolean;
    env: "sandbox" | "live";
    amount_rwf: number;
    providers: {
      provider: string;
      displayName: string;
      status: string;
      minAmount?: number;
      maxAmount?: number;
      ussdCode?: string;
    }[];
  }>({ loaded: false, enabled: false, env: "live", amount_rwf: 1000, providers: [] });
  const [custPaymentMethod, setCustPaymentMethod] = useState<"cash" | "pawapay">("pawapay");
  const custPaymentMethodEditedRef = useRef(false);
  const [custCashRef, setCustCashRef] = useState("");
  const [custPayerPhone, setCustPayerPhone] = useState("");
  const [custPayerPhoneEdited, setCustPayerPhoneEdited] = useState(false);
  const [custProvider, setCustProvider] = useState("");
  const [custSubmitting, setCustSubmitting] = useState(false);
  const [custCheckingStatus, setCustCheckingStatus] = useState(false);
  const [adminPendingDeposit, setAdminPendingDeposit] = useState<{
    deposit_id: string;
    status: "processing" | "failed" | "completed";
    provider_status: string;
    amount_rwf: number;
    phone: string;
    provider: string;
    provider_name: string;
    ussd_code: string;
    env: string;
    message?: string;
  } | null>(null);
  const [adminCreatedCard, setAdminCreatedCard] = useState<{
    customer: Customer;
    payment_method: "pawapay" | "cash";
    amount_rwf: number;
    ref: string;
  } | null>(null);
  const adminDepositPollBusyRef = useRef(false);
  const [adminDepositStartedAt, setAdminDepositStartedAt] = useState<number | null>(null);
  const [adminDepositSecondsLeft, setAdminDepositSecondsLeft] = useState(120);
  const [adminDepositTimedOut, setAdminDepositTimedOut] = useState(false);

  // Filtering & Sorting for Customer Cards
  const [custSearchTerm, setCustSearchTerm] = useState("");
  const [custFilterStatus, setCustFilterStatus] = useState<
    "all" | "active" | "expired"
  >("all");
  const [custSortBy, setCustSortBy] = useState<
    "name_asc" | "name_desc" | "code_asc" | "expiry_soon"
  >("name_asc");

  // Customization inputs
  const [titleInput, setTitleInput] = useState("");
  const [subtitleInput, setSubtitleInput] = useState("");
  // Scan terminal heading fields
  const [scanTitleInput, setScanTitleInput] = useState("");
  const [scanSubtitleInput, setScanSubtitleInput] = useState("");
  const [themeInput, setThemeInput] = useState<
    "green" | "teal" | "emerald" | "dark-green" | "blue"
  >("green");
  const [logoInput, setLogoInput] = useState("");
  const [faviconInput, setFaviconInput] = useState("");
  // Member card branding fields
  const [cardBrandInput, setCardBrandInput] = useState("");
  const [cardWordmarkInput, setCardWordmarkInput] = useState("");
  const [cardLogoInput, setCardLogoInput] = useState("");
  // Copy printed on the card faces (persisted through the card label columns).
  const [cardFrontTitleInput, setCardFrontTitleInput] = useState(DEFAULT_CARD_LABELS.frontTitle);
  const [cardFrontSubtitleInput, setCardFrontSubtitleInput] = useState(DEFAULT_CARD_LABELS.frontSubtitle);
  const [cardBackTitleInput, setCardBackTitleInput] = useState(DEFAULT_CARD_LABELS.backTitle);
  const [cardBackSubtitleInput, setCardBackSubtitleInput] = useState(DEFAULT_CARD_LABELS.backSubtitle);
  const [cardBackHelpInput, setCardBackHelpInput] = useState(DEFAULT_CARD_LABELS.backHelp);
  const [cardBackExpiryInput, setCardBackExpiryInput] = useState(DEFAULT_CARD_LABELS.backExpiryLabel);
  const [cardEditFace, setCardEditFace] = useState<CardFace>("front");
  const [h1Input, setH1Input] = useState("");
  const [h2Input, setH2Input] = useState("");
  const [pInput, setPInput] = useState("");
  // Landing page background
  const [homeBgType, setHomeBgType] = useState<"none" | "image" | "gradient">("none");
  const [homeBgValue, setHomeBgValue] = useState("");
  const [loginHeading, setLoginHeading] = useState("");
  const [loginSubtext, setLoginSubtext] = useState("");
  const [signupHeading, setSignupHeading] = useState("");
  const [signupSubtext, setSignupSubtext] = useState("");
  const [footerText, setFooterText] = useState("");
  const [footerSubtext, setFooterSubtext] = useState("");
  const [pdfPreviewUrl, setPdfPreviewUrl] = useState<string | null>(null);
  const [pdfPreviewFilename, setPdfPreviewFilename] = useState<string>("mi-advantage-report.pdf");
  const [pdfPreviewTitle, setPdfPreviewTitle] = useState<string>("PDF Preview");
  const pdfBlobUrlRef = useRef<string | null>(null);

  const closePdfPreview = () => {
    if (pdfBlobUrlRef.current) {
      URL.revokeObjectURL(pdfBlobUrlRef.current);
      pdfBlobUrlRef.current = null;
    }
    setPdfPreviewUrl(null);
  };

  const openPdfPreview = (blob: Blob, filename: string, title: string) => {
    if (pdfBlobUrlRef.current) {
      URL.revokeObjectURL(pdfBlobUrlRef.current);
      pdfBlobUrlRef.current = null;
    }
    const url = URL.createObjectURL(blob);
    pdfBlobUrlRef.current = url;
    setPdfPreviewFilename(filename);
    setPdfPreviewTitle(title);
    setPdfPreviewUrl(url);
  };

  useEffect(() => {
    return () => {
      if (pdfBlobUrlRef.current) {
        URL.revokeObjectURL(pdfBlobUrlRef.current);
        pdfBlobUrlRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!pdfPreviewUrl) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closePdfPreview();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pdfPreviewUrl]);
  const [brandingMsg, setBrandingMsg] = useState("");
  // Full branding colors & typography
  const [primaryColor, setPrimaryColor] = useState("#059669");
  const [secondaryColor, setSecondaryColor] = useState("#0d9488");
  const [accentColor, setAccentColor] = useState("#f59e0b");
  const [bgColor, setBgColor] = useState("#f8fafc");
  const [fontFamily, setFontFamily] = useState("Inter");
  const [headingFont, setHeadingFont] = useState("Space Grotesk");
  const [loginBgType, setLoginBgType] = useState("gradient");
  const [loginBgValue, setLoginBgValue] = useState("linear-gradient(135deg, #f8fafc 0%, #ecfdf5 100%)");
  const [customCss, setCustomCss] = useState("");

  // Branding edit mode: which feature card is unlocked, and the pending save
  // waiting for the confirmation dialog.
  const [editingBrandingSection, setEditingBrandingSection] = useState<string | null>(null);
  const [pendingBrandingSave, setPendingBrandingSave] = useState<{
    label: string;
    run: () => Promise<boolean>;
  } | null>(null);

  // Selected customer for card download preview modal
  const [selectedCardCustomer, setSelectedCardCustomer] =
    useState<Customer | null>(null);

  // Which side of the member card is shown in the preview modal
  const [cardFace, setCardFace] = useState<CardFace>("front");

  // Card branding (shared by both faces of the card)
  const cardBrand = deriveCardBrand(customization?.title, customization?.card_brand);
  const cardWordmark = (customization?.card_wordmark || customization?.title || "").trim();
  const cardLogoUrl = customization?.card_logo_url || "";
  const systemLogoUrl = customization?.logo_url || "";
  const cardLabels = resolveCardLabels(customization);

  // Filtering & Sorting for Sales Reports
  const [filterShopId, setFilterShopId] = useState("");
  const [filterPeriod, setFilterPeriod] = useState<
    "all" | "daily" | "monthly" | "quarterly" | "annually" | "custom"
  >("all");
  const [sortBy, setSortBy] = useState<"date" | "alphabetical" | "amount">(
    "date",
  );
  const [customFromDate, setCustomFromDate] = useState("");
  const [customToDate, setCustomToDate] = useState("");

  // Load all admin data — one parallel round-trip instead of six sequential
  // ones (each server hop costs ~0.5s, so sequential awaits stacked ~3s).
  // Datasets load INDEPENDENTLY (like the public partners list): a failed /
  // unauthorized call can no longer blank the whole dashboard.
  const loadData = async () => {
    const [settled, stillValid] = await Promise.all([
      Promise.allSettled([
        db.getShops(),
        db.getCustomers(),
        db.getSales(),
        db.getAuditLogs(),
        db.getCustomization(),
        db.getAdmins(),
        db.getLocations(true),
      ]),
      getSupabase().validateSession(),
    ]);

    const val = <T,>(r: PromiseSettledResult<T[]>, fallback: T[]) =>
      r.status === "fulfilled" && r.value ? r.value : fallback;
    const custList = settled[4].status === "fulfilled" && settled[4].value
      ? settled[4].value
      : null;

    setShops(val(settled[0], []));
    setCustomers(val(settled[1], []));
    setSales(val(settled[2], []));
    setLogs(val(settled[3], []));
    setAdminsList(val(settled[5], []));
    setLocations(val(settled[6], []));

    const currentCust = custList ?? ({} as Customization);
    setCustomization(custList);

    const authUser = db.currentUser;
    setCurrentAdminRole((authUser?.admin_role as 'super_admin' | 'admin' | 'manager') || 'admin');

    // Seed form customizations
    setTitleInput(currentCust.title || "");
    setSubtitleInput(currentCust.subtitle || "");
    setScanTitleInput(currentCust.scan_title || "");
    setScanSubtitleInput(currentCust.scan_subtitle || "");
    setThemeInput(currentCust.theme_color || "green");
    setLogoInput(currentCust.logo_url || "");
    setFaviconInput(currentCust.favicon_url || "");
    setCardBrandInput(currentCust.card_brand || "");
    setCardWordmarkInput(currentCust.card_wordmark || "");
    setCardLogoInput(currentCust.card_logo_url || "");
    const cardCopy = resolveCardLabels(currentCust);
    setCardFrontTitleInput(cardCopy.frontTitle);
    setCardFrontSubtitleInput(cardCopy.frontSubtitle);
    setCardBackTitleInput(cardCopy.backTitle);
    setCardBackSubtitleInput(cardCopy.backSubtitle);
    setCardBackHelpInput(cardCopy.backHelp);
    setCardBackExpiryInput(cardCopy.backExpiryLabel);
    setH1Input(currentCust.home_h1 || "");
    setH2Input(currentCust.home_h2 || "");
    setPInput(currentCust.home_p || "");
    setLoginHeading(currentCust.login_heading || "");
    setLoginSubtext(currentCust.login_subtext || "");
    setSignupHeading(currentCust.signup_heading || "");
    setSignupSubtext(currentCust.signup_subtext || "");

    // Seed footer values
    setFooterText(currentCust.footer_text || "");
    setFooterSubtext(currentCust.footer_subtext || "");

    // Seed landing page background
    setHomeBgType(currentCust.home_background_type || "none");
    setHomeBgValue(currentCust.home_background_value || "");

    // Seed full branding values
    setPrimaryColor(currentCust.primary_color || "#059669");
    setSecondaryColor(currentCust.secondary_color || "#0d9488");
    setAccentColor(currentCust.accent_color || "#f59e0b");
    setBgColor(currentCust.background_color || "#f8fafc");
    setFontFamily(currentCust.font_family || "Inter");
    setHeadingFont(currentCust.heading_font || "Space Grotesk");
    setLoginBgType(currentCust.login_background_type || "gradient");
    setLoginBgValue(currentCust.login_background_value || "linear-gradient(135deg, #f8fafc 0%, #ecfdf5 100%)");
    setCustomCss(currentCust.custom_css || "");

    // If the server session died (expiry / restart), the authenticated
    // panels would stay silently empty — recover by returning to login.
    if (!stillValid) {
      db.currentUser = null;
      onLogout?.();
    }
    setInitialLoading(false);
  };

  // --- Live polling (2s) -------------------------------------------------
  // Polls the active tab's lightweight projection every 2 seconds so inserts,
  // edits, status changes, and deletions all appear promptly without ever
  // overwriting unsaved form inputs or flashing spinners.
  const refreshLive = async () => {
    const mergeShops = (incoming: Shop[]) => {
      setShops((prev) => {
        const merged = incoming.map((row) => {
          const existing = prev.find((p) => p.id === row.id);
          return existing ? { ...existing, ...row } : row;
        });
        return rowsKey(prev, SHOP_KEY_FIELDS) === rowsKey(merged, SHOP_KEY_FIELDS)
          ? prev
          : merged;
      });
    };

    const mergeCustomers = (incoming: Customer[]) => {
      setCustomers((prev) => {
        const merged = incoming.map((row) => {
          const existing = prev.find((p) => p.id === row.id);
          return existing ? { ...existing, ...row } : row;
        });
        return rowsKey(prev, CUSTOMER_KEY_FIELDS) === rowsKey(merged, CUSTOMER_KEY_FIELDS)
          ? prev
          : merged;
      });
    };

    const mergeSales = (incoming: Sale[]) => {
      setSales((prev) =>
        rowsKey(prev, SALES_KEY_FIELDS) === rowsKey(incoming, SALES_KEY_FIELDS)
          ? prev
          : incoming,
      );
    };

    const mergeLocations = (incoming: LocationItem[]) => {
      setLocations((prev) =>
        JSON.stringify(prev) === JSON.stringify(incoming) ? prev : incoming,
      );
    };

    if (activeTab === "analytics") {
      const [salesR, custR, shopR, locR] = await Promise.allSettled([
        db.getSales(),
        db.getCustomersLite(),
        db.getShopsLite(),
        db.getLocations(true),
      ]);
      if (salesR.status === "fulfilled") mergeSales(salesR.value);
      if (custR.status === "fulfilled") mergeCustomers(custR.value);
      if (shopR.status === "fulfilled") mergeShops(shopR.value);
      if (locR.status === "fulfilled") mergeLocations(locR.value);
      return;
    }

    if (activeTab === "shops") {
      const [shopR, locR] = await Promise.allSettled([
        db.getShopsLite(),
        db.getLocations(true),
      ]);
      if (shopR.status === "fulfilled") mergeShops(shopR.value);
      if (locR.status === "fulfilled") mergeLocations(locR.value);
      return;
    }

    if (activeTab === "geolocation") {
      const [locR, shopR, salesR] = await Promise.allSettled([
        db.getLocations(true),
        db.getShopsLite(),
        db.getSales(),
      ]);
      if (locR.status === "fulfilled") mergeLocations(locR.value);
      if (shopR.status === "fulfilled") mergeShops(shopR.value);
      if (salesR.status === "fulfilled") mergeSales(salesR.value);
      return;
    }

    if (activeTab === "qrs" || activeTab === "referrers") {
      mergeCustomers(await db.getCustomersLite());
      return;
    }

    if (activeTab === "audits") {
      const incoming = await db.getAuditLogs();
      setLogs((prev) =>
        rowsKey(prev, LOG_KEY_FIELDS) === rowsKey(incoming, LOG_KEY_FIELDS)
          ? prev
          : incoming,
      );
      return;
    }

    if (activeTab === "admins") {
      const incoming = await db.getAdmins();
      setAdminsList((prev) =>
        JSON.stringify(prev) === JSON.stringify(incoming) ? prev : incoming,
      );
      return;
    }

    if (activeTab === "reports") {
      const [salesR, shopR] = await Promise.allSettled([db.getSales(), db.getShopsLite()]);
      if (salesR.status === "fulfilled") mergeSales(salesR.value);
      if (shopR.status === "fulfilled") mergeShops(shopR.value);
    }
    // "customization" skips re-seeding form fields so unsaved edits are never overwritten;
    // "payments" has its own 2-second deposit log live sync inside PaymentApiSettings.
  };

  const hasLoadedInitiallyRef = useRef(false);
  useEffect(() => {
    if (!hasLoadedInitiallyRef.current) {
      hasLoadedInitiallyRef.current = true;
      loadData().catch((err) => {
        console.error("AdminDashboard initial load error:", err);
        setInitialLoading(false);
      });
      return;
    }
    // Subsequent tab switches stay instant: run the tab's lightweight sync
    // instead of firing a 7-query full reload burst on top of 2s polling.
    if (activeTab !== "customization" && activeTab !== "payments" && activeTab !== "referrers") {
      void refreshLive().catch(() => { /* next 2s tick recovers */ });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab]);

  useEffect(() => {
    if (!initialLoading) onReady?.();
  }, [initialLoading, onReady]);

  // Keep the active tab in sync with the URL on deep links and browser Back/Forward.
  useEffect(() => {
    const syncTabFromUrl = () => setActiveTab(getInitialTab());
    syncTabFromUrl();
    window.addEventListener("hashchange", syncTabFromUrl);
    window.addEventListener("popstate", syncTabFromUrl);
    return () => {
      window.removeEventListener("hashchange", syncTabFromUrl);
      window.removeEventListener("popstate", syncTabFromUrl);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Handle Create / Update Shop
  const handleSaveShop = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!shopName || !shopDiscount || !shopEmail) {
      setShopMsg("Please fill in all standard fields.");
      return;
    }

    setShopMsg("");
    try {
      if (isEditingShop) {
        // Update
        const { error } = await db.updateShop(isEditingShop, {
          shop_name: shopName,
          discount_percent: Number(shopDiscount),
          email: shopEmail,
          description: shopDescription.trim(),
          business_type: shopBusinessType,
          discount_scope: shopDiscountScope,
          location: shopLocation.trim(),
          ...(shopPassword ? { password: shopPassword } : {}),
        });
        if (error) {
          setShopMsg(error);
        } else {
          resetShopForm();
          await loadData();
          flashShopListMsg("Shop updated successfully!");
        }
      } else {
        // Create
        if (!shopPassword) {
          setShopMsg("Password is required for new shops.");
          return;
        }
        const { error } = await db.createShop(
          shopName,
          Number(shopDiscount),
          shopEmail,
          shopPassword,
          shopDescription,
          shopBusinessType,
          shopDiscountScope,
          shopLocation,
        );
        if (error) {
          setShopMsg(error);
        } else {
          resetShopForm();
          await loadData();
          flashShopListMsg("New shop registered successfully!");
        }
      }
    } catch {
      setShopMsg("Error performing operation.");
    }
  };

  const resetShopForm = () => {
    setIsEditingShop(null);
    setShopName("");
    setShopDiscount("");
    setShopEmail("");
    setShopPassword("");
    setShopDescription("");
    setShopBusinessType("retail");
    setShopDiscountScope("all");
    setShopLocation("");
    setShopModalOpen(false);
  };

  const handleEditShopClick = (shop: Shop) => {
    setIsEditingShop(shop.id);
    setShopName(shop.shop_name);
    setShopDiscount(shop.discount_percent);
    setShopEmail(shop.email);
    setShopPassword(""); // leave blank unless changing
    setShopDescription(shop.description || "");
    setShopBusinessType(shop.business_type || "retail");
    setShopDiscountScope(shop.discount_scope || "all");
    setShopLocation(shop.location || "");
    setShopModalOpen(true);
  };

  const handleDeleteShopClick = async (id: string) => {
    if (
      confirm(
        "Are you sure you want to delete this partner shop? All matching credentials will be revoked.",
      )
    ) {
      await db.deleteShop(id);
      await loadData();
      flashShopListMsg("Partner shop deleted.");
    }
  };

  // --- Geolocation CRUD (Rwandan Cities) ---
  const flashGeoListMsg = (msg: string) => {
    setGeoListMsg(msg);
    setTimeout(() => setGeoListMsg(""), 5000);
  };

  const resetGeoForm = () => {
    setIsEditingLocation(null);
    const firstUnused = RWANDA_CITIES.find(
      (c) => !locations.some((l) => l.name.toLowerCase() === c.name.toLowerCase()),
    );
    const initialProvince = firstUnused?.province || RWANDA_PROVINCES[0] || "Kigali City";
    const citiesInProvince = RWANDA_CITIES.filter((c) => c.province === initialProvince);
    const firstUnusedInProv = citiesInProvince.find(
      (c) => !locations.some((l) => l.name.toLowerCase() === c.name.toLowerCase()),
    );
    const fallback = firstUnusedInProv || citiesInProvince[0];
    setGeoProvince(initialProvince);
    setGeoCityChoice(fallback ? fallback.name : "__custom__");
    setGeoCustomName("");
    setGeoIsActive(true);
    setGeoMsg("");
    setGeoModalOpen(false);
  };

  const openAddLocationModal = () => {
    resetGeoForm();
    setGeoModalOpen(true);
  };

  const openEditLocationModal = (loc: LocationItem) => {
    setIsEditingLocation(loc.id);
    const preset = RWANDA_CITIES.find(
      (c) => c.name.toLowerCase() === loc.name.trim().toLowerCase(),
    );
    if (preset) {
      setGeoProvince(loc.province || preset.province);
      setGeoCityChoice(preset.name);
      setGeoCustomName("");
    } else {
      setGeoProvince(loc.province || findRwandaProvince(loc.name) || RWANDA_PROVINCES[0]);
      setGeoCityChoice("__custom__");
      setGeoCustomName(loc.name);
    }
    setGeoIsActive(loc.is_active !== false);
    setGeoMsg("");
    setGeoModalOpen(true);
  };

  const handleGeoProvinceChange = (prov: string) => {
    setGeoProvince(prov);
    const citiesInProv = RWANDA_CITIES.filter((c) => c.province === prov);
    if (citiesInProv.length === 0) {
      setGeoCityChoice("__custom__");
      return;
    }
    const nextCity =
      (!isEditingLocation
        ? citiesInProv.find(
            (c) => !locations.some((l) => l.name.toLowerCase() === c.name.toLowerCase()),
          )
        : null) || citiesInProv[0];
    setGeoCityChoice(nextCity ? nextCity.name : "__custom__");
    setGeoCustomName("");
  };

  const handleGeoCityChoiceChange = (val: string) => {
    setGeoCityChoice(val);
    if (val === "__custom__") {
      return;
    }
    const prov = findRwandaProvince(val);
    if (prov) setGeoProvince(prov);
  };

  const handleSaveLocation = async (e: React.FormEvent) => {
    e.preventDefault();
    const cityName = (geoCityChoice === "__custom__" ? geoCustomName : geoCityChoice).trim();
    if (!cityName) {
      setGeoMsg("City name is required.");
      return;
    }
    setGeoMsg("");
    setGeoSaving(true);
    try {
      if (isEditingLocation) {
        const { error } = await db.updateLocation(isEditingLocation, {
          name: cityName,
          province: geoProvince.trim(),
          is_active: geoIsActive,
        });
        if (error) {
          setGeoMsg(error);
        } else {
          resetGeoForm();
          setLocations(await db.getLocations(true));
          await loadData();
          flashGeoListMsg(`Updated ${cityName}.`);
        }
      } else {
        const { error } = await db.createLocation({
          name: cityName,
          province: geoProvince.trim(),
          is_active: geoIsActive,
        });
        if (error) {
          setGeoMsg(error);
        } else {
          resetGeoForm();
          setLocations(await db.getLocations(true));
          flashGeoListMsg(`Added ${cityName}.`);
        }
      }
    } catch {
      setGeoMsg("Failed to save city.");
    } finally {
      setGeoSaving(false);
    }
  };

  const handleDeleteLocationClick = async (loc: LocationItem) => {
    if (!confirm(`Delete city "${loc.name}"?`)) return;
    const { success, error } = await db.deleteLocation(loc.id);
    if (success) {
      setLocations(await db.getLocations(true));
      flashGeoListMsg(`Deleted ${loc.name}.`);
    } else if (error) {
      flashGeoListMsg(error);
    }
  };

  const handleApproveShop = async (id: string) => {
    if (
      confirm(
        "Approve this shop application? The shop will be notified by email and gain sign-in access.",
      )
    ) {
      const { success, error } = await db.approveShop(id);
      if (success) {
        alert("Shop application approved and the shop has been notified by email.");
        await loadData();
      } else {
        alert(error || "Failed to approve shop application.");
      }
    }
  };

  const handleRejectShop = async (id: string) => {
    if (
      confirm(
        "Reject this shop application? The shop will be notified and will not be able to sign in.",
      )
    ) {
      const { success, error } = await db.rejectShop(id);
      if (success) {
        alert("Shop application rejected and the shop has been notified.");
        await loadData();
      } else {
        alert(error || "Failed to reject shop application.");
      }
    }
  };

  const handleDownloadShopQR = () => {
    const canvas = document.getElementById("shop-qr-canvas") as HTMLCanvasElement | null;
    if (!canvas || !qrModalShop) return;
    const link = document.createElement("a");
    link.href = canvas.toDataURL("image/png");
    link.download = `${qrModalShop.qr_code || "shop"}-qr.png`;
    link.click();
  };

  const loadCardDepositConfig = async () => {
    try {
      const apiBase = import.meta.env.VITE_API_URL || "";
      const headers: Record<string, string> = {};
      const token = getSupabase().getToken();
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch(`${apiBase}/api/db/customers/deposit-config`, { headers, cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        const isEnabled = Boolean(data.enabled);
        setCardDepositConfig({
          loaded: true,
          enabled: isEnabled,
          env: data.env === "sandbox" ? "sandbox" : "live",
          amount_rwf: Number(data.amount_rwf) > 0 ? Number(data.amount_rwf) : 1000,
          providers: Array.isArray(data.providers) ? data.providers : [],
        });
        if (!custPaymentMethodEditedRef.current) {
          setCustPaymentMethod(isEnabled ? "pawapay" : "cash");
        }
      } else {
        setCardDepositConfig((prev) => ({ ...prev, loaded: true }));
      }
    } catch {
      setCardDepositConfig((prev) => ({ ...prev, loaded: true }));
    }
  };

  const pollAdminDepositStatus = async (depositId: string, manual = false) => {
    if (adminDepositPollBusyRef.current) return;
    adminDepositPollBusyRef.current = true;
    if (manual) setCustCheckingStatus(true);
    try {
      const apiBase = import.meta.env.VITE_API_URL || "";
      const headers: Record<string, string> = {};
      const token = getSupabase().getToken();
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch(
        `${apiBase}/api/db/customers/register-paid/${encodeURIComponent(depositId)}`,
        { headers, cache: "no-store" },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (manual) {
          setCustMsg(data.error || "Could not check payment status right now. Try again.");
        }
        return;
      }
      if (data.status === "completed" && data.customer) {
        const cust: Customer = data.customer;
        const paidAmt = Number(data.amount_rwf || cardDepositConfig.amount_rwf);
        const txnRef = data.provider_txn_id ? `Txn ${data.provider_txn_id}` : "";
        setAdminPendingDeposit(null);
        setAdminDepositStartedAt(null);
        setAdminDepositTimedOut(false);
        setAdminCreatedCard({
          customer: cust,
          payment_method: "pawapay",
          amount_rwf: paidAmt,
          ref: txnRef,
        });
        void loadData();
        flashCardListMsg(
          `PawaPay payment verified (${paidAmt.toLocaleString()} RWF${txnRef ? ` · ${txnRef}` : ""}). Card ${cust.qr_code} automatically created & active — PIN ${cust.activation_pin || "(not set)"}.`,
        );
        return;
      }
      if (data.status === "failed") {
        setAdminPendingDeposit((prev) =>
          prev && prev.deposit_id === depositId
            ? { ...prev, status: "failed", provider_status: "PAYMENT FAILED" }
            : prev,
        );
        setAdminDepositStartedAt(null);
        setAdminDepositTimedOut(false);
        setCustMsg(
          `Payment failed — card was NOT saved. ${data.failure_reason || "Please retry or switch to CASH."}`,
        );
        return;
      }
      // Still processing — update provider status indicator
      setAdminPendingDeposit((prev) =>
        prev && prev.deposit_id === depositId
          ? {
              ...prev,
              provider_status: String(data.provider_status || prev.provider_status || "PROCESSING"),
            }
          : prev,
      );
      if (manual) {
        setCustMsg("");
      }
    } catch {
      if (manual) {
        setCustMsg("Network error while checking PawaPay status. Please try again.");
      }
    } finally {
      adminDepositPollBusyRef.current = false;
      if (manual) setCustCheckingStatus(false);
    }
  };

  // Generate or Update Customer QR Code details from Admin Dashboard
  const handleAdminGenerateCustomer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (custSubmitting) return;
    if (!custName.trim() || !custPhone.trim()) {
      setCustMsg("Please enter the customer name and phone number.");
      return;
    }
    if (custPin && !/^\d{4}$/.test(custPin)) {
      setCustMsg("Card PIN must be exactly 4 digits.");
      return;
    }
    // All customers are general members (no student type).

    // Secure referee validation: format, existence, and no self-referrals.
    const refereeCode = custReferee.trim().toUpperCase();
    if (refereeCode) {
      if (!/^CUST-\d{3,}$/.test(refereeCode)) {
        setCustMsg("Referee ID must be a valid card ID.");
        return;
      }
      const refCust = customers.find(
        (c) => c.qr_code.toUpperCase() === refereeCode,
      );
      if (!refCust) {
        setCustMsg(
          `Referee ID ${refereeCode} not found. Enter a registered CARD ID.`,
        );
        return;
      }
      if (
        (isEditingCustomer && isEditingCustomer === refCust.id) ||
        (custEmail.trim() && (refCust.email || "").toLowerCase() === custEmail.trim().toLowerCase())
      ) {
        setCustMsg("A customer cannot refer themselves.");
        return;
      }
    }

    setCustMsg("");

    try {
      if (isEditingCustomer) {
        // Update Customer card details (no payment required when editing an existing card)
        const finalValidUntil =
          custValidUntil && custValidTime
            ? `${custValidUntil}T${custValidTime}`
            : custValidUntil;
        setCustSubmitting(true);
        const { customer, error } = await db.updateCustomer(isEditingCustomer, {
          name: custName,
          email: custEmail,
          phone: custPhone,
          valid_until: finalValidUntil,
          customer_type: "other",
          student_id: "",
          university: "",
          referee_number: refereeCode,
          ...(custPin ? { activation_pin: custPin } : {}),
        });
        if (error) {
          setCustMsg(error);
        } else if (customer) {
          resetCustomerForm();
          await loadData();
          flashCardListMsg(`Member card details updated successfully!`);
        }
      } else {
        // New Card Registration — requires payment confirmation (PawaPay or CASH) before saving
        if (custPaymentMethod === "pawapay") {
          if (!cardDepositConfig.enabled) {
            setCustMsg(
              "PawaPay deposits are not currently active. Choose CASH or configure PawaPay under Payments.",
            );
            return;
          }
          const payerPhoneToUse = (custPayerPhone || custPhone).trim();
          if (payerPhoneToUse.replace(/\D/g, "").length < 9) {
            setCustMsg("Enter a valid Rwandan Mobile Money payer number (e.g. +25078... or +25072...).");
            return;
          }
        }

        setCustSubmitting(true);
        const apiBase = import.meta.env.VITE_API_URL || "";
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        const token = getSupabase().getToken();
        if (token) headers.Authorization = `Bearer ${token}`;

        const payload: Record<string, unknown> = {
          name: custName.trim(),
          email: custEmail.trim(),
          phone: custPhone.trim(),
          activation_pin: custPin.trim() || undefined,
          valid_until: custValidUntil ? custValidUntil.slice(0, 10) : undefined,
          referee_number: refereeCode,
          payment_method: custPaymentMethod,
        };
        if (custPaymentMethod === "cash") {
          payload.cash_reference = custCashRef.trim();
        } else {
          payload.payer_phone = (custPayerPhone || custPhone).trim();
          if (custProvider) payload.provider = custProvider;
        }

        const res = await fetch(`${apiBase}/api/db/customers/register-paid`, {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));

        if (!res.ok || data.status === "failed") {
          const reason = data.error || data.failure_reason || "Payment failed. Please try again.";
          const prefix =
            data.card_saved === false || custPaymentMethod === "pawapay"
              ? "Payment failed — card was NOT saved. "
              : "";
          setCustMsg(reason.startsWith("Payment failed") ? reason : `${prefix}${reason}`);
          return;
        }

        if (data.status === "completed" && data.customer) {
          const customer: Customer = data.customer;
          const paidAmt = Number(data.amount_rwf || cardDepositConfig.amount_rwf);
          const method = data.payment_method === "cash" ? "cash" : "pawapay";
          const refStr =
            method === "cash"
              ? data.cash_reference ? `Ref ${data.cash_reference}` : ""
              : data.provider_txn_id ? `Txn ${data.provider_txn_id}` : "";
          setAdminPendingDeposit(null);
          setAdminCreatedCard({
            customer,
            payment_method: method,
            amount_rwf: paidAmt,
            ref: refStr,
          });
          void loadData();
          flashCardListMsg(
            `Payment confirmed via ${method === "cash" ? "CASH" : "PawaPay"} (${paidAmt.toLocaleString()} RWF${refStr ? ` · ${refStr}` : ""})! Card ${customer.qr_code} created & active — PIN ${customer.activation_pin || "(not set)"}.`,
          );
          return;
        }

        if (data.status === "processing" && data.deposit_id) {
          setAdminDepositStartedAt(Date.now());
          setAdminDepositSecondsLeft(120);
          setAdminDepositTimedOut(false);
          setAdminPendingDeposit({
            deposit_id: String(data.deposit_id),
            status: "processing",
            provider_status: String(data.provider_status || "ACCEPTED"),
            amount_rwf: Number(data.amount_rwf || cardDepositConfig.amount_rwf),
            phone: String(data.phone || ""),
            provider: String(data.provider || ""),
            provider_name: String(
              data.provider_name ||
                (data.provider === "MTN_MOMO_RWA"
                  ? "MTN MoMo"
                  : data.provider === "AIRTEL_RWA"
                    ? "Airtel Money"
                    : data.provider || "Mobile Money"),
            ),
            ussd_code: String(data.ussd_code || ""),
            env: String(data.env || cardDepositConfig.env),
            message: String(data.message || ""),
          });
        }
      }
    } catch {
      setCustMsg(
        isEditingCustomer
          ? "Error updating customer card details."
          : "Network error — card was NOT saved. Please check your connection and try again.",
      );
    } finally {
      setCustSubmitting(false);
    }
  };

  const resetCustomerForm = () => {
    setIsEditingCustomer(null);
    setCustName("");
    setCustEmail("");
    setCustPhone("");
    setCustPin("");
    setCustValidUntil(
      new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString().split("T")[0],
    );
    setCustValidTime("");
    setCustReferee("");
    custPaymentMethodEditedRef.current = false;
    setCustPaymentMethod(!cardDepositConfig.loaded || cardDepositConfig.enabled ? "pawapay" : "cash");
    setCustCashRef("");
    setCustPayerPhone("");
    setCustPayerPhoneEdited(false);
    setCustProvider("");
    setAdminPendingDeposit(null);
    setAdminCreatedCard(null);
    setAdminDepositStartedAt(null);
    setAdminDepositSecondsLeft(120);
    setAdminDepositTimedOut(false);
    setCustSubmitting(false);
    setCustCheckingStatus(false);
    setCustMsg("");
    setCardModalOpen(false);
  };

  const handleCloseCardModal = () => {
    if (adminPendingDeposit?.status === "processing") {
      const ok = confirm(
        "A PawaPay payment prompt is still awaiting PIN confirmation. Closing this dialog will NOT cancel the prompt on the phone — if approved, the card will still be saved automatically (view under Payments). Close anyway?",
      );
      if (!ok) return;
    }
    resetCustomerForm();
  };

  const handleEditCustomerClick = (c: Customer) => {
    setIsEditingCustomer(c.id);
    setCustName(c.name);
    setCustEmail(c.email || "");
    setCustPhone(c.phone);
    setCustReferee(c.referee_number || "");
    setCustPin(c.activation_pin || "");
    setAdminPendingDeposit(null);
    setAdminDepositStartedAt(null);
    setAdminDepositSecondsLeft(120);
    setAdminDepositTimedOut(false);
    setCardModalOpen(true);
    if (c.valid_until) {
      if (c.valid_until.includes("T")) {
        const [date, time] = c.valid_until.split("T");
        setCustValidUntil(date);
        setCustValidTime(time);
      } else if (c.valid_until.includes(" ")) {
        const [date, time] = c.valid_until.split(" ");
        setCustValidUntil(date);
        setCustValidTime(time);
      } else {
        setCustValidUntil(c.valid_until);
        setCustValidTime("");
      }
    } else {
      setCustValidUntil("");
      setCustValidTime("");
    }
    setCustMsg("");
  };

  // Delete Customer Card
  const handleDeleteCustomerClick = async (id: string) => {
    if (
      confirm(
        "Are you sure you want to delete this customer QR card registration?",
      )
    ) {
      await db.deleteCustomer(id);
      await loadData();
      flashCardListMsg("Member card deleted.");
    }
  };

  // Remove a referee link from a customer (only allowed before a reward is earned/paid).
  const handleRemoveRefereeClick = async (c: Customer) => {
    if (
      !c.referee_number ||
      !confirm(
        `Remove referrer ${c.referee_number} from ${c.name}? (Only allowed if no referral credit has been earned or paid yet.)`,
      )
    ) {
      return;
    }
    const res = await db.clearCustomerReferee(c.id);
    if (!res.success) {
      alert("Failed to remove referee: " + res.error);
    }
    await loadData();
  };

  // Update Global Configurations Theme / Logo - individual field saves
  const saveBrandingField = async (
    updates: Partial<Customization>,
    label: string,
  ): Promise<boolean> => {
    setBrandingMsg("");
    try {
      await db.updateCustomization(updates);
      const fresh = await db.getCustomization();
      if (fresh) setCustomization(fresh);
      setBrandingMsg(`${label} saved successfully.`);
      if (onCustomizationChange) onCustomizationChange();
      setTimeout(() => setBrandingMsg(""), 4000);
      return true;
    } catch {
      setBrandingMsg(`Failed to update ${label}. Please check your database connection.`);
      return false;
    }
  };

  // Every branding save goes through this confirmation gate.
  const requestBrandingSave = (label: string, run: () => Promise<boolean>) => {
    setPendingBrandingSave({ label, run });
  };

  const confirmBrandingSave = async () => {
    const pending = pendingBrandingSave;
    if (!pending) return;
    setPendingBrandingSave(null);
    const ok = await pending.run();
    if (ok) setEditingBrandingSection(null);
  };

  // Cancel discards unsaved edits by reseeding every branding input from the
  // last saved customization.
  const cancelBrandingEdit = () => {
    const c = customization || ({} as Customization);
    setTitleInput(c.title || "");
    setSubtitleInput(c.subtitle || "");
    setScanTitleInput(c.scan_title || "");
    setScanSubtitleInput(c.scan_subtitle || "");
    setThemeInput(c.theme_color || "green");
    setLogoInput(c.logo_url || "");
    setFaviconInput(c.favicon_url || "");
    setCardBrandInput(c.card_brand || "");
    setCardWordmarkInput(c.card_wordmark || "");
    setCardLogoInput(c.card_logo_url || "");
    const cardCopy = resolveCardLabels(c);
    setCardFrontTitleInput(cardCopy.frontTitle);
    setCardFrontSubtitleInput(cardCopy.frontSubtitle);
    setCardBackTitleInput(cardCopy.backTitle);
    setCardBackSubtitleInput(cardCopy.backSubtitle);
    setCardBackHelpInput(cardCopy.backHelp);
    setCardBackExpiryInput(cardCopy.backExpiryLabel);
    setH1Input(c.home_h1 || "");
    setH2Input(c.home_h2 || "");
    setPInput(c.home_p || "");
    setLoginHeading(c.login_heading || "");
    setLoginSubtext(c.login_subtext || "");
    setSignupHeading(c.signup_heading || "");
    setSignupSubtext(c.signup_subtext || "");
    setFooterText(c.footer_text || "");
    setFooterSubtext(c.footer_subtext || "");
    setHomeBgType(c.home_background_type || "none");
    setHomeBgValue(c.home_background_value || "");
    setPrimaryColor(c.primary_color || "#059669");
    setSecondaryColor(c.secondary_color || "#0d9488");
    setAccentColor(c.accent_color || "#f59e0b");
    setBgColor(c.background_color || "#f8fafc");
    setFontFamily(c.font_family || "Inter");
    setHeadingFont(c.heading_font || "Space Grotesk");
    setLoginBgType(c.login_background_type || "gradient");
    setLoginBgValue(c.login_background_value || "linear-gradient(135deg, #f8fafc 0%, #ecfdf5 100%)");
    setCustomCss(c.custom_css || "");
    setEditingBrandingSection(null);
  };

  // Open one feature for editing; switching features discards the previous
  // feature's unsaved edits so the form always mirrors the saved values.
  const startBrandingEdit = (key: string) => {
    if (editingBrandingSection && editingBrandingSection !== key) {
      cancelBrandingEdit();
    }
    setEditingBrandingSection(key);
  };

  const saveBrandingBasics = async (e?: React.FormEvent) => {
    e?.preventDefault();
    return await saveBrandingField({ title: titleInput, subtitle: subtitleInput }, "Branding basics");
  };

  const saveBrandingTheme = async (e?: React.FormEvent) => {
    e?.preventDefault();
    return await saveBrandingField({ theme_color: themeInput }, "Theme accent");
  };

  const saveBrandingLogo = async (e?: React.FormEvent) => {
    e?.preventDefault();
    return await saveBrandingField({ logo_url: logoInput }, "Logo");
  };

  const saveBrandingFavicon = async (e?: React.FormEvent) => {
    e?.preventDefault();
    return await saveBrandingField({ favicon_url: faviconInput.trim() }, "Favicon");
  };

  const saveBrandingCard = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const labels: CardLabels = {
      frontTitle: cardFrontTitleInput,
      frontSubtitle: cardFrontSubtitleInput,
      backTitle: cardBackTitleInput,
      backSubtitle: cardBackSubtitleInput,
      backHelp: cardBackHelpInput,
      backExpiryLabel: cardBackExpiryInput,
    };
    return await saveBrandingField(
      {
        card_brand: cardBrandInput.trim().toUpperCase(),
        card_wordmark: cardWordmarkInput.trim(),
        card_logo_url: cardLogoInput,
        ...cardLabelUpdates(labels),
      },
      "Member card",
    );
  };

  const saveBrandingHomepage = async (e?: React.FormEvent) => {
    e?.preventDefault();
    return await saveBrandingField({ home_h1: h1Input, home_h2: h2Input, home_p: pInput }, "Homepage content");
  };

  const saveBrandingScanTerminal = async (e?: React.FormEvent) => {
    e?.preventDefault();
    return await saveBrandingField({ scan_title: scanTitleInput, scan_subtitle: scanSubtitleInput }, "Scan terminal content");
  };

  const saveBrandingBg = async (e?: React.FormEvent) => {
    e?.preventDefault();
    return await saveBrandingField({ home_background_type: homeBgType, home_background_value: homeBgValue }, "Background");
  };

  const saveBrandingLogin = async (e?: React.FormEvent) => {
    e?.preventDefault();
    return await saveBrandingField({ login_heading: loginHeading, login_subtext: loginSubtext }, "Login form");
  };

  const saveBrandingSignup = async (e?: React.FormEvent) => {
    e?.preventDefault();
    return await saveBrandingField({ signup_heading: signupHeading, signup_subtext: signupSubtext }, "Signup form");
  };

  const saveBrandingFooter = async (e?: React.FormEvent) => {
    e?.preventDefault();
    return await saveBrandingField({ footer_text: footerText, footer_subtext: footerSubtext }, "Footer");
  };

  const saveBrandingColors = async (e?: React.FormEvent) => {
    e?.preventDefault();
    return await saveBrandingField({
      primary_color: primaryColor,
      secondary_color: secondaryColor,
      accent_color: accentColor,
      background_color: bgColor,
    }, "Brand colors");
  };

  const saveBrandingTypography = async (e?: React.FormEvent) => {
    e?.preventDefault();
    return await saveBrandingField({ font_family: fontFamily, heading_font: headingFont }, "Typography");
  };

  const saveBrandingLoginBg = async (e?: React.FormEvent) => {
    e?.preventDefault();
    return await saveBrandingField({ login_background_type: loginBgType, login_background_value: loginBgValue }, "Login background");
  };

  const saveBrandingCustomCss = async (e?: React.FormEvent) => {
    e?.preventDefault();
    return await saveBrandingField({ custom_css: customCss }, "Custom CSS");
  };

  const handleLogoFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files[0]) {
      setLogoInput(await readImageAsDataUrl(e.target.files[0], 320, 0.8));
    }
  };

  const handleFaviconFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files[0]) {
      setFaviconInput(await readImageAsDataUrl(e.target.files[0], 64, 0.8));
    }
  };

  const handleCardLogoFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files[0]) {
      setCardLogoInput(await readImageAsDataUrl(e.target.files[0], 256, 0.85));
    }
  };

  // --- ADMIN ACCOUNTS CRUD HANDLERS ---
  const openAddAdminModal = () => {
    setIsEditingAdmin(null);
    setAdminFormName("");
    setAdminFormEmail("");
    setAdminFormPassword("");
    setAdminFormRole("admin");
    setAdminMsg("");
    setAdminModalOpen(true);
  };

  const resetAdminForm = () => {
    setIsEditingAdmin(null);
    setAdminFormName("");
    setAdminFormEmail("");
    setAdminFormPassword("");
    setAdminFormRole('admin');
    setAdminMsg("");
    setAdminModalOpen(false);
  };

  const handleSaveAdmin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adminFormName || !adminFormEmail) {
      setAdminMsg("Name and email are required.");
      return;
    }
    setAdminMsg("");
    setAdminListMsg(null);
    try {
      if (isEditingAdmin) {
        const { error } = await db.updateAdmin(isEditingAdmin, {
          name: adminFormName,
          email: adminFormEmail,
          ...(adminFormRole ? { role: adminFormRole } : {}),
          ...(adminFormPassword ? { password: adminFormPassword } : {}),
        });
        if (error) {
          setAdminMsg(error);
        } else {
          setAdminListMsg({ type: "ok", text: "Administrator settings updated successfully!" });
          resetAdminForm();
          await loadData();
        }
      } else {
        if (!adminFormPassword) {
          setAdminMsg("Password is required for new administrator profiles.");
          return;
        }
        const { error, emailSent, emailError } = await db.createAdmin(
          adminFormName,
          adminFormEmail,
          adminFormPassword,
          adminFormRole,
        );
        if (error) {
          setAdminMsg(error);
        } else {
          setAdminListMsg(
            emailSent
              ? {
                  type: "ok",
                  text: `Admin created! A verification OTP was emailed to ${adminFormEmail.trim()} — they must verify on first sign-in.`,
                }
              : {
                  type: "warn",
                  text: `Admin created (Unverified), but the verification OTP email could not be sent${emailError ? `: ${emailError}` : ". Check Email / SMTP Settings below and use Resend OTP."}`,
                },
          );
          resetAdminForm();
          await loadData();
        }
      }
    } catch {
      setAdminMsg("Failed to execute administrator operations.");
    }
  };

  const handleEditAdminClick = (admin: Admin) => {
    setIsEditingAdmin(admin.id);
    setAdminFormName(admin.name);
    setAdminFormEmail(admin.email);
    setAdminFormPassword("");
    setAdminFormRole(admin.role || 'admin');
    setAdminMsg("");
    setAdminModalOpen(true);
  };

  const handleResendAdminOtp = async (admin: Admin) => {
    setAdminListMsg(null);
    setResendingAdminEmail(admin.email);
    try {
      const res = await db.sendVerificationCodeDetailed(admin.email, "admin", "signup");
      if (res.ok && res.emailSent) {
        setAdminListMsg({
          type: "ok",
          text: `Fresh verification OTP sent to ${admin.email}.`,
        });
      } else {
        setAdminListMsg({
          type: "err",
          text: res.error || `Failed to send verification OTP to ${admin.email}.`,
        });
      }
    } finally {
      setResendingAdminEmail(null);
    }
  };

  const handleDeleteAdminClick = async (id: string) => {
    if (currentAdminRole !== 'super_admin') {
      alert("Only the super admin can delete administrator accounts.");
      return;
    }
    if (
      confirm(
        "Are you sure you want to revoke credentials and delete this administrator account?",
      )
    ) {
      const { success, error } = await db.deleteAdmin(id);
      if (success) {
        await loadData();
      } else {
        alert(error || "Failed to delete administrator account.");
      }
    }
  };


  // --- REPORT FILTER & SORT LOGIC ---
  const getFilteredSales = () => {
    let result = [...sales];

    // 1. Shop filter
    if (filterShopId) {
      result = result.filter((s) => s.shop_id === filterShopId);
    }

    // 2. Period filter
    const now = new Date();
    if (filterPeriod === "custom" && customFromDate && customToDate) {
      // Custom date range filter — real from/to selection
      const from = new Date(customFromDate + "T00:00:00");
      const to = new Date(customToDate + "T23:59:59");
      result = result.filter((s) => {
        const d = new Date(s.created_at);
        return d >= from && d <= to;
      });
    } else if (filterPeriod === "custom" && customFromDate) {
      // Only from date set
      const from = new Date(customFromDate + "T00:00:00");
      result = result.filter((s) => new Date(s.created_at) >= from);
    } else if (filterPeriod === "custom" && customToDate) {
      // Only to date set
      const to = new Date(customToDate + "T23:59:59");
      result = result.filter((s) => new Date(s.created_at) <= to);
    } else if (filterPeriod === "daily") {
      const today = now.toDateString();
      result = result.filter(
        (s) => new Date(s.created_at).toDateString() === today,
      );
    } else if (filterPeriod === "monthly") {
      const currentMonth = now.getMonth();
      const currentYear = now.getFullYear();
      result = result.filter((s) => {
        const d = new Date(s.created_at);
        return d.getMonth() === currentMonth && d.getFullYear() === currentYear;
      });
    } else if (filterPeriod === "quarterly") {
      // Current quarter: 0-2 (Q1), 3-5 (Q2), 6-8 (Q3), 9-11 (Q4)
      const currentQuarter = Math.floor(now.getMonth() / 3);
      const currentYear = now.getFullYear();
      result = result.filter((s) => {
        const d = new Date(s.created_at);
        const q = Math.floor(d.getMonth() / 3);
        return q === currentQuarter && d.getFullYear() === currentYear;
      });
    } else if (filterPeriod === "annually") {
      const currentYear = now.getFullYear();
      result = result.filter(
        (s) => new Date(s.created_at).getFullYear() === currentYear,
      );
    }

    // 3. Sorting
    if (sortBy === "date") {
      result.sort(
        (a, b) =>
          new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
      );
    } else if (sortBy === "alphabetical") {
      result.sort((a, b) => a.customer_name.localeCompare(b.customer_name));
    } else if (sortBy === "amount") {
      result.sort((a, b) => b.final_amount - a.final_amount);
    }

    return result;
  };

  const filteredSalesData = getFilteredSales();

  // Export Sorted / Filtered Sales as PDF via jsPDF + autoTable
  const handleExportPDF = () => {
    try {
      const doc = new jsPDF();

      // Header styling
      doc.setFillColor(16, 185, 129); // emerald green header
      doc.rect(0, 0, 210, 40, "F");

      doc.setTextColor(255, 255, 255);
      doc.setFontSize(22);
      doc.setFont("Helvetica", "bold");
      doc.text(customization?.title || "Mi Advantage", 14, 18);

      doc.setFontSize(10);
      doc.setFont("Helvetica", "normal");
      doc.text("AUTOMATED COMPLIANCE SALES REPORT", 14, 26);
      doc.text(`Generated on: ${new Date().toLocaleString()} (UTC)`, 14, 32);

      // Filters summary
      doc.setTextColor(50, 50, 50);
      doc.setFontSize(11);
      doc.setFont("Helvetica", "bold");
      doc.text("REPORT PARAMETERS:", 14, 48);

      const dateRangeLabel =
        filterPeriod === "custom"
          ? `Custom: ${customFromDate || "Start"} → ${customToDate || "End"}`
          : filterPeriod.toUpperCase();

      doc.setFont("Helvetica", "normal");
      doc.text(
        `• Selected Shop: ${filterShopId ? shops.find((s) => s.id === filterShopId)?.shop_name || "Selected" : "All Shops"}`,
        14,
        55,
      );
      doc.text(`• Reporting Cycle: ${dateRangeLabel}`, 14, 61);
      doc.text(`• Ordered By: ${sortBy.toUpperCase()}`, 14, 67);

      // Summary blocks
      const totSales = filteredSalesData.reduce(
        (acc, curr) => acc + curr.final_amount,
        0,
      );
      const totDiscounts = filteredSalesData.reduce(
        (acc, curr) => acc + curr.discount_applied,
        0,
      );

      doc.rect(130, 45, 66, 26, "S");
      doc.setFont("Helvetica", "bold");
      doc.text("METRICS SUMMARY:", 133, 51);
      doc.setFont("Helvetica", "normal");
      doc.setFontSize(10);
      doc.text(`Records: ${filteredSalesData.length}`, 133, 57);
      doc.text(`Total Discount: ${totDiscounts.toLocaleString()} RWF`, 133, 63);
      doc.text(`Total Revenue: ${totSales.toLocaleString()} RWF`, 133, 69);

      // Main Table of transactions
      const tableRows = filteredSalesData.map((s, idx) => [
        idx + 1,
        new Date(s.created_at).toLocaleDateString(),
        s.customer_name,
        s.shop_name,
        `${s.amount_before_discount.toLocaleString()} RWF`,
        `${s.discount_percent}%`,
        `${s.discount_applied.toLocaleString()} RWF`,
        `${s.final_amount.toLocaleString()} RWF`,
      ]);

      autoTable(doc, {
        startY: 76,
        head: [
          [
            "#",
            "Date",
            "Customer Name",
            "Shop Outlet",
            "Price before",
            "Discount",
            "Value Saved",
            "Net Amount",
          ],
        ],
        body: tableRows,
        theme: "striped",
        headStyles: { fillColor: [16, 185, 129], textColor: [255, 255, 255] },
        styles: { fontSize: 8 },
        columnStyles: {
          4: { fontStyle: "bold" },
          7: { fontStyle: "bold", textColor: [16, 185, 129] },
        },
      });

      // Footer
      const finalY = (doc as any).lastAutoTable.finalY || 100;
      doc.setFontSize(8);
      doc.setTextColor(150, 150, 150);
      doc.text(
        `© ${customization?.title || "Mi Advantage"} • Merchant Ledger`,
        14,
        finalY + 15,
      );

      // Generate PDF blob for preview
      const pdfBlob = doc.output("blob");
      openPdfPreview(
        pdfBlob,
        `mi-advantage-sales-report-${filterPeriod}.pdf`,
        "Sales Report PDF Preview",
      );
    } catch (err) {
      console.error(err);
      alert("Error generating PDF file.");
    }
  };

  const handleConfirmDownload = () => {
    if (!pdfPreviewUrl) return;
    const link = document.createElement("a");
    link.href = pdfPreviewUrl;
    link.download = pdfPreviewFilename || "mi-advantage-report.pdf";
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  // --- CUSTOMER FILTER, SORT & PDF EXPORT LOGIC ---
  const getFilteredCustomers = () => {
    let result = [...customers];

    // 1. Filter by search term (name, email, phone, qr_code)
    if (custSearchTerm.trim() !== "") {
      const term = custSearchTerm.toLowerCase();
      result = result.filter(
        (c) =>
          c.name.toLowerCase().includes(term) ||
          (c.email || "").toLowerCase().includes(term) ||
          c.phone.toLowerCase().includes(term) ||
          c.qr_code.toLowerCase().includes(term),
      );
    }

    // 2. Filter by status (active vs renew subscription)
    if (custFilterStatus !== "all") {
      if (custFilterStatus === "active") {
        result = result.filter((c) => getCustomerCardStatus(c) !== "renew");
      } else if (custFilterStatus === "expired") {
        result = result.filter((c) => getCustomerCardStatus(c) === "renew");
      }
    }

    // 3. Sort by
    if (custSortBy === "name_asc") {
      result.sort((a, b) => a.name.localeCompare(b.name));
    } else if (custSortBy === "name_desc") {
      result.sort((a, b) => b.name.localeCompare(a.name));
    } else if (custSortBy === "code_asc") {
      result.sort((a, b) => a.qr_code.localeCompare(b.qr_code));
    } else if (custSortBy === "expiry_soon") {
      result.sort((a, b) => {
        if (!a.valid_until) return 1;
        if (!b.valid_until) return -1;
        return a.valid_until.localeCompare(b.valid_until);
      });
    }

    return result;
  };

  const handleExportCustomersPDF = () => {
    try {
      const doc = new jsPDF();
      const filteredCusts = getFilteredCustomers();

      // Header styling
      doc.setFillColor(16, 185, 129); // emerald green header
      doc.rect(0, 0, 210, 40, "F");

      doc.setTextColor(255, 255, 255);
      doc.setFontSize(20);
      doc.setFont("Helvetica", "bold");
      doc.text(customization?.title || "Mi Advantage", 14, 18);
      doc.setFontSize(10);
      doc.setFont("Helvetica", "normal");
      doc.text("CERTIFIED ACTIVE CUSTOMER DATABASE LEDGER", 14, 26);
      doc.text(`Generated on: ${new Date().toLocaleString()} (UTC)`, 14, 32);

      // Filters summary
      doc.setTextColor(50, 50, 50);
      doc.setFontSize(11);
      doc.setFont("Helvetica", "bold");
      doc.text("DATABASE SUMMARY & PARAMETERS:", 14, 48);

      doc.setFont("Helvetica", "normal");
      doc.text(
        `• Total Filtered Customers: ${filteredCusts.length} of ${customers.length}`,
        14,
        55,
      );
      doc.text(`• Status Filter: ${custFilterStatus.toUpperCase()}`, 14, 61);
      doc.text(`• Ordered By: ${custSortBy.toUpperCase()}`, 14, 67);

      // Table of customers in list mode (CUST, Full name, email, telephone)
      const tableRows = filteredCusts.map((c, idx) => [
        idx + 1,
        c.qr_code, // CUST
        c.name, // Full name
        c.email || "—", // email
        c.phone, // telephone
        c.valid_until || "NEVER EXPIRES",
      ]);

      autoTable(doc, {
        startY: 74,
        head: [
          [
            "#",
            "CUST ID",
            "Full Name",
            "Email Address",
            "Telephone",
            "Validation Until",
          ],
        ],
        body: tableRows,
        theme: "striped",
        headStyles: { fillColor: [16, 185, 129], textColor: [255, 255, 255] },
        styles: { fontSize: 8.5 },
      });

      // Footer
      const finalY = (doc as any).lastAutoTable.finalY || 100;
      doc.setFontSize(8);
      doc.setTextColor(150, 150, 150);
      doc.text(
        `© ${customization?.title || "Mi Advantage"} • Official Customer Directory`,
        14,
        finalY + 15,
      );

      // Open preview modal so user can review and download whenever ready
      const pdfBlob = doc.output("blob");
      openPdfPreview(
        pdfBlob,
        "mi-advantage-customer-directory.pdf",
        "Member Card Directory PDF Preview",
      );
    } catch (err) {
      console.error(err);
      alert("Error generating Customer Directory PDF file.");
    }
  };

  const getCardStatusBadge = (c: Customer) => {
    const cardStatus = getCustomerCardStatus(c);

    if (cardStatus === "suspended") {
      return (
        <span className="bg-red-50 dark:bg-red-950/50 text-red-700 dark:text-red-300 text-[9px] font-bold px-2 py-0.5 rounded-full border border-red-200 dark:border-red-900">
          SUSPENDED
        </span>
      );
    }

    if (cardStatus === "active") {
      return (
        <span className="bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 text-[9px] font-bold px-2 py-0.5 rounded-full border border-emerald-100 dark:border-emerald-900">
          ACTIVE
        </span>
      );
    }

    // Card expiration date/time reached → subscription must be renewed.
    const expiryDate = new Date(c.valid_until as string);
    const dropDate = new Date(expiryDate);
    dropDate.setMonth(dropDate.getMonth() + 2);
    const today = new Date();
    const diffTime = dropDate.getTime() - today.getTime();
    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
    const daysLeftStr =
      diffDays > 0 ? `${diffDays}d left before drop` : "Purging today";

    return (
      <span
        className="bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 text-[9px] font-bold px-2 py-0.5 rounded-full border border-amber-200 dark:border-amber-900"
        title={`Card disabled on expiration (${c.valid_until}) — renew subscription. ${daysLeftStr}`}
      >
        RENEW SUBSCRIPTION
      </span>
    );
  };

  // --- ANALYTICS AGGREGATION & DATA PREPARATION ---

  // 1. Total All-time sales
  const allTimeSalesAmount = sales.reduce((acc, s) => acc + s.final_amount, 0);
  const allTimeDiscounts = sales.reduce(
    (acc, s) => acc + s.discount_applied,
    0,
  );
  const allTimeGrossSales = sales.reduce(
    (acc, s) => acc + s.amount_before_discount,
    0,
  );

  // 2. Ranking of best performing shops (revenue)
  const getShopRanking = () => {
    const shopRevenueMap: {
      [id: string]: {
        name: string;
        sales: number;
        earnings: number;
        discount: number;
      };
    } = {};

    // Seed shops
    shops.forEach((s) => {
      shopRevenueMap[s.id] = {
        name: s.shop_name,
        sales: 0,
        earnings: 0,
        discount: 0,
      };
    });

    sales.forEach((sale) => {
      if (shopRevenueMap[sale.shop_id]) {
        shopRevenueMap[sale.shop_id].sales += 1;
        shopRevenueMap[sale.shop_id].earnings += sale.final_amount;
        shopRevenueMap[sale.shop_id].discount += sale.discount_applied;
      } else {
        // dynamic addition if shop was deleted but sale remains
        shopRevenueMap[sale.shop_id] = {
          name: sale.shop_name,
          sales: 1,
          earnings: sale.final_amount,
          discount: sale.discount_applied,
        };
      }
    });

    return Object.values(shopRevenueMap).sort(
      (a, b) => b.earnings - a.earnings,
    );
  };

  const shopLeaderboard = getShopRanking();

  // 3. Monthly Shop Sales
  const getMonthlySalesData = () => {
    // Let's group sales per shop
    const data: { name: string; revenue: number; discount: number }[] = [];
    shops.forEach((sh) => {
      const shopSales = sales.filter((s) => s.shop_id === sh.id);
      const totalEarned = shopSales.reduce(
        (acc, curr) => acc + curr.final_amount,
        0,
      );
      const totalDiscount = shopSales.reduce(
        (acc, curr) => acc + curr.discount_applied,
        0,
      );
      data.push({
        name: sh.shop_name,
        revenue: totalEarned,
        discount: totalDiscount,
      });
    });
    return data;
  };

  const monthlySalesChartData = getMonthlySalesData();

  // 4. Daily Performance / System-wide Line Chart
  const getSystemDailyData = () => {
    const map: {
      [date: string]: {
        date: string;
        systemRevenue: number;
        systemDiscount: number;
      };
    } = {};

    // Seed last 10 days
    for (let i = 9; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const str = d.toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
      });
      map[str] = { date: str, systemRevenue: 0, systemDiscount: 0 };
    }

    sales.forEach((s) => {
      const str = new Date(s.created_at).toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
      });
      if (map[str]) {
        map[str].systemRevenue += s.final_amount;
        map[str].systemDiscount += s.discount_applied;
      }
    });

    return Object.values(map);
  };

  const systemDailyData = getSystemDailyData();

  // 5. Shop comparison pie chart (distribution of revenue shares)
  const getPieData = () => {
    return shopLeaderboard
      .filter((item) => item.earnings > 0)
      .map((item) => ({
        name: item.name,
        value: item.earnings,
      }));
  };

  const pieChartData = getPieData();

  // 6. Histogram of sales (Distribution of transaction price ranges).
  // Uses finer price bands so bars reflect the real spread of transactions,
  // and also tracks the revenue per band so bar heights are meaningful even
  // when several bands hold the same number of transactions.
  const getSalesHistogram = () => {
    const bands = [
      { range: "0-10k", max: 10000 },
      { range: "10-25k", max: 25000 },
      { range: "25-50k", max: 50000 },
      { range: "50-75k", max: 75000 },
      { range: "75-100k", max: 100000 },
      { range: "100-150k", max: 150000 },
      { range: "150k+", max: Infinity },
    ];
    const histogram = bands.map((b) => ({
      range: b.range,
      count: 0,
      revenue: 0,
    }));

    sales.forEach((s) => {
      const amt = Number(s.amount_before_discount) || 0;
      const idx = bands.findIndex((b) => amt <= b.max);
      const i = idx === -1 ? bands.length - 1 : idx;
      histogram[i].count += 1;
      histogram[i].revenue += Number(s.final_amount) || 0;
    });

    return histogram;
  };

  const histogramData = getSalesHistogram();

  // 7. Location & Top 5 Well-Performing Locations (card usage performance)
  const locationPerformance = (() => {
    const map = new Map<
      string,
      {
        name: string;
        province: string;
        isActive: boolean;
        scans: number;
        uniqueCardIds: Set<string>;
        discounts: number;
        revenue: number;
        gross: number;
        shops: Array<{
          id: string;
          shop_name: string;
          discount_percent: number;
          status: string;
          scans: number;
          uniqueCards: number;
          discounts: number;
          revenue: number;
          gross: number;
        }>;
      }
    >();

    const canonicalName = new Map<string, string>();
    const locMeta = new Map<string, LocationItem>();
    locations.forEach((loc) => {
      const key = loc.name.trim().toLowerCase();
      if (!key) return;
      canonicalName.set(key, loc.name.trim());
      locMeta.set(key, loc);
      map.set(key, {
        name: loc.name.trim(),
        province: loc.province || findRwandaProvince(loc.name),
        isActive: loc.is_active !== false,
        scans: 0,
        uniqueCardIds: new Set<string>(),
        discounts: 0,
        revenue: 0,
        gross: 0,
        shops: [],
      });
    });

    // Index sales by shop_id
    const salesByShop = new Map<
      string,
      {
        scans: number;
        cards: Set<string>;
        discounts: number;
        revenue: number;
        gross: number;
      }
    >();
    sales.forEach((s) => {
      const sid = s.shop_id || "";
      if (!sid) return;
      let bucket = salesByShop.get(sid);
      if (!bucket) {
        bucket = { scans: 0, cards: new Set<string>(), discounts: 0, revenue: 0, gross: 0 };
        salesByShop.set(sid, bucket);
      }
      bucket.scans += 1;
      const cardKey = (s.customer_id || s.customer_name || "").trim();
      if (cardKey) bucket.cards.add(cardKey);
      bucket.discounts += Number(s.discount_applied) || 0;
      bucket.revenue += Number(s.final_amount) || 0;
      bucket.gross += Number(s.amount_before_discount) || 0;
    });

    shops.forEach((shop) => {
      const rawLoc = (shop.location || "").trim();
      const key = rawLoc ? rawLoc.toLowerCase() : "__unassigned__";
      const displayName = rawLoc ? (canonicalName.get(key) || rawLoc) : "Unassigned";
      let entry = map.get(key);
      if (!entry) {
        const meta = locMeta.get(key);
        entry = {
          name: displayName,
          province: meta?.province || (rawLoc ? findRwandaProvince(displayName) : ""),
          isActive: meta ? meta.is_active !== false : true,
          scans: 0,
          uniqueCardIds: new Set<string>(),
          discounts: 0,
          revenue: 0,
          gross: 0,
          shops: [],
        };
        map.set(key, entry);
      }
      const stat = salesByShop.get(shop.id);
      const scans = stat?.scans || 0;
      const uniqueCards = stat?.cards.size || 0;
      const discounts = stat?.discounts || 0;
      const revenue = stat?.revenue || 0;
      const gross = stat?.gross || 0;

      entry.scans += scans;
      stat?.cards.forEach((c) => entry!.uniqueCardIds.add(c));
      entry.discounts += discounts;
      entry.revenue += revenue;
      entry.gross += gross;
      entry.shops.push({
        id: shop.id,
        shop_name: shop.shop_name,
        discount_percent: shop.discount_percent,
        status: shop.status || "approved",
        scans,
        uniqueCards,
        discounts,
        revenue,
        gross,
      });
    });

    return Array.from(map.values())
      .map((item) => ({
        name: item.name,
        province: item.province,
        isActive: item.isActive,
        shopsCount: item.shops.length,
        scans: item.scans,
        uniqueCards: item.uniqueCardIds.size,
        discounts: item.discounts,
        revenue: item.revenue,
        gross: item.gross,
        shops: [...item.shops].sort(
          (a, b) => b.scans - a.scans || b.revenue - a.revenue || a.shop_name.localeCompare(b.shop_name),
        ),
      }))
      .sort((a, b) => {
        if (a.name === "Unassigned" && b.name !== "Unassigned") return 1;
        if (b.name === "Unassigned" && a.name !== "Unassigned") return -1;
        return (
          b.scans - a.scans ||
          b.revenue - a.revenue ||
          b.shopsCount - a.shopsCount ||
          a.name.localeCompare(b.name)
        );
      });
  })();

  const top5LocationPieData = locationPerformance
    .filter((l) => l.name !== "Unassigned" && l.scans > 0)
    .slice(0, 5)
    .map((l) => ({
      name: l.name,
      value: l.scans,
      revenue: l.revenue,
      discounts: l.discounts,
      uniqueCards: l.uniqueCards,
      shopsCount: l.shopsCount,
    }));

  const configuredLocationCount = locations.filter((l) => l.is_active !== false).length;

  // Current logged in administrator role for super-admin gating
  const activeAdminRole = db.currentUser?.admin_role || "admin";
  const isSuperAdmin = activeAdminRole === "super_admin";
  const isManager = activeAdminRole === "manager";
  const pendingShops = shops.filter((s) => s.status === "pending");

  const tabs = (
    [
      { id: "analytics", label: "Analytics", icon: BarChart3 },
      { id: "shops", label: "Partners", icon: Store },
      { id: "qrs", label: "QR Cards", icon: QrCode },
      { id: "referrers", label: "Referrers", icon: Users },
      { id: "geolocation", label: "Geolocation", icon: MapPin },
      { id: "reports", label: "Reports PDF", icon: FileText },
      { id: "customization", label: "Branding", icon: Palette },
      { id: "payments", label: "Payments", icon: Wallet },
      { id: "admins", label: "Admins", icon: Shield },
      { id: "audits", label: "Audit Logs", icon: History },
    ] as const
  ).filter((t) => {
    if (t.id === "admins" && !isSuperAdmin) return false;
    // Managers cannot access branding or Payment API credentials
    if (isManager && (t.id === "customization" || t.id === "payments")) return false;
    return true;
  });

  // Main menu + grouped Settings menu (Branding, Payments, Admins, Audit Logs)
  const settingsTabIds = ["customization", "payments", "admins", "audits"];
  const mainTabs = tabs.filter((t) => !settingsTabIds.includes(t.id));
  const settingsTabs = tabs.filter((t) => settingsTabIds.includes(t.id));

  const tabRoutes: Record<string, string> = {
    analytics: "/dashboard",
    shops: "/partners",
    qrs: "/customers",
    referrers: "/referrers",
    geolocation: "/geolocation",
    reports: "/reports",
    customization: "/customize",
    payments: "/payments",
    admins: "/admins",
    audits: "/logs",
  };

  // Sidebar UI state: collapse/expand (desktop icon rail) + mobile More pop-up
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);

  // Close mobile More pop-up on Escape
  useEffect(() => {
    if (!moreMenuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMoreMenuOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [moreMenuOpen]);

  // All pages not shown in the 4 primary mobile bottom-bar buttons
  const tabHints: Record<string, string> = {
    geolocation: "Rwandan cities",
    reports: "Sales ledger & PDF",
    customization: "Logos, colors & copy",
    payments: "APIs, revenue & reports",
    admins: "Staff roles & access",
    audits: "System activity log",
  };
  const moreMenuTabs = tabs
    .filter((t) => !["analytics", "shops", "qrs", "referrers"].includes(t.id))
    .map((t) => ({ ...t, hint: tabHints[t.id] || "Open page" }));

  // Settings submenu (Branding, Payments, Admins, Audit Logs) — open by
  // default when landing directly on one of its pages.
  const [settingsOpen, setSettingsOpen] = useState(
    settingsTabIds.includes(getInitialTab()),
  );
  // Shop guest-scan QR modal
  const [qrModalShop, setQrModalShop] = useState<Shop | null>(null);
  // Create/edit modals (full CRUD): lists stay on screen, forms open on demand
  const [shopModalOpen, setShopModalOpen] = useState(false);
  const [cardModalOpen, setCardModalOpen] = useState(false);

  // Preload live server card fee & PawaPay deposit status on mount and when opening QR Cards / Register New Card
  useEffect(() => {
    void loadCardDepositConfig();
  }, []);
  useEffect(() => {
    if (activeTab === "qrs" || (cardModalOpen && !isEditingCustomer)) {
      void loadCardDepositConfig();
    }
  }, [activeTab, cardModalOpen, isEditingCustomer]);

  // Keep PawaPay payer phone synced with customer phone until admin manually overrides it
  useEffect(() => {
    if (!isEditingCustomer && !custPayerPhoneEdited) {
      setCustPayerPhone(custPhone);
    }
  }, [custPhone, isEditingCustomer, custPayerPhoneEdited]);

  // Poll pending admin PawaPay deposit every 2 seconds until COMPLETED or FAILED
  useEffect(() => {
    if (!cardModalOpen || !adminPendingDeposit || adminPendingDeposit.status !== "processing") {
      return;
    }
    const id = adminPendingDeposit.deposit_id;
    const timer = window.setInterval(() => {
      if (!document.hidden) void pollAdminDepositStatus(id, false);
    }, 2000);
    const onVisible = () => {
      if (!document.hidden) void pollAdminDepositStatus(id, false);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [cardModalOpen, adminPendingDeposit?.deposit_id, adminPendingDeposit?.status]);

  useEffect(() => {
    if (!cardModalOpen || !adminPendingDeposit || adminPendingDeposit.status !== "processing" || !adminDepositStartedAt) {
      return;
    }

    const updateCountdown = () => {
      const elapsedSeconds = Math.floor((Date.now() - adminDepositStartedAt) / 1000);
      const secondsLeft = Math.max(0, 120 - elapsedSeconds);
      setAdminDepositSecondsLeft(secondsLeft);

      if (secondsLeft === 0) {
        setAdminDepositTimedOut(true);
        setAdminPendingDeposit((prev) =>
          prev && prev.deposit_id === adminPendingDeposit.deposit_id
            ? { ...prev, status: "failed", provider_status: "TRANSACTION FAILED" }
            : prev,
        );
        setAdminDepositStartedAt(null);
        setCustMsg("Payment timed out after 2 minutes. The card was NOT saved. Please retry or switch to CASH.");
      }
    };

    updateCountdown();
    const timer = window.setInterval(updateCountdown, 1000);
    return () => window.clearInterval(timer);
  }, [cardModalOpen, adminPendingDeposit?.deposit_id, adminPendingDeposit?.status, adminDepositStartedAt]);

  // List-level feedback (modals close on success, so confirmation lives here)
  const [shopListMsg, setShopListMsg] = useState("");
  const [cardListMsg, setCardListMsg] = useState("");

  const flashShopListMsg = (msg: string) => {
    setShopListMsg(msg);
    setTimeout(() => setShopListMsg(""), 5000);
  };
  const flashCardListMsg = (msg: string) => {
    setCardListMsg(msg);
    setTimeout(() => setCardListMsg(""), 5000);
  };
  // Bulk QR repair for partner shops
  const [shopQrFixMsg, setShopQrFixMsg] = useState("");
  const [fixingShopQrs, setFixingShopQrs] = useState(false);

  // 2-second live refresh. Only the active tab's datasets are polled; the
  // loop pauses while a modal / QR dialog is open or the tab is hidden.
  const adminLive = useLiveRefresh(refreshLive, {
    intervalMs: 2000,
    enabled: activeTab !== "customization" && activeTab !== "payments",
    pause: shopModalOpen || cardModalOpen || adminModalOpen || smtpModalOpen || geoModalOpen || locationPerfModalOpen || !!qrModalShop || Boolean(pdfPreviewUrl),
  });

  // Give every shop missing a guest-scan QR a valid unique one.
  const handleEnsureShopQRs = async () => {
    setShopQrFixMsg("Checking every shop for a valid guest-scan QR...");
    setFixingShopQrs(true);
    try {
      const { fixed, error } = await db.ensureAllShopQRCodes();
      if (error) {
        setShopQrFixMsg(error);
      } else {
        setShopQrFixMsg(
          fixed === 0
            ? "All shops already have a valid QR code."
            : `Fixed ${fixed} shop${fixed === 1 ? "" : "s"} — every shop now has a valid guest-scan QR.`,
        );
      }
      await loadData();
    } finally {
      setFixingShopQrs(false);
    }
  };

  const handleTabClick = (tabId: string) => {
    const route = tabRoutes[tabId] || "/dashboard";
    navigate(route);
    setActiveTab(tabId as typeof activeTab);
    if (settingsTabIds.includes(tabId)) {
      setSettingsOpen(true);
    }
    setMoreMenuOpen(false);
  };

  const settingsActive = settingsTabIds.includes(activeTab);

  const handleSettingsToggle = () => {
    if (sidebarCollapsed) {
      // From the icon rail, expand first so the submenu is visible.
      setSidebarCollapsed(false);
      setSettingsOpen(true);
      return;
    }
    setSettingsOpen((v) => !v);
  };

  // Main tabs + grouped Settings submenu (shared by sidebar and drawer).
  const renderNavItems = (collapsed: boolean) => (
    <>
      {mainTabs.map((tab) => {
        const Icon = tab.icon;
        const isActive = activeTab === tab.id;
        return (
          <button
            key={tab.id}
            onClick={() => handleTabClick(tab.id)}
            title={tab.label}
            className={`w-full px-3 py-2.5 rounded-xl text-xs font-semibold uppercase tracking-wider flex items-center gap-2.5 transition-all cursor-pointer min-h-[40px] ${collapsed ? "justify-center" : ""} ${
              isActive
                ? "bg-emerald-600 text-white shadow-sm"
                : "text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-800 dark:hover:text-slate-100"
            }`}
          >
            <Icon className="w-4 h-4 shrink-0" />
            {!collapsed && <span className="whitespace-nowrap">{tab.label}</span>}
          </button>
        );
      })}
      {/* Settings group */}
      <button
        onClick={handleSettingsToggle}
        title="Settings"
        className={`w-full px-3 py-2.5 rounded-xl text-xs font-semibold uppercase tracking-wider flex items-center gap-2.5 transition-all cursor-pointer min-h-[40px] ${collapsed ? "justify-center" : ""} ${
          settingsActive
            ? "bg-emerald-600 text-white shadow-sm"
            : "text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-800 dark:hover:text-slate-100"
        }`}
      >
        <Settings className="w-4 h-4 shrink-0" />
        {!collapsed && <span className="whitespace-nowrap flex-1 text-left">Settings</span>}
        {!collapsed && (
          <ChevronRight
            className={`w-3.5 h-3.5 shrink-0 transition-transform ${settingsOpen ? "rotate-90" : ""}`}
          />
        )}
      </button>
      {settingsOpen && !collapsed &&
        settingsTabs.map((tab) => {
          const Icon = tab.icon;
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              onClick={() => handleTabClick(tab.id)}
              title={tab.label}
              className={`w-full pl-3 pr-3 py-2 ml-4 rounded-xl text-xs font-semibold uppercase tracking-wider flex items-center gap-2.5 transition-all cursor-pointer border-l-2 ${
                isActive
                  ? "bg-emerald-600 text-white shadow-sm border-emerald-600"
                  : "text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-800 dark:hover:text-slate-100"
              }`}
              style={{ width: "calc(100% - 1rem)" }}
            >
              <Icon className="w-4 h-4 shrink-0" />
              <span className="whitespace-nowrap">{tab.label}</span>
            </button>
          );
        })}
    </>
  );

  const roleLabel =
    currentAdminRole === "super_admin"
      ? "Super Administrator"
      : currentAdminRole === "manager"
        ? "Manager"
        : "Administrator";

  const activeTabLabel =
    [...mainTabs, ...settingsTabs].find((t) => t.id === activeTab)?.label || "Dashboard";

  if (initialLoading) {
    return onReady ? null : (
      <CircularLoader
        fullScreen
        size="lg"
        label="Loading dashboard…"
        sublabel="Syncing shops, cards, sales, and live metrics"
      />
    );
  }

  return (
    <div
      className="min-h-screen bg-slate-50/60 dark:bg-slate-950 text-slate-800 dark:text-slate-100 lg:flex pb-20 lg:pb-0"
      id="admin-dashboard-root"
    >
      {/* MOBILE TOP BAR (clean header — navigation lives in bottom bar + interactive More pop-up) */}
      <div className="lg:hidden sticky top-0 z-30 bg-white/95 dark:bg-slate-900/95 backdrop-blur-md border-b border-slate-200 dark:border-slate-800 shadow-sm flex items-center gap-2.5 px-3.5 py-2.5">
        {customization?.logo_url ? (
          <img src={customization.logo_url} alt="Company Logo" className="h-8 w-auto object-contain shrink-0" />
        ) : (
          <BrandMonogram brand={cardBrand} className="w-8 h-8 rounded-lg text-xs shrink-0" />
        )}
        <div className="flex-1 min-w-0">
          <h1 className="text-sm font-bold text-slate-800 dark:text-slate-100 truncate leading-tight">
            {customization?.title || "Mi Advantage"}
          </h1>
          <p className="text-[10px] font-bold uppercase tracking-wider text-emerald-600 dark:text-emerald-400 truncate">
            {activeTabLabel}
          </p>
        </div>
        <LiveBadge live={adminLive} compact />
        <ThemeToggle variant="sidebar" />
      </div>

      {/* SIDE NAV BAR — collapsible, full viewport height, scrollable nav */}
      <aside className={`hidden lg:flex lg:sticky lg:top-0 lg:h-screen lg:shrink-0 bg-white dark:bg-slate-900 lg:border-r border-slate-200 dark:border-slate-800 shadow-sm flex-col transition-all duration-300 ${sidebarCollapsed ? "lg:w-20" : "lg:w-64"}`}>
        {/* LOGO & TITLE + COLLAPSE BUTTON */}
        <div className={`flex items-center gap-3 p-4 border-b border-slate-100 dark:border-slate-800 ${sidebarCollapsed ? "flex-col" : ""}`}>
          {customization?.logo_url ? (
            <img
              src={customization.logo_url}
              alt="Company Logo"
              className={
                sidebarCollapsed
                  ? "h-10 w-10 rounded-xl object-contain shrink-0"
                  : "h-10 w-auto max-w-[140px] object-contain shrink-0"
              }
            />
          ) : (
            <BrandMonogram brand={cardBrand} className="w-10 h-10 rounded-xl text-sm shrink-0" />
          )}
          {!sidebarCollapsed && (
            <div className="flex-1 min-w-0">
              <h1 className="text-sm font-bold text-slate-800 dark:text-slate-100 truncate">{customization?.title || "Mi Advantage"}</h1>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">{roleLabel}</p>
            </div>
          )}
          <button
            onClick={() => setSidebarCollapsed(!sidebarCollapsed)}
            className="p-1.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg text-slate-600 dark:text-slate-300 cursor-pointer shrink-0"
            title={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
            aria-label={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
          >
            {sidebarCollapsed ? <ChevronRight className="w-4 h-4" /> : <ChevronLeft className="w-4 h-4" />}
          </button>
        </div>
        {!sidebarCollapsed && (
          <div className="px-4 pt-3">
            <LiveBadge live={adminLive} />
          </div>
        )}

        {/* NAV LINKS — vertical, scrollable, full height */}
        <nav className="flex flex-col gap-1.5 p-3 overflow-y-auto flex-1 min-h-0">
          {renderNavItems(sidebarCollapsed)}
        </nav>

        {/* LOGOUT — pinned to sidebar bottom */}
        <div className="p-3 border-t border-slate-100 dark:border-slate-800">
          <div className={`flex items-center gap-2 ${sidebarCollapsed ? "flex-col" : ""}`}>
            <div className={sidebarCollapsed ? "" : "shrink-0"}>
              <ThemeToggle variant="sidebar" title="Toggle dark theme" />
            </div>
            <button
              onClick={onLogout}
              title="Logout"
              className="flex-1 px-3 py-2.5 bg-red-600 hover:bg-red-700 active:scale-[0.98] text-white rounded-xl text-xs font-bold border border-red-600 shadow-sm cursor-pointer whitespace-nowrap flex items-center gap-2 justify-center transition-all"
            >
              <LogOut className="w-4 h-4 shrink-0" />
              {!sidebarCollapsed && <span>Logout</span>}
            </button>
          </div>
        </div>
      </aside>

      {/* MAIN CONTENT */}
      <div className="flex-1 min-w-0">
        <div className="max-w-7xl mx-auto px-4 py-6">
          {/* RENDER ACTIVE TAB BODY */}
          <div id="admin-tab-body" className="transition-all duration-300">
        {/* --- TAB: PARTNER SHOPS MANAGEMENT --- */}
        {activeTab === "shops" && (
          <div
            className="grid grid-cols-1 gap-8"
            id="admin-shops-management"
          >
            {/* Pending shop approvals (visible to all admins) */}
            {pendingShops.length > 0 && (
              <div className="lg:col-span-12 bg-amber-50/60 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-900 rounded-2xl p-6">
                <div className="flex items-center justify-between gap-4 mb-4">
                  <div>
                    <h3 className="text-base font-bold text-slate-800 dark:text-slate-100 uppercase tracking-wider flex items-center gap-2">
                      <Clock className="w-5 h-5 text-amber-600 dark:text-amber-400" />
                      <span>Shop Applications Awaiting Approval</span>
                      <span className="px-2 py-0.5 rounded-full text-xs font-bold bg-amber-100 dark:bg-amber-900/60 text-amber-800 dark:text-amber-200">
                        {pendingShops.length}
                      </span>
                    </h3>
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {pendingShops.map((shop) => (
                    <div
                      key={shop.id}
                      className="p-4 border border-amber-200 dark:border-amber-900 bg-white dark:bg-slate-900 rounded-2xl flex flex-col gap-3"
                    >
                      <div className="flex items-start gap-3">
                        <div className="w-11 h-11 rounded-xl bg-amber-50 dark:bg-amber-950/50 border border-amber-100 dark:border-amber-900 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
                          <Store className="w-5 h-5" />
                        </div>
                        <div className="min-w-0">
                          <h4 className="font-bold text-sm text-slate-800 dark:text-slate-100 truncate">
                            {shop.shop_name}
                          </h4>
                          <span className="text-[10px] text-slate-400 block truncate font-semibold">
                            {shop.email}
                          </span>
                          <span className="inline-block mt-1 bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-900 text-[10px] font-extrabold px-2.5 py-0.5 rounded-full uppercase tracking-wider">
                            {shop.discount_percent}% Disc • Pending
                          </span>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 border-t border-slate-100 dark:border-slate-800 pt-3">
                        {(() => {
                          const contractHref = safeDocumentHref(shop.contract);
                          return contractHref ? (
                            <a
                              href={contractHref}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-lg text-[10px] font-bold uppercase tracking-wider cursor-pointer"
                              title="View uploaded contract document"
                            >
                              <FileText className="w-3.5 h-3.5" /> Contract
                            </a>
                          ) : null;
                        })()}
                        {(() => {
                          const rdbHref = safeDocumentHref(shop.rdb_certificate);
                          return rdbHref ? (
                            <a
                              href={rdbHref}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-lg text-[10px] font-bold uppercase tracking-wider"
                              title="View uploaded RDB business registration certificate"
                            >
                              <FileText className="w-3.5 h-3.5" /> RDB Certificate
                            </a>
                          ) : null;
                        })()}
                        {!shop.contract && (
                          <span className="text-[10px] text-red-500 font-semibold uppercase tracking-wider">
                            No contract
                          </span>
                        )}
                        {!shop.rdb_certificate && (
                          <span className="text-[10px] text-red-500 font-semibold uppercase tracking-wider">
                            No RDB
                          </span>
                        )}
                      </div>

                <div className="flex gap-2">
                        <button
                          onClick={() => handleApproveShop(shop.id)}
                          className="flex-1 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-[10px] font-bold uppercase tracking-wider transition-all cursor-pointer"
                        >
                          Approve Shop
                        </button>
                        <button
                          onClick={() => handleRejectShop(shop.id)}
                          className="flex-1 py-2 bg-red-50 dark:bg-red-950/50 hover:bg-red-100 dark:hover:bg-red-900/40 text-red-600 dark:text-red-400 border border-red-200 dark:border-red-900 rounded-lg text-[10px] font-bold uppercase tracking-wider transition-all cursor-pointer"
                        >
                          Reject Application
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Shop create/edit modal — Add New Partner creates, row Edit updates */}
            {shopModalOpen && (
            <div className="fixed inset-0 bg-slate-900/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
              <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-lg w-full max-h-[90vh] overflow-y-auto shadow-2xl p-6 relative">
                <button onClick={() => resetShopForm()} aria-label="Close" title="Close" className="absolute top-4 right-4 p-1.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg text-slate-500 dark:text-slate-400 cursor-pointer">
                  <X className="w-4 h-4" />
                </button>
              <h3 className="text-base font-bold text-slate-800 dark:text-slate-100 mb-1 uppercase tracking-wider flex items-center gap-2">
                <Plus className="w-5 h-5 text-emerald-600 dark:text-emerald-400" />
                <span>
                  {isEditingShop
                    ? "Edit Partner Shop"
                    : "Register New Partner Shop"}
                </span>
              </h3>

              <form onSubmit={handleSaveShop} className="space-y-4 mt-4">
                <div>
                  <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">
                    Shop/Outlet Name
                  </label>
                  <input
                    type="text"
                    required
                    placeholder="Shop name"
                    value={shopName}
                    onChange={(e) => setShopName(e.target.value)}
                    className="w-full px-4 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm text-slate-800 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:border-transparent font-semibold"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">
                    Standard Discount %
                  </label>
                  <input
                    type="number"
                    required
                    min="1"
                    max="99"
                    placeholder="e.g. 15 (stands for 15%)"
                    value={shopDiscount}
                    onChange={(e) =>
                      setShopDiscount(
                        e.target.value === "" ? "" : Number(e.target.value),
                      )
                    }
                    className="w-full px-4 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm text-slate-800 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:border-transparent font-semibold"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">
                    Shop Email (Login ID)
                  </label>
                  <input
                    type="email"
                    required
                    placeholder="e.g. simba@shop.com"
                    value={shopEmail}
                    onChange={(e) => setShopEmail(e.target.value)}
                    className="w-full px-4 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm text-slate-800 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:border-transparent font-semibold"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">
                    Business Description (Join-page carousel)
                  </label>
                  <textarea
                    rows={3}
                    placeholder="e.g. Family supermarket in Kacyiru — fresh groceries, bakery and household goods."
                    value={shopDescription}
                    onChange={(e) => setShopDescription(e.target.value)}
                    className="w-full px-4 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm text-slate-800 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:border-transparent font-semibold resize-y"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">
                      Business Type
                    </label>
                    <select
                      value={shopBusinessType}
                      onChange={(e) => setShopBusinessType(e.target.value)}
                      className="w-full px-4 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:border-transparent font-semibold"
                    >
                      {BUSINESS_TYPES.map((t) => (
                        <option key={t} value={t}>
                          {BUSINESS_TYPE_LABELS[t]}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">
                      Discount Applies To
                    </label>
                    <select
                      value={shopDiscountScope}
                      onChange={(e) => setShopDiscountScope(e.target.value)}
                      className="w-full px-4 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:border-transparent font-semibold"
                    >
                      {DISCOUNT_SCOPES.map((s) => (
                        <option key={s} value={s}>
                          {DISCOUNT_SCOPE_LABELS[s]}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">
                    Location
                  </label>
                  <select
                    id="shop-modal-location"
                    value={shopLocation}
                    onChange={(e) => setShopLocation(e.target.value)}
                    className="w-full px-4 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:border-transparent font-semibold"
                  >
                    <option value="">
                      {locations.length > 0 ? "Select City / Location" : "No cities added yet"}
                    </option>
                    {shopLocation &&
                      !locations.some(
                        (l) => l.name.toLowerCase() === shopLocation.trim().toLowerCase(),
                      ) && <option value={shopLocation}>{shopLocation}</option>}
                    {locations
                      .filter((l) => l.is_active !== false || l.name.toLowerCase() === shopLocation.trim().toLowerCase())
                      .map((loc) => (
                        <option key={loc.id} value={loc.name}>
                          {loc.name}
                          {loc.province ? ` — ${loc.province}` : ""}
                        </option>
                      ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">
                    Shop Password{" "}
                    {isEditingShop && "(Leave blank to keep same)"}
                  </label>
                  <input
                    type="password"
                    autoComplete="new-password"
                    required={!isEditingShop}
                    placeholder="Password for shop login"
                    value={shopPassword}
                    onChange={(e) => setShopPassword(e.target.value)}
                    className="w-full px-4 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm text-slate-800 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:border-transparent font-semibold"
                  />
                </div>

                <div className="flex gap-2.5 pt-2">
                  <button
                    type="submit"
                    className="flex-1 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold uppercase tracking-wider transition-all shadow-sm cursor-pointer"
                  >
                    {isEditingShop ? "Save Changes" : "Register Shop"}
                  </button>
                  {isEditingShop && (
                    <button
                      type="button"
                      onClick={resetShopForm}
                      className="px-4 py-2.5 border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 rounded-xl text-xs font-semibold uppercase tracking-wide transition-all cursor-pointer"
                    >
                      Cancel
                    </button>
                  )}
                </div>

                {shopMsg && (
                  <p className="text-xs text-center font-semibold text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/50 p-2.5 rounded-xl border border-red-100 dark:border-red-900">
                    {shopMsg}
                  </p>
                )}
              </form>
              </div>
            </div>
            )}

            {/* List of registered shops (7 cols) */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-2xl shadow-sm p-6">
              <div className="flex flex-wrap items-start justify-between gap-3 mb-4">
                <h3 className="text-base font-bold text-slate-800 dark:text-slate-100 uppercase tracking-wider">
                  Shop Registry Overview
                </h3>
                <div className="flex flex-wrap gap-2">
                  <button
                    onClick={() => {
                      resetShopForm();
                      setShopModalOpen(true);
                    }}
                    className="px-3 py-1.5 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-[11px] font-bold uppercase tracking-wider cursor-pointer inline-flex items-center gap-1.5"
                    title="Open the form to add a new partner shop"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Add New Partner</span>
                  </button>
                  <button
                    onClick={handleEnsureShopQRs}
                    disabled={fixingShopQrs}
                    className="px-3 py-1.5 bg-emerald-50 dark:bg-emerald-950/50 hover:bg-emerald-100 dark:hover:bg-emerald-900/50 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 rounded-xl text-[11px] font-bold uppercase tracking-wider cursor-pointer disabled:opacity-60"
                    title="Give every shop missing a QR a valid guest-scan code"
                  >
                    {fixingShopQrs ? "Checking..." : "Ensure shop QRs"}
                  </button>
                </div>
              </div>
              {shopListMsg && (
                <p className="text-xs font-semibold text-emerald-800 dark:text-emerald-200 bg-emerald-50 dark:bg-emerald-950/50 p-2.5 rounded-xl border border-emerald-100 dark:border-emerald-900 mb-4">
                  {shopListMsg}
                </p>
              )}
              {shopQrFixMsg && (
                <p className="text-xs font-semibold text-emerald-800 dark:text-emerald-200 bg-emerald-50 dark:bg-emerald-950/50 p-2.5 rounded-xl border border-emerald-100 dark:border-emerald-900 mb-4">
                  {shopQrFixMsg}
                </p>
              )}

               {/* MOBILE PARTNER SHOP CARDS */}
               <div className="md:hidden space-y-3">
                 {shops.filter((s) => s.status !== "pending").length === 0 ? (
                   <div className="p-8 text-center text-xs text-slate-400 font-semibold rounded-xl border border-slate-200 dark:border-slate-800">
                     No shops registered yet.
                   </div>
                 ) : (
                   shops
                     .filter((s) => s.status !== "pending")
                     .map((shop) => (
                       <div
                         key={shop.id}
                         className="mi-touch-card rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/50 p-3.5 space-y-3"
                       >
                         <div className="flex items-start justify-between gap-2">
                           <div className="min-w-0">
                             <p className="text-sm font-bold text-slate-800 dark:text-slate-100 truncate">
                               {shop.shop_name}
                             </p>
                             <p className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 truncate mt-0.5">
                               {shop.email}
                             </p>
                             {shop.location && (
                               <span className="inline-flex items-center gap-1 mt-1 text-[10px] font-bold text-cyan-700 dark:text-cyan-300">
                                 <MapPin className="w-3 h-3" />
                                 {shop.location}
                               </span>
                             )}
                           </div>
                           <div className="flex items-center gap-1.5 shrink-0">
                             <span className="bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 px-2 py-0.5 rounded-full text-[10px] font-bold">
                               {shop.discount_percent}%
                             </span>
                             <span
                               className={`px-2 py-0.5 rounded-full text-[10px] font-bold capitalize ${
                                 shop.status === "approved"
                                   ? "bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300"
                                   : shop.status === "pending"
                                     ? "bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300"
                                     : "bg-red-50 dark:bg-red-950/50 text-red-600 dark:text-red-400"
                               }`}
                             >
                               {shop.status || "approved"}
                             </span>
                           </div>
                         </div>

                         <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-200/80 dark:border-slate-800">
                           {shop.qr_code ? (
                             <button
                               type="button"
                               onClick={() => setQrModalShop(shop)}
                               className="inline-flex items-center gap-1.5 px-2.5 py-1.5 bg-emerald-50 dark:bg-emerald-950/60 hover:bg-emerald-100 dark:hover:bg-emerald-900/50 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 rounded-xl text-[11px] font-bold font-mono cursor-pointer active:scale-95"
                             >
                               <QrCode className="w-3.5 h-3.5" />
                               <span>{shop.qr_code}</span>
                             </button>
                           ) : (
                             <span className="text-[11px] text-slate-400 font-semibold">
                               No QR code yet
                             </span>
                           )}
                           {(() => {
                             const contractHref = safeDocumentHref(shop.contract);
                             return contractHref ? (
                               <a
                                 href={contractHref}
                                 target="_blank"
                                 rel="noopener noreferrer"
                                 className="px-2.5 py-1.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-[11px] font-semibold text-slate-700 dark:text-slate-200"
                               >
                                 Contract
                               </a>
                             ) : null;
                           })()}
                           {(() => {
                             const rdbHref = safeDocumentHref(shop.rdb_certificate);
                             return rdbHref ? (
                               <a
                                 href={rdbHref}
                                 target="_blank"
                                 rel="noopener noreferrer"
                                 className="px-2.5 py-1.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-[11px] font-semibold text-slate-700 dark:text-slate-200"
                               >
                                 RDB
                               </a>
                             ) : null;
                           })()}
                         </div>

                         <div className="grid grid-cols-2 gap-2">
                           {shop.status === "pending" && (
                             <>
                               <button
                                 type="button"
                                 onClick={() => handleApproveShop(shop.id)}
                                 className="py-2 px-3 bg-emerald-50 dark:bg-emerald-950/50 hover:bg-emerald-100 border border-emerald-200 dark:border-emerald-800 rounded-xl text-xs font-bold text-emerald-700 dark:text-emerald-300 inline-flex items-center justify-center gap-1.5 cursor-pointer active:scale-[0.98]"
                               >
                                 <CheckCircle2 className="w-3.5 h-3.5" />
                                 <span>Approve</span>
                               </button>
                               <button
                                 type="button"
                                 onClick={() => handleRejectShop(shop.id)}
                                 className="py-2 px-3 bg-red-50 dark:bg-red-950/50 hover:bg-red-100 border border-red-200 dark:border-red-900 rounded-xl text-xs font-bold text-red-600 dark:text-red-400 inline-flex items-center justify-center gap-1.5 cursor-pointer active:scale-[0.98]"
                               >
                                 <XCircle className="w-3.5 h-3.5" />
                                 <span>Reject</span>
                               </button>
                             </>
                           )}
                           <button
                             type="button"
                             onClick={() => handleEditShopClick(shop)}
                             className="py-2 px-3 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-bold text-slate-700 dark:text-slate-200 inline-flex items-center justify-center gap-1.5 cursor-pointer active:scale-[0.98]"
                           >
                             <Edit className="w-3.5 h-3.5" />
                             <span>Edit</span>
                           </button>
                           <button
                             type="button"
                             onClick={() => handleDeleteShopClick(shop.id)}
                             className="py-2 px-3 bg-red-50 dark:bg-red-950/50 hover:bg-red-100 dark:hover:bg-red-900/40 border border-red-200 dark:border-red-900 rounded-xl text-xs font-bold text-red-600 dark:text-red-400 inline-flex items-center justify-center gap-1.5 cursor-pointer active:scale-[0.98]"
                           >
                             <Trash2 className="w-3.5 h-3.5" />
                             <span>Delete</span>
                           </button>
                         </div>
                       </div>
                     ))
                 )}
               </div>

               {/* DESKTOP PARTNER SHOPS TABLE */}
               <div className="hidden md:block overflow-x-auto">
                 <table className="w-full text-xs border-collapse">
                   <thead>
                     <tr className="bg-slate-100 dark:bg-slate-800 border-b border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300 uppercase tracking-wider text-[10px]">
                       <th className="p-3 text-left">Shop Name</th>
                       <th className="p-3 text-left">Location</th>
                       <th className="p-3 text-left">Email</th>
                       <th className="p-3 text-left">Discount</th>
                       <th className="p-3 text-left">Shop QR</th>
                       <th className="p-3 text-left">Status</th>
                       <th className="p-3 text-left">Documents</th>
                       <th className="p-3 text-right">Actions</th>
                     </tr>
                   </thead>
                   <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-slate-700 dark:text-slate-200 font-semibold">
                      {shops.filter((s) => s.status !== "pending").length === 0 ? (
                        <tr><td colSpan={8} className="p-8 text-center text-slate-400">No shops registered yet.</td></tr>
                      ) : shops.filter((s) => s.status !== "pending").map((shop) => (
                       <tr key={shop.id} className="hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors">
                         <td className="p-3 font-bold text-slate-800 dark:text-slate-100">{shop.shop_name}</td>
                         <td className="p-3">
                           {shop.location ? (
                             <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-cyan-50 dark:bg-cyan-950/50 text-cyan-700 dark:text-cyan-300 border border-cyan-100 dark:border-cyan-900 text-[10px] font-bold">
                               <MapPin className="w-3 h-3" />
                               {shop.location}
                             </span>
                           ) : (
                             <span className="text-slate-400">—</span>
                           )}
                         </td>
                         <td className="p-3 text-slate-600 dark:text-slate-300">{shop.email}</td>
                         <td className="p-3"><span className="bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-100 dark:border-emerald-900 px-2 py-0.5 rounded-full text-[10px] font-bold">{shop.discount_percent}%</span></td>
                         <td className="p-3">
                            {shop.qr_code ? (
                              <button
                                onClick={() => { setQrModalShop(shop); }}
                                className="inline-flex items-center gap-1 px-2 py-1 bg-emerald-50 dark:bg-emerald-950/50 hover:bg-emerald-100 dark:hover:bg-emerald-900/50 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 rounded-lg text-[10px] font-bold font-mono cursor-pointer"
                                title="View guest-scan QR code"
                              >
                                <QrCode className="w-3.5 h-3.5" />
                                {shop.qr_code}
                              </button>
                            ) : (
                              <span
                                className="inline-block px-2 py-1 text-slate-300 dark:text-slate-600 text-[10px] font-bold"
                                title="No code yet — use Ensure shop QRs above to issue one"
                              >
                                —
                              </span>
                            )}
                         </td>
                         <td className="p-3">
                           <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${shop.status === "approved" ? "bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300" : shop.status === "pending" ? "bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300" : "bg-red-50 dark:bg-red-950/50 text-red-600 dark:text-red-400"}`}>
                             {shop.status || "approved"}
                           </span>
                         </td>
                         <td className="p-3">
                           <div className="flex gap-1">
                             {(() => {
                               const contractHref = safeDocumentHref(shop.contract);
                               return contractHref ? <a href={contractHref} target="_blank" rel="noopener noreferrer" className="px-2 py-0.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded text-[10px] font-semibold text-slate-700 dark:text-slate-200">Contract</a> : null;
                             })()}
                             {(() => {
                               const rdbHref = safeDocumentHref(shop.rdb_certificate);
                               return rdbHref ? <a href={rdbHref} target="_blank" rel="noopener noreferrer" className="px-2 py-0.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded text-[10px] font-semibold text-slate-700 dark:text-slate-200">RDB</a> : null;
                             })()}
                           </div>
                         </td>
                         <td className="p-3 text-right">
                           <div className="flex items-center justify-end gap-1.5">
                             {shop.status === "pending" && (
                               <>
                                 <button onClick={() => handleApproveShop(shop.id)} className="p-1.5 bg-emerald-50 dark:bg-emerald-950/50 hover:bg-emerald-100 dark:hover:bg-emerald-900/50 rounded text-emerald-700 dark:text-emerald-300" title="Approve"><CheckCircle2 className="w-3.5 h-3.5" /></button>
                                 <button onClick={() => handleRejectShop(shop.id)} className="p-1.5 bg-red-50 dark:bg-red-950/50 hover:bg-red-100 dark:hover:bg-red-900/40 rounded text-red-600 dark:text-red-400" title="Reject"><XCircle className="w-3.5 h-3.5" /></button>
                               </>
                             )}
                             <button onClick={() => handleEditShopClick(shop)} className="p-1.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded text-slate-600 dark:text-slate-300" title="Edit"><Edit className="w-3.5 h-3.5" /></button>
                             <button onClick={() => handleDeleteShopClick(shop.id)} className="p-1.5 bg-red-50 dark:bg-red-950/50 hover:bg-red-100 dark:hover:bg-red-900/40 rounded text-red-600 dark:text-red-400" title="Delete"><Trash2 className="w-3.5 h-3.5" /></button>
                           </div>
                         </td>
                       </tr>
                     ))}
                   </tbody>
                 </table>
               </div>
            </div>
          </div>
        )}

        {/* --- TAB: ANALYTICS (PRIMARY DASHBOARD VIEW) --- */}
        {activeTab === "analytics" && (
          <div className="space-y-6" id="admin-analytics-dashboard">

            {/* REAL-TIME KPI SUMMARY CARDS */}
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 sm:gap-4">
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 shadow-sm">
                <div className="flex items-center gap-2 mb-2">
                  <div className="p-2 bg-emerald-50 dark:bg-emerald-950/50 rounded-lg"><DollarSign className="w-4 h-4 text-emerald-600 dark:text-emerald-400" /></div>
                </div>
                <span className="text-[10px] text-slate-500 dark:text-slate-400 block uppercase tracking-wider font-semibold">Revenue</span>
                <span className="text-lg font-bold text-slate-800 dark:text-slate-100">{allTimeSalesAmount.toLocaleString()} RWF</span>
              </div>
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 shadow-sm">
                <div className="flex items-center gap-2 mb-2">
                  <div className="p-2 bg-blue-50 dark:bg-blue-950/50 rounded-lg"><Tag className="w-4 h-4 text-blue-600 dark:text-blue-400" /></div>
                </div>
                <span className="text-[10px] text-slate-500 dark:text-slate-400 block uppercase tracking-wider font-semibold">Discounts</span>
                <span className="text-lg font-bold text-slate-800 dark:text-slate-100">{allTimeDiscounts.toLocaleString()} RWF</span>
              </div>
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 shadow-sm">
                <div className="flex items-center gap-2 mb-2">
                  <div className="p-2 bg-purple-50 dark:bg-purple-950/50 rounded-lg"><ShoppingBag className="w-4 h-4 text-purple-600 dark:text-purple-400" /></div>
                </div>
                <span className="text-[10px] text-slate-500 dark:text-slate-400 block uppercase tracking-wider font-semibold">Gross Sales</span>
                <span className="text-lg font-bold text-slate-800 dark:text-slate-100">{allTimeGrossSales.toLocaleString()} RWF</span>
              </div>
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 shadow-sm">
                <div className="flex items-center gap-2 mb-2">
                  <div className="p-2 bg-amber-50 dark:bg-amber-950/50 rounded-lg"><Users className="w-4 h-4 text-amber-600 dark:text-amber-400" /></div>
                </div>
                <span className="text-[10px] text-slate-500 dark:text-slate-400 block uppercase tracking-wider font-semibold">Customers</span>
                <span className="text-lg font-bold text-slate-800 dark:text-slate-100">{customers.length} Members</span>
              </div>
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 shadow-sm">
                <div className="flex items-center gap-2 mb-2">
                  <div className="p-2 bg-teal-50 dark:bg-teal-950/50 rounded-lg"><Store className="w-4 h-4 text-teal-600 dark:text-teal-400" /></div>
                </div>
                <span className="text-[10px] text-slate-500 dark:text-slate-400 block uppercase tracking-wider font-semibold">Partners</span>
                <span className="text-lg font-bold text-slate-800 dark:text-slate-100">{shops.length} Active</span>
              </div>
              <button
                type="button"
                id="analytics-locations-kpi-card"
                onClick={() => {
                  setFocusedLocationName(null);
                  setLocationPerfModalOpen(true);
                }}
                className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:border-cyan-400 dark:hover:border-cyan-600 rounded-2xl p-4 shadow-sm text-left transition-all cursor-pointer group"
              >
                <div className="flex items-center justify-between gap-2 mb-2">
                  <div className="p-2 bg-cyan-50 dark:bg-cyan-950/50 rounded-lg"><MapPin className="w-4 h-4 text-cyan-600 dark:text-cyan-400" /></div>
                  <ChevronRight className="w-4 h-4 text-slate-300 group-hover:text-cyan-600 transition-colors" />
                </div>
                <span className="text-[10px] text-slate-500 dark:text-slate-400 block uppercase tracking-wider font-semibold">Locations</span>
                <span className="text-lg font-bold text-slate-800 dark:text-slate-100">{configuredLocationCount} Cities</span>
              </button>
            </div>

            {/* REFERRAL PROGRAM WORK METRICS (VISIBLE TO ADMIN & MANAGER) */}
            <ReferralMetricsStrip onOpenReferrals={() => handleTabClick("referrers")} />

            {/* INTERACTIVE CHARTS ROW */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm p-6">
                <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100 uppercase tracking-wider mb-4 flex items-center gap-2">
                  <BarChart3 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                  <span>System Performance (Past 10 Days)</span>
                </h3>
                <div className="h-64 w-full text-xs font-semibold">
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart data={systemDailyData}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" vertical={false} />
                      <XAxis dataKey="date" stroke="#64748b" fontSize={10} tickLine={false} />
                      <YAxis stroke="#64748b" fontSize={10} tickLine={false} />
                      <Tooltip contentStyle={{ backgroundColor: "#fff", borderColor: "#e2e8f0", borderRadius: "12px", color: "#1e293b" }} itemStyle={{ color: "#059669" }} labelStyle={{ fontWeight: "bold", color: "#1e293b" }} formatter={(v) => [`${Number(v).toLocaleString()} RWF`, "Amount"]} />
                      <Legend wrapperStyle={{ paddingTop: "10px" }} />
                      <Line type="monotone" dataKey="systemRevenue" stroke="#059669" strokeWidth={3} name="Total Sales" dot={{ r: 4, stroke: "#fff", strokeWidth: 2 }} activeDot={{ r: 6 }} />
                      <Line type="monotone" dataKey="systemDiscount" stroke="#8b5cf6" strokeWidth={2} name="Total Discount" dot={{ r: 2 }} />
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              </div>
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm p-6">
                <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100 uppercase tracking-wider mb-4 flex items-center gap-2">
                  <Store className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                  <span>Revenue per Shop Outlet</span>
                </h3>
                <div className="h-64 w-full text-xs font-semibold">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={monthlySalesChartData}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" vertical={false} />
                      <XAxis dataKey="name" stroke="#64748b" fontSize={10} tickLine={false} />
                      <YAxis stroke="#64748b" fontSize={10} tickLine={false} />
                      <Tooltip contentStyle={{ backgroundColor: "#fff", borderColor: "#e2e8f0", borderRadius: "12px", color: "#1e293b" }} itemStyle={{ color: "#059669" }} labelStyle={{ fontWeight: "bold", color: "#1e293b" }} formatter={(v) => [`${Number(v).toLocaleString()} RWF`, "Amount"]} />
                      <Legend wrapperStyle={{ paddingTop: "10px" }} />
                      <Bar dataKey="revenue" fill="#059669" radius={[4, 4, 0, 0]} name="Net Revenue" />
                      <Bar dataKey="discount" fill="#3b82f6" radius={[4, 4, 0, 0]} name="Discounts Given" />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </div>
            </div>

            {/* MIDDLE ROW: Market Share + Top 5 Locations Pie + Histogram + Leaderboard */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm p-6">
                <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100 uppercase tracking-wider mb-4">Market Share</h3>
                <div className="h-56 w-full text-[10px] flex items-center justify-center">
                  {pieChartData.length === 0 ? (
                    <div className="text-slate-400 font-semibold text-xs">No transaction history.</div>
                  ) : (
                    <ResponsiveContainer width="100%" height="100%">
                      <PieChart>
                        <Pie data={pieChartData} cx="50%" cy="50%" innerRadius={50} outerRadius={75} paddingAngle={3} dataKey="value">
                          {pieChartData.map((entry, index) => (<Cell key={index} fill={COLORS[index % COLORS.length]} />))}
                        </Pie>
                        <Tooltip />
                      </PieChart>
                    </ResponsiveContainer>
                  )}
                </div>
                <div className="mt-4 flex flex-wrap gap-2.5 justify-center max-h-24 overflow-y-auto pr-1">
                  {pieChartData.map((item, index) => (
                    <div key={item.name} className="flex items-center gap-1.5 text-[10px] text-slate-600 dark:text-slate-300 font-semibold">
                      <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: COLORS[index % COLORS.length] }} />
                      <span className="truncate max-w-[80px]">{item.name}</span>
                    </div>
                  ))}
                </div>
              </div>

              <div
                id="analytics-top-locations-card"
                role="button"
                tabIndex={0}
                onClick={() => {
                  setFocusedLocationName(null);
                  setLocationPerfModalOpen(true);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    setFocusedLocationName(null);
                    setLocationPerfModalOpen(true);
                  }
                }}
                className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:border-cyan-400 dark:hover:border-cyan-600 rounded-2xl shadow-sm p-6 cursor-pointer transition-all group"
              >
                <div className="flex items-center justify-between gap-2 mb-4">
                  <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100 uppercase tracking-wider flex items-center gap-2">
                    <MapPin className="w-4 h-4 text-cyan-600 dark:text-cyan-400" />
                    <span>Top 5 Locations</span>
                  </h3>
                  <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-cyan-50 dark:bg-cyan-950/50 text-cyan-700 dark:text-cyan-300 border border-cyan-200/80 dark:border-cyan-900 text-[10px] font-bold uppercase tracking-wider group-hover:bg-cyan-100 dark:group-hover:bg-cyan-900/60 transition-colors">
                    <span>View All ({locationPerformance.length})</span>
                    <ChevronRight className="w-3 h-3" />
                  </span>
                </div>
                <div className="h-56 w-full text-[10px] flex items-center justify-center">
                  {top5LocationPieData.length === 0 ? (
                    <div className="text-slate-400 font-semibold text-xs">No location card usage yet.</div>
                  ) : (
                    <ResponsiveContainer width="100%" height="100%">
                      <PieChart>
                        <Pie
                          data={top5LocationPieData}
                          cx="50%"
                          cy="50%"
                          innerRadius={50}
                          outerRadius={75}
                          paddingAngle={3}
                          dataKey="value"
                          onClick={(entry: any, _idx: number, e: any) => {
                            e?.stopPropagation?.();
                            setFocusedLocationName(entry?.name || null);
                            setLocationPerfModalOpen(true);
                          }}
                        >
                          {top5LocationPieData.map((entry, index) => (
                            <Cell key={entry.name} fill={COLORS[index % COLORS.length]} className="cursor-pointer" />
                          ))}
                        </Pie>
                        <Tooltip
                          formatter={(val: any, _name: any, props: any) => [
                            `${Number(val).toLocaleString()} scans • ${Number(props?.payload?.revenue || 0).toLocaleString()} RWF`,
                            props?.payload?.name || "Location",
                          ]}
                        />
                      </PieChart>
                    </ResponsiveContainer>
                  )}
                </div>
                <div className="mt-4 flex flex-wrap gap-2.5 justify-center max-h-24 overflow-y-auto pr-1">
                  {top5LocationPieData.map((item, index) => (
                    <div key={item.name} className="flex items-center gap-1.5 text-[10px] text-slate-600 dark:text-slate-300 font-semibold">
                      <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: COLORS[index % COLORS.length] }} />
                      <span className="truncate max-w-[100px]">{item.name} ({item.value})</span>
                    </div>
                  ))}
                </div>
              </div>

              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm p-6">
                <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100 uppercase tracking-wider mb-3">Price Range Distribution</h3>
                <div className="h-64 w-full text-xs font-semibold">
                  {sales.length === 0 ? (
                    <div className="h-full flex items-center justify-center text-slate-400 font-semibold text-xs">No transaction history.</div>
                  ) : (
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={histogramData} margin={{ top: 8, right: 0, left: -18, bottom: 0 }} barCategoryGap="18%" barGap={2}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" vertical={false} />
                      <XAxis dataKey="range" stroke="#64748b" fontSize={9} tickLine={false} interval={0} angle={-30} textAnchor="end" height={44} />
                      <YAxis yAxisId="count" stroke="#3b82f6" fontSize={10} tickLine={false} allowDecimals={false} domain={[0, (max: number) => Math.max(1, Math.ceil(max * 1.15))]} />
                      <YAxis yAxisId="revenue" orientation="right" stroke="#059669" fontSize={10} tickLine={false} width={38} tickFormatter={(v: number) => (v >= 1000000 ? `${(v / 1000000).toFixed(1)}M` : `${Math.round(v / 1000)}k`)} domain={[0, (max: number) => Math.max(1, Math.ceil(max * 1.15))]} />
                      <Tooltip
                        cursor={{ fill: "rgba(148,163,184,0.12)" }}
                        contentStyle={{ backgroundColor: "#fff", borderColor: "#e2e8f0", borderRadius: "12px", color: "#1e293b" }}
                        formatter={(v, name) => name === "Net Revenue" ? [`${Number(v).toLocaleString()} RWF`, name] : [Number(v).toLocaleString(), name]}
                        labelFormatter={(l) => `${l} RWF`}
                      />
                      <Legend wrapperStyle={{ paddingTop: "4px", fontSize: "10px" }} />
                      <Bar yAxisId="count" dataKey="count" fill="#3b82f6" name="Transactions" radius={[4, 4, 0, 0]} minPointSize={2} maxBarSize={28} />
                      <Bar yAxisId="revenue" dataKey="revenue" fill="#059669" name="Net Revenue" radius={[4, 4, 0, 0]} minPointSize={2} maxBarSize={28} />
                    </BarChart>
                  </ResponsiveContainer>
                  )}
                </div>
              </div>
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm p-6">
                <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100 uppercase tracking-wider mb-3">Top Performing Shops</h3>
                <div className="space-y-3.5 max-h-[280px] overflow-y-auto pr-1">
                  {shopLeaderboard.length === 0 ? (
                    <div className="text-slate-400 font-semibold text-xs py-8 text-center">No sales data yet.</div>
                  ) : shopLeaderboard.map((item, index) => (
                    <div key={item.name} className="flex items-center justify-between gap-3 text-xs border-b border-slate-100 dark:border-slate-800 pb-2.5">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span className={"w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-bold shrink-0 " + (index === 0 ? "bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-900" : index === 1 ? "bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-800" : index === 2 ? "bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-900" : "bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-800")}>{index + 1}</span>
                        <span className="font-bold text-slate-800 dark:text-slate-100 truncate block">{item.name}</span>
                      </div>
                      <div className="text-right shrink-0">
                        <span className="font-bold text-slate-800 dark:text-slate-100 block">{item.earnings.toLocaleString()} RWF</span>
                        <span className="text-[9px] text-slate-400 block font-semibold">{item.sales} scans</span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* --- TAB: GEOLOCATION (RWANDAN CITIES) --- */}
        {activeTab === "geolocation" && (
          <div className="space-y-6" id="admin-geolocation-management">
            <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-2xl shadow-sm p-6">
              <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
                <div className="flex items-center gap-2.5">
                  <div className="p-2 bg-cyan-50 dark:bg-cyan-950/50 rounded-xl border border-cyan-100 dark:border-cyan-900">
                    <MapPin className="w-5 h-5 text-cyan-600 dark:text-cyan-400" />
                  </div>
                  <h3 className="text-base font-bold text-slate-800 dark:text-slate-100 uppercase tracking-wider">
                    Geolocation
                  </h3>
                  <span className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-cyan-50 dark:bg-cyan-950/60 text-cyan-700 dark:text-cyan-300 border border-cyan-200/80 dark:border-cyan-900">
                    {locations.length} Cities
                  </span>
                </div>
                <button
                  type="button"
                  id="add-city-btn"
                  onClick={openAddLocationModal}
                  className="px-3.5 py-2 bg-slate-900 dark:bg-emerald-600 hover:bg-slate-800 dark:hover:bg-emerald-700 text-white rounded-xl text-[11px] font-bold uppercase tracking-wider cursor-pointer inline-flex items-center gap-1.5"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add City</span>
                </button>
              </div>

              {geoListMsg && (
                <div className="text-xs font-semibold text-emerald-800 dark:text-emerald-200 bg-emerald-50 dark:bg-emerald-950/50 p-2.5 rounded-xl border border-emerald-100 dark:border-emerald-900 mb-4">
                  {geoListMsg}
                </div>
              )}

              {/* MOBILE GEOLOCATION CARDS */}
              <div className="md:hidden space-y-3">
                {locations.length === 0 ? (
                  <div className="p-8 text-center text-xs text-slate-400 font-semibold rounded-xl border border-slate-200 dark:border-slate-800">
                    No cities added yet.
                  </div>
                ) : (
                  locations.map((loc) => {
                    const perf = locationPerformance.find(
                      (p) => p.name.toLowerCase() === loc.name.trim().toLowerCase(),
                    );
                    const shopCount = perf?.shopsCount || 0;
                    const scansCount = perf?.scans || 0;
                    return (
                      <div
                        key={loc.id}
                        className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/50 p-3.5 space-y-3"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <span className="text-sm font-bold text-slate-800 dark:text-slate-100 block truncate">
                              {loc.name}
                            </span>
                            <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 block mt-0.5">
                              {loc.province || findRwandaProvince(loc.name) || "Rwanda"}
                            </span>
                          </div>
                          <span
                            className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                              loc.is_active !== false
                                ? "bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800"
                                : "bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 border border-slate-200 dark:border-slate-700"
                            }`}
                          >
                            {loc.is_active !== false ? "Active" : "Inactive"}
                          </span>
                        </div>
                        <div className="grid grid-cols-2 gap-2 text-xs">
                          <div className="rounded-xl bg-white dark:bg-slate-900 border border-slate-200/70 dark:border-slate-800 px-3 py-2">
                            <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block">Shops</span>
                            <span className="font-bold text-slate-800 dark:text-slate-100">{shopCount}</span>
                          </div>
                          <div className="rounded-xl bg-white dark:bg-slate-900 border border-slate-200/70 dark:border-slate-800 px-3 py-2">
                            <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block">Card Scans</span>
                            <span className="font-bold text-cyan-700 dark:text-cyan-300">{scansCount}</span>
                          </div>
                        </div>
                        <div className="grid grid-cols-2 gap-2">
                          <button
                            type="button"
                            onClick={() => openEditLocationModal(loc)}
                            className="py-2 px-3 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-bold text-slate-700 dark:text-slate-200 inline-flex items-center justify-center gap-1.5 cursor-pointer"
                          >
                            <Edit className="w-3.5 h-3.5" />
                            <span>Edit</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeleteLocationClick(loc)}
                            className="py-2 px-3 bg-red-50 dark:bg-red-950/50 hover:bg-red-100 dark:hover:bg-red-900/40 border border-red-200 dark:border-red-900 rounded-xl text-xs font-bold text-red-600 dark:text-red-400 inline-flex items-center justify-center gap-1.5 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>Delete</span>
                          </button>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>

              {/* DESKTOP GEOLOCATION TABLE */}
              <div className="hidden md:block overflow-x-auto">
                <table className="w-full text-xs border-collapse">
                  <thead>
                    <tr className="bg-slate-100 dark:bg-slate-800 border-b border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300 uppercase tracking-wider text-[10px]">
                      <th className="p-3 text-left">City</th>
                      <th className="p-3 text-left">Province</th>
                      <th className="p-3 text-left">Shops</th>
                      <th className="p-3 text-left">Card Scans</th>
                      <th className="p-3 text-left">Status</th>
                      <th className="p-3 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-slate-700 dark:text-slate-200 font-semibold">
                    {locations.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="p-8 text-center text-slate-400">
                          No cities added yet.
                        </td>
                      </tr>
                    ) : (
                      locations.map((loc) => {
                        const perf = locationPerformance.find(
                          (p) => p.name.toLowerCase() === loc.name.trim().toLowerCase(),
                        );
                        const shopCount = perf?.shopsCount || 0;
                        const scansCount = perf?.scans || 0;
                        return (
                          <tr key={loc.id} className="hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors">
                            <td className="p-3 font-bold text-slate-800 dark:text-slate-100">
                              <span className="inline-flex items-center gap-1.5">
                                <MapPin className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-400" />
                                {loc.name}
                              </span>
                            </td>
                            <td className="p-3 text-slate-600 dark:text-slate-300">
                              {loc.province || findRwandaProvince(loc.name) || "Rwanda"}
                            </td>
                            <td className="p-3">{shopCount}</td>
                            <td className="p-3 font-bold text-cyan-700 dark:text-cyan-300">{scansCount}</td>
                            <td className="p-3">
                              <span
                                className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                                  loc.is_active !== false
                                    ? "bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300"
                                    : "bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400"
                                }`}
                              >
                                {loc.is_active !== false ? "Active" : "Inactive"}
                              </span>
                            </td>
                            <td className="p-3 text-right">
                              <div className="flex items-center justify-end gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => openEditLocationModal(loc)}
                                  className="p-1.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded text-slate-600 dark:text-slate-300 cursor-pointer"
                                  title="Edit"
                                >
                                  <Edit className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleDeleteLocationClick(loc)}
                                  className="p-1.5 bg-red-50 dark:bg-red-950/50 hover:bg-red-100 dark:hover:bg-red-900/40 rounded text-red-600 dark:text-red-400 cursor-pointer"
                                  title="Delete"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* --- TAB: QR CODE CUSTOMER CARDS PANEL --- */}
        {activeTab === "qrs" && (
          <div
            className="grid grid-cols-1 gap-8"
            id="admin-qr-management"
          >
            {/* Member card create/edit modal — Register New Card creates, row Edit updates */}
            {cardModalOpen && (
            <div className="fixed inset-0 bg-slate-900/70 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4 z-50 mi-fade-in">
              <div className="bg-white dark:bg-slate-900 rounded-t-3xl sm:rounded-2xl max-w-lg lg:max-w-3xl w-full h-[92dvh] sm:h-auto sm:max-h-[92vh] overflow-y-auto overscroll-contain mi-scrollbar shadow-2xl p-5 sm:p-6 pb-safe relative mi-sheet-up">
                <div className="sm:hidden w-10 h-1 bg-slate-200 dark:bg-slate-700 rounded-full mx-auto mb-3" />
                <button
                  type="button"
                  onClick={handleCloseCardModal}
                  aria-label="Close"
                  title="Close"
                  className="absolute top-4 right-4 p-1.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg text-slate-500 dark:text-slate-400 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              <h3 className="text-base font-bold text-slate-800 dark:text-slate-100 mb-1 pr-8 flex items-center gap-2 uppercase tracking-wider">
                <QrCode className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                <span>
                  {isEditingCustomer
                    ? "Update Member Card"
                    : adminCreatedCard
                      ? "Card Created Automatically"
                      : adminPendingDeposit?.status === "processing"
                        ? "Confirm Card Payment"
                        : "Issue Member QR Card"}
                </span>
              </h3>

              {!isEditingCustomer && adminCreatedCard ? (
                <div className="mt-4 space-y-4" id="admin-card-created-success">
                  <div className="rounded-2xl border border-emerald-200 dark:border-emerald-900 bg-emerald-50/70 dark:bg-emerald-950/40 p-5 text-center space-y-2.5">
                    <div className="w-12 h-12 rounded-full bg-emerald-100 dark:bg-emerald-900/60 text-emerald-600 dark:text-emerald-400 flex items-center justify-center mx-auto">
                      <CheckCircle2 className="w-7 h-7" />
                    </div>
                    <p className="text-sm font-bold text-slate-900 dark:text-white">
                      Payment Confirmed — Card Created!
                    </p>
                    <p className="text-xs text-slate-600 dark:text-slate-300">
                      {adminCreatedCard.payment_method === "pawapay"
                        ? `PawaPay verified ${adminCreatedCard.amount_rwf.toLocaleString()} RWF`
                        : `Confirmed ${adminCreatedCard.amount_rwf.toLocaleString()} RWF cash payment`}
                      {adminCreatedCard.ref ? ` (${adminCreatedCard.ref})` : ""}. The member card is now active.
                    </p>
                  </div>

                  <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 p-4 space-y-2 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-500 dark:text-slate-400">Card ID</span>
                      <span className="font-mono font-bold text-emerald-600 dark:text-emerald-400">
                        {adminCreatedCard.customer.qr_code}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-500 dark:text-slate-400">Member</span>
                      <span className="font-bold text-slate-800 dark:text-slate-100 truncate">
                        {adminCreatedCard.customer.name}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-500 dark:text-slate-400">Phone</span>
                      <span className="font-semibold text-slate-700 dark:text-slate-200">
                        {adminCreatedCard.customer.phone}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-500 dark:text-slate-400">4-Digit Card PIN</span>
                      <span className="font-mono text-sm font-black tracking-widest px-2.5 py-0.5 rounded-lg bg-emerald-100 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300">
                        {adminCreatedCard.customer.activation_pin || "—"}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-500 dark:text-slate-400">Valid Until</span>
                      <span className="font-semibold text-slate-700 dark:text-slate-200">
                        {adminCreatedCard.customer.valid_until || "1 Year"}
                      </span>
                    </div>
                  </div>

                  <p className="text-[11px] text-slate-500 dark:text-slate-400 text-center">
                    Share the 4-digit PIN with the member — partner shops ask for it before applying discounts.
                  </p>

                  <div className="flex flex-col sm:flex-row gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        const created = adminCreatedCard.customer;
                        resetCustomerForm();
                        setSelectedCardCustomer(created);
                      }}
                      className="flex-1 py-2.5 px-4 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold uppercase tracking-wider inline-flex items-center justify-center gap-1.5 cursor-pointer"
                    >
                      <Download className="w-4 h-4" />
                      <span>Download Card</span>
                    </button>
                    <button
                      type="button"
                      onClick={resetCustomerForm}
                      className="py-2.5 px-4 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 rounded-xl text-xs font-bold uppercase tracking-wider cursor-pointer"
                    >
                      Done
                    </button>
                  </div>
                </div>
              ) : (!isEditingCustomer && adminPendingDeposit?.status === "failed") || adminDepositTimedOut ? (
                <div className="mt-4 space-y-4" id="admin-pawapay-failed">
                  <div className="rounded-2xl border border-red-200 bg-white dark:bg-slate-900 dark:border-red-900 p-7 text-center shadow-sm">
                    <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-red-50 text-red-600 dark:bg-red-950/50 dark:text-red-400">
                      <XCircle className="h-10 w-10" />
                    </div>
                    <h4 className="mt-4 text-base font-bold text-slate-900 dark:text-slate-100">Payment Failed</h4>
                    <p className="mx-auto mt-2 max-w-sm text-sm text-slate-600 dark:text-slate-300">
                      {adminDepositTimedOut
                        ? "The transaction did not complete within 2 minutes. The member card was not saved."
                        : custMsg || "The payment was not completed. The member card was not saved."}
                    </p>
                  </div>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setAdminDepositTimedOut(false);
                        setAdminDepositStartedAt(null);
                        setAdminPendingDeposit(null);
                        setCustMsg("");
                      }}
                      className="flex-1 py-2.5 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold uppercase tracking-wider cursor-pointer"
                    >
                      Try Again
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setAdminDepositTimedOut(false);
                        setAdminDepositStartedAt(null);
                        setAdminPendingDeposit(null);
                        setCustPaymentMethod("cash");
                        setCustMsg("");
                      }}
                      className="py-2.5 px-4 rounded-xl border border-slate-200 bg-slate-100 text-slate-700 hover:bg-slate-200 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700 text-xs font-bold uppercase tracking-wider cursor-pointer"
                    >
                      Switch to Cash
                    </button>
                  </div>
                </div>
              ) : !isEditingCustomer && adminPendingDeposit?.status === "processing" ? (
                <div className="mt-4 space-y-4" id="admin-pawapay-waiting">
                  <div className="rounded-2xl border border-emerald-200 bg-white dark:bg-slate-900 dark:border-emerald-900 p-6 text-center shadow-sm">
                    <div className="flex justify-center">
                      <CircularLoader
                        size="xl"
                        tone="emerald"
                        label="Confirming payment"
                        sublabel="Approve the PawaPay prompt on the payer's phone."
                        center={<Smartphone className="w-6 h-6 text-emerald-600 dark:text-emerald-400" />}
                        className="text-emerald-600"
                      />
                    </div>
                    <div className="mt-4 flex items-center justify-center gap-2 flex-wrap">
                      <span className="text-sm font-bold text-slate-900 dark:text-slate-100">
                        {adminPendingDeposit.amount_rwf.toLocaleString()} RWF
                      </span>
                      <span className="text-xs text-slate-500 dark:text-slate-400">to</span>
                      <span className="text-sm font-mono font-bold text-emerald-700 dark:text-emerald-300">
                        +{adminPendingDeposit.phone}
                      </span>
                    </div>
                    <div className="mt-3 inline-flex items-center gap-2 rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-bold text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300">
                      <span>{Math.floor(adminDepositSecondsLeft / 60)}:{String(adminDepositSecondsLeft % 60).padStart(2, "0")}</span>
                      <span>remaining</span>
                    </div>
                  </div>

                  <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 p-3.5 text-xs space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-500 dark:text-slate-400">Member</span>
                      <span className="font-bold text-slate-800 dark:text-slate-100 truncate">
                        {custName} ({custPhone})
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-500 dark:text-slate-400">Provider status</span>
                      <span className="font-mono text-[11px] font-bold text-amber-700 dark:text-amber-300">
                        {adminPendingDeposit.provider_status || "PROCESSING"}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-500 dark:text-slate-400">Auto-checking</span>
                      <span className="text-[11px] text-slate-600 dark:text-slate-300">
                        Every 2 seconds…
                      </span>
                    </div>
                  </div>

                  {adminPendingDeposit.ussd_code && (
                    <div className="rounded-xl border border-blue-200 dark:border-blue-900 bg-blue-50/60 dark:bg-blue-950/30 p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                      <div className="text-blue-900 dark:text-blue-200">
                        No pop-up yet? Dial{" "}
                        <strong className="font-mono">{adminPendingDeposit.ussd_code}</strong>{" "}
                        on the payer&apos;s phone to approve pending requests.
                      </div>
                      <a
                        href={`tel:${encodeURIComponent(adminPendingDeposit.ussd_code)}`}
                        className="shrink-0 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-[11px] font-bold"
                      >
                        <Phone className="w-3.5 h-3.5" />
                        Dial {adminPendingDeposit.ussd_code}
                      </a>
                    </div>
                  )}

                  {custMsg && (
                    <div className="text-xs font-semibold text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/50 p-3 rounded-xl border border-red-200 dark:border-red-900 flex items-start gap-2">
                      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                      <span className="break-words">{custMsg}</span>
                    </div>
                  )}

                  <div className="flex flex-col sm:flex-row gap-2">
                    <button
                      type="button"
                      disabled={custCheckingStatus}
                      onClick={() => void pollAdminDepositStatus(adminPendingDeposit.deposit_id, true)}
                      className="flex-1 py-2.5 px-3 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white rounded-xl text-xs font-bold uppercase tracking-wider inline-flex items-center justify-center gap-1.5 cursor-pointer"
                    >
                      {custCheckingStatus ? (
                        <CircularLoader inline size="xs" tone="white" />
                      ) : (
                        <RefreshCw className="w-3.5 h-3.5" />
                      )}
                      {custCheckingStatus ? "Checking…" : "Check Payment Status"}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setAdminPendingDeposit(null);
                        setCustMsg(
                          "Returned to form — card was NOT saved yet. The earlier prompt may still be pending on the phone; if paid, the card is created automatically (check Payments).",
                        );
                      }}
                      className="py-2.5 px-3.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 rounded-xl text-xs font-bold uppercase tracking-wider inline-flex items-center justify-center gap-1.5 cursor-pointer"
                    >
                      <ArrowLeft className="w-3.5 h-3.5" />
                      Back / Switch Payment
                    </button>
                  </div>
                </div>
              ) : (
              <form
                onSubmit={handleAdminGenerateCustomer}
                className="space-y-4 mt-4"
              >
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">
                      Customer Full Name
                    </label>
                    <input
                      type="text"
                      required
                      placeholder="Full name"
                      value={custName}
                      onChange={(e) => setCustName(e.target.value)}
                      className="w-full px-4 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm text-slate-800 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:border-transparent font-semibold"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">
                      Phone Number
                    </label>
                    <input
                      type="tel"
                      required
                      placeholder="+250 7XX XXX XXX"
                      value={custPhone}
                      onChange={(e) => setCustPhone(e.target.value)}
                      className="w-full px-4 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm text-slate-800 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:border-transparent font-semibold"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">
                      Email Address{" "}
                      <span className="text-slate-400 normal-case">(Optional)</span>
                    </label>
                    <input
                      type="email"
                      placeholder="Email address"
                      value={custEmail}
                      onChange={(e) => setCustEmail(e.target.value)}
                      className="w-full px-4 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm text-slate-800 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:border-transparent font-semibold"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">
                      Card PIN{" "}
                      <span className="text-slate-400 normal-case">(4 digits, optional)</span>
                    </label>
                    <input
                      type="text"
                      inputMode="numeric"
                      maxLength={4}
                      placeholder={isEditingCustomer ? "Leave blank to keep current PIN" : "Leave blank to auto-generate"}
                      value={custPin}
                      onChange={(e) => setCustPin(e.target.value.replace(/\D/g, "").slice(0, 4))}
                      className="w-full px-4 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm text-slate-800 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:border-transparent font-semibold font-mono tracking-widest"
                    />
                  </div>
                </div>

                {isEditingCustomer ? (
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">
                        Expiry Date
                      </label>
                      <input
                        type="date"
                        required
                        value={custValidUntil}
                        onChange={(e) => setCustValidUntil(e.target.value)}
                        className="w-full px-4 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:border-transparent font-semibold"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">
                        Expiry Time (Optional)
                      </label>
                      <input
                        type="time"
                        value={custValidTime}
                        onChange={(e) => setCustValidTime(e.target.value)}
                        className="w-full px-4 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:border-transparent font-semibold"
                      />
                    </div>
                  </div>
                ) : (
                  <div>
                    <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">
                      Expiry Date
                    </label>
                    <input
                      type="date"
                      required
                      value={custValidUntil}
                      onChange={(e) => setCustValidUntil(e.target.value)}
                      className="w-full px-4 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:border-transparent font-semibold"
                    />
                  </div>
                )}

                <div>
                  <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">
                    Referee ID <span className="text-slate-400 normal-case">(Optional)</span>
                  </label>
                  <input
                    type="text"
                    placeholder="Referrer's card code e.g. CUST-####"
                    value={custReferee}
                    onChange={(e) => setCustReferee(e.target.value)}
                    className="w-full px-4 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm text-slate-800 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:border-transparent font-semibold"
                  />
                </div>

                {/* Required Payment Choice (new cards only — editing never re-charges) */}
                {!isEditingCustomer && (
                  <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 p-3.5 sm:p-4 space-y-3" id="admin-card-payment-section">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200">
                        Required Card Payment
                      </span>
                      <span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 inline-flex items-center gap-1">
                        {cardDepositConfig.loaded ? (
                          <>Fee: {cardDepositConfig.amount_rwf.toLocaleString()} RWF</>
                        ) : (
                          <CircularLoader inline size="xs" tone="emerald" label="Loading fee…" />
                        )}
                      </span>
                    </div>

                    <div className="grid grid-cols-2 gap-2.5">
                      <button
                        type="button"
                        onClick={() => {
                          custPaymentMethodEditedRef.current = true;
                          setCustPaymentMethod("pawapay");
                          setCustMsg("");
                        }}
                        className={`text-left p-3 rounded-xl border transition-all cursor-pointer ${
                          custPaymentMethod === "pawapay"
                            ? "border-emerald-600 bg-white dark:bg-slate-900 ring-2 ring-emerald-500/20 shadow-xs"
                            : "border-slate-200 dark:border-slate-800 bg-white/50 dark:bg-slate-900/40 hover:bg-white dark:hover:bg-slate-900"
                        } ${cardDepositConfig.loaded && !cardDepositConfig.enabled ? "opacity-70" : ""}`}
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-800 dark:text-slate-100">
                            <Smartphone className={`w-4 h-4 shrink-0 ${custPaymentMethod === "pawapay" ? "text-emerald-600" : "text-slate-400"}`} />
                            PawaPay
                          </span>
                          {custPaymentMethod === "pawapay" ? (
                            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                          ) : cardDepositConfig.enabled ? (
                            <span className="px-1.5 py-0.5 rounded text-[9px] font-bold uppercase bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300">
                              {cardDepositConfig.env === "live" ? "Live" : "Test"}
                            </span>
                          ) : null}
                        </div>
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          custPaymentMethodEditedRef.current = true;
                          setCustPaymentMethod("cash");
                          setCustMsg("");
                        }}
                        className={`text-left p-3 rounded-xl border transition-all cursor-pointer ${
                          custPaymentMethod === "cash"
                            ? "border-emerald-600 bg-white dark:bg-slate-900 ring-2 ring-emerald-500/20 shadow-xs"
                            : "border-slate-200 dark:border-slate-800 bg-white/50 dark:bg-slate-900/40 hover:bg-white dark:hover:bg-slate-900"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-800 dark:text-slate-100">
                            <Banknote className={`w-4 h-4 shrink-0 ${custPaymentMethod === "cash" ? "text-emerald-600" : "text-slate-400"}`} />
                            CASH
                          </span>
                          {custPaymentMethod === "cash" && (
                            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                          )}
                        </div>
                      </button>
                    </div>

                    {custPaymentMethod === "cash" ? (
                      <div className="space-y-1.5 pt-1">
                        <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 uppercase tracking-wider">
                          Receipt / Reference #{" "}
                          <span className="text-slate-400 normal-case">(Optional)</span>
                        </label>
                        <input
                          type="text"
                          maxLength={120}
                          placeholder="e.g. RCPT-042 or drawer note"
                          value={custCashRef}
                          onChange={(e) => setCustCashRef(e.target.value)}
                          className="w-full px-3.5 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-semibold text-slate-800 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                        />
                      </div>
                    ) : cardDepositConfig.loaded && !cardDepositConfig.enabled ? (
                      <div className="rounded-xl border border-amber-200 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/40 p-3 text-[11px] text-amber-800 dark:text-amber-300 space-y-2">
                        <p>
                          PawaPay card registration deposits are currently unavailable. Enable them in{" "}
                          <strong>Payments</strong> or switch to <strong>CASH</strong>.
                        </p>
                        {!isManager && (
                          <button
                            type="button"
                            onClick={() => {
                              resetCustomerForm();
                              handleTabClick("payments");
                            }}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-[10px] font-bold cursor-pointer"
                          >
                            Open Payments
                          </button>
                        )}
                      </div>
                    ) : (
                      <div className="space-y-2.5 pt-1">
                        <div
                          className={`px-2.5 py-1.5 rounded-lg text-[10px] font-semibold border ${
                            cardDepositConfig.env === "live"
                              ? "bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-900"
                              : "bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-900"
                          }`}
                        >
                          {cardDepositConfig.env === "live"
                            ? "LIVE mode — sends a real Mobile Money prompt. The card is saved ONLY after payment succeeds."
                            : "SANDBOX mode — test Mobile Money prompt. The card is saved ONLY after payment succeeds."}
                        </div>
                        <div>
                          <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">
                            Payer Mobile Money Number <span className="text-red-500">*</span>
                          </label>
                          <input
                            type="tel"
                            required={custPaymentMethod === "pawapay"}
                            placeholder="+25078... or +25072..."
                            value={custPayerPhone}
                            onChange={(e) => {
                              setCustPayerPhone(e.target.value);
                              setCustPayerPhoneEdited(true);
                            }}
                            className="w-full px-3.5 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-mono font-semibold text-slate-800 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">
                            Network Provider
                          </label>
                          <select
                            value={custProvider}
                            onChange={(e) => setCustProvider(e.target.value)}
                            className="w-full px-3.5 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-semibold text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                          >
                            <option value="">Auto-detect (MTN MoMo / Airtel Money)</option>
                            {cardDepositConfig.providers.map((p) => (
                              <option
                                key={p.provider}
                                value={p.provider}
                                disabled={p.status === "CLOSED"}
                              >
                                {p.displayName}
                                {p.status === "CLOSED"
                                  ? " (Temporarily unavailable)"
                                  : p.status === "DELAYED"
                                    ? " (Delayed)"
                                    : ""}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {custMsg && (
                  <div className="text-xs font-bold text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/50 p-3 rounded-xl border border-red-200 dark:border-red-900 flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span className="break-words">{custMsg}</span>
                  </div>
                )}

                <div className="flex gap-2">
                  <button
                    type="submit"
                    disabled={
                      custSubmitting ||
                      (!isEditingCustomer &&
                        custPaymentMethod === "pawapay" &&
                        cardDepositConfig.loaded &&
                        !cardDepositConfig.enabled)
                    }
                    className="flex-1 py-2.5 px-4 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 disabled:cursor-not-allowed text-white rounded-xl text-xs font-bold uppercase tracking-wider transition-all shadow-sm cursor-pointer inline-flex items-center justify-center gap-1.5"
                  >
                    {custSubmitting && <CircularLoader inline size="xs" tone="white" />}
                    <span>
                      {isEditingCustomer
                        ? custSubmitting
                          ? "Updating…"
                          : "Update Card"
                        : custPaymentMethod === "cash"
                          ? custSubmitting
                            ? "Saving Paid Card…"
                            : `Confirm Cash (${cardDepositConfig.amount_rwf.toLocaleString()} RWF) & Save Card`
                          : custSubmitting
                            ? "Sending PIN Prompt…"
                            : `Pay ${cardDepositConfig.amount_rwf.toLocaleString()} RWF via PawaPay & Save Card`}
                    </span>
                  </button>
                  {isEditingCustomer && (
                    <button
                      type="button"
                      onClick={resetCustomerForm}
                      className="px-3.5 py-2.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-200 rounded-xl text-xs font-bold uppercase tracking-wider transition-all cursor-pointer"
                    >
                      Cancel
                    </button>
                  )}
                </div>
              </form>
              )}
              </div>
            </div>
            )}

            {/* Visual list of issued QR Cards */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm p-6">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-4">
                <div>
                  <h3 className="text-base font-bold text-slate-800 dark:text-slate-100 uppercase tracking-wider">
                    Active Customer Database
                  </h3>
                </div>
                <div className="flex flex-wrap gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => {
                      resetCustomerForm();
                      setCardModalOpen(true);
                    }}
                    className="px-3.5 py-2 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-xs font-bold uppercase tracking-wider flex items-center gap-1.5 transition-all shadow-sm cursor-pointer shrink-0"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Register New Card</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleExportCustomersPDF}
                    className="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold uppercase tracking-wider flex items-center gap-1.5 transition-all shadow-sm cursor-pointer shrink-0"
                  >
                    <Printer className="w-3.5 h-3.5" />
                    <span>Download Directory PDF</span>
                  </button>
                </div>
              </div>

              {cardListMsg && (
                <p className="text-xs font-semibold text-emerald-800 dark:text-emerald-200 bg-emerald-50 dark:bg-emerald-950/50 p-2.5 rounded-xl border border-emerald-100 dark:border-emerald-900">
                  {cardListMsg}
                </p>
              )}

              {/* SEARCH BAR & FILTERING DROP-DOWNS — one compact row on desktop */}
              <div className="flex flex-col sm:flex-row sm:items-center gap-2 mb-4 bg-slate-50 dark:bg-slate-900 p-2.5 rounded-2xl border border-slate-200/60 dark:border-slate-800">
                {/* Search input */}
                <div className="relative flex-1 min-w-0">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    placeholder="Search name, email, phone or CUST ID..."
                    value={custSearchTerm}
                    onChange={(e) => setCustSearchTerm(e.target.value)}
                    aria-label="Search cards"
                    className="w-full pl-8 pr-3 py-1.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-[11px] font-semibold rounded-lg text-slate-800 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                  />
                </div>

                {/* Compact filters, aligned in the same row */}
                <select
                  value={custFilterStatus}
                  onChange={(e) => setCustFilterStatus(e.target.value as any)}
                  aria-label="Card status"
                  title="Card status"
                  className="w-full sm:w-[150px] shrink-0 px-2 py-1.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-[11px] font-semibold text-slate-700 dark:text-slate-200 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                >
                  <option value="all">All Members</option>
                  <option value="active">Active Only</option>
                  <option value="expired">Renew (Expired)</option>
                </select>

                <select
                  value={custSortBy}
                  onChange={(e) => setCustSortBy(e.target.value as any)}
                  aria-label="Sorting order"
                  title="Sorting order"
                  className="w-full sm:w-[155px] shrink-0 px-2 py-1.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-[11px] font-semibold text-slate-700 dark:text-slate-200 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                >
                  <option value="name_asc">Name (A-Z)</option>
                  <option value="name_desc">Name (Z-A)</option>
                  <option value="code_asc">CUST ID Code</option>
                  <option value="expiry_soon">Soonest Expiration</option>
                </select>
              </div>

              {/* RESULTS METRICS */}
              <div className="flex justify-between items-center text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-3 px-1">
                <span>Database Matches</span>
                <span className="text-emerald-600 dark:text-emerald-400">
                  {getFilteredCustomers().length} of {customers.length} Members
                </span>
              </div>

                {/* MOBILE CUSTOMER CARDS */}
                <div className="md:hidden space-y-3">
                  {getFilteredCustomers().length === 0 ? (
                    <div className="p-8 text-center text-xs text-slate-400 font-semibold rounded-xl border border-slate-200 dark:border-slate-800">
                      No matching members found.
                    </div>
                  ) : (
                    getFilteredCustomers().map((c) => (
                      <div
                        key={c.id}
                        className="mi-touch-card rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/50 p-3.5 space-y-3"
                      >
                        <div className="flex items-start gap-2.5">
                          <div className="bg-white dark:bg-slate-900 p-1 border border-slate-200 dark:border-slate-800 rounded-lg shrink-0">
                            <img
                              src={`https://api.qrserver.com/v1/create-qr-code/?size=48x48&data=${encodeURIComponent(buildCardUrl(c.qr_code))}&margin=1`}
                              alt={`QR ${c.qr_code}`}
                              className="w-10 h-10"
                              referrerPolicy="no-referrer"
                            />
                          </div>
                          <div className="flex-1 min-w-0">
                            <div className="flex items-start justify-between gap-2">
                              <p className="text-sm font-bold text-slate-800 dark:text-slate-100 truncate">
                                {c.name}
                              </p>
                              <div className="shrink-0">{getCardStatusBadge(c)}</div>
                            </div>
                            <p className="text-[11px] font-mono font-bold text-emerald-600 dark:text-emerald-400 mt-0.5">
                              {c.qr_code}
                            </p>
                            {c.phone && (
                              <a
                                href={`tel:${c.phone.replace(/[^\d+]/g, "")}`}
                                className="inline-flex items-center gap-1 text-xs font-semibold text-slate-600 dark:text-slate-300 hover:text-emerald-600 dark:hover:text-emerald-400 mt-1"
                              >
                                <Phone className="w-3 h-3 shrink-0" />
                                <span>{c.phone}</span>
                              </a>
                            )}
                            {c.email && (
                              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate mt-0.5">
                                {c.email}
                              </p>
                            )}
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-200/80 dark:border-slate-800 text-[11px]">
                          <span className="text-slate-500 dark:text-slate-400 font-semibold">
                            Valid until:{" "}
                            <strong className="text-slate-700 dark:text-slate-200">
                              {c.valid_until ? c.valid_until.replace("T", " ") : "N/A"}
                            </strong>
                          </span>
                          {c.referee_number && (
                            <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200 dark:border-emerald-800 px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider">
                              <Users className="w-3 h-3" /> {c.referee_number}
                            </span>
                          )}
                        </div>

                        <div className="grid grid-cols-2 sm:flex sm:flex-wrap gap-2">
                          <button
                            type="button"
                            onClick={() => handleEditCustomerClick(c)}
                            className="py-2 px-3 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-bold text-slate-700 dark:text-slate-200 inline-flex items-center justify-center gap-1.5 cursor-pointer active:scale-[0.98]"
                          >
                            <Edit className="w-3.5 h-3.5" />
                            <span>Edit</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => setSelectedCardCustomer(c)}
                            className="py-2 px-3 bg-emerald-50 dark:bg-emerald-950/60 hover:bg-emerald-100 dark:hover:bg-emerald-900/60 border border-emerald-200 dark:border-emerald-800 rounded-xl text-xs font-bold text-emerald-700 dark:text-emerald-300 inline-flex items-center justify-center gap-1.5 cursor-pointer active:scale-[0.98]"
                          >
                            <Download className="w-3.5 h-3.5" />
                            <span>Download Card</span>
                          </button>
                          {c.referee_number && (
                            <button
                              type="button"
                              onClick={() => handleRemoveRefereeClick(c)}
                              className="py-2 px-3 bg-amber-50 dark:bg-amber-950/50 hover:bg-amber-100 dark:hover:bg-amber-900/50 border border-amber-200 dark:border-amber-900 rounded-xl text-xs font-bold text-amber-700 dark:text-amber-300 inline-flex items-center justify-center gap-1.5 cursor-pointer active:scale-[0.98]"
                            >
                              <UserMinus className="w-3.5 h-3.5" />
                              <span>Remove Referee</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => handleDeleteCustomerClick(c.id)}
                            className={`${c.referee_number ? "" : "col-span-2"} py-2 px-3 bg-red-50 dark:bg-red-950/50 hover:bg-red-100 dark:hover:bg-red-900/40 border border-red-200 dark:border-red-900 rounded-xl text-xs font-bold text-red-600 dark:text-red-400 inline-flex items-center justify-center gap-1.5 cursor-pointer active:scale-[0.98]`}
                          >
                            <Trash className="w-3.5 h-3.5" />
                            <span>Delete</span>
                          </button>
                        </div>
                      </div>
                    ))
                  )}
                </div>

                {/* DESKTOP CUSTOMER TABLE */}
                <div className="hidden md:block overflow-x-auto max-h-[500px] overflow-y-auto">
                  <table className="w-full text-xs border-collapse">
                    <thead>
                      <tr className="bg-slate-100 dark:bg-slate-800 border-b border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300 uppercase tracking-wider text-[10px]">
                        <th className="p-3 text-left">QR Code</th>
                        <th className="p-3 text-left">Customer Name</th>
                        <th className="p-3 text-left">Email</th>
                        <th className="p-3 text-left">Phone</th>
                        <th className="p-3 text-left">Valid Until</th>
                       <th className="p-3 text-left">Referee</th>
                       <th className="p-3 text-left">Status</th>
                       <th className="p-3 text-right">Actions</th>
                     </tr>
                   </thead>
                   <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-slate-700 dark:text-slate-200 font-semibold">
                      {getFilteredCustomers().length === 0 ? (
                        <tr><td colSpan={8} className="p-8 text-center text-slate-400">No matching members found.</td></tr>
                      ) : getFilteredCustomers().map((c) => (
                       <tr key={c.id} className="hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors">
                         <td className="p-3">
                            <div className="bg-white dark:bg-slate-900 p-0.5 border border-slate-200 dark:border-slate-800 rounded inline-block">
                              <img src={`https://api.qrserver.com/v1/create-qr-code/?size=40x40&data=${encodeURIComponent(buildCardUrl(c.qr_code))}&margin=1`} alt="qr" className="w-8 h-8" referrerPolicy="no-referrer" />
                            </div>
                           <span className="ml-2 text-emerald-600 dark:text-emerald-400 font-bold text-[10px]">{c.qr_code}</span>
                         </td>
                          <td className="p-3 font-bold text-slate-800 dark:text-slate-100">{c.name}</td>
                           <td className="p-3 text-slate-600 dark:text-slate-300">{c.email || "—"}</td>
                          <td className="p-3 text-slate-600 dark:text-slate-300">{c.phone}</td>
                          <td className="p-3 text-slate-600 dark:text-slate-300">{c.valid_until ? c.valid_until.replace("T", " ") : "N/A"}</td>
                         <td className="p-3">
                           {c.referee_number ? (
                             <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-100 dark:border-emerald-900 px-2 py-0.5 rounded-full text-[9px] font-bold uppercase tracking-wider" title="Referrer CARD ID">
                               <Users className="w-3 h-3" /> {c.referee_number}
                             </span>
                           ) : (
                             <span className="text-slate-300 text-[10px]">—</span>
                           )}
                         </td>
                         <td className="p-3">{getCardStatusBadge(c)}</td>
                         <td className="p-3 text-right">
                           <div className="flex items-center justify-end gap-1.5">
                             <button onClick={() => handleEditCustomerClick(c)} className="p-1.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded text-slate-600 dark:text-slate-300" title="Edit"><Edit className="w-3.5 h-3.5" /></button>
                             <button onClick={() => setSelectedCardCustomer(c)} className="p-1.5 bg-emerald-50 dark:bg-emerald-950/50 hover:bg-emerald-100 dark:hover:bg-emerald-900/50 rounded text-emerald-700 dark:text-emerald-300" title="Download Card"><Download className="w-3.5 h-3.5" /></button>
                             {c.referee_number && (
                               <button onClick={() => handleRemoveRefereeClick(c)} className="p-1.5 bg-amber-50 dark:bg-amber-950/50 hover:bg-amber-100 dark:hover:bg-amber-900/50 rounded text-amber-600 dark:text-amber-400" title={`Remove referee ${c.referee_number}`}><UserMinus className="w-3.5 h-3.5" /></button>
                             )}
                             <button onClick={() => handleDeleteCustomerClick(c.id)} className="p-1.5 bg-red-50 dark:bg-red-950/50 hover:bg-red-100 dark:hover:bg-red-900/40 rounded text-red-600 dark:text-red-400" title="Delete"><Trash className="w-3.5 h-3.5" /></button>
                           </div>
                         </td>
                       </tr>
                     ))}
                   </tbody>
                 </table>
               </div>
            </div>
          </div>
        )}

        {/* --- TAB: REFERRALS, CREDITS & PAYOUTS --- */}
        {activeTab === "referrers" && (
          <ReferralsPanel
            onOpenPaymentSettings={!isManager ? () => handleTabClick("payments") : undefined}
          />
        )}

        {/* --- TAB: LEDGERS, FILTERS & PDF EXPORTS --- */}
        {activeTab === "reports" && (
          <div
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm p-4 sm:p-6 flex flex-col max-h-[calc(100dvh-8.5rem)] lg:h-[calc(100dvh-3rem)] lg:min-h-[480px]"
            id="admin-reports-panel"
          >
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 mb-4 sm:mb-6 shrink-0">
              <div>
                <h3 className="text-lg font-bold text-slate-800 dark:text-slate-100 uppercase tracking-wider">
                  Compliance sales Ledger
                </h3>
              </div>

              {/* PDF EXPORT TRIGGER */}
              <button
                onClick={handleExportPDF}
                className="px-4 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white uppercase tracking-wider text-xs font-bold rounded-xl flex items-center gap-2 transition-all cursor-pointer shrink-0"
              >
                <Download className="w-4 h-4" />
                <span>Download Report Ledger (PDF)</span>
              </button>
            </div>

            {/* TABULAR FILTERING SUITE */}
            <div className="bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-4 rounded-2xl mb-4 sm:mb-6 grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs font-semibold shrink-0">
              {/* Shop Filter */}
              <div>
                <label className="block text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">
                  Filter by Partner Shop
                </label>
                <select
                  value={filterShopId}
                  onChange={(e) => setFilterShopId(e.target.value)}
                  className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-500"
                >
                  <option value="" className="bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200">
                    All Shops
                  </option>
                  {shops.map((s) => (
                    <option
                      key={s.id}
                      value={s.id}
                      className="bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200"
                    >
                      {s.shop_name}
                    </option>
                  ))}
                </select>
              </div>

              {/* Period Filter */}
              <div>
                <label className="block text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">
                  Reporting Cycle
                </label>
                <select
                  value={filterPeriod}
                  onChange={(e) => setFilterPeriod(e.target.value as any)}
                  className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-500"
                >
                  <option value="all" className="bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200">
                    All Dates History
                  </option>
                  <option value="daily" className="bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200">
                    Daily Report (Today)
                  </option>
                  <option value="monthly" className="bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200">
                    Monthly Report (Current Month)
                  </option>
                  <option value="quarterly" className="bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200">
                    Quarterly Report (Current Quarter)
                  </option>
                  <option value="annually" className="bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200">
                    Annually Report (Current Year)
                  </option>
                  <option value="custom" className="bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200">
                    Custom Date Range
                  </option>
                </select>
              </div>

              {/* Custom Date Range — shown when "Custom" is selected */}
              {filterPeriod === "custom" && (
                <div className="sm:col-span-3">
                  <label className="block text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">
                    Custom Date Range
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="block text-[10px] text-slate-500 dark:text-slate-400 mb-0.5">From Date</label>
                      <input
                        type="date"
                        value={customFromDate}
                        onChange={(e) => setCustomFromDate(e.target.value)}
                        className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-200 rounded-lg text-xs focus:outline-none focus:ring-2 focus:ring-emerald-500"
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] text-slate-500 dark:text-slate-400 mb-0.5">To Date</label>
                      <input
                        type="date"
                        value={customToDate}
                        onChange={(e) => setCustomToDate(e.target.value)}
                        max={new Date().toISOString().split("T")[0]}
                        className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-200 rounded-lg text-xs focus:outline-none focus:ring-2 focus:ring-emerald-500"
                      />
                    </div>
                  </div>
                </div>
              )}

              {/* Sort filter */}
              <div>
                <label className="block text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">
                  Sort Columns
                </label>
                <select
                  value={sortBy}
                  onChange={(e) => setSortBy(e.target.value as any)}
                  className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-500"
                >
                  <option value="date" className="bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200">
                    Transaction Date (Newest first)
                  </option>
                  <option
                    value="alphabetical"
                    className="bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200"
                  >
                    Customer Name (A–Z)
                  </option>
                  <option value="amount" className="bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200">
                    Revenue Amount (Highest first)
                  </option>
                </select>
              </div>
            </div>

            {/* LEDGER MOBILE CARDS */}
            <div className="md:hidden flex-1 min-h-0 overflow-y-auto space-y-3 pr-1">
              {filteredSalesData.length === 0 ? (
                <div className="p-8 text-center text-xs text-slate-400 font-semibold rounded-xl border border-slate-200 dark:border-slate-800">
                  No sales records found matching the active sorting / filters.
                </div>
              ) : (
                filteredSalesData.map((sale) => (
                  <div
                    key={sale.id}
                    className="mi-touch-card rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/50 p-3.5 space-y-2.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-sm font-bold text-slate-800 dark:text-slate-100 truncate">
                          {sale.customer_name}
                        </p>
                        <p className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 truncate">
                          {sale.shop_name}
                        </p>
                      </div>
                      <span className="shrink-0 bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 px-2 py-0.5 rounded-full text-[10px] font-bold">
                        {sale.discount_percent}% OFF
                      </span>
                    </div>
                    <div className="grid grid-cols-3 gap-2 pt-2 border-t border-slate-200/80 dark:border-slate-800 text-[11px]">
                      <div>
                        <span className="block text-[9px] uppercase tracking-wider text-slate-400 font-semibold">
                          Before
                        </span>
                        <span className="font-bold text-slate-700 dark:text-slate-200">
                          {sale.amount_before_discount.toLocaleString()}
                        </span>
                      </div>
                      <div>
                        <span className="block text-[9px] uppercase tracking-wider text-slate-400 font-semibold">
                          Saved
                        </span>
                        <span className="font-bold text-emerald-600 dark:text-emerald-400">
                          -{sale.discount_applied.toLocaleString()}
                        </span>
                      </div>
                      <div className="text-right">
                        <span className="block text-[9px] uppercase tracking-wider text-slate-400 font-semibold">
                          Net Paid
                        </span>
                        <span className="font-bold text-slate-900 dark:text-white">
                          {sale.final_amount.toLocaleString()} RWF
                        </span>
                      </div>
                    </div>
                    <div className="flex items-center justify-between text-[10px] text-slate-400 font-semibold">
                      <span>Date</span>
                      <span>{new Date(sale.created_at).toLocaleDateString()}</span>
                    </div>
                  </div>
                ))
              )}
            </div>

            {/* LEDGER DATA TABLE (DESKTOP) */}
            <div className="hidden md:block flex-1 min-h-0 overflow-auto rounded-xl border border-slate-200 dark:border-slate-800">
              <table className="w-full text-left text-xs border-collapse">
                <thead className="sticky top-0 z-10">
                  <tr className="bg-slate-100 dark:bg-slate-800 border-b border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300 uppercase tracking-wider text-[10px]">
                    <th className="p-3.5">Date</th>
                    <th className="p-3.5">Customer Name</th>
                    <th className="p-3.5">Shop Outlet</th>
                    <th className="p-3.5">Price Before</th>
                    <th className="p-3.5">Discount Rate</th>
                    <th className="p-3.5">Discount Applied</th>
                    <th className="p-3.5 text-right">Net Paid</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-slate-700 dark:text-slate-200 font-semibold">
                  {filteredSalesData.length === 0 ? (
                    <tr>
                      <td
                        colSpan={7}
                        className="p-8 text-center text-slate-400 font-semibold"
                      >
                        No sales records found matching the active sorting /
                        filters.
                      </td>
                    </tr>
                  ) : (
                    filteredSalesData.map((sale) => (
                      <tr
                        key={sale.id}
                        className="hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
                      >
                        <td className="p-3.5">
                          {new Date(sale.created_at).toLocaleDateString()}
                        </td>
                        <td className="p-3.5 font-bold text-slate-800 dark:text-slate-100">
                          {sale.customer_name}
                        </td>
                        <td className="p-3.5 text-[11px]">{sale.shop_name}</td>
                        <td className="p-3.5">
                          {sale.amount_before_discount.toLocaleString()} RWF
                        </td>
                        <td className="p-3.5">
                          <span className="bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-100 dark:border-emerald-900 px-2 py-0.5 rounded-full font-bold">
                            {sale.discount_percent}%
                          </span>
                        </td>
                        <td className="p-3.5 text-emerald-600 dark:text-emerald-400 font-bold">
                          - {sale.discount_applied.toLocaleString()} RWF
                        </td>
                        <td className="p-3.5 text-right font-bold text-slate-800 dark:text-slate-100">
                          {sale.final_amount.toLocaleString()} RWF
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* --- TAB: BRANDING BRAND CONFIGURATIONS --- */}
        {activeTab === "customization" && !isManager && (
          <div
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm p-6 lg:p-8"
            id="admin-customization-panel"
          >
            <div className="flex items-center justify-between mb-6">
              <div>
                <h3 className="text-lg font-bold text-slate-800 dark:text-slate-100 flex items-center gap-2">
                  <Settings className="w-5 h-5 text-emerald-600 dark:text-emerald-400" />
                  <span>Branding Customization</span>
                </h3>
              </div>
              {currentAdminRole === "super_admin" && (
                <span className="px-3 py-1 bg-purple-50 dark:bg-purple-950/50 text-purple-700 dark:text-purple-300 border border-purple-200 dark:border-purple-900 rounded-full text-xs font-bold">Full Edit Access</span>
              )}
            </div>

            {/* Feature cards — each one unlocks through its pencil button */}
            <div className="grid grid-cols-1 lg:grid-cols-2 xl:grid-cols-4 gap-4">
              <BrandingSection
                title="Platform Identity"
                description="Title and subtitle shown across the portal."
                editing={editingBrandingSection === "identity"}
                onEdit={() => startBrandingEdit("identity")}
                onCancel={cancelBrandingEdit}
                onSave={() => requestBrandingSave("Platform identity", saveBrandingBasics)}
              >
                <div className="space-y-3">
                  <div>
                    <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Platform Title</label>
                    <input type="text" value={titleInput} onChange={(e) => setTitleInput(e.target.value)} placeholder="e.g. Mi Advantage" className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500" />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Platform Subtitle</label>
                    <input type="text" value={subtitleInput} onChange={(e) => setSubtitleInput(e.target.value)} placeholder="e.g. Member Privilege Program" className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500" />
                  </div>
                </div>
              </BrandingSection>

              <BrandingSection
                title="Theme Accent"
                description="Applied across buttons, links, and accents."
                editing={editingBrandingSection === "theme"}
                onEdit={() => startBrandingEdit("theme")}
                onCancel={cancelBrandingEdit}
                onSave={() => requestBrandingSave("Theme accent", saveBrandingTheme)}
              >
                <div className="grid grid-cols-2 gap-2">
                  {[
                    { id: "green", label: "Green", bg: "bg-green-600" },
                    { id: "emerald", label: "Emerald", bg: "bg-emerald-500" },
                    { id: "teal", label: "Teal", bg: "bg-teal-600" },
                    { id: "dark-green", label: "Dark", bg: "bg-emerald-950" },
                  ].map((theme) => (
                    <button key={theme.id} type="button" onClick={() => setThemeInput(theme.id as any)}
                      className={`p-2 rounded-lg border text-left flex items-center gap-2 text-xs cursor-pointer transition-all ${themeInput === theme.id ? "border-emerald-500 bg-emerald-50 dark:bg-emerald-950/50 font-bold" : "border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800"}`}>
                      <span className={`w-4 h-4 rounded-full ${theme.bg}`} />
                      <span>{theme.label}</span>
                    </button>
                  ))}
                </div>
              </BrandingSection>

              <BrandingSection
                title="Company Logo"
                description="PNG with transparency recommended."
                editing={editingBrandingSection === "logo"}
                onEdit={() => startBrandingEdit("logo")}
                onCancel={cancelBrandingEdit}
                onSave={() => requestBrandingSave("Logo", saveBrandingLogo)}
              >
                <div className="flex items-center gap-3 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3 rounded-lg">
                  <div className="w-14 h-14 bg-white dark:bg-slate-900 rounded-lg border border-slate-200 dark:border-slate-800 flex items-center justify-center overflow-hidden shrink-0">
                    {logoInput ? <img src={logoInput} alt="Logo" className="w-full h-full object-contain" /> : <ImageIcon className="w-6 h-6 text-slate-400" />}
                  </div>
                  <div className="flex-1 min-w-0">
                    {currentAdminRole === "super_admin" ? (
                      <>
                        <input type="file" accept="image/*" onChange={handleLogoFileChange} className="hidden" id="admin-logo-upload" />
                        <label htmlFor="admin-logo-upload" className="px-3 py-1.5 border border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 rounded-lg text-xs font-bold cursor-pointer inline-block">Upload Logo</label>
                      </>
                    ) : (
                      <span className="text-xs font-semibold text-slate-400">Super Admin only</span>
                    )}
                  </div>
                </div>
              </BrandingSection>

              <BrandingSection
                title="Site Favicon"
                description="Square PNG/ICO — shown in the browser tab."
                editing={editingBrandingSection === "favicon"}
                onEdit={() => startBrandingEdit("favicon")}
                onCancel={cancelBrandingEdit}
                onSave={() => requestBrandingSave("Favicon", saveBrandingFavicon)}
              >
                <div className="flex items-center gap-3 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3 rounded-lg">
                  <div className="w-14 h-14 bg-white dark:bg-slate-900 rounded-lg border border-slate-200 dark:border-slate-800 flex items-center justify-center overflow-hidden shrink-0">
                    {faviconInput ? <img src={faviconInput} alt="Favicon" className="w-8 h-8 object-contain" /> : <ImageIcon className="w-6 h-6 text-slate-400" />}
                  </div>
                  <div className="flex-1 min-w-0">
                    {currentAdminRole === "super_admin" ? (
                      <>
                        <input type="file" accept="image/*" onChange={handleFaviconFileChange} className="hidden" id="admin-favicon-upload" />
                        <label htmlFor="admin-favicon-upload" className="px-3 py-1.5 border border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 rounded-lg text-xs font-bold cursor-pointer inline-block">Upload Icon</label>
                        <input
                          type="text"
                          value={faviconInput}
                          onChange={(e) => setFaviconInput(e.target.value)}
                          placeholder="…or paste image URL"
                          className="mt-2 w-full px-3 py-1.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-xs focus:outline-none focus:ring-2 focus:ring-emerald-500"
                        />
                      </>
                    ) : (
                      <span className="text-xs font-semibold text-slate-400">Super Admin only</span>
                    )}
                  </div>
                </div>
              </BrandingSection>
            </div>

            <BrandingSection
              className="mt-4"
              title="Member Card"
              description="Front and back copy printed on every member card."
              editing={editingBrandingSection === "card"}
              onEdit={() => {
                setCardEditFace("front");
                startBrandingEdit("card");
              }}
              onCancel={cancelBrandingEdit}
              onSave={() => requestBrandingSave("Member card", saveBrandingCard)}
            >
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                <div className="min-w-0">
                  {/* One combined card editor: switch between the two faces */}
                  {editingBrandingSection === "card" && (
                    <div className="inline-flex rounded-full bg-slate-100 dark:bg-slate-800 p-1 mb-4">
                      {(["front", "back"] as CardFace[]).map((f) => (
                        <button
                          key={f}
                          type="button"
                          onClick={() => setCardEditFace(f)}
                          className={
                            "px-4 py-1.5 rounded-full text-[10px] font-black uppercase tracking-widest transition-all cursor-pointer " +
                            (cardEditFace === f
                              ? "bg-slate-900 dark:bg-white text-white dark:text-slate-900 shadow"
                              : "text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-100")
                          }
                        >
                          Edit {f === "front" ? "Front" : "Back"}
                        </button>
                      ))}
                    </div>
                  )}

                  {cardEditFace === "front" ? (
                    <div className="space-y-3">
                      <div>
                        <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Card Monogram</label>
                        <input
                          type="text"
                          value={cardBrandInput}
                          onChange={(e) => setCardBrandInput(e.target.value.toUpperCase())}
                          placeholder="Monogram"
                          maxLength={4}
                          className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Card Wordmark</label>
                        <input
                          type="text"
                          value={cardWordmarkInput}
                          onChange={(e) => setCardWordmarkInput(e.target.value)}
                          placeholder="Wordmark"
                          className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                        />
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Headline Prefix</label>
                          <input
                            type="text"
                            value={cardFrontTitleInput}
                            onChange={(e) => setCardFrontTitleInput(e.target.value)}
                            placeholder="Headline prefix"
                            className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Headline Title</label>
                          <input
                            type="text"
                            value={cardFrontSubtitleInput}
                            onChange={(e) => setCardFrontSubtitleInput(e.target.value)}
                            placeholder="Card subtitle"
                            className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                          />
                        </div>
                      </div>
                      <div>
                        <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Card Logo</label>
                        <div className="flex items-center gap-3 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3 rounded-lg">
                          <div className="w-14 h-14 bg-slate-900 rounded-lg border border-slate-200 dark:border-slate-800 flex items-center justify-center overflow-hidden shrink-0">
                            {cardLogoInput ? (
                              <img src={cardLogoInput} alt="Card logo" className="w-full h-full object-contain" />
                            ) : (
                              <span
                                className="font-black italic text-lg"
                                style={{
                                  background: "linear-gradient(135deg, #fff2cf 0%, #e8b13a 40%, #b07c1c 70%, #ffd98a 100%)",
                                  WebkitBackgroundClip: "text",
                                  backgroundClip: "text",
                                  color: "transparent",
                                }}
                              >
                                {cardBrand || "MA"}
                              </span>
                            )}
                          </div>
                          <div className="flex-1 min-w-0">
                            <input
                              type="file"
                              accept="image/*"
                              onChange={handleCardLogoFileChange}
                              className="hidden"
                              id="admin-card-logo-upload"
                            />
                            <label
                              htmlFor="admin-card-logo-upload"
                              className="px-3 py-1.5 border border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 rounded-lg text-xs font-bold cursor-pointer inline-block"
                            >
                              Upload Card Logo
                            </label>
                            <input
                              type="text"
                              value={cardLogoInput.startsWith("data:") ? "" : cardLogoInput}
                              onChange={(e) => setCardLogoInput(e.target.value)}
                              placeholder="…or paste image URL"
                              className="mt-2 w-full px-3 py-1.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-xs focus:outline-none focus:ring-2 focus:ring-emerald-500"
                            />
                          </div>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-3">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Headline Line 1</label>
                          <input
                            type="text"
                            value={cardBackTitleInput}
                            onChange={(e) => setCardBackTitleInput(e.target.value)}
                            placeholder="SCAN"
                            className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Headline Line 2</label>
                          <input
                            type="text"
                            value={cardBackSubtitleInput}
                            onChange={(e) => setCardBackSubtitleInput(e.target.value)}
                            placeholder="TO SAVE"
                            className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                          />
                        </div>
                      </div>
                      <div>
                        <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Helper Text</label>
                        <textarea
                          rows={2}
                          value={cardBackHelpInput}
                          onChange={(e) => setCardBackHelpInput(e.target.value)}
                          placeholder="Scan the QR code to check where the card can be used"
                          className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Expiry Label</label>
                        <input
                          type="text"
                          value={cardBackExpiryInput}
                          onChange={(e) => setCardBackExpiryInput(e.target.value)}
                          placeholder="EXPIRES"
                          className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                        />
                      </div>
                    </div>
                  )}
                </div>

                <div className="min-w-0">
                  <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-2">
                    Live preview · {cardEditFace === "front" ? "Front" : "Back"}
                  </div>
                  <div className="rounded-xl overflow-hidden">
                    <MemberCard
                      customer={customers[0] || CARD_PREVIEW_CUSTOMER}
                      face={cardEditFace}
                      brand={cardBrandInput || cardBrand}
                      wordmark={cardWordmarkInput || cardWordmark}
                      cardLogoUrl={cardLogoInput}
                      systemLogoUrl={systemLogoUrl}
                      labels={{
                        frontTitle: cardFrontTitleInput,
                        frontSubtitle: cardFrontSubtitleInput,
                        backTitle: cardBackTitleInput,
                        backSubtitle: cardBackSubtitleInput,
                        backHelp: cardBackHelpInput,
                        backExpiryLabel: cardBackExpiryInput,
                      }}
                    />
                  </div>
                </div>
              </div>
            </BrandingSection>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 mt-4">
              <BrandingSection
                title="Homepage Content"
                description="Headline and paragraph shown on the landing page."
                editing={editingBrandingSection === "home"}
                onEdit={() => startBrandingEdit("home")}
                onCancel={cancelBrandingEdit}
                onSave={() => requestBrandingSave("Homepage content", saveBrandingHomepage)}
              >
                <div className="space-y-3">
                  <div>
                    <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Heading H1</label>
                    <input type="text" value={h1Input} onChange={(e) => setH1Input(e.target.value)} placeholder="e.g. Instant Merchant Discounts" className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500" />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Subheading H2</label>
                    <input type="text" value={h2Input} onChange={(e) => setH2Input(e.target.value)} placeholder="e.g. QR Member Advantage System" className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500" />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Paragraph Description</label>
                    <textarea rows={2} value={pInput} onChange={(e) => setPInput(e.target.value)} placeholder="e.g. Scan your digital member card..." className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500" />
                  </div>
                </div>
              </BrandingSection>

              <BrandingSection
                title="Scan Terminal Content"
                description="Heading shown on the customer scan terminal."
                editing={editingBrandingSection === "scan"}
                onEdit={() => startBrandingEdit("scan")}
                onCancel={cancelBrandingEdit}
                onSave={() => requestBrandingSave("Scan terminal content", saveBrandingScanTerminal)}
              >
                <div className="space-y-3">
                  <div>
                    <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Terminal Heading</label>
                    <input type="text" value={scanTitleInput} onChange={(e) => setScanTitleInput(e.target.value)} placeholder="e.g. Member Scan & Loyalty Terminal" className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500" />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Terminal Subtitle</label>
                    <input type="text" value={scanSubtitleInput} onChange={(e) => setScanSubtitleInput(e.target.value)} placeholder="e.g. Scan customer membership cards in real-time" className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500" />
                  </div>
                </div>
              </BrandingSection>
            </div>

            <BrandingSection
              className="mt-4"
              title="Landing Page Background"
              description="The artwork fills the whole home page — no content cards are laid over it."
              editing={editingBrandingSection === "background"}
              onEdit={() => startBrandingEdit("background")}
              onCancel={cancelBrandingEdit}
              onSave={() => requestBrandingSave("Background", saveBrandingBg)}
            >
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Background Type</label>
                  <select value={homeBgType} onChange={(e) => setHomeBgType(e.target.value as "none" | "image" | "gradient")} className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-sm">
                    <option value="none">Default card artwork</option>
                    <option value="image">Custom image</option>
                    <option value="gradient">Custom gradient</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">{homeBgType === "image" ? "Image URL" : "Gradient Value"}</label>
                  <input
                    type={homeBgType === "image" ? "url" : "text"}
                    value={homeBgValue}
                    onChange={(e) => setHomeBgValue(e.target.value)}
                    placeholder={homeBgType === "image" ? "https://..." : "linear-gradient(135deg, #f8fafc 0%, #ecfdf5 100%)"}
                    className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-sm"
                  />
                </div>
              </div>
            </BrandingSection>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 mt-4">
              <BrandingSection
                title="Login Form"
                description="Heading and subtext above the partner login form."
                editing={editingBrandingSection === "login"}
                onEdit={() => startBrandingEdit("login")}
                onCancel={cancelBrandingEdit}
                onSave={() => requestBrandingSave("Login form", saveBrandingLogin)}
              >
                <div className="space-y-3">
                  <div>
                    <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Login Heading</label>
                    <input type="text" value={loginHeading} onChange={(e) => setLoginHeading(e.target.value)} className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500" />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Login Subtext</label>
                    <input type="text" value={loginSubtext} onChange={(e) => setLoginSubtext(e.target.value)} className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500" />
                  </div>
                </div>
              </BrandingSection>

              <BrandingSection
                title="Signup Form"
                description="Heading and subtext above the partner signup form."
                editing={editingBrandingSection === "signup"}
                onEdit={() => startBrandingEdit("signup")}
                onCancel={cancelBrandingEdit}
                onSave={() => requestBrandingSave("Signup form", saveBrandingSignup)}
              >
                <div className="space-y-3">
                  <div>
                    <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Signup Heading</label>
                    <input type="text" value={signupHeading} onChange={(e) => setSignupHeading(e.target.value)} className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500" />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Signup Subtext</label>
                    <input type="text" value={signupSubtext} onChange={(e) => setSignupSubtext(e.target.value)} className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500" />
                  </div>
                </div>
              </BrandingSection>
            </div>

            <BrandingSection
              className="mt-4"
              title="Footer Content"
              description="Copyright line and status text at the bottom of the portal."
              editing={editingBrandingSection === "footer"}
              onEdit={() => startBrandingEdit("footer")}
              onCancel={cancelBrandingEdit}
              onSave={() => requestBrandingSave("Footer", saveBrandingFooter)}
            >
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Footer Text</label>
                  <input type="text" value={footerText} onChange={(e) => setFooterText(e.target.value)} placeholder="© 2026 Mi Advantage" className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500" />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Footer Subtext</label>
                  <input type="text" value={footerSubtext} onChange={(e) => setFooterSubtext(e.target.value)} placeholder="Secure Connection • Your City" className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500" />
                </div>
              </div>
            </BrandingSection>

            {/* Super Admin Only — advanced branding */}
            {currentAdminRole === "super_admin" && (
              <div className="mt-6">
                <h4 className="text-sm font-bold text-slate-700 dark:text-slate-200 mb-3">Advanced Branding (Super Admin Only)</h4>
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                  <BrandingSection
                    title="Brand Colors"
                    description="Primary, secondary, accent and background palette."
                    editing={editingBrandingSection === "colors"}
                    onEdit={() => startBrandingEdit("colors")}
                    onCancel={cancelBrandingEdit}
                    onSave={() => requestBrandingSave("Brand colors", saveBrandingColors)}
                  >
                    <div className="grid grid-cols-2 gap-3">
                      {[
                        { label: "Primary", value: primaryColor, set: setPrimaryColor },
                        { label: "Secondary", value: secondaryColor, set: setSecondaryColor },
                        { label: "Accent", value: accentColor, set: setAccentColor },
                        { label: "Background", value: bgColor, set: setBgColor },
                      ].map((c) => (
                        <div key={c.label} className="min-w-0">
                          <label className="block text-[10px] font-semibold text-slate-500 dark:text-slate-400 mb-1">{c.label}</label>
                          <div className="flex items-center gap-2">
                            <input type="color" value={c.value} onChange={(e) => c.set(e.target.value)} className="w-9 h-9 shrink-0 rounded border border-slate-200 dark:border-slate-800 cursor-pointer" />
                            <input type="text" value={c.value} onChange={(e) => c.set(e.target.value)} className="flex-1 min-w-0 px-2 py-1.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-[11px] font-mono" />
                          </div>
                        </div>
                      ))}
                    </div>
                  </BrandingSection>

                  <BrandingSection
                    title="Typography"
                    description="Base and heading font families."
                    editing={editingBrandingSection === "typography"}
                    onEdit={() => startBrandingEdit("typography")}
                    onCancel={cancelBrandingEdit}
                    onSave={() => requestBrandingSave("Typography", saveBrandingTypography)}
                  >
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Base Font</label>
                        <select value={fontFamily} onChange={(e) => setFontFamily(e.target.value)} className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-sm">
                          <option value="Inter">Inter</option>
                          <option value="Roboto">Roboto</option>
                          <option value="Open Sans">Open Sans</option>
                          <option value="Lato">Lato</option>
                          <option value="Poppins">Poppins</option>
                          <option value="system-ui">System UI</option>
                        </select>
                      </div>
                      <div>
                        <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Heading Font</label>
                        <select value={headingFont} onChange={(e) => setHeadingFont(e.target.value)} className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-sm">
                          <option value="Space Grotesk">Space Grotesk</option>
                          <option value="Inter">Inter</option>
                          <option value="Montserrat">Montserrat</option>
                          <option value="Playfair Display">Playfair Display</option>
                          <option value="Raleway">Raleway</option>
                        </select>
                      </div>
                    </div>
                  </BrandingSection>

                  <BrandingSection
                    title="Login Background"
                    description="Background used behind the login and signup forms."
                    editing={editingBrandingSection === "loginbg"}
                    onEdit={() => startBrandingEdit("loginbg")}
                    onCancel={cancelBrandingEdit}
                    onSave={() => requestBrandingSave("Login background", saveBrandingLoginBg)}
                  >
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Background Type</label>
                        <select value={loginBgType} onChange={(e) => setLoginBgType(e.target.value)} className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-sm">
                          <option value="gradient">Gradient</option>
                          <option value="solid">Solid Color</option>
                          <option value="image">Image URL</option>
                        </select>
                      </div>
                      <div>
                        <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">{loginBgType === "image" ? "Image URL" : "Value"}</label>
                        {loginBgType === "image" ? (
                          <input type="url" value={loginBgValue} onChange={(e) => setLoginBgValue(e.target.value)} placeholder="https://..." className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-sm" />
                        ) : (
                          <input type="text" value={loginBgValue} onChange={(e) => setLoginBgValue(e.target.value)} placeholder={loginBgType === "gradient" ? "linear-gradient(...)" : "#ffffff"} className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-sm font-mono" />
                        )}
                      </div>
                    </div>
                  </BrandingSection>

                  <BrandingSection
                    title="Custom CSS"
                    description="Extra styles applied to the public portal."
                    editing={editingBrandingSection === "css"}
                    onEdit={() => startBrandingEdit("css")}
                    onCancel={cancelBrandingEdit}
                    onSave={() => requestBrandingSave("Custom CSS", saveBrandingCustomCss)}
                  >
                    <textarea value={customCss} onChange={(e) => setCustomCss(e.target.value)} rows={4} placeholder=".my-class { color: red; }" className="w-full px-3 py-2 bg-slate-900 text-slate-200 rounded-lg text-xs font-mono" />
                  </BrandingSection>
                </div>
              </div>
            )}


              {brandingMsg && (
                <div className={`p-4 rounded-xl text-center font-semibold text-sm border ${brandingMsg.includes("Failed") ? "bg-red-50 dark:bg-red-950/50 border-red-100 dark:border-red-900 text-red-700 dark:text-red-300" : "bg-emerald-50 dark:bg-emerald-950/50 border-emerald-100 dark:border-emerald-900 text-emerald-700 dark:text-emerald-300"}`}>
                  {brandingMsg}
                </div>
              )}

              {/* SAVE CONFIRMATION — every branding save is confirmed first */}
              {pendingBrandingSave && (
                <div
                  className="fixed inset-0 z-[70] flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-sm"
                  role="dialog"
                  aria-modal="true"
                  aria-labelledby="branding-confirm-title"
                  onClick={() => setPendingBrandingSave(null)}
                >
                  <div
                    className="w-full max-w-sm bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl p-5"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div className="w-11 h-11 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-400 border border-emerald-100 dark:border-emerald-900 flex items-center justify-center mb-3">
                      <CheckCircle2 className="w-5 h-5" />
                    </div>
                    <h4 id="branding-confirm-title" className="text-base font-bold text-slate-800 dark:text-slate-100">Confirm save</h4>
                    <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
                      Save changes to <span className="font-semibold text-slate-700 dark:text-slate-200">{pendingBrandingSave.label}</span>? This updates the live portal immediately.
                    </p>
                    <div className="flex justify-end gap-2 mt-5">
                      <button
                        type="button"
                        onClick={() => setPendingBrandingSave(null)}
                        className="px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 text-xs font-bold cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        onClick={confirmBrandingSave}
                        className="px-3 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer transition-colors"
                      >
                        Yes, save
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

        {/* --- TAB: PAYMENT API SETTINGS (PAWAPAY) --- */}
        {activeTab === "payments" && !isManager && <PaymentApiSettings />}
        {activeTab === "payments" && isManager && (
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm p-8 text-center">
            <Shield className="w-8 h-8 text-slate-400 mx-auto mb-2" />
            <h3 className="text-base font-bold text-slate-800 dark:text-slate-100">Administrator Access Required</h3>
          </div>
        )}

        {activeTab === "admins" && currentAdminRole === "super_admin" && (
          <div className="space-y-6">
            <div
              className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm p-6"
              id="admin-admins-panel"
            >
              <div className="flex flex-wrap items-center justify-between gap-3 mb-5 pb-4 border-b border-slate-100 dark:border-slate-800">
                <h3 className="text-base font-bold text-slate-800 dark:text-slate-100 uppercase tracking-wider">
                  Administrator Accounts Management
                </h3>
                <button
                  id="admins-add-btn"
                  type="button"
                  onClick={openAddAdminModal}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold uppercase tracking-wider transition-all shadow-sm cursor-pointer active:scale-95"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add Administrator</span>
                </button>
              </div>

              {adminListMsg && (
                <div
                  id="admin-list-notice"
                  className={`mb-4 px-3.5 py-2.5 rounded-xl text-xs font-semibold border flex items-start gap-2 ${
                    adminListMsg.type === "ok"
                      ? "bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800"
                      : adminListMsg.type === "warn"
                        ? "bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-900"
                        : "bg-red-50 text-red-700 border-red-200 dark:bg-red-950/50 dark:text-red-300 dark:border-red-900"
                  }`}
                >
                  {adminListMsg.type === "ok" ? (
                    <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  )}
                  <span>{adminListMsg.text}</span>
                </div>
              )}

              <div className="space-y-3">
                <h4 className="font-bold text-slate-800 dark:text-slate-100 uppercase tracking-wider text-[11px]">
                  Platform Administrator Registry ({adminsList.length})
                </h4>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 max-h-[520px] overflow-y-auto pr-1">
                  {adminsList.map((adm) => (
                    <div
                      key={adm.id}
                      className="p-3.5 border border-slate-200 dark:border-slate-800 rounded-xl bg-slate-50 dark:bg-slate-900 flex items-center justify-between gap-3 text-xs hover:border-emerald-200 dark:hover:border-emerald-700 transition-all"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-bold text-slate-800 dark:text-slate-100 text-sm truncate">
                            {adm.name}
                          </span>
                          {adm.role === "super_admin" ? (
                            <span className="bg-purple-50 dark:bg-purple-950/50 text-purple-700 dark:text-purple-300 border border-purple-200 dark:border-purple-900 text-[8px] font-bold uppercase px-1.5 py-0.5 rounded">
                              Super Admin
                            </span>
                          ) : (
                            <span className="bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700 text-[8px] font-bold uppercase px-1.5 py-0.5 rounded">
                              {adm.role || "admin"}
                            </span>
                          )}
                          {adm.role !== "super_admin" && adm.email_verified !== true && (
                            <span className="bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-900 text-[8px] font-bold uppercase px-1.5 py-0.5 rounded">
                              Unverified
                            </span>
                          )}
                        </div>
                        <p className="text-slate-500 dark:text-slate-400 font-semibold truncate">
                          {adm.email}
                        </p>
                        <span className="text-[10px] text-slate-400 block font-semibold">
                          Registered: {new Date(adm.created_at).toLocaleDateString()}
                          {adm.status === "active" ? "" : ` • Status: ${adm.status}`}
                        </span>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        {adm.role !== "super_admin" && adm.email_verified !== true && (
                          <button
                            type="button"
                            disabled={resendingAdminEmail === adm.email}
                            onClick={() => void handleResendAdminOtp(adm)}
                            className="p-1.5 bg-white dark:bg-slate-900 border border-amber-200 dark:border-amber-900 hover:bg-amber-50 dark:hover:bg-amber-900/40 text-amber-600 dark:text-amber-400 rounded-lg transition-all cursor-pointer disabled:opacity-50"
                            title="Resend Verification OTP"
                            aria-label={`Resend verification OTP to ${adm.email}`}
                          >
                            <Mail className="w-3.5 h-3.5" />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => handleEditAdminClick(adm)}
                          className="p-1.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 rounded-lg transition-all cursor-pointer"
                          title="Edit Admin Account"
                          aria-label={`Edit ${adm.name}`}
                        >
                          <Edit className="w-3.5 h-3.5" />
                        </button>
                        {adm.role !== "super_admin" && (
                          <button
                            type="button"
                            onClick={() => handleDeleteAdminClick(adm.id)}
                            className="p-1.5 bg-white dark:bg-slate-900 border border-red-200 dark:border-red-900 hover:bg-red-50 dark:hover:bg-red-900/40 text-red-600 dark:text-red-400 rounded-lg transition-all cursor-pointer"
                            title="Revoke Admin Access"
                            aria-label={`Delete ${adm.name}`}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            <SmtpSettingsCard onModalChange={setSmtpModalOpen} />

            {/* HIDDEN MODAL FORM — shown ONLY when Add Administrator or row Edit is clicked */}
            {adminModalOpen && (
              <div
                id="admin-form-modal"
                role="dialog"
                aria-modal="true"
                aria-label={isEditingAdmin ? "Edit Administrator Profile" : "Register New Administrator"}
                onClick={resetAdminForm}
                className="fixed inset-0 z-50 bg-slate-900/70 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto"
              >
                <div
                  onClick={(e) => e.stopPropagation()}
                  className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl max-w-md w-full max-h-[90vh] overflow-y-auto shadow-2xl p-6 relative"
                >
                  <button
                    type="button"
                    onClick={resetAdminForm}
                    aria-label="Close"
                    title="Close"
                    className="absolute top-4 right-4 p-1.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg text-slate-500 dark:text-slate-400 cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                  <h4 className="font-bold text-slate-800 dark:text-slate-100 uppercase tracking-wider text-sm mb-4 flex items-center gap-2">
                    {isEditingAdmin ? (
                      <Edit className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                    ) : (
                      <Plus className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                    )}
                    <span>{isEditingAdmin ? "Edit Administrator Profile" : "Register New Administrator"}</span>
                  </h4>
                  <form onSubmit={handleSaveAdmin} className="space-y-4 text-xs">
                    <div>
                      <label className="block font-bold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">
                        Full Name
                      </label>
                      <input
                        id="admin-form-name"
                        type="text"
                        required
                        value={adminFormName}
                        onChange={(e) => setAdminFormName(e.target.value)}
                        placeholder="Full name"
                        className="w-full px-4 py-2.5 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500 font-semibold"
                      />
                    </div>
                    <div>
                      <label className="block font-bold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">
                        Corporate Email Address
                      </label>
                      <div className="relative">
                        <Mail className="absolute left-3 top-3.5 w-4 h-4 text-slate-400" />
                        <input
                          id="admin-form-email"
                          type="email"
                          required
                          value={adminFormEmail}
                          onChange={(e) => setAdminFormEmail(e.target.value)}
                          placeholder="Email address"
                          className="w-full pl-10 pr-4 py-2.5 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500 font-semibold"
                        />
                      </div>
                    </div>
                    <div>
                      <label className="block font-bold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">
                        Administrator Role
                      </label>
                      <select
                        id="admin-form-role"
                        value={adminFormRole}
                        onChange={(e) => setAdminFormRole(e.target.value as 'super_admin' | 'admin' | 'manager')}
                        className="w-full px-4 py-2.5 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500 font-semibold"
                      >
                        <option value="manager">Manager (limited - no admin or branding access)</option>
                        <option value="admin">Standard Admin</option>
                        <option value="super_admin">Super Admin (manages other admins)</option>
                      </select>
                    </div>
                    <div>
                      <label className="block font-bold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">
                        {isEditingAdmin ? "Change Password (Leave blank to keep current)" : "Account Password"}
                      </label>
                      <div className="relative">
                        <Lock className="absolute left-3 top-3.5 w-4 h-4 text-slate-400" />
                        <input
                          id="admin-form-password"
                          type="password"
                          autoComplete="new-password"
                          required={!isEditingAdmin}
                          value={adminFormPassword}
                          onChange={(e) => setAdminFormPassword(e.target.value)}
                          placeholder={isEditingAdmin ? "••••••••" : "Password credential"}
                          className="w-full pl-10 pr-4 py-2.5 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500 font-semibold"
                        />
                      </div>
                    </div>
                    {adminMsg && (
                      <div className="p-3 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300 rounded-xl text-center font-bold">
                        {adminMsg}
                      </div>
                    )}
                    <div className="flex items-center gap-2 pt-2">
                      <button
                        type="button"
                        onClick={resetAdminForm}
                        className="px-4 py-2.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 font-bold uppercase tracking-wider rounded-xl transition-all cursor-pointer"
                      >
                        Cancel
                      </button>
                      <button
                        id="admin-form-submit-btn"
                        type="submit"
                        className="flex-1 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white font-bold uppercase tracking-wider rounded-xl transition-all shadow-sm flex items-center justify-center gap-1.5 cursor-pointer"
                      >
                        <span>{isEditingAdmin ? "Update Administrator Settings" : "Create Admin Credentials"}</span>
                      </button>
                    </div>
                  </form>
                </div>
              </div>
            )}
          </div>
        )}
        {activeTab === "admins" && currentAdminRole !== "super_admin" && (
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm p-6" id="admin-admins-panel">
            <div className="bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-900 text-amber-800 dark:text-amber-300 p-5 rounded-xl text-xs text-center font-semibold">
              Restricted Access: Only the Super Administrator can manage administrator accounts.
              <p className="mt-1 text-amber-600 dark:text-amber-400 font-normal">Your role does not have permission to view this section.</p>
            </div>
          </div>
        )}

        {/* --- TAB: SUPABASE SETUP & DIAGNOSTICS --- */}
        {/* --- TAB: AUDIT LOGS SECURE VIEWER --- */}
        {activeTab === "audits" && (
          <div
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm p-6"
            id="admin-audits-panel"
          >
            <h3 className="text-base font-bold text-slate-800 dark:text-slate-100 mb-5 uppercase tracking-wider">
              System Audit Trail
            </h3>

            <div className="space-y-3 max-h-[500px] overflow-y-auto pr-1">
              {logs.map((log) => {
                const isAdmin = log.user_role === "Admin";
                const isShop = log.user_role === "Shop";
                return (
                  <div
                    key={log.id}
                    className="p-3.5 border border-slate-200 dark:border-slate-800 rounded-xl bg-slate-50 dark:bg-slate-900 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs hover:border-emerald-200 dark:hover:border-emerald-700 transition-all"
                  >
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        <span
                          className={`px-2 py-0.5 rounded text-[9px] font-bold uppercase border ${
                            isAdmin
                              ? "bg-purple-50 dark:bg-purple-950/50 text-purple-700 dark:text-purple-300 border-purple-200 dark:border-purple-900"
                              : isShop
                                ? "bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 border-blue-200 dark:border-blue-900"
                                : "bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800"
                          }`}
                        >
                          {log.user_role}
                        </span>
                        <span className="font-bold text-slate-800 dark:text-slate-100">
                          {log.action}
                        </span>
                      </div>
                      <p className="text-slate-600 dark:text-slate-300 leading-relaxed text-[11px] font-semibold">
                        {log.details}
                      </p>
                      <span className="text-[10px] text-slate-400 block font-semibold">
                        Actor: {log.user_email}
                      </span>
                    </div>
                    <div className="shrink-0 text-left sm:text-right">
                      <span className="text-[10px] text-slate-400 font-semibold">
                        {new Date(log.created_at).toLocaleDateString()}{" "}
                        {new Date(log.created_at).toLocaleTimeString([], {
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* --- MODAL: DESIGNED CARD PREVIEW & DOWNLOAD --- */}
        {selectedCardCustomer && (
          <div
            className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4 z-50 overflow-y-auto"
            id="card-preview-modal"
          >
            <div className="bg-white dark:bg-slate-900 rounded-3xl max-w-lg w-full p-6 shadow-2xl border border-slate-100 dark:border-slate-800 relative">
              <button
                onClick={() => setSelectedCardCustomer(null)}
                className="absolute top-4 right-4 p-2 bg-slate-50 dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 rounded-full transition-all cursor-pointer"
                title="Close modal"
              >
                <span className="text-xl font-bold font-sans">×</span>
              </button>

              <div className="text-center mb-6">
                <span className="bg-emerald-100 dark:bg-emerald-900/40 text-emerald-800 dark:text-emerald-200 text-[10px] font-bold px-3 py-1 rounded-full uppercase tracking-wider">
                  Designed Member Card Preview
                </span>
                <h3 className="text-lg font-black text-slate-800 dark:text-slate-100 mt-2 uppercase">
                  Official Loyalty Credentials
                </h3>
              </div>

              {/* CARD PREVIEW - FRONT / BACK FACES */}
              <div className="flex flex-col items-center my-6 gap-4">
                <div className="flex rounded-full bg-slate-100 dark:bg-slate-800 p-1">
                  {(["front", "back"] as CardFace[]).map((f) => (
                    <button
                      key={f}
                      onClick={() => setCardFace(f)}
                      className={
                        "px-5 py-1.5 rounded-full text-[10px] font-black uppercase tracking-widest transition-all cursor-pointer " +
                        (cardFace === f
                          ? "bg-slate-900 dark:bg-white text-white dark:text-slate-900 shadow"
                          : "text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-100")
                      }
                    >
                      {f === "front" ? "Front" : "Back / QR"}
                    </button>
                  ))}
                </div>

                <div id="loyalty-card-graphic" className="w-full max-w-[420px]">
                  <MemberCard
                    customer={selectedCardCustomer}
                    face={cardFace}
                    brand={cardBrand}
                    wordmark={cardWordmark}
                    cardLogoUrl={cardLogoUrl}
                    systemLogoUrl={systemLogoUrl}
                    labels={cardLabels}
                  />
                </div>

                <p className="text-[10px] text-slate-400 font-semibold text-center -mt-2 max-w-[340px]">
                  {cardFace === "front"
                    ? "Front face - the member brand artwork."
                    : "Back face - the QR code opens the card on any phone camera and is read by our own terminal."}
                </p>
              </div>

              {/* DOWNLOAD & ACTION OPTIONS */}
              <div className="grid grid-cols-2 gap-3 mt-6">
                <button
                  onClick={() => {
                    // Download the member card as a vector file.
                    // Both faces are exported so the card can be printed double-sided.
                    const customer = selectedCardCustomer;
                    const exportOpts = {
                      brand: cardBrand,
                      wordmark: cardWordmark,
                      logoUrl: cardLogoUrl || undefined,
                      name: customer.name,
                      phone: customer.phone,
                      number: deriveCardNumber(customer.qr_code),
                      expiry: formatCardExpiry(customer.valid_until),
                      labels: cardLabels,
                    };
                    const faces: Record<CardFace, string> = {
                      front: buildCardFrontSvg(exportOpts),
                      back: buildCardBackSvg({
                        brand: cardBrand,
                        number: exportOpts.number,
                        expiry: exportOpts.expiry,
                        qrUrl: cardQrImageUrl(customer.qr_code, 600),
                        labels: cardLabels,
                      }),
                    };
                    const svgContent = faces[cardFace];

                    const blob = new Blob([svgContent], {
                      type: "image/svg+xml;charset=utf-8",
                    });
                    const url = URL.createObjectURL(blob);
                    const link = document.createElement("a");
                    link.href = url;
                    link.download = `MA-Card-${customer.name.replace(/\s+/g, "-")}-${cardFace}.svg`;
                    document.body.appendChild(link);
                    link.click();
                    document.body.removeChild(link);
                    URL.revokeObjectURL(url);
                  }}
                  className="py-3 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold uppercase tracking-wider transition-all shadow-sm flex items-center justify-center gap-2 cursor-pointer"
                >
                  <Download className="w-4 h-4" />
                  <span>Download {cardFace === "front" ? "Front" : "Back"} SVG</span>
                </button>

                <button
                  onClick={() => {
                    // Printable card: both faces are rendered from the same
                    // artwork used on screen, so the print matches the preview.
                    const customer = selectedCardCustomer;
                    const number = deriveCardNumber(customer.qr_code);
                    const expiry = formatCardExpiry(customer.valid_until);
                    const frontSvg = buildCardFrontSvg({
                      brand: cardBrand,
                      wordmark: cardWordmark,
                      logoUrl: cardLogoUrl || undefined,
                      name: customer.name,
                      phone: customer.phone,
                      number,
                      expiry,
                      labels: cardLabels,
                    });
                    const backSvg = buildCardBackSvg({
                      brand: cardBrand,
                      number,
                      expiry,
                      qrUrl: cardQrImageUrl(customer.qr_code, 600),
                      labels: cardLabels,
                    });

                    const printWindow = window.open("", "_blank");
                    if (printWindow) {
                      printWindow.opener = null;
                      printWindow.document.write(
                        `<html>
                          <head>
                            <title>Print Card - ${String(customer.name || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")}</title>
                            <style>
                              body {
                                margin: 0;
                                padding: 24px;
                                display: flex;
                                flex-direction: column;
                                align-items: center;
                                gap: 28px;
                                font-family: 'Inter', sans-serif;
                                background-color: #f1f5f9;
                              }
                              .sheet { width: 680px; }
                              .sheet svg { width: 100%; height: auto; display: block; border-radius: 18px; }
                              .label { font-size: 11px; letter-spacing: 2px; text-transform: uppercase; color: #64748b; font-weight: 800; margin-bottom: 8px; }
                              @media print {
                                body { background: #fff; padding: 0; gap: 0; }
                                .sheet { width: 100%; page-break-after: always; }
                                .sheet:last-child { page-break-after: auto; }
                                .label { display: none; }
                              }
                            </style>
                          </head>
                          <body>
                            <div class="sheet">
                              <div class="label">Front</div>
                              ${frontSvg}
                            </div>
                            <div class="sheet">
                              <div class="label">Back</div>
                              ${backSvg}
                            </div>
                            <script>
                              window.onload = function() {
                                setTimeout(function() { window.print(); }, 900);
                              };
                            </script>
                          </body>
                        </html>`,
                      );
                      printWindow.document.close();
                    }
                  }}
                  className="py-3 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-xl text-xs font-bold uppercase tracking-wider transition-all border border-slate-200 dark:border-slate-800 flex items-center justify-center gap-2 cursor-pointer"
                >
                  <span>Print Card / Save PDF</span>
                </button>
              </div>

              <div className="mt-4 text-center">
                <button
                  onClick={() => setSelectedCardCustomer(null)}
                  className="text-xs text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 font-bold uppercase tracking-wider hover:underline"
                >
                  Close Preview
                </button>
              </div>
            </div>
          </div>
        )}

        {/* SHOP GUEST-SCAN QR MODAL */}
        {qrModalShop && (
          <div className="fixed inset-0 bg-slate-900/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
            <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-sm w-full max-h-[90vh] overflow-y-auto shadow-2xl p-6 space-y-4 text-center">
              <div className="w-12 h-12 rounded-xl bg-cyan-50 dark:bg-cyan-950/50 text-cyan-600 dark:text-cyan-400 border border-cyan-100 dark:border-cyan-900 flex items-center justify-center mx-auto">
                <QrCode className="w-6 h-6" />
              </div>
              <div>
                <h3 className="text-base font-bold text-slate-800 dark:text-slate-100">{qrModalShop.shop_name}</h3>
              </div>
              <ShopCounterQr
                shop={qrModalShop}
                qrValue={buildShopUrl(qrModalShop)}
                systemTitle={customization?.card_wordmark || customization?.title || "Mi Advantage"}
                className="rounded-[22px] overflow-hidden mx-auto max-w-[290px] shadow-lg [&_svg]:w-full [&_svg]:h-auto"
              />
              <div className="font-mono font-bold text-cyan-700 dark:text-cyan-300 bg-cyan-50 dark:bg-cyan-950/50 border border-cyan-200/80 dark:border-cyan-900 rounded-xl px-3 py-2 text-sm tracking-widest">
                {qrModalShop.qr_code || qrModalShop.id}
              </div>
              <QRCodeCanvas
                id="shop-qr-canvas"
                value={buildShopUrl(qrModalShop)}
                size={200}
                level="M"
                includeMargin
                className="hidden"
              />
              <div className="flex gap-2.5 pt-1">
                <button
                  onClick={() => downloadShopQrSvg(qrModalShop, buildShopUrl(qrModalShop), customization?.card_wordmark || customization?.title || "Mi Advantage")}
                  className="flex-1 py-2.5 bg-cyan-600 hover:bg-cyan-700 text-white rounded-xl text-xs font-bold uppercase tracking-wider cursor-pointer flex items-center justify-center gap-1.5"
                >
                  <Download className="w-4 h-4" />
                  <span>Standee SVG</span>
                </button>
                <button
                  onClick={() => printShopQrSvg(qrModalShop, buildShopUrl(qrModalShop), customization?.card_wordmark || customization?.title || "Mi Advantage")}
                  className="flex-1 py-2.5 bg-slate-800 dark:bg-slate-100 hover:bg-slate-700 dark:hover:bg-white text-white dark:text-slate-900 rounded-xl text-xs font-bold uppercase tracking-wider cursor-pointer flex items-center justify-center gap-1.5"
                >
                  <Printer className="w-4 h-4" />
                  <span>Print</span>
                </button>
              </div>
              <button
                onClick={handleDownloadShopQR}
                className="w-full py-2.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-xl text-xs font-bold uppercase tracking-wider cursor-pointer flex items-center justify-center gap-1.5"
              >
                <Download className="w-4 h-4" />
                <span>Plain QR PNG</span>
              </button>
              <button
                onClick={() => { setQrModalShop(null); }}
                className="text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 text-xs font-semibold cursor-pointer pt-1"
              >
                Close
              </button>
            </div>
          </div>
        )}

        {/* PDF PREVIEW MODAL */}
        {pdfPreviewUrl && (
          <div
            className="fixed inset-0 bg-slate-900/70 backdrop-blur-sm flex items-center justify-center p-2 sm:p-4 z-50"
            onClick={(e) => {
              if (e.target === e.currentTarget) closePdfPreview();
            }}
          >
            <div
              id="admin-pdf-preview-modal"
              role="dialog"
              aria-modal="true"
              className="bg-white dark:bg-slate-900 rounded-2xl max-w-4xl w-full h-[90vh] shadow-2xl flex flex-col overflow-hidden"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 p-3 sm:p-4 border-b border-slate-200 dark:border-slate-800">
                <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100 truncate">
                  {pdfPreviewTitle || "PDF Preview"}
                </h3>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={handleConfirmDownload}
                    className="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-bold cursor-pointer flex items-center gap-1.5"
                  >
                    <Download className="w-3.5 h-3.5" />
                    Download PDF
                  </button>
                  <button
                    type="button"
                    onClick={closePdfPreview}
                    className="px-3.5 py-2 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-lg text-xs font-bold cursor-pointer"
                  >
                    Close
                  </button>
                </div>
              </div>
              <iframe src={pdfPreviewUrl} className="flex-1 w-full border-0 bg-slate-100 dark:bg-slate-950" title={pdfPreviewTitle || "PDF Preview"} />
            </div>
          </div>
        )}

        {/* GEOLOCATION ADD / EDIT CITY MODAL */}
        {geoModalOpen && (
          <div className="fixed inset-0 bg-slate-900/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
            <div
              id="geolocation-modal"
              role="dialog"
              aria-modal="true"
              className="bg-white dark:bg-slate-900 rounded-2xl max-w-md w-full max-h-[90vh] overflow-y-auto shadow-2xl p-6 relative"
            >
              <button
                type="button"
                onClick={resetGeoForm}
                aria-label="Close"
                className="absolute top-4 right-4 p-1.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg text-slate-500 dark:text-slate-400 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
              <h3 className="text-base font-bold text-slate-800 dark:text-slate-100 uppercase tracking-wider flex items-center gap-2">
                <MapPin className="w-5 h-5 text-cyan-600 dark:text-cyan-400" />
                <span>{isEditingLocation ? "Edit City" : "Add City"}</span>
              </h3>

              <form onSubmit={handleSaveLocation} className="space-y-4 mt-4">
                <div>
                  <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">
                    Province
                  </label>
                  <select
                    id="geo-province-select"
                    required
                    value={geoProvince}
                    onChange={(e) => handleGeoProvinceChange(e.target.value)}
                    className="w-full px-4 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-500 font-semibold"
                  >
                    {RWANDA_PROVINCES.map((prov) => (
                      <option key={prov} value={prov}>
                        {prov}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">
                    District / City
                  </label>
                  <select
                    id="geo-city-select"
                    value={geoCityChoice}
                    onChange={(e) => handleGeoCityChoiceChange(e.target.value)}
                    className="w-full px-4 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-500 font-semibold"
                  >
                    {(geoProvince
                      ? RWANDA_CITIES.filter((c) => c.province === geoProvince)
                      : RWANDA_CITIES
                    ).map((city) => {
                      const alreadyAdded =
                        !isEditingLocation &&
                        locations.some((l) => l.name.toLowerCase() === city.name.toLowerCase());
                      return (
                        <option key={city.name} value={city.name} disabled={alreadyAdded}>
                          {city.name}
                          {alreadyAdded ? " (Added)" : ""}
                        </option>
                      );
                    })}
                    <option value="__custom__">Other City</option>
                  </select>
                </div>

                {geoCityChoice === "__custom__" && (
                  <div>
                    <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">
                      City Name
                    </label>
                    <input
                      id="geo-custom-name"
                      type="text"
                      required
                      placeholder="Enter city name"
                      value={geoCustomName}
                      onChange={(e) => setGeoCustomName(e.target.value)}
                      className="w-full px-4 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-500 font-semibold"
                    />
                  </div>
                )}

                {isEditingLocation && (
                  <label className="flex items-center gap-2.5 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={geoIsActive}
                      onChange={(e) => setGeoIsActive(e.target.checked)}
                      className="rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                    />
                    <span>Active in shop signup &amp; forms</span>
                  </label>
                )}

                {geoMsg && (
                  <div className="text-xs text-center font-semibold text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/50 p-2.5 rounded-xl border border-red-100 dark:border-red-900">
                    {geoMsg}
                  </div>
                )}

                <div className="flex gap-2.5 pt-2">
                  <button
                    type="button"
                    onClick={resetGeoForm}
                    className="px-4 py-2.5 border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 rounded-xl text-xs font-semibold uppercase tracking-wide cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={geoSaving}
                    className="flex-1 py-2.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white rounded-xl text-xs font-bold uppercase tracking-wider shadow-sm cursor-pointer"
                  >
                    {geoSaving ? "Saving..." : isEditingLocation ? "Save Changes" : "Add City"}
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {/* FULL LOCATIONS & SHOPS CARD USAGE PERFORMANCE MODAL */}
        {locationPerfModalOpen && (
          <div className="fixed inset-0 bg-slate-900/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
            <div
              id="location-performance-modal"
              role="dialog"
              aria-modal="true"
              className="bg-white dark:bg-slate-900 rounded-2xl max-w-4xl w-full max-h-[90vh] shadow-2xl flex flex-col overflow-hidden"
            >
              <div className="flex flex-wrap items-center justify-between gap-3 p-5 border-b border-slate-200 dark:border-slate-800">
                <div className="flex flex-wrap items-center gap-2.5">
                  <div className="p-2 bg-cyan-50 dark:bg-cyan-950/50 rounded-xl border border-cyan-100 dark:border-cyan-900">
                    <MapPin className="w-5 h-5 text-cyan-600 dark:text-cyan-400" />
                  </div>
                  <h3 className="text-sm sm:text-base font-bold text-slate-800 dark:text-slate-100 uppercase tracking-wider">
                    Locations &amp; Card Usage Performance
                  </h3>
                  <span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-cyan-50 dark:bg-cyan-950/60 text-cyan-700 dark:text-cyan-300 border border-cyan-200/80 dark:border-cyan-900">
                    {locationPerformance.length} Locations
                  </span>
                  <span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200/80 dark:border-emerald-900">
                    {sales.length} Scans
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  {focusedLocationName && (
                    <button
                      type="button"
                      onClick={() => setFocusedLocationName(null)}
                      className="px-3 py-1.5 bg-cyan-50 dark:bg-cyan-950/50 hover:bg-cyan-100 border border-cyan-200 dark:border-cyan-900 text-cyan-700 dark:text-cyan-300 rounded-lg text-xs font-bold cursor-pointer"
                    >
                      Show All ({locationPerformance.length})
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setLocationPerfModalOpen(false);
                      setFocusedLocationName(null);
                    }}
                    aria-label="Close"
                    className="p-2 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg text-slate-500 dark:text-slate-400 cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>

              <div className="p-5 overflow-y-auto space-y-4">
                {(() => {
                  const visibleLocations = focusedLocationName
                    ? locationPerformance.filter(
                        (l) => l.name.toLowerCase() === focusedLocationName.toLowerCase(),
                      )
                    : locationPerformance;

                  if (visibleLocations.length === 0) {
                    return (
                      <div className="p-10 text-center text-xs font-semibold text-slate-400 border border-slate-200 dark:border-slate-800 rounded-2xl">
                        No locations available.
                      </div>
                    );
                  }

                  return visibleLocations.map((loc, idx) => (
                    <div
                      key={loc.name}
                      className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/50 overflow-hidden"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <span className="w-6 h-6 rounded-full bg-cyan-50 dark:bg-cyan-950/60 text-cyan-700 dark:text-cyan-300 border border-cyan-200 dark:border-cyan-900 flex items-center justify-center text-[11px] font-bold shrink-0">
                            {idx + 1}
                          </span>
                          <span className="text-sm font-bold text-slate-800 dark:text-slate-100 truncate">
                            {loc.name}
                          </span>
                          {loc.province && (
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                              {loc.province}
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-2 text-[11px] font-bold">
                          <span className="px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200">
                            {loc.shopsCount} Shops
                          </span>
                          <span className="px-2.5 py-1 rounded-lg bg-cyan-50 dark:bg-cyan-950/50 text-cyan-700 dark:text-cyan-300 border border-cyan-100 dark:border-cyan-900">
                            {loc.scans} Card Scans
                          </span>
                          <span className="px-2.5 py-1 rounded-lg bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 border border-blue-100 dark:border-blue-900">
                            {loc.uniqueCards} Cards
                          </span>
                          <span className="px-2.5 py-1 rounded-lg bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-100 dark:border-emerald-900">
                            {loc.revenue.toLocaleString()} RWF
                          </span>
                        </div>
                      </div>

                      {loc.shops.length === 0 ? (
                        <div className="px-4 py-3 text-xs font-semibold text-slate-400">
                          No shops in this location.
                        </div>
                      ) : (
                        <div className="overflow-x-auto">
                          <table className="w-full text-xs border-collapse">
                            <thead>
                              <tr className="bg-slate-100/80 dark:bg-slate-800/70 text-slate-500 dark:text-slate-400 uppercase tracking-wider text-[10px]">
                                <th className="px-4 py-2 text-left">Shop</th>
                                <th className="px-4 py-2 text-left">Discount</th>
                                <th className="px-4 py-2 text-right">Card Scans</th>
                                <th className="px-4 py-2 text-right">Cards Used</th>
                                <th className="px-4 py-2 text-right">Discounts Saved</th>
                                <th className="px-4 py-2 text-right">Net Revenue</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800 text-slate-700 dark:text-slate-200 font-semibold">
                              {loc.shops.map((sh) => (
                                <tr key={sh.id} className="hover:bg-white/70 dark:hover:bg-slate-900/60">
                                  <td className="px-4 py-2.5 font-bold text-slate-800 dark:text-slate-100">
                                    {sh.shop_name}
                                  </td>
                                  <td className="px-4 py-2.5">
                                    <span className="px-2 py-0.5 rounded-full bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 text-[10px] font-bold">
                                      {sh.discount_percent}%
                                    </span>
                                  </td>
                                  <td className="px-4 py-2.5 text-right font-bold text-cyan-700 dark:text-cyan-300">
                                    {sh.scans}
                                  </td>
                                  <td className="px-4 py-2.5 text-right">{sh.uniqueCards}</td>
                                  <td className="px-4 py-2.5 text-right">
                                    {sh.discounts.toLocaleString()} RWF
                                  </td>
                                  <td className="px-4 py-2.5 text-right font-bold text-slate-800 dark:text-slate-100">
                                    {sh.revenue.toLocaleString()} RWF
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  ));
                })()}
              </div>
            </div>
          </div>
        )}
        </div>
        </div>
      </div>

      {/* INTERACTIVE MOBILE "MORE" POP-UP MENU (all pages not in bottom bar + Logout) */}
      {moreMenuOpen && (
        <div
          id="admin-mobile-more-popup"
          role="dialog"
          aria-modal="true"
          aria-label="More pages and settings"
          className="lg:hidden fixed inset-0 z-40 flex items-end justify-center"
        >
          <div
            className="absolute inset-0 bg-slate-950/60 backdrop-blur-[3px] mi-fade-in"
            onClick={() => setMoreMenuOpen(false)}
          />
          <div className="relative z-10 w-full max-w-md mx-2.5 mb-[4.75rem] bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl shadow-2xl overflow-hidden mi-sheet-up">
            {/* Drag handle + header */}
            <div className="pt-2.5 px-4 pb-3 border-b border-slate-100 dark:border-slate-800">
              <div className="w-10 h-1 rounded-full bg-slate-200 dark:bg-slate-700 mx-auto mb-3" />
              <div className="flex items-center gap-3">
                {customization?.logo_url ? (
                  <img
                    src={customization.logo_url}
                    alt="Company Logo"
                    className="h-9 w-9 rounded-xl object-contain bg-slate-50 dark:bg-slate-800 p-1 border border-slate-200 dark:border-slate-700 shrink-0"
                  />
                ) : (
                  <BrandMonogram brand={cardBrand} className="w-9 h-9 rounded-xl text-xs shrink-0" />
                )}
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-1.5">
                    <p className="text-sm font-bold text-slate-900 dark:text-white truncate">
                      {customization?.title || "Mi Advantage"}
                    </p>
                    <span className="shrink-0 px-2 py-0.5 rounded-full text-[9px] font-bold uppercase tracking-wider bg-emerald-50 dark:bg-emerald-950/70 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
                      {roleLabel}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate mt-0.5">
                    {db.currentUser?.email || "Signed in"}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setMoreMenuOpen(false)}
                  aria-label="Close more menu"
                  className="p-2 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 active:scale-95 transition-all cursor-pointer shrink-0"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Interactive tile list for all pages not shown on bottom bar */}
            <div className="p-3.5 max-h-[60vh] overflow-y-auto space-y-3">
              <div>
                <p className="px-1 mb-2 text-[10px] font-bold uppercase tracking-widest text-slate-400">
                  Reports &amp; Settings
                </p>
                <div className="grid grid-cols-2 gap-2.5">
                  {moreMenuTabs.map((tab) => {
                    const Icon = tab.icon;
                    const isActive = activeTab === tab.id;
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        onClick={() => handleTabClick(tab.id)}
                        className={`mi-touch-card text-left p-3 rounded-2xl border transition-all active:scale-[0.97] cursor-pointer flex flex-col gap-2 ${
                          isActive
                            ? "bg-emerald-600 border-emerald-600 text-white shadow-md shadow-emerald-600/20"
                            : "bg-slate-50/80 dark:bg-slate-950/60 border-slate-200/80 dark:border-slate-800 text-slate-800 dark:text-slate-100 hover:border-emerald-300 dark:hover:border-emerald-700"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span
                            className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
                              isActive
                                ? "bg-white/20 text-white"
                                : "bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-emerald-600 dark:text-emerald-400 shadow-2xs"
                            }`}
                          >
                            <Icon className="w-4 h-4" />
                          </span>
                          {isActive ? (
                            <span className="px-1.5 py-0.5 rounded-full bg-white/20 text-white text-[9px] font-bold uppercase tracking-wider">
                              Active
                            </span>
                          ) : (
                            <ChevronRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                          )}
                        </div>
                        <div className="min-w-0">
                          <span className="block text-xs font-bold leading-tight truncate">
                            {tab.label}
                          </span>
                          <span
                            className={`block text-[10px] leading-snug mt-0.5 truncate ${
                              isActive ? "text-emerald-50" : "text-slate-500 dark:text-slate-400"
                            }`}
                          >
                            {tab.hint}
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Logout action */}
              <div className="pt-2 border-t border-slate-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    onLogout?.();
                  }}
                  className="w-full py-2.5 px-4 bg-red-600 hover:bg-red-700 active:scale-[0.98] text-white rounded-2xl text-xs font-bold uppercase tracking-wider border border-red-600 shadow-sm cursor-pointer flex items-center justify-center gap-2 transition-all"
                >
                  <LogOut className="w-4 h-4" />
                  <span>Logout</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* STICKY MOBILE BOTTOM NAVIGATION (all pages via 4 tabs + interactive More pop-up) */}
      <nav
        id="admin-mobile-bottom-nav"
        aria-label="Admin mobile navigation"
        className="lg:hidden fixed bottom-0 inset-x-0 z-40 bg-white/95 dark:bg-slate-900/95 backdrop-blur-md border-t border-slate-200 dark:border-slate-800 shadow-[0_-4px_16px_rgba(15,23,42,0.06)] pb-safe"
      >
        <div className="grid grid-cols-5 items-center h-16 px-1">
          {[
            { id: "analytics" as const, label: "Analytics", icon: BarChart3, badge: 0 },
            {
              id: "shops" as const,
              label: "Shops",
              icon: Store,
              badge: shops.filter((s) => s.status === "pending").length,
            },
            { id: "qrs" as const, label: "QR Cards", icon: QrCode, badge: 0 },
            { id: "referrers" as const, label: "Referrals", icon: Users, badge: 0 },
          ].map((item) => {
            const Icon = item.icon;
            const isActive = !moreMenuOpen && activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setMoreMenuOpen(false);
                  handleTabClick(item.id);
                }}
                aria-current={isActive ? "page" : undefined}
                className={`relative flex flex-col items-center justify-center gap-0.5 py-1.5 rounded-xl transition-all active:scale-95 cursor-pointer ${
                  isActive
                    ? "text-emerald-600 dark:text-emerald-400"
                    : "text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200"
                }`}
              >
                <span
                  className={`relative inline-flex items-center justify-center w-9 h-7 rounded-full transition-colors ${
                    isActive ? "bg-emerald-50 dark:bg-emerald-950/70" : ""
                  }`}
                >
                  <Icon className="w-4 h-4" />
                  {item.badge > 0 && (
                    <span className="absolute -top-0.5 -right-0.5 min-w-[15px] h-[15px] px-1 rounded-full bg-amber-500 text-white text-[9px] font-bold flex items-center justify-center leading-none">
                      {item.badge}
                    </span>
                  )}
                </span>
                <span className={`text-[10px] leading-tight truncate max-w-full ${isActive ? "font-bold" : "font-semibold"}`}>
                  {item.label}
                </span>
              </button>
            );
          })}
          <button
            type="button"
            onClick={() => setMoreMenuOpen((v) => !v)}
            aria-expanded={moreMenuOpen}
            aria-controls="admin-mobile-more-popup"
            aria-label={moreMenuOpen ? "Close more menu" : "Open more menu"}
            className={`relative flex flex-col items-center justify-center gap-0.5 py-1.5 rounded-xl transition-all active:scale-95 cursor-pointer ${
              moreMenuOpen || !["analytics", "shops", "qrs", "referrers"].includes(activeTab)
                ? "text-emerald-600 dark:text-emerald-400"
                : "text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200"
            }`}
          >
            <span
              className={`relative inline-flex items-center justify-center w-9 h-7 rounded-full transition-colors ${
                moreMenuOpen || !["analytics", "shops", "qrs", "referrers"].includes(activeTab)
                  ? "bg-emerald-50 dark:bg-emerald-950/70"
                  : ""
              }`}
            >
              {moreMenuOpen ? <X className="w-4 h-4" /> : <Menu className="w-4 h-4" />}
              {!moreMenuOpen && !["analytics", "shops", "qrs", "referrers"].includes(activeTab) && (
                <span className="absolute top-0.5 right-1 w-2 h-2 rounded-full bg-emerald-500" />
              )}
            </span>
            <span
              className={`text-[10px] leading-tight ${
                moreMenuOpen || !["analytics", "shops", "qrs", "referrers"].includes(activeTab)
                  ? "font-bold"
                  : "font-semibold"
              }`}
            >
              More
            </span>
          </button>
        </div>
      </nav>
    </div>
  );
}







