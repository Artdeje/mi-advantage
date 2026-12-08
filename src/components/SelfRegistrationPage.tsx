import React, { useState, useEffect, useRef, useCallback } from 'react';
import MemberReferralEarnings, { MemberReferralLookup } from "./MemberReferralEarnings";
import { useSearchParams } from 'react-router-dom';
import { db, buildCardUrl } from '../lib/supabase';
import { Shop, Customer, Customization } from '../types';
import { QRCodeCanvas } from 'qrcode.react';
import { jsPDF } from 'jspdf';
import {
  MemberCard,
  BrandMonogram,
  deriveCardBrand,
  deriveCardNumber,
  formatCardExpiry,
  type CardFace,
} from './MemberCard';
import { resolveCardLabels } from '../lib/cardLabels';
import {
  Store,
  QrCode,
  CheckCircle2,
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  X,
  Download,
  UserPlus,
  BadgeCheck,
  Clock,
  Shield,
  RefreshCw,
} from './AdminIcons';
import ThemeToggle from './ThemeToggle';
import CircularLoader from './CircularLoader';
import LiveBadge from './LiveBadge';
import { useLiveRefresh } from '../lib/useLiveRefresh';
import { Phone, ArrowLeft, Smartphone } from 'lucide-react';

// Public join URL. Printed on the common counter QR so shoppers can
// self-register without any login.
export function buildJoinUrl(ref?: string): string {
  const base = `${window.location.origin}/join`;
  return ref ? `${base}?ref=${encodeURIComponent(ref)}` : base;
}

const PAY_PROVIDERS = ['MTN MoMo', 'Airtel Money'];

interface DepositProviderInfo {
  provider: string;
  displayName: string;
  status: string;
  minAmount?: number;
  maxAmount?: number;
  ussdCode?: string;
}

interface DepositConfig {
  enabled: boolean;
  env: 'sandbox' | 'live';
  amount_rwf: number;
  providers: DepositProviderInfo[];
}

interface ActiveDeposit {
  deposit_id: string;
  status_token?: string;
  env?: string;
  status: 'processing' | 'completed' | 'failed';
  provider_status?: string;
  amount_rwf: number;
  phone: string;
  provider: string;
  provider_name?: string;
  ussd_code?: string;
  provider_txn_id?: string;
  failure_reason?: string;
  message?: string;
}

function guessRwandaProvider(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  const local = digits.startsWith('250')
    ? digits.slice(3)
    : digits.startsWith('0')
      ? digits.slice(1)
      : digits;
  if (local.startsWith('78') || local.startsWith('79')) return 'MTN_MOMO_RWA';
  if (local.startsWith('72') || local.startsWith('73')) return 'AIRTEL_RWA';
  return '';
}

function providerLabel(code: string): string {
  if (code === 'MTN_MOMO_RWA') return 'MTN MoMo';
  if (code === 'AIRTEL_RWA') return 'Airtel Money';
  return code.replace(/_RWA$/, '').replace(/_/g, ' ');
}

function defaultUssd(code: string): string {
  if (code === 'MTN_MOMO_RWA') return '*182*7*1#';
  if (code === 'AIRTEL_RWA') return '*182*5*6*1#';
  return '';
}

export default function SelfRegistrationPage() {
  const [searchParams] = useSearchParams();
  const initialRef = (searchParams.get('ref') || '').trim().toUpperCase();
  const apiBase = import.meta.env.VITE_API_URL || '';

  const [shops, setShops] = useState<Shop[]>([]);
  const [loadingShops, setLoadingShops] = useState(true);
  const [detailShop, setDetailShop] = useState<Shop | null>(null);

  // Instant PawaPay Deposit availability (loaded from server)
  const [depositCfg, setDepositCfg] = useState<DepositConfig | null>(null);
  const [depositCfgLoaded, setDepositCfgLoaded] = useState(false);

  // Registration form (deliberately NO email field; all members are general)
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [activationPin, setActivationPin] = useState('');
  const [referee, setReferee] = useState(initialRef);
  const [refereeName, setRefereeName] = useState<string | null>(null);
  const [regPayPhone, setRegPayPhone] = useState('');
  const [regPayProvider, setRegPayProvider] = useState('');
  const [useDifferentPayPhone, setUseDifferentPayPhone] = useState(false);
  const [formMsg, setFormMsg] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Pay-before-save pending deposit (card is NOT saved until PawaPay verifies COMPLETED)
  const [pendingReg, setPendingReg] = useState<ActiveDeposit | null>(null);
  const pendingRegPollBusyRef = useRef(false);

  // Issued card + legacy unpaid card activation state
  const [customer, setCustomer] = useState<Customer | null>(null);
  const [payMode, setPayMode] = useState<'instant' | 'manual'>('instant');
  const [depositPhone, setDepositPhone] = useState('');
  const [depositProvider, setDepositProvider] = useState('');
  const [depositBusy, setDepositBusy] = useState(false);
  const [depositError, setDepositError] = useState('');
  const [activeDeposit, setActiveDeposit] = useState<ActiveDeposit | null>(null);
  const [checkingStatus, setCheckingStatus] = useState(false);

  // Manual fallback state (legacy existing unpaid cards only)
  const [provider, setProvider] = useState(PAY_PROVIDERS[0]);
  const [senderPhone, setSenderPhone] = useState('');
  const [txCode, setTxCode] = useState('');
  const [payMsg, setPayMsg] = useState('');
  const [paying, setPaying] = useState(false);
  const [copied, setCopied] = useState(false);

  // Existing unpaid card lookup ("Pay for an existing card")
  const [existingOpen, setExistingOpen] = useState(false);
  const [existingCode, setExistingCode] = useState('');
  const [existingPin, setExistingPin] = useState('');
  const [existingPhone, setExistingPhone] = useState('');
  const [existingMsg, setExistingMsg] = useState('');
  const [existingBusy, setExistingBusy] = useState(false);

  // Card branding + which face of the card is on screen
  const [customization, setCustomization] = useState<Customization | null>(null);
  const [cardFace, setCardFace] = useState<CardFace>('front');

  const cardBrand = deriveCardBrand(customization?.title, customization?.card_brand);
  const cardWordmark = (customization?.card_wordmark || 'THE BEYOND').trim();
  const cardLogoUrl = customization?.card_logo_url || '';
  const systemLogoUrl = customization?.logo_url || '';
  const cardLabels = resolveCardLabels(customization);

  useEffect(() => {
    db.getCustomization().then(setCustomization).catch(() => setCustomization(null));
  }, []);

  const loadDepositConfig = useCallback(async () => {
    try {
      const r = await fetch(`${apiBase}/api/db/auth/deposit-config`);
      if (!r.ok) return;
      const d: DepositConfig = await r.json();
      setDepositCfg((prev) => (JSON.stringify(prev) === JSON.stringify(d) ? prev : d));
      if (!d.enabled) setPayMode('manual');
    } catch {
      /* keep prior config */
    } finally {
      setDepositCfgLoaded(true);
    }
  }, [apiBase]);

  useEffect(() => {
    void loadDepositConfig();
  }, [loadDepositConfig]);

  const carouselRef = useRef<HTMLDivElement | null>(null);
  const knownShopIdsRef = useRef<Set<string>>(new Set());

  const loadShopsFull = useCallback(async () => {
    try {
      const list = (await db.getPartners()).filter((s) => !s.status || s.status === 'approved');
      knownShopIdsRef.current = new Set(list.map((s) => s.id));
      setShops(list);
    } catch {
      setShops([]);
    } finally {
      setLoadingShops(false);
    }
  }, []);

  useEffect(() => {
    void loadShopsFull();
  }, [loadShopsFull]);

  const syncJoinLive = useCallback(async () => {
    const lite = (await db.getPartnersLite()).filter((s) => !s.status || s.status === 'approved');
    if (lite.some((s) => !knownShopIdsRef.current.has(s.id))) {
      await loadShopsFull();
    } else if (lite.length > 0 || knownShopIdsRef.current.size > 0) {
      knownShopIdsRef.current = new Set(lite.map((s) => s.id));
      const keyOf = (rows: Shop[]) =>
        rows.map((r) => `${r.id}:${r.shop_name}:${r.discount_percent}:${r.business_type || ''}:${r.discount_scope || ''}`).join('|');
      setShops((prev) => {
        if (keyOf(prev) === keyOf(lite)) return prev;
        return lite.map((r) => {
          const existing = prev.find((p) => p.id === r.id);
          return existing ? { ...existing, ...r, profile_picture: existing.profile_picture } : r;
        });
      });
    }
    if (!pendingReg && !customer) {
      await loadDepositConfig();
    }
    if (customer?.qr_code) {
      const fresh = await db.getCustomerByQRCode(customer.qr_code);
      if (fresh) {
        setCustomer((prev) => {
          if (!prev) return prev;
          if (
            prev.card_status === fresh.card_status &&
            prev.subscription_status === fresh.subscription_status &&
            prev.valid_until === fresh.valid_until
          ) {
            return prev;
          }
          return { ...prev, ...fresh, activation_pin: prev.activation_pin || activationPin };
        });
      }
    }
  }, [activationPin, customer, loadDepositConfig, loadShopsFull, pendingReg]);

  const joinLive = useLiveRefresh(syncJoinLive, {
    intervalMs: 2000,
    enabled: !loadingShops,
  });

  // Validate a ?ref= code from a referrer's QR (public lookup).
  useEffect(() => {
    if (!initialRef) return;
    db.getCustomerByQRCode(initialRef).then((c) => {
      if (c) setRefereeName(c.name);
    }).catch(() => {});
  }, [initialRef]);

  const scrollCarousel = (dir: 1 | -1) => {
    const el = carouselRef.current;
    if (!el) return;
    el.scrollBy({ left: dir * Math.min(el.clientWidth * 0.8, 360), behavior: 'smooth' });
  };

  // Start a PawaPay v2 Deposit PIN prompt for a card
  const startPawaPayDeposit = useCallback(
    async (targetCustomer: Customer, pin: string, phoneToCharge: string, preferredProvider?: string) => {
      setDepositError('');
      setDepositBusy(true);
      try {
        const res = await fetch(`${apiBase}/api/db/auth/initiate-deposit`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            customer_id: targetCustomer.id,
            activation_pin: pin,
            phone: phoneToCharge.trim(),
            provider: preferredProvider || undefined,
          }),
        });
        const out = await res.json().catch(() => ({}));
        if (!res.ok) {
          setDepositError(out.error || 'Could not start mobile-money payment. Please try again.');
          return false;
        }
        if (out.already_paid || out.status === 'completed') {
          if (out.customer) {
            setCustomer((prev) => ({ ...(prev || targetCustomer), ...out.customer, activation_pin: pin }));
          }
          setActiveDeposit({
            deposit_id: out.deposit_id || '',
            status: 'completed',
            amount_rwf: out.amount_rwf ?? depositCfg?.amount_rwf ?? 0,
            phone: out.phone || phoneToCharge,
            provider: out.provider || preferredProvider || '',
            provider_txn_id: out.provider_txn_id,
            message: out.message || 'Payment confirmed! Your 1-year card is active.',
          });
          return true;
        }
        setActiveDeposit({
          deposit_id: out.deposit_id,
          status: out.status === 'failed' ? 'failed' : 'processing',
          provider_status: out.provider_status,
          amount_rwf: out.amount_rwf,
          phone: out.phone,
          provider: out.provider,
          provider_name: out.provider_name || providerLabel(out.provider || ''),
          ussd_code: out.ussd_code || defaultUssd(out.provider || ''),
          failure_reason: out.failure_reason,
          message: out.message,
        });
        return true;
      } catch {
        setDepositError('Network error while contacting payment gateway. Check your connection and retry.');
        return false;
      } finally {
        setDepositBusy(false);
      }
    },
    [apiBase, depositCfg?.amount_rwf],
  );

  // Poll deposit status while awaiting customer Mobile Money PIN confirmation
  const pollDepositStatus = useCallback(
    async (manual = false) => {
      if (!activeDeposit?.deposit_id || !customer) return;
      const pin = customer.activation_pin || activationPin;
      if (!pin) return;
      if (manual) setCheckingStatus(true);
      try {
        const res = await fetch(`${apiBase}/api/db/auth/deposit-status`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            deposit_id: activeDeposit.deposit_id,
            customer_id: customer.id,
            activation_pin: pin,
          }),
        });
        const out = await res.json().catch(() => ({}));
        if (!res.ok) return;
        setActiveDeposit((prev) =>
          prev
            ? {
                ...prev,
                status: out.status,
                provider_status: out.provider_status,
                provider_txn_id: out.provider_txn_id,
                failure_reason: out.failure_reason,
                message:
                  out.status === 'completed'
                    ? 'Payment received! Your 1-year card is now active.'
                    : out.status === 'failed'
                      ? out.failure_reason || 'Payment failed.'
                      : prev.message,
              }
            : null,
        );
        if (out.customer && out.status === 'completed') {
          setCustomer((prev) => ({ ...(prev || customer), ...out.customer, activation_pin: pin }));
        }
      } catch { /* silent background poll */ } finally {
        if (manual) setCheckingStatus(false);
      }
    },
    [activeDeposit?.deposit_id, activationPin, apiBase, customer],
  );

  useLiveRefresh(() => pollDepositStatus(false), {
    intervalMs: 2000,
    enabled: Boolean(activeDeposit && activeDeposit.status === 'processing' && activeDeposit.deposit_id && customer),
  });

  const pollPendingRegStatus = useCallback(
    async (manual = false) => {
      if (!pendingReg?.deposit_id || !pendingReg?.status_token) return;
      if (pendingRegPollBusyRef.current) return;
      pendingRegPollBusyRef.current = true;
      if (manual) setCheckingStatus(true);
      try {
        const res = await fetch(`${apiBase}/api/db/auth/register-paid/status`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            deposit_id: pendingReg.deposit_id,
            status_token: pendingReg.status_token,
          }),
        });
        const out = await res.json().catch(() => ({}));
        if (!res.ok) {
          if (manual) setDepositError(out.error || 'Could not check payment status right now.');
          return;
        }
        if (out.status === 'completed' && out.customer) {
          const issued: Customer = {
            ...out.customer,
            phone: out.customer.phone || phone.trim(),
            activation_pin: activationPin,
          };
          setCustomer(issued);
          setActiveDeposit({
            deposit_id: out.deposit_id,
            status: 'completed',
            amount_rwf: out.amount_rwf ?? pendingReg.amount_rwf,
            phone: out.phone || pendingReg.phone,
            provider: out.provider || pendingReg.provider,
            provider_name: pendingReg.provider_name || providerLabel(out.provider || ''),
            provider_txn_id: out.provider_txn_id,
            message: 'Payment received! Your 1-year card is now active.',
          });
          setPendingReg(null);
          setDepositError('');
          setFormMsg('');
          window.scrollTo({ top: 0, behavior: 'smooth' });
          return;
        }
        if (out.status === 'failed') {
          setPendingReg(null);
          setDepositError('');
          setFormMsg(
            `Payment failed — your card was NOT created. ${out.failure_reason || 'Please retry and enter your Mobile Money PIN promptly.'}`,
          );
          return;
        }
        setPendingReg((prev) =>
          prev && prev.deposit_id === pendingReg.deposit_id
            ? {
                ...prev,
                status_token: out.status_token || prev.status_token,
                provider_status: out.provider_status || prev.provider_status || 'PROCESSING',
              }
            : prev,
        );
        if (manual) setDepositError('');
      } catch {
        if (manual) setDepositError('Network error while checking status. Try again.');
      } finally {
        pendingRegPollBusyRef.current = false;
        if (manual) setCheckingStatus(false);
      }
    },
    [activationPin, apiBase, pendingReg, phone],
  );

  useLiveRefresh(() => pollPendingRegStatus(false), {
    intervalMs: 2000,
    enabled: Boolean(pendingReg && pendingReg.status === 'processing' && pendingReg.deposit_id && !customer),
  });

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setFormMsg('');
    setDepositError('');
    if (!name.trim() || !phone.trim()) {
      setFormMsg('Please enter your full name and phone number.');
      return;
    }
    if (!/^\d{4}$/.test(activationPin)) {
      setFormMsg('Please enter a 4-digit activation PIN.');
      return;
    }
    if (!depositCfg?.enabled) {
      setFormMsg('Online Mobile Money payment is temporarily unavailable. Please try again shortly.');
      return;
    }
    const chargePhone = (useDifferentPayPhone ? regPayPhone : phone).trim();
    if (chargePhone.replace(/\D/g, '').length < 9) {
      setFormMsg('Enter a valid Rwandan MTN MoMo or Airtel Money phone number to pay with.');
      return;
    }

    const chosenProv = regPayProvider || guessRwandaProvider(chargePhone);
    setSubmitting(true);
    try {
      const res = await fetch(`${apiBase}/api/db/auth/register-paid`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: name.trim(),
          phone: phone.trim(),
          activation_pin: activationPin,
          referee_number: referee.trim().toUpperCase(),
          payer_phone: chargePhone,
          ...(chosenProv ? { provider: chosenProv } : {}),
        }),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok || out.status === 'failed') {
        const reason = out.error || out.failure_reason || 'Payment could not be started. Please try again.';
        setFormMsg(
          out.card_saved === false && !reason.toLowerCase().includes('not created')
            ? `Payment failed — your card was NOT created. ${reason}`
            : reason,
        );
        return;
      }
      if (out.status === 'completed' && out.customer) {
        setCustomer({ ...out.customer, phone: out.customer.phone || phone.trim(), activation_pin: activationPin });
        setActiveDeposit({
          deposit_id: out.deposit_id || '',
          status: 'completed',
          amount_rwf: out.amount_rwf ?? depositCfg.amount_rwf,
          phone: out.phone || chargePhone,
          provider: out.provider || chosenProv || '',
          provider_name: out.provider_name || providerLabel(out.provider || ''),
          provider_txn_id: out.provider_txn_id,
          message: out.message || 'Payment received! Your 1-year card is active.',
        });
        window.scrollTo({ top: 0, behavior: 'smooth' });
        return;
      }
      setPendingReg({
        deposit_id: String(out.deposit_id || ''),
        status_token: String(out.status_token || ''),
        env: String(out.env || depositCfg.env),
        status: 'processing',
        provider_status: String(out.provider_status || 'ACCEPTED'),
        amount_rwf: Number(out.amount_rwf ?? depositCfg.amount_rwf),
        phone: String(out.phone || chargePhone),
        provider: String(out.provider || chosenProv || ''),
        provider_name: String(out.provider_name || providerLabel(out.provider || chosenProv || '')),
        ussd_code: String(out.ussd_code || defaultUssd(out.provider || chosenProv || '')),
        message: out.message,
      });
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch {
      setFormMsg('Network error — your card was NOT created. Check your connection and retry.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleInstantDepositSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!customer) return;
    if (!depositPhone.trim()) {
      setDepositError('Enter your MTN MoMo or Airtel Money phone number.');
      return;
    }
    const pin = customer.activation_pin || activationPin;
    await startPawaPayDeposit(customer, pin, depositPhone, depositProvider || undefined);
  };

  const handleExistingCardPay = async (e: React.FormEvent) => {
    e.preventDefault();
    setExistingMsg('');
    const code = existingCode.trim().toUpperCase();
    const pin = existingPin.trim();
    if (!code || !/^\d{4}$/.test(pin) || !existingPhone.trim()) {
      setExistingMsg('Enter your Card ID, 4-digit PIN, and Mobile Money phone number.');
      return;
    }
    setExistingBusy(true);
    try {
      const found = await db.getCustomerByQRCode(code);
      if (!found) {
        setExistingMsg(`Card ${code} not found. Check the Card ID and try again.`);
        return;
      }
      const res = await fetch(`${apiBase}/api/db/auth/initiate-deposit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          qr_code: code,
          activation_pin: pin,
          phone: existingPhone.trim(),
        }),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) {
        setExistingMsg(out.error || 'Could not start payment. Verify your Card ID and PIN.');
        return;
      }
      setActivationPin(pin);
      const nextCust: Customer = {
        ...found,
        ...(out.customer || {}),
        activation_pin: pin,
      };
      setCustomer(nextCust);
      setDepositPhone(existingPhone.trim());
      setSenderPhone(existingPhone.trim());
      setDepositProvider(out.provider || guessRwandaProvider(existingPhone.trim()));
      setPayMode('instant');
      setActiveDeposit({
        deposit_id: out.deposit_id || '',
        status: out.already_paid || out.status === 'completed' ? 'completed' : out.status === 'failed' ? 'failed' : 'processing',
        provider_status: out.provider_status,
        amount_rwf: out.amount_rwf ?? depositCfg?.amount_rwf ?? 0,
        phone: out.phone || existingPhone.trim(),
        provider: out.provider || '',
        provider_name: out.provider_name || providerLabel(out.provider || ''),
        ussd_code: out.ussd_code || defaultUssd(out.provider || ''),
        provider_txn_id: out.provider_txn_id,
        failure_reason: out.failure_reason,
        message: out.message,
      });
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch {
      setExistingMsg('Network error. Check your connection and retry.');
    } finally {
      setExistingBusy(false);
    }
  };

  const handlePay = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!customer) return;
    setPayMsg('');
    if (!senderPhone.trim() || !txCode.trim()) {
      setPayMsg('Enter the sender phone and the mobile-money transaction code.');
      return;
    }
    setPaying(true);
    try {
      const { customer: updated, pendingVerification, message, error } = await db.activateCustomerSubscription({
        customerId: customer.id,
        provider,
        senderPhone: senderPhone.trim(),
        txCode: txCode.trim(),
      });
      if (error || !updated) {
        setPayMsg(error || 'Payment submission failed. Verify the transaction code and retry.');
      } else {
        setCustomer({ ...updated, activation_pin: customer.activation_pin || activationPin });
        setPayMsg(pendingVerification && message ? message : '');
      }
    } catch {
      setPayMsg('Payment submission failed. Check your connection and retry.');
    } finally {
      setPaying(false);
    }
  };

  // Member card as PDF — page 1 is the front face, page 2 the back face
  // (the back carries the QR code, exactly like the printed card).
  const handleDownloadOnlineCard = () => {
    if (!customer) return;
    const brand = deriveCardBrand(customization?.title, customization?.card_brand);
    const wordmark = (customization?.card_wordmark || 'THE BEYOND').trim();
    const number = deriveCardNumber(customer.qr_code);
    const expiry = formatCardExpiry(customer.valid_until);

    const doc = new jsPDF({ unit: 'mm', format: [86, 54] }); // CR80 card ratio
    const W = 86;
    const H = 54;

    /* ---------------------------- FRONT FACE ---------------------------- */
    doc.setFillColor(8, 13, 24);
    doc.rect(0, 0, W, H, 'F');
    doc.setDrawColor(0, 200, 240);
    doc.setLineWidth(0.5);
    doc.roundedRect(1, 1, W - 2, H - 2, 3, 3, 'S');

    doc.setTextColor(255, 255, 255);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9);
    doc.text(wordmark.toUpperCase(), 6, 11);
    doc.setDrawColor(232, 177, 58);
    doc.setLineWidth(0.4);
    doc.line(6, 13, 34, 13);

    doc.setTextColor(0, 200, 240);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(15);
    doc.text(`${cardLabels.frontTitle} ${brand}`.trim(), 6, 24);
    doc.text(cardLabels.frontSubtitle, 6, 31);

    doc.setTextColor(232, 177, 58);
    doc.setFontSize(20);
    doc.text(brand, 6, 46);
    doc.setFontSize(7);
    doc.text(cardLabels.frontSubtitle, 22, 46);

    /* ----------------------------- BACK FACE ----------------------------- */
    doc.addPage([W, H], 'landscape');
    doc.setFillColor(8, 13, 24);
    doc.rect(0, 0, W, H, 'F');
    doc.setDrawColor(0, 200, 240);
    doc.setLineWidth(0.6);
    doc.roundedRect(1, 1, W - 2, H - 2, 3, 3, 'S');

    doc.setTextColor(0, 200, 240);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(16);
    doc.text(cardLabels.backTitle, 6, 18);
    doc.setTextColor(255, 255, 255);
    doc.text(cardLabels.backSubtitle, 6, 26);

    doc.setDrawColor(232, 177, 58);
    doc.setLineWidth(0.4);
    doc.line(6, 29, 32, 29);

    doc.setTextColor(235, 240, 248);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(6.5);
    const helpLines = doc.splitTextToSize(cardLabels.backHelp, 46) as string[];
    doc.text(helpLines.slice(0, 2), 6, 35);

    try {
      const canvas = document.getElementById('selfreg-card-qr-canvas') as HTMLCanvasElement | null;
      if (canvas) {
        doc.addImage(canvas.toDataURL('image/png'), 'PNG', 55, 8, 24, 24);
      }
    } catch { /* QR is decorative; the card stays valid without it */ }

    doc.setDrawColor(232, 177, 58);
    doc.setLineWidth(0.3);
    doc.roundedRect(30, 42, 18, 7, 1, 1, 'S');
    doc.roundedRect(50, 42, 30, 7, 1, 1, 'S');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9);
    doc.setTextColor(0, 200, 240);
    doc.text(brand, 32, 47);
    doc.setTextColor(255, 255, 255);
    doc.text(number, 38, 47);
    doc.setTextColor(232, 177, 58);
    doc.setFontSize(5.5);
    doc.text(cardLabels.backExpiryLabel, 52, 44.4);
    doc.setTextColor(255, 255, 255);
    doc.setFontSize(9);
    doc.text(expiry, 52, 48.6);

    doc.save(`MA-Card-${customer.qr_code}.pdf`);
  };

  const handleDownloadReferralQR = () => {
    if (!customer) return;
    const canvas = document.getElementById('selfreg-referral-qr-canvas') as HTMLCanvasElement | null;
    if (!canvas) return;
    const link = document.createElement('a');
    link.href = canvas.toDataURL('image/png');
    link.download = `${customer.qr_code}-referral-qr.png`;
    link.click();
  };

  const handleCopyReferralLink = async () => {
    if (!customer) return;
    try {
      await navigator.clipboard.writeText(buildJoinUrl(customer.qr_code));
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      setFormMsg('Copy failed — long-press the link instead.');
    }
  };

  const isPaid = customer?.subscription_status === 'paid' && customer?.card_status === 'active';
  const feeLabel = depositCfg ? `${depositCfg.amount_rwf.toLocaleString()} RWF` : '';
  const detectedRegProvider = regPayProvider || guessRwandaProvider(useDifferentPayPhone ? regPayPhone : phone);

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-50 dark:from-slate-950 via-emerald-50/50 dark:via-emerald-950/20 to-teal-50/50 dark:to-teal-950/20 py-6 px-4">
      <div className="max-w-5xl mx-auto space-y-6">
        {/* Top nav */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <a href="/" aria-label="Home" className="inline-flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 hover:text-emerald-700 dark:hover:text-emerald-300 transition-colors shrink-0">
            <BrandMonogram brand={cardBrand} className="w-8 h-8 rounded-lg text-xs" />
            <span className="hidden sm:inline">Home</span>
          </a>
          <div className="flex items-center gap-1.5 sm:gap-2 min-w-0">
            <LiveBadge live={joinLive} compact />
            <a href="/scan" className="px-2.5 sm:px-3.5 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:border-emerald-300 dark:hover:border-emerald-700 text-slate-700 dark:text-slate-200 rounded-xl text-[10px] sm:text-[11px] font-bold uppercase tracking-wider whitespace-nowrap active:scale-95 transition-all">
              Scan<span className="hidden sm:inline"> &amp; Shop</span>
            </a>
            <a href="/login" className="px-2.5 sm:px-3.5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-[10px] sm:text-[11px] font-bold uppercase tracking-wider whitespace-nowrap active:scale-95 transition-all">
              <span className="hidden sm:inline">Partner </span>Login
            </a>
            <ThemeToggle />
          </div>
        </div>

        {/* 3-step progress indicator */}
        <div className="grid grid-cols-3 gap-2 text-center" aria-label="Registration steps">
          {[
            { n: 1, label: 'Your Details', done: Boolean(pendingReg || customer), active: !pendingReg && !customer },
            { n: 2, label: 'Pay via PawaPay', done: Boolean(customer && isPaid), active: Boolean(pendingReg && !customer) || Boolean(customer && !isPaid) },
            { n: 3, label: '1-Year Card', done: Boolean(customer && isPaid), active: Boolean(customer && isPaid) },
          ].map((st) => (
            <div
              key={st.n}
              className={`rounded-2xl border px-2 py-2.5 transition-all ${
                st.done
                  ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300'
                  : st.active
                    ? 'bg-white dark:bg-slate-900 border-emerald-500 ring-2 ring-emerald-500/15 text-slate-800 dark:text-slate-100 shadow-xs'
                    : 'bg-white/60 dark:bg-slate-900/50 border-slate-200 dark:border-slate-800 text-slate-400'
              }`}
            >
              <span className="block text-[9px] font-black uppercase tracking-widest">
                {st.done ? '✓ Done' : `Step ${st.n}`}
              </span>
              <span className="block text-[11px] font-bold truncate mt-0.5">{st.label}</span>
            </div>
          ))}
        </div>

        {!customer && pendingReg?.status === 'processing' ? (
          /* ============ STEP 2: PAY-BEFORE-SAVE WAITING FOR PIN ============ */
          <div className="bg-white dark:bg-slate-900 border border-amber-200 dark:border-amber-800 rounded-3xl p-6 sm:p-8 shadow-sm space-y-5 mi-sheet-up" id="join-pawapay-waiting">
            <div className="flex flex-col items-center text-center space-y-3">
              <CircularLoader
                size="xl"
                tone="amber"
                center={<Smartphone className="w-6 h-6 text-amber-600 dark:text-amber-400" />}
              />
              <div className="flex items-center justify-center gap-2 flex-wrap">
                <h2 className="text-lg sm:text-xl font-black text-slate-900 dark:text-slate-100 tracking-tight">
                  Confirm Payment on Your Phone
                </h2>
                <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${pendingReg.env === 'sandbox' ? 'bg-amber-600 text-white' : 'bg-emerald-600 text-white'}`}>
                  {pendingReg.env === 'sandbox' ? 'SANDBOX' : 'LIVE'}
                </span>
              </div>
              <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-300 max-w-md">
                We sent a{' '}
                <strong className="text-slate-900 dark:text-white">
                  {pendingReg.amount_rwf.toLocaleString()} RWF
                </strong>{' '}
                {pendingReg.provider_name || providerLabel(pendingReg.provider)} prompt to{' '}
                <strong className="font-mono text-slate-900 dark:text-white">+{pendingReg.phone}</strong>.
                Enter your Mobile Money PIN to issue and activate your 1-year card.
              </p>
              <p className="text-[11px] font-semibold text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-900 px-3.5 py-2 rounded-xl">
                Your card is NOT saved yet &mdash; it is created &amp; activated automatically the moment PawaPay confirms payment.
              </p>
            </div>

            <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 p-4 text-xs space-y-2 max-w-md mx-auto">
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-500 dark:text-slate-400">Member</span>
                <span className="font-bold text-slate-800 dark:text-slate-100 truncate">{name} ({phone})</span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-500 dark:text-slate-400">Status</span>
                <span className="font-mono font-bold text-amber-700 dark:text-amber-300">{pendingReg.provider_status || 'PROCESSING'}</span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-500 dark:text-slate-400">Live sync</span>
                <span className="text-emerald-700 dark:text-emerald-400 font-semibold">Auto-checking every 2 seconds…</span>
              </div>
            </div>

            {pendingReg.ussd_code && (
              <div className="rounded-2xl border border-blue-200 dark:border-blue-900 bg-blue-50/70 dark:bg-blue-950/30 p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs max-w-md mx-auto">
                <div className="text-blue-900 dark:text-blue-200">
                  No pop-up yet? Dial <strong className="font-mono">{pendingReg.ussd_code}</strong> to approve the pending request.
                </div>
                <a
                  href={`tel:${encodeURIComponent(pendingReg.ussd_code)}`}
                  className="shrink-0 inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 active:scale-95 text-white text-xs font-bold transition-all"
                >
                  <Phone className="w-3.5 h-3.5" />
                  Dial {pendingReg.ussd_code}
                </a>
              </div>
            )}

            {depositError && (
              <div className="max-w-md mx-auto rounded-xl bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 p-3 flex items-start gap-2 text-xs text-red-700 dark:text-red-300 font-semibold">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{depositError}</span>
              </div>
            )}

            <div className="flex flex-col sm:flex-row gap-2.5 max-w-md mx-auto">
              <button
                type="button"
                disabled={checkingStatus}
                onClick={() => void pollPendingRegStatus(true)}
                className="flex-1 py-3 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 active:scale-[0.98] disabled:opacity-60 text-white text-xs font-bold uppercase tracking-wider inline-flex items-center justify-center gap-2 cursor-pointer transition-all"
              >
                {checkingStatus ? (
                  <CircularLoader inline size="xs" tone="white" label="Checking…" />
                ) : (
                  <>
                    <RefreshCw className="w-3.5 h-3.5" />
                    Check Payment Status
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={() => {
                  setPendingReg(null);
                  setDepositError('');
                  setFormMsg('Returned to form — your card has not been saved yet. If you approve the earlier prompt on your phone, your card will be issued automatically.');
                }}
                className="py-3 px-4 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 active:scale-[0.98] border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-xs font-bold uppercase tracking-wider inline-flex items-center justify-center gap-1.5 cursor-pointer transition-all"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                Change Number
              </button>
            </div>
          </div>
        ) : customer ? (
          /* ============ SUCCESS: card issued ============ */
          <div className="space-y-6">
            <div className="bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 rounded-3xl p-5 sm:p-6 md:p-8 shadow-sm text-center space-y-4">
              <div className="w-14 h-14 rounded-full bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-100 dark:border-emerald-900 text-emerald-600 dark:text-emerald-400 flex items-center justify-center mx-auto">
                <CheckCircle2 className="w-7 h-7" />
              </div>
              <div>
                <h2 className="text-xl font-black text-slate-800 dark:text-slate-100 tracking-tight">
                  {isPaid ? `You're all set, ${customer.name.split(' ')[0]}!` : `Your card is ready, ${customer.name.split(' ')[0]}!`}
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                  {isPaid
                    ? 'Subscription active — show your Card ID at any partner shop to save immediately.'
                    : 'Online card issued with 14-day access. Complete the mobile-money payment below to activate discounts for 1 year.'}
                </p>
              </div>
              <div className="inline-block bg-slate-900 text-white rounded-2xl px-8 py-4">
                <p className="text-[10px] font-black uppercase tracking-widest text-emerald-400">Your Card ID</p>
                <p className="font-mono font-black text-2xl tracking-widest">{customer.qr_code}</p>
              </div>

              {/* Member card visual */}
              <div className="mx-auto w-fit space-y-3">
                <div className="flex rounded-full bg-slate-100 dark:bg-slate-800 p-1 w-fit mx-auto">
                  {(['front', 'back'] as CardFace[]).map((f) => (
                    <button
                      key={f}
                      type="button"
                      onClick={() => setCardFace(f)}
                      className={
                        'px-5 py-1.5 rounded-full text-[10px] font-black uppercase tracking-widest transition-all cursor-pointer ' +
                        (cardFace === f
                          ? 'bg-slate-900 dark:bg-white text-white dark:text-slate-900 shadow'
                          : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-100')
                      }
                    >
                      {f === 'front' ? 'Front' : 'Back / QR'}
                    </button>
                  ))}
                </div>

                <div className="w-[min(380px,88vw)]">
                  <MemberCard
                    customer={customer}
                    face={cardFace}
                    brand={cardBrand}
                    wordmark={cardWordmark}
                    cardLogoUrl={cardLogoUrl}
                    systemLogoUrl={systemLogoUrl}
                    labels={cardLabels}
                  />
                </div>

                <div className="hidden">
                  <QRCodeCanvas id="selfreg-card-qr-canvas" value={buildCardUrl(customer.qr_code)} size={420} level="M" includeMargin />
                </div>

                <p className="text-[10px] text-slate-500 dark:text-slate-400 max-w-xs mx-auto">
                  Scan the code on the back at the partner counter &mdash; the cashier reads
                  your Card ID, or your phone opens the partner list.
                </p>
              </div>
              <div>
                <span className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[11px] font-black uppercase tracking-wider ${isPaid ? 'bg-emerald-100 dark:bg-emerald-900/40 text-emerald-800 dark:text-emerald-200' : 'bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-300'}`}>
                  {isPaid ? (<><BadgeCheck className="w-4 h-4" /> Active • valid until {customer.valid_until ? new Date(customer.valid_until).toLocaleDateString() : ''}</>) : (<><Clock className="w-4 h-4" /> Awaiting subscription payment</>)}
                </span>
              </div>
              {/* Timeline */}
              <div className="grid grid-cols-3 gap-2 max-w-lg mx-auto text-center">
                {[
                  { label: 'Registered', done: true },
                  { label: 'Subscription paid', done: !!isPaid },
                  { label: 'Physical 1-year card', done: false },
                ].map((s, i) => (
                  <div key={i} className={`rounded-xl border p-2.5 ${s.done ? 'bg-emerald-50 dark:bg-emerald-950/50 border-emerald-200 dark:border-emerald-800' : 'bg-slate-50 dark:bg-slate-900 border-slate-200 dark:border-slate-800'}`}>
                    <p className={`text-[10px] font-black uppercase tracking-wider ${s.done ? 'text-emerald-700 dark:text-emerald-300' : 'text-slate-400'}`}>Step {i + 1}</p>
                    <p className={`text-[11px] font-bold ${s.done ? 'text-emerald-800 dark:text-emerald-200' : 'text-slate-500 dark:text-slate-400'}`}>{s.label}</p>
                  </div>
                ))}
              </div>
              <button
                onClick={handleDownloadOnlineCard}
                className="px-6 py-3 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-xs font-bold uppercase tracking-wider cursor-pointer inline-flex items-center gap-2"
              >
                <Download className="w-4 h-4" />
                <span>Download member card (PDF)</span>
              </button>
            </div>

            {/* Subscription payment — placed right after the card so members can complete PIN prompt immediately */}
            {isPaid ? (
              <div className="bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 rounded-3xl p-6 text-center space-y-1.5">
                <p className="text-sm font-bold text-emerald-800 dark:text-emerald-200 flex items-center justify-center gap-2">
                  <CheckCircle2 className="w-5 h-5" />
                  Subscription active — show your Card ID ({customer.qr_code}) at any partner shop to save instantly.
                </p>
                {activeDeposit?.provider_txn_id && (
                  <p className="text-[11px] font-mono text-emerald-700 dark:text-emerald-300">
                    Receipt Txn: {activeDeposit.provider_txn_id}
                  </p>
                )}
              </div>
            ) : customer.subscription_status === 'pending_verification' ? (
              <div className="bg-blue-50 dark:bg-blue-950/50 border border-blue-200 dark:border-blue-800 rounded-3xl p-6 text-center space-y-2">
                <p className="text-sm font-bold text-blue-800 dark:text-blue-200">Payment reference submitted — awaiting verification</p>
                <p className="text-xs text-blue-700 dark:text-blue-300">
                  {payMsg || 'An administrator or manager will verify your mobile-money transaction and activate your 1-year card shortly.'}
                </p>
              </div>
            ) : (
              <div className="bg-white dark:bg-slate-900 border border-emerald-200 dark:border-emerald-900 rounded-3xl p-5 sm:p-6 md:p-8 shadow-sm space-y-5">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <div className="p-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-400 border border-emerald-100 dark:border-emerald-900 shrink-0">
                      <Shield className="w-5 h-5" />
                    </div>
                    <div>
                      <h3 className="text-base font-bold text-slate-800 dark:text-slate-100">
                        Activate your 1-year card{feeLabel ? ` — ${feeLabel}` : ''}
                      </h3>
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        {depositCfg?.enabled
                          ? 'Pay instantly with MTN MoMo or Airtel Money — your card activates automatically once you enter your PIN.'
                          : 'Pay with mobile money, then submit the transaction code for confirmation.'}
                      </p>
                    </div>
                  </div>
                  {depositCfg?.enabled && (
                    <div className="inline-flex rounded-xl bg-slate-100 dark:bg-slate-800 p-1 text-[11px] font-bold self-start sm:self-auto shrink-0">
                      <button
                        type="button"
                        onClick={() => setPayMode('instant')}
                        className={`px-3 py-1.5 rounded-lg transition-colors cursor-pointer ${
                          payMode === 'instant'
                            ? 'bg-emerald-600 text-white shadow-xs'
                            : 'text-slate-600 dark:text-slate-300'
                        }`}
                      >
                        Instant MoMo / Airtel
                      </button>
                      <button
                        type="button"
                        onClick={() => setPayMode('manual')}
                        className={`px-3 py-1.5 rounded-lg transition-colors cursor-pointer ${
                          payMode === 'manual'
                            ? 'bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 shadow-xs'
                            : 'text-slate-600 dark:text-slate-300'
                        }`}
                      >
                        Manual Tx Code
                      </button>
                    </div>
                  )}
                </div>

                {depositCfg?.enabled && payMode === 'instant' ? (
                  activeDeposit && activeDeposit.status === 'processing' ? (
                    /* Live waiting for PIN confirmation */
                    <div className="rounded-2xl bg-amber-50/80 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 p-5 space-y-4">
                      <div className="flex items-start gap-3.5">
                        <CircularLoader inline size="md" tone="amber" className="mt-0.5 shrink-0" />
                        <div className="space-y-1 min-w-0">
                          <p className="text-sm font-bold text-amber-900 dark:text-amber-200">
                            Check your phone to approve {activeDeposit.amount_rwf.toLocaleString()} RWF
                          </p>
                          <p className="text-xs text-amber-800 dark:text-amber-300 break-words">
                            We sent a <b>{activeDeposit.provider_name || providerLabel(activeDeposit.provider)}</b> payment prompt to{' '}
                            <span className="font-mono font-bold">+{activeDeposit.phone}</span>. Enter your Mobile Money PIN to complete activation.
                          </p>
                          {activeDeposit.ussd_code && (
                            <p className="text-[11px] text-amber-800/90 dark:text-amber-300/90 pt-1">
                              No popup? Dial{' '}
                              <a
                                href={`tel:${encodeURIComponent(activeDeposit.ussd_code)}`}
                                className="font-mono font-black px-2 py-0.5 rounded bg-white/90 dark:bg-slate-900 border border-amber-300 dark:border-amber-700 hover:bg-white inline-flex items-center gap-1"
                              >
                                <Phone className="w-3 h-3" />
                                {activeDeposit.ussd_code}
                              </a>{' '}
                              to approve the pending transaction.
                            </p>
                          )}
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          disabled={checkingStatus}
                          onClick={() => void pollDepositStatus(true)}
                          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 active:scale-95 text-white text-xs font-bold disabled:opacity-50 cursor-pointer transition-all"
                        >
                          {checkingStatus ? (
                            <CircularLoader inline size="xs" tone="white" label="Checking…" />
                          ) : (
                            <>
                              <RefreshCw className="w-3.5 h-3.5" />
                              Check Payment Status
                            </>
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setActiveDeposit(null);
                            setDepositError('');
                          }}
                          className="px-3.5 py-2 rounded-xl border border-amber-300 dark:border-amber-700 text-amber-900 dark:text-amber-200 text-xs font-bold hover:bg-amber-100/60 dark:hover:bg-amber-900/30 active:scale-95 cursor-pointer transition-all"
                        >
                          Change Number / Retry
                        </button>
                        <span className="text-[10px] text-amber-700 dark:text-amber-400 sm:ml-auto">
                          Auto-checking every 2s…
                        </span>
                      </div>
                    </div>
                  ) : (
                    /* Initiate instant deposit form */
                    <form onSubmit={handleInstantDepositSubmit} className="space-y-4">
                      {depositCfg.env === 'sandbox' && (
                        <div className="rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 px-3 py-2 text-[11px] font-semibold text-amber-800 dark:text-amber-300">
                          Sandbox test mode — no real money will be charged.
                        </div>
                      )}
                      {activeDeposit?.status === 'failed' && (
                        <div className="rounded-xl bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 p-3 flex items-start gap-2 text-xs text-red-800 dark:text-red-300">
                          <AlertTriangle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
                          <span>{activeDeposit.failure_reason || 'Previous payment attempt failed. Please try again.'}</span>
                        </div>
                      )}
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1.5 uppercase tracking-wider">
                            Mobile Money Number *
                          </label>
                          <input
                            type="tel"
                            inputMode="tel"
                            required
                            value={depositPhone}
                            onChange={(e) => {
                              const v = e.target.value;
                              setDepositPhone(v);
                              const g = guessRwandaProvider(v);
                              if (g) setDepositProvider(g);
                            }}
                            placeholder="+25078... or +25072..."
                            className="w-full px-4 py-2.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-xl text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-emerald-500"
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1.5 uppercase tracking-wider">
                            Network Provider
                          </label>
                          <select
                            value={depositProvider}
                            onChange={(e) => setDepositProvider(e.target.value)}
                            className="w-full px-4 py-2.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-xl text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-emerald-500"
                          >
                            <option value="">Auto-detect from number</option>
                            {depositCfg.providers.map((p) => (
                              <option key={p.provider} value={p.provider} disabled={p.status === 'CLOSED'}>
                                {providerLabel(p.provider)}
                                {p.status === 'DELAYED' ? ' (delayed)' : p.status === 'CLOSED' ? ' (unavailable)' : ''}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>

                      {depositError && (
                        <div className="bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 rounded-xl p-3 flex items-start gap-2 text-xs text-red-800 dark:text-red-300">
                          <AlertTriangle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
                          <span>{depositError}</span>
                        </div>
                      )}

                      <button
                        type="submit"
                        disabled={depositBusy}
                        className="w-full py-3.5 bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-200 disabled:text-slate-400 text-white rounded-xl text-xs sm:text-sm font-bold uppercase tracking-wider cursor-pointer"
                      >
                        {depositBusy
                          ? 'Sending payment prompt…'
                          : `Pay ${depositCfg.amount_rwf.toLocaleString()} RWF via ${depositProvider ? providerLabel(depositProvider) : 'Mobile Money'}`}
                      </button>
                      <p className="text-[11px] text-slate-400 text-center">
                        Secured by PawaPay. A PIN prompt will appear on your phone — no money leaves your wallet until you enter your PIN.
                      </p>
                    </form>
                  )
                ) : (
                  /* Manual transaction code fallback */
                  <form onSubmit={handlePay} className="space-y-4">
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                      <div>
                        <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1.5 uppercase tracking-wider">Provider</label>
                        <select value={provider} onChange={(e) => setProvider(e.target.value)} className="w-full px-4 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-emerald-500">
                          {PAY_PROVIDERS.map((p) => (<option key={p} value={p}>{p}</option>))}
                        </select>
                      </div>
                      <div>
                        <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1.5 uppercase tracking-wider">Sender phone</label>
                        <input type="tel" value={senderPhone} onChange={(e) => setSenderPhone(e.target.value)} placeholder="+2507..." className="w-full px-4 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-emerald-500" />
                      </div>
                      <div>
                        <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1.5 uppercase tracking-wider">Transaction code</label>
                        <input type="text" value={txCode} onChange={(e) => setTxCode(e.target.value)} placeholder="e.g. 123456789" className="w-full px-4 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm font-semibold font-mono focus:outline-none focus:ring-2 focus:ring-emerald-500" />
                      </div>
                    </div>
                    {payMsg && (
                      <div className="bg-red-50 dark:bg-red-950/50 border border-red-100 dark:border-red-900 rounded-xl p-3 flex items-start gap-2 text-xs text-red-800 dark:text-red-300">
                        <AlertTriangle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
                        <span>{payMsg}</span>
                      </div>
                    )}
                    <button type="submit" disabled={paying} className="w-full py-3 bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-200 disabled:text-slate-400 text-white rounded-xl text-xs font-bold uppercase tracking-wider cursor-pointer">
                      {paying ? 'Submitting payment...' : 'Submit payment reference'}
                    </button>
                    <p className="text-[11px] text-slate-400 text-center">Paid at a counter instead? An admin or manager can activate your card — keep your Card ID safe.</p>
                  </form>
                )}
              </div>
            )}

            <MemberReferralEarnings code={customer.qr_code} pin={customer.activation_pin || activationPin} />

            {/* Referral QR */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 rounded-3xl p-6 md:p-8 shadow-sm">
              <div className="flex items-center gap-3 mb-2">
                <div className="p-2.5 rounded-xl bg-purple-50 dark:bg-purple-950/50 text-purple-600 dark:text-purple-400 border border-purple-100 dark:border-purple-900">
                  <QrCode className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-slate-800 dark:text-slate-100">Your referring QR</h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400">Friends scan it to open this same card-issuing form — with you as their referrer.</p>
                </div>
              </div>
              <div className="flex flex-col sm:flex-row items-center gap-5 mt-4">
                <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-3 shrink-0">
                  <QRCodeCanvas id="selfreg-referral-qr-canvas" value={buildJoinUrl(customer.qr_code)} size={160} level="M" includeMargin />
                </div>
                <div className="flex-1 w-full space-y-3">
                  <div className="bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-3 py-2.5 text-xs font-mono text-slate-600 dark:text-slate-300 break-all">
                    {buildJoinUrl(customer.qr_code)}
                  </div>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <button onClick={handleDownloadReferralQR} className="flex-1 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold uppercase tracking-wider cursor-pointer inline-flex items-center justify-center gap-2">
                      <Download className="w-4 h-4" />
                      <span>Download QR</span>
                    </button>
                    <button onClick={handleCopyReferralLink} className="flex-1 py-2.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-xl text-xs font-bold uppercase tracking-wider cursor-pointer">
                      {copied ? 'Copied!' : 'Copy referral link'}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        ) : (
          /* ============ REGISTRATION ============ */
          <div className="space-y-6">
            <div className="bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 rounded-3xl p-6 md:p-8 shadow-sm text-center">
              <span className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-emerald-100/70 dark:bg-emerald-900/40 text-emerald-800 dark:text-emerald-200 rounded-full text-[10px] font-black uppercase tracking-widest">
                <UserPlus className="w-3.5 h-3.5" />
                Quick self-registration • no email needed
              </span>
              <h2 className="text-2xl font-black text-slate-900 dark:text-slate-100 tracking-tight mt-3">Get your Advantage Card</h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 max-w-xl mx-auto">
                Register in under a minute and receive your online card right away.
                {depositCfg?.enabled
                  ? ` Pay ${feeLabel} via MTN MoMo or Airtel Money to activate instant 1-year discounts across all partner shops.`
                  : ' Complete the subscription payment to unlock discounts and receive your 1-year digital card.'}
              </p>
            </div>

            {/* Partner carousel */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 rounded-3xl p-6 md:p-8 shadow-sm">
              <div className="flex items-center justify-between mb-1">
                <div className="flex items-center gap-3">
                  <div className="p-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-400 border border-emerald-100 dark:border-emerald-900">
                    <Store className="w-5 h-5" />
                  </div>
                  <div>
                    <h3 className="text-base font-bold text-slate-800 dark:text-slate-100">Our partner shops</h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400">Swipe through — tap a card for details</p>
                  </div>
                </div>
                <div className="flex gap-2">
                  <button onClick={() => scrollCarousel(-1)} aria-label="Previous partners" className="p-2 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-xl text-slate-600 dark:text-slate-300 cursor-pointer">
                    <ChevronLeft className="w-5 h-5" />
                  </button>
                  <button onClick={() => scrollCarousel(1)} aria-label="Next partners" className="p-2 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-xl text-slate-600 dark:text-slate-300 cursor-pointer">
                    <ChevronRight className="w-5 h-5" />
                  </button>
                </div>
              </div>
              {loadingShops ? (
                <div className="py-8">
                  <CircularLoader size="md" label="Loading partner shops…" />
                </div>
              ) : shops.length === 0 ? (
                <p className="text-xs text-slate-400 py-8 text-center">No partner shops yet — check back soon.</p>
              ) : (
                <div ref={carouselRef} className="flex gap-4 overflow-x-auto no-scrollbar snap-x snap-mandatory scroll-smooth py-3 -mx-1 px-1">
                  {shops.map((s) => (
                    <button
                      key={s.id}
                      onClick={() => setDetailShop(s)}
                      className="snap-start shrink-0 basis-[78%] sm:basis-[46%] lg:basis-[31%] text-left bg-gradient-to-br from-slate-50 dark:from-slate-950 to-emerald-50/60 dark:to-emerald-950/20 border border-slate-200 dark:border-slate-800 hover:border-emerald-300 dark:hover:border-emerald-700 rounded-2xl p-4 transition-all cursor-pointer group"
                    >
                      <div className="flex items-center gap-3">
                        {s.profile_picture ? (
                          <img src={s.profile_picture} alt={s.shop_name} className="w-14 h-14 rounded-2xl object-cover border border-slate-200 dark:border-slate-800" />
                        ) : (
                          <span className="w-14 h-14 rounded-2xl bg-emerald-600 text-white flex items-center justify-center font-black text-xl shrink-0">
                            {s.shop_name.charAt(0).toUpperCase()}
                          </span>
                        )}
                        <div className="min-w-0">
                          <p className="font-bold text-slate-800 dark:text-slate-100 truncate group-hover:text-emerald-700">{s.shop_name}</p>
                          <span className="inline-block mt-0.5 bg-emerald-600 text-white text-[10px] font-black px-2 py-0.5 rounded-full">{s.discount_percent}% OFF</span>
                        </div>
                      </div>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-2 line-clamp-2 min-h-[2rem]">
                        {s.description || 'Tap to learn more about this partner.'}
                      </p>
                      <span className="text-[11px] font-bold text-emerald-600 dark:text-emerald-400 group-hover:underline">View details →</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Registration form */}
            <form onSubmit={(e) => void handleRegister(e)} className="bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 rounded-3xl p-5 sm:p-6 md:p-8 shadow-sm space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-base font-bold text-slate-800 dark:text-slate-100">Card issuing form</h3>
                {depositCfg?.enabled && (
                  <span className="px-2.5 py-1 rounded-full bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 text-[11px] font-bold text-emerald-700 dark:text-emerald-300">
                    1-Year Card: {feeLabel}
                  </span>
                )}
              </div>
              {initialRef && (
                <div className={`rounded-xl p-3 text-xs flex items-start gap-2 ${refereeName ? 'bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200' : 'bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-900 text-amber-800 dark:text-amber-300'}`}>
                  {refereeName ? (
                    <><BadgeCheck className="w-4 h-4 shrink-0 mt-0.5" /><span>Referred by <strong>{refereeName}</strong> ({initialRef}) — they earn referral credit when you pay your first subscription.</span></>
                  ) : (
                    <><AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" /><span>Referrer {initialRef} was not found — you can still register, or correct the code below.</span></>
                  )}
                </div>
              )}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1.5 uppercase tracking-wider">Full name *</label>
                  <input type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Jean Bosco" className="w-full px-4 py-2.5 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-emerald-500" />
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1.5 uppercase tracking-wider">Phone number *</label>
                  <input type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+25078... or +25072..." className="w-full px-4 py-2.5 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-emerald-500" />
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1.5 uppercase tracking-wider">Activation PIN (4 digits) *</label>
                  <input type="password" inputMode="numeric" maxLength={4} value={activationPin} onChange={(e) => setActivationPin(e.target.value.replace(/\D/g, '').slice(0, 4))} placeholder="••••" className="w-full px-4 py-2.5 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm font-semibold font-mono tracking-widest focus:outline-none focus:ring-2 focus:ring-emerald-500" />
                  <p className="text-[10px] text-slate-400 mt-1">You will be asked for this PIN every time you apply a discount.</p>
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1.5 uppercase tracking-wider">Referrer Card ID (optional)</label>
                  <input type="text" value={referee} onChange={(e) => setReferee(e.target.value.toUpperCase())} placeholder="e.g. CUST-001" className="w-full px-4 py-2.5 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm font-semibold font-mono tracking-wider focus:outline-none focus:ring-2 focus:ring-emerald-500" />
                </div>
              </div>

              {/* Required Mobile-Money Payment (pay-before-save) */}
              {!depositCfgLoaded ? (
                <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 p-5">
                  <CircularLoader size="sm" label="Loading payment options…" />
                </div>
              ) : depositCfg?.enabled ? (
                <div className="rounded-2xl border border-emerald-200 dark:border-emerald-900 bg-emerald-50/40 dark:bg-emerald-950/20 p-4 space-y-3" id="join-required-payment">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-xs font-bold uppercase tracking-wider text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
                        <Smartphone className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                        Required PawaPay Payment
                      </p>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                        Your 1-year card is saved &amp; activated ONLY after Mobile Money payment succeeds.
                      </p>
                    </div>
                    <span className="px-2.5 py-1 rounded-full bg-emerald-100 dark:bg-emerald-950 border border-emerald-200 dark:border-emerald-800 text-[11px] font-bold text-emerald-800 dark:text-emerald-300 shrink-0">
                      {feeLabel}
                    </span>
                  </div>

                  {depositCfg.env === 'sandbox' ? (
                    <div className="px-2.5 py-1.5 rounded-lg text-[10px] font-semibold bg-amber-50 text-amber-800 border border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-900">
                      SANDBOX test mode &mdash; no real money will be charged.
                    </div>
                  ) : (
                    <div className="px-2.5 py-1.5 rounded-lg text-[10px] font-semibold bg-white/80 dark:bg-slate-900/70 text-emerald-800 dark:text-emerald-300 border border-emerald-200/80 dark:border-emerald-900">
                      LIVE Mobile Money &mdash; prompts {feeLabel} on MTN MoMo or Airtel Money.
                    </div>
                  )}

                  {/* Touch-friendly network selector pills */}
                  <div>
                    <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1.5">
                      Mobile Money Provider
                    </label>
                    <div className="grid grid-cols-3 gap-2">
                      <button
                        type="button"
                        onClick={() => setRegPayProvider('')}
                        className={`px-2.5 py-2.5 rounded-xl border text-[11px] font-bold cursor-pointer active:scale-95 transition-all ${
                          regPayProvider === ''
                            ? 'bg-emerald-600 text-white border-emerald-600 shadow-xs'
                            : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 border-slate-200 dark:border-slate-700 hover:border-emerald-300'
                        }`}
                      >
                        Auto{detectedRegProvider ? ` (${detectedRegProvider === 'MTN_MOMO_RWA' ? 'MTN' : 'Airtel'})` : ''}
                      </button>
                      {depositCfg.providers.map((p) => {
                        const selected = regPayProvider === p.provider;
                        const closed = p.status === 'CLOSED';
                        return (
                          <button
                            key={p.provider}
                            type="button"
                            disabled={closed}
                            onClick={() => setRegPayProvider(p.provider)}
                            className={`px-2.5 py-2.5 rounded-xl border text-[11px] font-bold cursor-pointer active:scale-95 transition-all disabled:opacity-45 disabled:cursor-not-allowed ${
                              selected
                                ? 'bg-emerald-600 text-white border-emerald-600 shadow-xs'
                                : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 border-slate-200 dark:border-slate-700 hover:border-emerald-300'
                            }`}
                          >
                            {providerLabel(p.provider)}
                            {closed ? ' (off)' : p.status === 'DELAYED' ? ' (!)' : ''}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <label className="inline-flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300 font-medium cursor-pointer pt-0.5">
                    <input
                      type="checkbox"
                      checked={useDifferentPayPhone}
                      onChange={(e) => setUseDifferentPayPhone(e.target.checked)}
                      className="h-4 w-4 rounded accent-emerald-600"
                    />
                    <span>Pay from a different phone number</span>
                  </label>

                  {useDifferentPayPhone && (
                    <div>
                      <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                        Payer Mobile Money Number *
                      </label>
                      <input
                        type="tel"
                        required={useDifferentPayPhone}
                        value={regPayPhone}
                        onChange={(e) => setRegPayPhone(e.target.value)}
                        placeholder="+25078... or +25072..."
                        className="w-full px-3.5 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-base sm:text-xs font-mono font-semibold focus:outline-none focus:ring-2 focus:ring-emerald-500"
                      />
                    </div>
                  )}
                </div>
              ) : (
                <div className="rounded-2xl border border-amber-200 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/40 p-4 text-xs text-amber-800 dark:text-amber-300 flex items-start gap-2.5">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <div>
                    <p className="font-bold">Online Mobile Money registration is temporarily unavailable</p>
                    <p className="text-[11px] mt-0.5 opacity-90">
                      New cards require payment confirmation via PawaPay before saving. Please try again later or register with an administrator using CASH.
                    </p>
                  </div>
                </div>
              )}

              {formMsg && (
                <div className="bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 rounded-xl p-3.5 flex items-start gap-2 text-xs font-semibold text-red-800 dark:text-red-300">
                  <AlertTriangle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
                  <span className="break-words">{formMsg}</span>
                </div>
              )}

              <button
                type="submit"
                disabled={submitting || !depositCfg?.enabled}
                className="w-full py-3.5 px-4 bg-emerald-600 hover:bg-emerald-700 active:scale-[0.99] disabled:bg-slate-200 dark:disabled:bg-slate-800 disabled:text-slate-400 text-white rounded-xl text-xs sm:text-sm font-bold uppercase tracking-wider cursor-pointer inline-flex items-center justify-center gap-2 transition-all shadow-sm"
              >
                {submitting ? (
                  <CircularLoader inline size="xs" tone="white" label="Sending Mobile Money prompt…" />
                ) : (
                  <>
                    <UserPlus className="w-4 h-4 shrink-0" />
                    <span>
                      {depositCfg?.enabled
                        ? `Pay ${feeLabel} & Get 1-Year Card`
                        : 'Payment Unavailable'}
                    </span>
                  </>
                )}
              </button>

              <p className="text-[11px] text-slate-400 text-center">
                No email required. If payment is cancelled or fails, no card is saved and you can retry anytime.
              </p>
            </form>

            {/* Already registered an unpaid card? Pay now shortcut */}
            {depositCfg?.enabled && (
              <div className="bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 rounded-3xl p-5 sm:p-6 shadow-sm">
                <button
                  type="button"
                  onClick={() => setExistingOpen((v) => !v)}
                  className="w-full flex items-center justify-between gap-2 text-left cursor-pointer"
                >
                  <div>
                    <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100">
                      Already registered? Activate an existing unpaid card
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Pay {feeLabel} with MTN MoMo or Airtel Money using your Card ID and 4-digit PIN.
                    </p>
                  </div>
                  <span className="text-xs font-bold text-emerald-600 dark:text-emerald-400 shrink-0">
                    {existingOpen ? 'Hide' : 'Pay now →'}
                  </span>
                </button>
                {existingOpen && (
                  <form onSubmit={handleExistingCardPay} className="mt-4 pt-4 border-t border-slate-100 dark:border-slate-800 space-y-3">
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                      <div>
                        <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-1">Card ID *</label>
                        <input
                          type="text"
                          value={existingCode}
                          onChange={(e) => setExistingCode(e.target.value.toUpperCase())}
                          placeholder="e.g. CUST-015"
                          className="w-full px-3.5 py-2 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-mono font-bold"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-1">4-Digit PIN *</label>
                        <input
                          type="password"
                          inputMode="numeric"
                          maxLength={4}
                          value={existingPin}
                          onChange={(e) => setExistingPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
                          placeholder="••••"
                          className="w-full px-3.5 py-2 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-mono tracking-widest font-bold"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-1">MoMo / Airtel Number *</label>
                        <input
                          type="tel"
                          value={existingPhone}
                          onChange={(e) => setExistingPhone(e.target.value)}
                          placeholder="+25078... or +25072..."
                          className="w-full px-3.5 py-2 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-semibold"
                        />
                      </div>
                    </div>
                    {existingMsg && (
                      <div className="bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 rounded-xl p-2.5 text-xs text-red-700 dark:text-red-300 font-semibold">
                        {existingMsg}
                      </div>
                    )}
                    <button
                      type="submit"
                      disabled={existingBusy}
                      className="w-full sm:w-auto px-5 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold uppercase tracking-wider cursor-pointer disabled:opacity-50"
                    >
                      {existingBusy ? 'Sending prompt…' : `Pay ${feeLabel} Now`}
                    </button>
                  </form>
                )}
              </div>
            )}

            {/* Existing member referral credits lookup */}
            <MemberReferralLookup joinUrlFor={buildJoinUrl} />
          </div>
        )}

        {/* Partner detail modal */}
        {detailShop && (
          <div className="fixed inset-0 bg-slate-900/70 backdrop-blur-sm flex items-center justify-center p-4 z-50" onClick={() => setDetailShop(null)}>
            <div className="bg-white dark:bg-slate-900 rounded-3xl max-w-md w-full shadow-2xl overflow-hidden" onClick={(e) => e.stopPropagation()}>
              <div className="bg-gradient-to-br from-emerald-700 to-teal-800 p-6 text-white relative">
                <button onClick={() => setDetailShop(null)} aria-label="Close details" className="absolute top-4 right-4 p-1.5 bg-white/15 hover:bg-white/25 rounded-lg cursor-pointer">
                  <X className="w-4 h-4" />
                </button>
                <div className="flex items-center gap-4">
                  {detailShop.profile_picture ? (
                    <img src={detailShop.profile_picture} alt={detailShop.shop_name} className="w-16 h-16 rounded-2xl object-cover border-2 border-white/40" />
                  ) : (
                    <span className="w-16 h-16 rounded-2xl bg-white/15 border-2 border-white/40 text-white flex items-center justify-center font-black text-2xl">
                      {detailShop.shop_name.charAt(0).toUpperCase()}
                    </span>
                  )}
                  <div>
                    <h3 className="text-lg font-black">{detailShop.shop_name}</h3>
                    <span className="inline-block mt-1 bg-white dark:bg-slate-900 text-emerald-800 dark:text-emerald-200 text-[11px] font-black px-2.5 py-0.5 rounded-full">{detailShop.discount_percent}% MEMBER DISCOUNT</span>
                  </div>
                </div>
              </div>
              <div className="p-6 space-y-3 text-sm">
                <div>
                  <p className="text-[10px] font-black uppercase tracking-widest text-slate-400 mb-1">About this partner</p>
                  <p className="text-slate-600 dark:text-slate-300 leading-relaxed">{detailShop.description || 'A verified Mi Advantage partner. Show your member card at the counter to save instantly on every visit.'}</p>
                </div>
                <div className="grid grid-cols-2 gap-3 text-xs">
                  <div className="bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3">
                    <p className="text-[10px] font-black uppercase tracking-wider text-slate-400">Contact</p>
                    <p className="font-bold text-slate-700 dark:text-slate-200 break-all">{detailShop.email}</p>
                  </div>
                  <div className="bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3">
                    <p className="text-[10px] font-black uppercase tracking-wider text-slate-400">Partner since</p>
                    <p className="font-bold text-slate-700 dark:text-slate-200">{detailShop.created_at ? new Date(detailShop.created_at).toLocaleDateString() : '—'}</p>
                  </div>
                </div>
                <a href="/scan" className="block text-center py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold uppercase tracking-wider">
                  Shop with my card
                </a>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
