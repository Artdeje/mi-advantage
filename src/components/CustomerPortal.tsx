import { BrandMonogram, deriveCardBrand } from './MemberCard';
import { useNavigate } from "react-router-dom";
import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  db,
  getCustomerCardBlockReason,
  getCardScanOutcome,
  extractScanCode,
  buildShopUrl,
  BUSINESS_TYPE_LABELS,
  DISCOUNT_SCOPE_LABELS,
} from '../lib/supabase';
import { Customer, Shop, Customization } from '../types';
import {
  QrCode,
  Camera,
  RefreshCw,
  ShoppingBag,
  CheckCircle2,
  AlertTriangle,
  User,
  Store,
  X,
} from './AdminIcons';
import ThemeToggle from './ThemeToggle';
import LiveBadge from './LiveBadge';
import CircularLoader from './CircularLoader';
import { useLiveRefresh } from '../lib/useLiveRefresh';
import type { Html5Qrcode } from 'html5-qrcode';

export default function CustomerPortal({ onNewSale }: { onNewSale?: () => void }) {
  // Database states
  const [shops, setShops] = useState<Shop[]>([]);
  // Partner list loading state so an external scan never shows "no partners"
  // for the few hundred ms the directory takes to arrive.
  const [shopsLoaded, setShopsLoaded] = useState(false);
  const [selectedShopId, setSelectedShopId] = useState('');
  // Card branding (system logo follows the same monogram as the printed card)
  const [cardBrand, setCardBrand] = useState('MA');
  // Scan terminal heading is admin-editable branding (Customization table)
  const [customization, setCustomization] = useState<Customization | null>(null);
  useEffect(() => {
    db.getCustomization()
      .then((c) => {
        setCardBrand(deriveCardBrand(c?.title, c?.card_brand));
        setCustomization(c);
      })
      .catch(() => setCardBrand('MA'));
  }, []);
  // A logged-in shop gets the full transaction terminal only when it entered
  // through the service terminal:
  //   /scan?card=…&terminal=1   (shop dashboard hand-off)
  //   /scan?shop=…&terminal=1   (shop counter QR login)
  // A plain /scan?card=… link is what a phone camera opens when a MEMBER card
  // is scanned externally — it must always show the partner directory, even if
  // that phone happens to have a shop session stored from an earlier login.
  const readEntryMode = () => {
    try {
      const params = new URLSearchParams(window.location.search || '');
      // An empty ?card= (broken QR / stripped query) is not a member-card
      // deep link: treating it as one would leave the partner page stuck on
      // its "checking" banner because there is nothing to look up.
      const card = (params.get('card') || '').trim();
      return {
        terminal: params.get('terminal') === '1',
        externalCard: card.length > 0,
      };
    } catch {
      return { terminal: false, externalCard: false };
    }
  };
  const navigate = useNavigate();
  const [entryMode, setEntryMode] = useState(readEntryMode);
  const isShopSession =
    db.currentUser?.role === 'shop' &&
    (!entryMode.externalCard || entryMode.terminal);
  // A plain ?card= deep link is an external scanner (a phone camera), i.e. a
  // MEMBER view: the partner directory is the destination. Paint it right away
  // and verify the card in the background, otherwise the shop terminal form
  // flashes for the whole duration of the lookup (seconds on a cold start).
  const isExternalCardEntry = entryMode.externalCard && !entryMode.terminal;
  // A guest opening /scan (no card link, no terminal flag) should land on the
  // partner directory — the internal shop terminal is not for them.
  const guestPartnersEntry = !isShopSession && !entryMode.terminal;
  const [showPartners, setShowPartners] = useState(isExternalCardEntry || guestPartnersEntry);
  // True while the external card lookup is still in flight; the partner page
  // shows a "checking member card" banner instead of the terminal form.
  const [verifyingExternalCard, setVerifyingExternalCard] = useState(isExternalCardEntry);
  // Activation PIN prompt for external scanner scans.
  const [showPinPrompt, setShowPinPrompt] = useState(false);
  const [showDiscountPinPrompt, setShowDiscountPinPrompt] = useState(false);
  const [discountPin, setDiscountPin] = useState('');
  const [discountPinError, setDiscountPinError] = useState<string | null>(null);
  const [pendingPinCustomer, setPendingPinCustomer] = useState<Customer | null>(null);
  const [enteredPin, setEnteredPin] = useState('');
  const [pinError, setPinError] = useState<string | null>(null);
  const [pinVerifying, setPinVerifying] = useState(false);
  // Why the PIN prompt is open: a shop scan unlocks the discount form, while
  // (legacy) guest scans only unlock the partner directory.
  const [pinPurpose, setPinPurpose] = useState<'guest' | 'shop'>('guest');
  // True once the scanned card's PIN has been verified in this session, so the
  // operator is not asked for the same PIN twice (scan + apply discount).
  const [cardPinVerified, setCardPinVerified] = useState(false);
  const [verifiedPinToken, setVerifiedPinToken] = useState<string | null>(null);
  // Deep link ?shop=SHOP-1234 (from a scanned counter QR) pre-selects the shop.
  const [pendingShopCode, setPendingShopCode] = useState('');
  // Deep link ?card=CUST-0001 (from an external QR scanner) authenticates the card.
  const [pendingCardCode, setPendingCardCode] = useState('');
  
  // Scanned customer state
  const [scannedCustomer, setScannedCustomer] = useState<Customer | null>(null);
  const [scanDone, setScanDone] = useState(false);
  // Company details opened by tapping a partner card in the directory.
  const [detailShop, setDetailShop] = useState<Shop | null>(null);
  const [amountBefore, setAmountBefore] = useState<number | ''>('');
  const [scanErrorState, setScanErrorState] = useState<string | null>(null);
  // Card validation outcome shown to the user: "Card is valid" / "Renew subscription"
  const [cardOutcome, setCardOutcome] = useState<{ valid: boolean; message: string; detail: string } | null>(null);
  // Shop-terminal flow: the member-QR scanner card owns the page until a card
  // authenticates, then the popup hands over to the discount form.
  const [shopScanStage, setShopScanStage] = useState<'scan' | 'form'>('scan');
  // Transient verdict popup: "Card is valid" / "Card is invalid" / "Renew subscription".
  const [scanPopup, setScanPopup] = useState<{
    kind: 'valid' | 'invalid' | 'renew';
    message: string;
    detail: string;
  } | null>(null);
  const scanPopupTimer = useRef<number | null>(null);

  // The partner directory replaces the terminal whenever an external card
  // link is in play — including while its lookup is still running — so the
  // shop form never flashes before the member result.
  const partnersPageVisible =
    showPartners &&
    (scannedCustomer !== null ||
      verifyingExternalCard ||
      isExternalCardEntry ||
      guestPartnersEntry);

  // Scanned shop state — a shop QR fills the discount form automatically,
  // so the operator never has to choose the shop from the dropdown.
  const [shopScanCode, setShopScanCode] = useState('');
  const [shopScanMsg, setShopScanMsg] = useState<string | null>(null);
  const [shopAutoSelected, setShopAutoSelected] = useState(false);
  const [isShopCameraActive, setIsShopCameraActive] = useState(false);
  const shopQrRef = useRef<Html5Qrcode | null>(null);
  const shopScannerContainerId = 'reader-shopqr-portal';
  const shopCameraStartTimerRef = useRef<number | null>(null);
  
  // Camera scanning states
  const [isCameraScannerActive, setIsCameraScannerActive] = useState(false);
  const [facingMode, setFacingMode] = useState<'user' | 'environment'>('environment');
  const [scannerError, setScannerError] = useState<string | null>(null);

  // References for html5-qrcode
  const qrCodeInstanceRef = useRef<Html5Qrcode | null>(null);
  const scannerContainerId = 'reader-homepage-portal';
  const cameraStartTimerRef = useRef<number | null>(null);
  const scanSessionIdRef = useRef(0);
  // Guards against the camera firing multiple decodes for the same card
  // while a lookup is already in flight.
  const scanLockRef = useRef(false);
  // Anchor for the discount-applying form — we scroll to it after a scan.
  const discountFormRef = useRef<HTMLDivElement | null>(null);

  const scrollToDiscountForm = () => {
    setTimeout(() => {
      discountFormRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 120);
  };

  const scrollToPartners = () => {
    setTimeout(() => {
      document
        .getElementById('member-partners-panel')
        ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 150);
  };

  // Verdict popup — valid cards navigate DIRECTLY to their destination
  // (discount form for a logged-in shop, partner directory for a guest)
  // while the toast briefly confirms the verdict on top.
  const showScanPopup = (
    kind: 'valid' | 'invalid' | 'renew',
    message: string,
    detail: string,
  ) => {
    if (scanPopupTimer.current) window.clearTimeout(scanPopupTimer.current);
    setScanPopup({ kind, message, detail });
    if (kind === 'valid') {
      // Already route: no waiting gate between the verdict and the panel.
      if (isShopSession) setShopScanStage('form');
      else setShowPartners(true);
      scrollToPartners();
      scanPopupTimer.current = window.setTimeout(() => {
        setScanPopup(null);
        scanPopupTimer.current = null;
      }, 1900);
      return;
    }
    scanPopupTimer.current = window.setTimeout(() => {
      setScanPopup(null);
      scanPopupTimer.current = null;
    }, 3600);
  };

  const handlePinVerify = async () => {
    if (!pendingPinCustomer || pinVerifying) return;
    setPinVerifying(true);
    try {
      const res = await db.verifyCardPin(pendingPinCustomer.qr_code, enteredPin.trim());
      if (!res.valid) {
        setPinError(res.error || 'Incorrect PIN. Please try again.');
        return;
      }
      const verifiedCustomer = pendingPinCustomer;
      setVerifiedPinToken(res.pinToken);
      setShowPinPrompt(false);
      setPendingPinCustomer(null);
      setEnteredPin('');
      setPinError(null);

      if (pinPurpose === 'shop') {
        // System/shop scanner: the customer's PIN unlocks the discount form.
        setScannedCustomer(verifiedCustomer);
        setScanDone(true);
        setCardPinVerified(true);
        showScanPopup('valid', 'Card is valid', 'PIN verified. Continue with the discount form.');
        scrollToDiscountForm();
      } else {
        setScannedCustomer(verifiedCustomer);
        setShowPartners(true);
        showScanPopup('valid', 'Card is valid', 'PIN verified. Browse partner outlets below.');
        scrollToPartners();
      }
      setPinPurpose('guest');
    } finally {
      setPinVerifying(false);
    }
  };

  const handlePinCancel = () => {
    const wasShopScan = pinPurpose === 'shop';
    setShowPinPrompt(false);
    setPendingPinCustomer(null);
    setEnteredPin('');
    setPinError(null);
    setPinVerifying(false);
    setPinPurpose('guest');
    if (wasShopScan) {
      // Return the terminal to stage 1 so the next card can be scanned.
      setScannedCustomer(null);
      setScanDone(false);
      setCardPinVerified(false);
      setShopScanStage('scan');
    }
  };

  const closeScanPopup = (proceed: boolean) => {
    if (scanPopupTimer.current) {
      window.clearTimeout(scanPopupTimer.current);
      scanPopupTimer.current = null;
    }
    setScanPopup(null);
    if (proceed && isShopSession) setShopScanStage('form');
  };

  const backToScanStage = () => {
    setScanPopup(null);
    setShopScanStage('scan');
    setScannedCustomer(null);
    setScanDone(false);
    setAmountBefore('');
    setCardOutcome(null);
    setScanErrorState(null);
    setCardPinVerified(false);
    setPinPurpose('guest');
  };

  // Load registered shops from database.
  // Note: customer lookup is done per-QR via getCustomerByQRCode (public
  // endpoint), so we don't fetch the full customer list here. The full list
  // requires authentication and would 401 on the public portal.
  const loadDatabaseData = async () => {
    try {
      const shopList = await db.getShops();
      const approvedShops = shopList.filter((s) => !s.status || s.status === 'approved');
      setShops(approvedShops);
      if (approvedShops.length > 0) {
        if (isShopSession) {
          // Logged-in partner: the form starts on its OWN outlet — never on
          // the first row of the list (a ?shop= deep link can still override).
          const ownId = db.currentUser?.id || db.currentUser?.shop_id || '';
          const own = ownId ? approvedShops.find((s) => s.id === ownId) : null;
          if (own) {
            setSelectedShopId(own.id);
            setShopAutoSelected(true);
          }
        } else {
          setSelectedShopId((prev) => prev || approvedShops[0].id);
        }
      }
    } catch (err) {
      console.error('Failed to load portal data:', err);
    } finally {
      setShopsLoaded(true);
    }
  };

  useEffect(() => {
    loadDatabaseData();
  }, []);

  // Deep link: read ?shop=… / ?card=… once from the hash.
  //  - ?shop=SHOP-1234  → pre-selects that counter (shop QR posted at a partner)
  //  - ?card=CUST-0001  → an external QR scanner link authenticates the card
  useEffect(() => {
    const readDeepLink = () => {
      try {
        setEntryMode(readEntryMode());
        const params = new URLSearchParams(window.location.search || '');
        const card = params.get('card');
        if (card) setPendingCardCode(extractScanCode(card));
        const shop = params.get('shop');
        if (shop) setPendingShopCode(extractScanCode(shop));
      } catch {
        /* ignore malformed query */
      }
    };
    readDeepLink();
    window.addEventListener('popstate', readDeepLink);
    return () => window.removeEventListener('popstate', readDeepLink);
  }, []);

  useEffect(() => {
    if (!pendingShopCode || shops.length === 0) return;
    const wanted = pendingShopCode.toLowerCase();
    const match = shops.find((s) => (s.qr_code || '').toLowerCase() === wanted);
    if (match) {
      setSelectedShopId(match.id);
      setShopAutoSelected(true);
      setPendingShopCode('');
    }
  }, [pendingShopCode, shops]);

  // Logged-in shop: the partner records sales for its OWN outlet, so the
  // discount form auto-fills it (a ?shop= deep link still takes precedence).
  // Guests get no auto-fill — they must scan or type a shop code.
  useEffect(() => {
    if (!isShopSession) return;
    const ownId = db.currentUser?.id || db.currentUser?.shop_id || '';
    if (!ownId || pendingShopCode || selectedShopId) return;
    if (shops.some((s) => s.id === ownId)) {
      setSelectedShopId(ownId);
      setShopAutoSelected(true);
    }
  }, [isShopSession, shops, pendingShopCode, selectedShopId]);

  const syncPortalLive = useCallback(async () => {
    const lite = await db.getPartnersLite();
    if (lite.length > 0) {
      setShops((prev) => {
        const keyOf = (rows: Shop[]) =>
          rows.map((r) => `${r.id}:${r.shop_name}:${r.discount_percent}:${r.status || ''}:${r.business_type || ''}:${r.discount_scope || ''}`).join('|');
        const hasNew = lite.some((r) => !prev.some((p) => p.id === r.id));
        if (hasNew && prev.length > 0) {
          void db.getPartners().then((full) => {
            if (full.length > 0) setShops(full);
          });
        }
        if (keyOf(prev) === keyOf(lite)) return prev;
        return lite.map((r) => {
          const existing = prev.find((p) => p.id === r.id);
          return existing ? { ...existing, ...r, profile_picture: existing.profile_picture } : r;
        });
      });
      setShopsLoaded(true);
    }
    if (scannedCustomer?.qr_code) {
      const fresh = await db.getCustomerByQRCode(scannedCustomer.qr_code);
      if (fresh) {
        setScannedCustomer((prev) => {
          if (!prev) return prev;
          if (
            prev.name === fresh.name &&
            prev.card_status === fresh.card_status &&
            prev.subscription_status === fresh.subscription_status &&
            prev.valid_until === fresh.valid_until
          ) {
            return prev;
          }
          return { ...prev, ...fresh };
        });
        setCardOutcome((prev) => (prev ? getCardScanOutcome(fresh) : prev));
      }
    }
  }, [scannedCustomer?.qr_code]);

  const portalLive = useLiveRefresh(syncPortalLive, {
    intervalMs: 2000,
    enabled: shopsLoaded,
    pause: isCameraScannerActive || isShopCameraActive || Boolean(pendingPinCustomer),
  });

  // External QR-scanner deep link (?card=CUST-0001): authenticate the card
  // and route to the partner directory (or fill the shop terminal form).
  useEffect(() => {
    if (!pendingCardCode) return;
    let cancelled = false;
    (async () => {
      const customer = await db.getCustomerByQRCode(pendingCardCode);
      if (cancelled) return;
      setPendingCardCode('');
      // The partner page is already on screen; drop its "checking" banner now
      // that the verdict is known.
      setVerifyingExternalCard(false);
      if (!customer) {
        // Unknown card: verdict popup ONLY — no authentication to any page.
        setCardOutcome({
          valid: false,
          message: 'Card not found',
          detail: `No member card matches "${pendingCardCode}".`,
        });
        showScanPopup(
          'invalid',
          'Card is invalid',
          `No member card matches "${pendingCardCode}". Scan or type a registered member card and try again.`,
        );
        return;
      }
      const outcome = getCardScanOutcome(customer);
      setCardOutcome(outcome);
      if (!outcome.valid) {
        setScannedCustomer(null);
        setScanDone(false);
        const renew = outcome.message.toLowerCase().includes('renew');
        showScanPopup(renew ? 'renew' : 'invalid', outcome.message, outcome.detail);
        // Found-but-expired guests may still browse the partner directory to
        // arrange a renewal; only UNKNOWN cards are locked out completely.
        if (!isShopSession && renew) {
          setScannedCustomer(customer);
          setShowPartners(true);
          scrollToPartners();
        }
        return;
      }
      setScanErrorState(null);
      // System/shop scanner: a card PIN (when set) gates the discount form.
      // External/guest scanners always land on the partner directory.
      if (isShopSession) {
        if (customer.has_pin || customer.activation_pin) {
          setScannedCustomer(null);
          setScanDone(false);
          setCardPinVerified(false);
          setPendingPinCustomer(customer);
          setPinPurpose('shop');
          setShowPinPrompt(true);
          setEnteredPin('');
          setPinError(null);
        } else {
          // Legacy cards without a PIN go straight to the form.
          setScannedCustomer(customer);
          setScanDone(true);
          setCardPinVerified(false);
          showScanPopup('valid', outcome.message, outcome.detail);
          scrollToDiscountForm();
        }
      } else {
        setScannedCustomer(customer);
        setShowPartners(true);
        showScanPopup('valid', outcome.message, outcome.detail);
        scrollToPartners();
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingCardCode]);

  // Switch between cameras
  const toggleFacingMode = async () => {
    const nextMode = facingMode === 'user' ? 'environment' : 'user';
    setFacingMode(nextMode);
    if (isCameraScannerActive) {
      await stopCameraScanner();
      await startCameraScanner(nextMode);
    }
  };

  // Start Html5Qrcode camera
  const startCameraScanner = async (mode: 'user' | 'environment') => {
    // Only one camera at a time — stop both scanners cleanly first.
    await stopShopCamera();
    await stopCameraScanner();
    const mySessionId = scanSessionIdRef.current;
    scanLockRef.current = false;
    setScannerError(null);
    setIsCameraScannerActive(true);
    setScanDone(false);

    // Allow container element to render first
    cameraStartTimerRef.current = window.setTimeout(async () => {
      cameraStartTimerRef.current = null;
      if (scanSessionIdRef.current !== mySessionId) return;
      try {
        // Loaded on demand: the scanner bundle is only needed once a camera
        // opens, keeping the partner page light on mobile.
        const { Html5Qrcode } = await import('html5-qrcode');
        if (scanSessionIdRef.current !== mySessionId) return;
        const el = document.getElementById(scannerContainerId);
        if (el) el.innerHTML = '';
        const html5QrCode = new Html5Qrcode(scannerContainerId);
        qrCodeInstanceRef.current = html5QrCode;

        await html5QrCode.start(
          { facingMode: mode },
          {
            fps: 10,
            qrbox: (width, height) => {
              const size = Math.min(width, height) * 0.75;
              return { width: size, height: size };
            }
          },
          (decodedText) => {
            if (scanSessionIdRef.current !== mySessionId) return;
            handleQRDecoded(decodedText);
          },
          () => {
            // Constant framing ticks, ignore silent errors
          }
        );
        if (scanSessionIdRef.current !== mySessionId) {
          try {
            if (html5QrCode.isScanning) await html5QrCode.stop();
          } catch { /* ignore */ }
        }
      } catch (err: any) {
        if (scanSessionIdRef.current !== mySessionId) return;
        console.error('QR camera start failure:', err);
        setScannerError(
          'Webcam access blocked or unavailable in this window. Use the high-fidelity sandbox buttons below to scan registered members!'
        );
        setIsCameraScannerActive(false);
      }
    }, 150);
  };

  // Stop Html5Qrcode camera
  const stopCameraScanner = async () => {
    if (cameraStartTimerRef.current !== null) {
      window.clearTimeout(cameraStartTimerRef.current);
      cameraStartTimerRef.current = null;
    }
    scanSessionIdRef.current += 1;
    const active = qrCodeInstanceRef.current;
    qrCodeInstanceRef.current = null;
    if (active) {
      try {
        if (active.isScanning) {
          await active.stop();
        }
      } catch (err) {
        console.error('Error stopping scanner:', err);
      }
      try {
        active.clear();
      } catch { /* ignore */ }
    }
    setIsCameraScannerActive(false);
  };

  // Stop the shop-QR camera
  const stopShopCamera = async () => {
    if (shopCameraStartTimerRef.current !== null) {
      window.clearTimeout(shopCameraStartTimerRef.current);
      shopCameraStartTimerRef.current = null;
    }
    const active = shopQrRef.current;
    shopQrRef.current = null;
    if (active) {
      try {
        if (active.isScanning) {
          await active.stop();
        }
      } catch (err) {
        console.error('Error stopping shop scanner:', err);
      }
      try {
        active.clear();
      } catch { /* ignore */ }
    }
    setIsShopCameraActive(false);
  };

  // Start the shop-QR camera (fills the discount form's shop automatically)
  const startShopCamera = async (mode: 'user' | 'environment') => {
    // Only one camera at a time — stop both scanners cleanly first.
    await stopCameraScanner();
    await stopShopCamera();
    setShopScanMsg(null);
    setIsShopCameraActive(true);
    shopCameraStartTimerRef.current = window.setTimeout(async () => {
      shopCameraStartTimerRef.current = null;
      try {
        const { Html5Qrcode } = await import('html5-qrcode');
        const el = document.getElementById(shopScannerContainerId);
        if (el) el.innerHTML = '';
        const html5QrCode = new Html5Qrcode(shopScannerContainerId);
        shopQrRef.current = html5QrCode;
        await html5QrCode.start(
          { facingMode: mode },
          {
            fps: 10,
            qrbox: (width, height) => {
              const size = Math.min(width, height) * 0.75;
              return { width: size, height: size };
            }
          },
          (decodedText) => {
            handleShopQRScan(decodedText);
          },
          () => {
            // Constant framing ticks, ignore silent errors
          }
        );
      } catch (err: any) {
        console.error('Shop QR camera start failure:', err);
        setShopScanMsg(
          'Camera unavailable. Type the shop code manually below (e.g. SHOP-1234).'
        );
        setIsShopCameraActive(false);
      }
    }, 150);
  };

  // Handle a decoded SHOP-#### code: autoselect the shop in the discount form.
  // If no shop session exists, redirect to login with the shop email pre-filled
  // and the shop QR stored so the scanner auto-selects it after login.
  const handleShopQRScan = async (code: string) => {
    if (scanLockRef.current) return;
    scanLockRef.current = true;
    try {
      const cleanCode = code.trim();
      if (!cleanCode) return;
      const shop = await db.getShopByQRCode(cleanCode);
      if (shop) {
        if (!isShopSession) {
          // Not logged in as a shop — send to login with email + QR pre-filled.
          navigate(`/login?shop=${encodeURIComponent(shop.email)}&shopQr=${encodeURIComponent(shop.qr_code)}`);
          return;
        }
        setSelectedShopId(shop.id);
        setShopAutoSelected(true);
        setShopScanMsg(null);
        setShopScanCode('');
        await stopShopCamera();
        scrollToDiscountForm();
      } else {
        setShopScanMsg(
          `Invalid shop code "${cleanCode}". Scan the QR posted at a partner counter (e.g. SHOP-1234).`
        );
      }
    } finally {
      scanLockRef.current = false;
    }
  };

  // Clean up scanners on unmount
  useEffect(() => {
    return () => {
      if (cameraStartTimerRef.current !== null) {
        window.clearTimeout(cameraStartTimerRef.current);
      }
      if (shopCameraStartTimerRef.current !== null) {
        window.clearTimeout(shopCameraStartTimerRef.current);
      }
      scanSessionIdRef.current += 1;
      if (qrCodeInstanceRef.current && qrCodeInstanceRef.current.isScanning) {
        qrCodeInstanceRef.current.stop().catch(console.error);
      }
      if (shopQrRef.current && shopQrRef.current.isScanning) {
        shopQrRef.current.stop().catch(console.error);
      }
    };
  }, []);

  // Handle Decoded QR code text (expects customer QR code format e.g., "CUST-XXXX")
  const handleQRDecoded = async (qrCodeText: string) => {
    if (scanLockRef.current) return;
    scanLockRef.current = true;
    let keepLocked = false;
    try {
      const cleanCode = qrCodeText.trim();
      const customer = await db.getCustomerByQRCode(cleanCode);

      if (customer) {
        // Card validity: "Card is valid" or "Renew subscription".
        const outcome = getCardScanOutcome(customer);
        setCardOutcome(outcome);
        if (!outcome.valid) {
          setScanErrorState(outcome.detail);
          setScannedCustomer(null);
          setScanDone(false);
          const renew = outcome.message.toLowerCase().includes('renew');
          showScanPopup(renew ? 'renew' : 'invalid', outcome.message, outcome.detail);
          // Found-but-expired guests may still browse the partner directory to
          // arrange a renewal; only UNKNOWN cards are locked out completely.
          if (!isShopSession && renew) {
            setScannedCustomer(customer);
            setShowPartners(true);
            scrollToPartners();
          }
          return;
        }

        setScanErrorState(null);
        keepLocked = true;
        await stopCameraScanner();
        if (isShopSession) {
          // System/shop scanner: ask for the customer's card PIN (when one is
          // set) before revealing the pre-filled discount form.
          if (customer.has_pin || customer.activation_pin) {
            setScannedCustomer(null);
            setScanDone(false);
            setCardPinVerified(false);
            setPendingPinCustomer(customer);
            setPinPurpose('shop');
            setShowPinPrompt(true);
            setEnteredPin('');
            setPinError(null);
          } else {
            // Legacy cards without a PIN go straight to the form.
            setScannedCustomer(customer);
            setScanDone(true);
            setCardPinVerified(false);
            showScanPopup('valid', outcome.message, outcome.detail);
            scrollToDiscountForm();
          }
        } else {
          // External/guest scanner: partner directory only, no form auth.
          setScannedCustomer(customer);
          setShowPartners(true);
          showScanPopup('valid', outcome.message, outcome.detail);
          scrollToPartners();
        }
      } else {
        setScanErrorState(null);
        setCardOutcome({
          valid: false,
          message: 'Card is invalid',
          detail: `No member card matches "${cleanCode}". Please scan a valid registered card.`,
        });
        // Unknown card: verdict popup ONLY, for every session type — no
        // navigation, no authentication, no browser alert.
        showScanPopup(
          'invalid',
          'Card is invalid',
          `No member card matches "${cleanCode}". Scan or type a registered member card and try again.`,
        );
      }
    } finally {
      if (!keepLocked) {
        scanLockRef.current = false;
      } else {
        window.setTimeout(() => { scanLockRef.current = false; }, 300);
      }
    }
  };

  // Simulated scan fallback for testing/development
  const triggerSimulatorScan = async (code: string) => {
    await handleQRDecoded(code);
  };



  // Submit calculated discount transaction
  const [isSubmittingTx, setIsSubmittingTx] = useState(false);
  const [txSuccess, setTxSuccess] = useState('');

  const activeShop = shops.find(s => s.id === selectedShopId);
  const discountPercent = activeShop ? activeShop.discount_percent : 0;
  const rawAmount = typeof amountBefore === 'number' ? amountBefore : 0;
  const discountVal = Math.round((rawAmount * discountPercent) / 100);
  const finalPayable = Math.max(0, rawAmount - discountVal);

  const handleRecordTransaction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!scannedCustomer) return;

    // If the card has an activation PIN and it was not already verified at
    // scan time (e.g. a legacy deep link), require it before applying discount.
    if ((scannedCustomer.has_pin || scannedCustomer.activation_pin) && !cardPinVerified && !showDiscountPinPrompt) {
      setShowDiscountPinPrompt(true);
      setDiscountPin('');
      setDiscountPinError(null);
      return;
    }

    // Verify PIN if prompt was shown
    let activeToken = verifiedPinToken;
    if ((scannedCustomer.has_pin || scannedCustomer.activation_pin) && !cardPinVerified && showDiscountPinPrompt) {
      const res = await db.verifyCardPin(scannedCustomer.qr_code, discountPin.trim());
      if (!res.valid) {
        setDiscountPinError(res.error || 'Incorrect PIN. Please try again.');
        return;
      }
      activeToken = res.pinToken;
      setVerifiedPinToken(res.pinToken);
      setShowDiscountPinPrompt(false);
      setDiscountPin('');
      setDiscountPinError(null);
      setCardPinVerified(true);
    }

    await executeTransaction(activeToken);
  };

  // Core transaction logic — called after PIN verification (if needed)
  const executeTransaction = async (pinTokenOverride?: string | null) => {
    if (!scannedCustomer) return;

    // Double check if card is blocked (absolute block at transaction time)
    const blockReason = getCustomerCardBlockReason(scannedCustomer);
    if (blockReason) {
      setScanErrorState(blockReason);
      setScannedCustomer(null);
      setScanDone(false);
      alert(blockReason);
      return;
    }

    if (!shopAutoSelected || !activeShop) {
      alert('Please scan the shop QR code first to select this outlet.');
      return;
    }
    if (!amountBefore || amountBefore <= 0) {
      alert('Please fill out a valid transaction purchase amount.');
      return;
    }

    setIsSubmittingTx(true);
    try {
      const { sale, error } = await db.createSale(
        selectedShopId,
        scannedCustomer.name,
        amountBefore,
        scannedCustomer.id,
        {
          qrCode: scannedCustomer.qr_code,
          pinToken: (pinTokenOverride ?? verifiedPinToken) || undefined,
        },
      );
      if (error) {
        alert(error);
      } else if (sale) {
        setTxSuccess(`Transaction recorded successfully! Simulated discount applied for ${scannedCustomer.name}.`);

        // Reset scanner variables
        setScannedCustomer(null);
        setScanDone(false);
        setAmountBefore('');
        setScanErrorState(null);
        setCardPinVerified(false);
        setVerifiedPinToken(null);
        setPinPurpose('guest');

        if (onNewSale) onNewSale();
        // Back to the scanner card for the next member — a full data reload
        // here would slow the terminal without any UI needing it.
        if (isShopSession) setShopScanStage('scan');

        setTimeout(() => setTxSuccess(''), 5000);
      }
    } catch (err) {
      console.error(err);
      alert('Failed to record transaction in database.');
    } finally {
      setIsSubmittingTx(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50/60 dark:bg-slate-950 py-6 px-4">
      <div className="max-w-6xl mx-auto space-y-6">
        {/* Top nav */}
        <div className="flex items-center justify-between gap-3">
          <a href="/" className="inline-flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 hover:text-emerald-700 dark:hover:text-emerald-300 transition-colors">
            <BrandMonogram brand={cardBrand} className="w-8 h-8 rounded-lg text-xs" />
            <span>Home</span>
          </a>
          <div className="flex items-center gap-2">
            <LiveBadge live={portalLive} compact />
            {!partnersPageVisible && (
              isShopSession ? (
                <a href="/dashboard" className="px-3 sm:px-3.5 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:border-emerald-300 dark:hover:border-emerald-700 text-slate-700 dark:text-slate-200 rounded-xl text-[11px] font-bold uppercase tracking-wider active:scale-95 transition-all">
                  Dashboard
                </a>
              ) : (
                <a href="/login" className="px-3 sm:px-3.5 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:border-emerald-300 dark:hover:border-emerald-700 text-slate-700 dark:text-slate-200 rounded-xl text-[11px] font-bold uppercase tracking-wider active:scale-95 transition-all">
                  Partner Login
                </a>
              )
            )}
            <ThemeToggle />
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 rounded-3xl p-4 sm:p-6 md:p-8 shadow-sm space-y-6 sm:space-y-8" id="home-transaction-portal">
      
      {/* Title Header - hidden once a member is verified (decluttered result view) */}
      {!partnersPageVisible && (
      <div className="flex items-center gap-3 border-b border-slate-100 dark:border-slate-800 pb-5">
        <div className="p-3 rounded-2xl bg-emerald-50 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-400 border border-emerald-100 dark:border-emerald-900 shadow-sm shrink-0">
          <QrCode className="w-6 h-6" />
        </div>
        <div className="min-w-0">
          <h2 className="text-lg sm:text-xl font-bold text-slate-800 dark:text-slate-100 tracking-tight">
            {customization?.scan_title || 'Member Scan & Loyalty Terminal'}
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {customization?.scan_subtitle || 'Scan customer membership cards in real-time to compute discount rates and record transaction logs.'}
          </p>
        </div>
      </div>
      )}

      {/* External card link: the partner page is already on screen while the
          member lookup runs, so the terminal form never flashes first. */}
      {verifyingExternalCard && (
        <div
          id="card-verifying-banner"
          role="status"
          className="flex items-center gap-3.5 rounded-2xl border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/50 p-4"
        >
          <span className="w-10 h-10 rounded-full bg-white dark:bg-slate-900 border border-emerald-200 dark:border-emerald-800 flex items-center justify-center shrink-0">
            <CircularLoader inline size="sm" tone="emerald" />
          </span>
          <div className="min-w-0">
            <p className="text-sm font-black uppercase tracking-wider text-emerald-700 dark:text-emerald-300">
              Checking member card
            </p>
            <p className="text-xs text-slate-600 dark:text-slate-300 mt-0.5">
              Loading your member benefits and partner outlets…
            </p>
          </div>
        </div>
      )}

      {/* Card validation outcome: "Card is valid" / "Renew subscription" */}
      {cardOutcome && (
        <div
          id="card-validation-banner"
          role="status"
          className={`flex items-start gap-3 rounded-2xl border p-4 ${
            cardOutcome.valid
              ? 'bg-emerald-50 dark:bg-emerald-950/50 border-emerald-200 dark:border-emerald-800'
              : 'bg-amber-50 dark:bg-amber-950/50 border-amber-200 dark:border-amber-800'
          }`}
        >
          <span
            className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
              cardOutcome.valid
                ? 'bg-emerald-600 text-white'
                : 'bg-amber-500 text-white'
            }`}
          >
            {cardOutcome.valid ? (
              <CheckCircle2 className="w-5 h-5" />
            ) : (
              <AlertTriangle className="w-5 h-5" />
            )}
          </span>
          <div className="min-w-0">
            <p
              className={`text-sm font-black uppercase tracking-wider ${
                cardOutcome.valid
                  ? 'text-emerald-700 dark:text-emerald-300'
                  : 'text-amber-700 dark:text-amber-300'
              }`}
            >
              {cardOutcome.message}
            </p>
            <p className="text-xs text-slate-600 dark:text-slate-300 mt-0.5">
              {cardOutcome.detail}
            </p>
          </div>
        </div>
      )}

      {/* Scan verdict popup — Card is valid / Card is invalid / Renew subscription */}
      {scanPopup && (
        <div
          className="fixed inset-0 bg-slate-900/70 backdrop-blur-sm flex items-center justify-center p-4 z-50"
          onClick={() => closeScanPopup(false)}
        >
          <div
            className={`rounded-3xl max-w-sm w-full p-6 text-center shadow-2xl border-2 cursor-pointer ${
              scanPopup.kind === 'valid'
                ? 'bg-white dark:bg-slate-900 border-emerald-500'
                : scanPopup.kind === 'renew'
                  ? 'bg-white dark:bg-slate-900 border-amber-400 mi-warn-ring-amber'
                  : 'bg-white dark:bg-slate-900 border-red-500 mi-warn-ring'
            }`}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Animated warning lights for blocked verdicts */}
            {scanPopup.kind !== 'valid' && (
              <div className="flex items-center justify-center gap-3 mb-3">
                <span className={`mi-lamp ${scanPopup.kind === 'renew' ? 'mi-lamp-amber' : 'mi-lamp-red'}`} />
                <span
                  className={`w-2 h-2 rounded-full ${
                    scanPopup.kind === 'renew' ? 'bg-amber-300' : 'bg-red-300'
                  }`}
                />
                <span className={`mi-lamp ${scanPopup.kind === 'renew' ? 'mi-lamp-red' : 'mi-lamp-amber'}`} />
              </div>
            )}
            <span
              className={`w-14 h-14 rounded-2xl mx-auto flex items-center justify-center ${
                scanPopup.kind === 'valid'
                  ? 'bg-emerald-600 text-white'
                  : scanPopup.kind === 'renew'
                    ? 'bg-amber-500 text-white'
                    : 'bg-red-600 text-white'
              }`}
            >
              {scanPopup.kind === 'valid' ? (
                <CheckCircle2 className="w-7 h-7" />
              ) : (
                <AlertTriangle className="w-7 h-7" />
              )}
            </span>
            <p
              className={`mt-3 text-base font-black uppercase tracking-wider ${
                scanPopup.kind === 'valid'
                  ? 'text-emerald-700 dark:text-emerald-300'
                  : scanPopup.kind === 'renew'
                    ? 'text-amber-700 dark:text-amber-300'
                    : 'text-red-700 dark:text-red-300'
              }`}
            >
              {scanPopup.message}
            </p>
            <p className="text-xs text-slate-600 dark:text-slate-300 mt-1 leading-relaxed">
              {scanPopup.detail}
            </p>
            <button
              type="button"
              onClick={() => closeScanPopup(scanPopup.kind === 'valid')}
              className={`mt-4 w-full py-2.5 text-white rounded-xl text-xs font-bold uppercase tracking-wider cursor-pointer transition-all ${
                scanPopup.kind === 'valid'
                  ? 'bg-emerald-600 hover:bg-emerald-700'
                  : scanPopup.kind === 'renew'
                    ? 'bg-amber-600 hover:bg-amber-700'
                    : 'bg-red-600 hover:bg-red-700'
              }`}
            >
              {scanPopup.kind === 'valid'
                ? isShopSession
                  ? 'Open discount form'
                  : 'Continue to partners'
                : 'Scan again'}
            </button>
            <p className="text-[10px] font-semibold text-slate-400 mt-2 uppercase tracking-widest">
              {scanPopup.kind === 'valid'
                ? 'Continuing automatically…'
                : 'This popup closes automatically…'}
            </p>
          </div>
        </div>
      )}

      {partnersPageVisible ? (
          <>
          <div id="member-partners-panel" className="space-y-6 scroll-mt-6">
            {/* Partner directory */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 rounded-2xl p-5 md:p-6">
              <div className="flex items-center gap-3 mb-4">
                <div className="p-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-400 border border-emerald-100 dark:border-emerald-900">
                  <Store className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-slate-800 dark:text-slate-100">Where you get your discount</h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400">Show this card at any partner counter to redeem.</p>
                </div>
              </div>
              {!shopsLoaded ? (
                <div className="py-8">
                  <CircularLoader size="md" label="Loading partner outlets…" />
                </div>
              ) : shops.length === 0 ? (
                <p className="text-xs text-slate-400 py-6 text-center">No partner shops yet — check back soon.</p>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                  {shops.map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => setDetailShop(s)}
                      className="mi-touch-card text-left bg-slate-50 dark:bg-slate-950/40 border border-slate-200 dark:border-slate-800 hover:border-emerald-300 dark:hover:border-emerald-700 rounded-2xl p-4 cursor-pointer group"
                    >
                      <div className="flex items-center gap-3">
                        {s.profile_picture ? (
                          <img src={s.profile_picture} alt={s.shop_name} className="w-11 h-11 rounded-xl object-cover shrink-0" />
                        ) : (
                          <span className="w-11 h-11 rounded-xl bg-emerald-600 text-white flex items-center justify-center font-black shrink-0">
                            {s.shop_name.charAt(0).toUpperCase()}
                          </span>
                        )}
                        <div className="min-w-0">
                          <p className="font-bold text-slate-800 dark:text-slate-100 truncate group-hover:text-emerald-700 dark:group-hover:text-emerald-300">{s.shop_name}</p>
                          <span className="inline-block mt-0.5 bg-emerald-600 text-white text-[10px] font-black px-2 py-0.5 rounded-full">{s.discount_percent}% OFF</span>
                        </div>
                      </div>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-2 line-clamp-2 min-h-[2rem]">
                        {s.description || 'Verified Mi Advantage partner.'}
                      </p>
                      <div className="flex flex-wrap items-center gap-1.5 mt-2">
                        {s.business_type && (
                          <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 px-2 py-0.5 rounded-full">
                            {BUSINESS_TYPE_LABELS[s.business_type] || s.business_type}
                          </span>
                        )}
                        <span className="text-[10px] font-bold uppercase tracking-wider text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-100 dark:border-emerald-900 px-2 py-0.5 rounded-full">
                          {DISCOUNT_SCOPE_LABELS[s.discount_scope || 'all'] || 'All items'}
                        </span>
                        <span className="ml-auto text-[11px] font-bold text-emerald-600 dark:text-emerald-400 group-hover:underline">Details →</span>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Company details modal — tap a partner card to open it */}
          {detailShop && (
            <div
              className="fixed inset-0 bg-slate-900/70 backdrop-blur-sm flex items-center justify-center p-4 z-50"
              onClick={() => setDetailShop(null)}
            >
              <div
                className="bg-white dark:bg-slate-900 rounded-3xl max-w-md w-full shadow-2xl overflow-hidden"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="bg-gradient-to-br from-emerald-700 to-teal-800 p-6 text-white relative">
                  <button
                    onClick={() => setDetailShop(null)}
                    aria-label="Close details"
                    className="absolute top-4 right-4 p-1.5 bg-white/15 hover:bg-white/25 rounded-lg cursor-pointer"
                  >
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
                    <div className="min-w-0">
                      <h3 className="text-lg font-black truncate">{detailShop.shop_name}</h3>
                      <span className="inline-block mt-1 bg-white dark:bg-slate-900 text-emerald-800 dark:text-emerald-200 text-[11px] font-black px-2.5 py-0.5 rounded-full">
                        {detailShop.discount_percent}% MEMBER DISCOUNT
                      </span>
                    </div>
                  </div>
                </div>
                <div className="p-6 space-y-3 text-sm">
                  <div>
                    <p className="text-[10px] font-black uppercase tracking-widest text-slate-400 mb-1">About this partner</p>
                    <p className="text-slate-600 dark:text-slate-300 leading-relaxed">
                      {detailShop.description || 'A verified Mi Advantage partner. Show your member card at the counter to save instantly on every visit.'}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {detailShop.business_type && (
                      <span className="text-[10px] font-bold uppercase tracking-wider bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 px-2.5 py-1 rounded-full border border-slate-200 dark:border-slate-700">
                        {BUSINESS_TYPE_LABELS[detailShop.business_type] || detailShop.business_type}
                      </span>
                    )}
                    <span className="text-[10px] font-bold uppercase tracking-wider bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 px-2.5 py-1 rounded-full border border-emerald-200 dark:border-emerald-800">
                      {DISCOUNT_SCOPE_LABELS[detailShop.discount_scope || 'all'] || 'All items'}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-3 text-xs">
                    <div className="bg-slate-50 dark:bg-slate-950/40 border border-slate-200 dark:border-slate-800 rounded-xl p-3">
                      <p className="text-[10px] font-black uppercase tracking-wider text-slate-400">Contact</p>
                      <p className="font-bold text-slate-700 dark:text-slate-200 break-all">{detailShop.email}</p>
                    </div>
                    <div className="bg-slate-50 dark:bg-slate-950/40 border border-slate-200 dark:border-slate-800 rounded-xl p-3">
                      <p className="text-[10px] font-black uppercase tracking-wider text-slate-400">Partner since</p>
                      <p className="font-bold text-slate-700 dark:text-slate-200">
                        {detailShop.created_at ? new Date(detailShop.created_at).toLocaleDateString() : '—'}
                      </p>
                    </div>
                  </div>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    Show this member card{scannedCustomer ? ` (${scannedCustomer.qr_code})` : ''} at their counter to redeem.
                  </p>
                </div>
              </div>
            </div>
          )}
          </>
        ) : (
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8">

        {/* LEFT COLUMN: CAMERA SCANNER & SIMULATOR ACCORDION */}

        {/* Shop stage 1: the member-QR scanner card is the only panel on the
            page — after the verdict popup it hands over to the form (stage 2). */}
        {isShopSession && shopScanStage === 'form' ? null : (
        <div
          className={
            isShopSession
              ? "lg:col-span-12 mx-auto w-full max-w-xl space-y-6"
              : "lg:col-span-6 space-y-6"
          }
          id="qr-scanner-terminal-box"
        >
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider">Step 1: Scan Member Card</span>
              <button
                onClick={toggleFacingMode}
                className="px-3 py-1.5 bg-slate-50 dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-200 text-[11px] font-semibold rounded-xl flex items-center gap-1.5 transition-all cursor-pointer"
                title="Toggle front/rear camera"
              >
                <RefreshCw className="w-3 h-3" />
                <span>{facingMode === 'user' ? 'Rear Camera' : 'Front Camera'}</span>
              </button>
            </div>

            {/* CYBER WEBCAM SCAN VIEW CONTAINER */}
            <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4 flex flex-col items-center justify-center relative overflow-hidden min-h-[250px]">
              <div className="absolute top-2 left-2 w-6 h-6 border-t-2 border-l-2 border-emerald-500 rounded-tl pointer-events-none" />
              <div className="absolute top-2 right-2 w-6 h-6 border-t-2 border-r-2 border-emerald-500 rounded-tr pointer-events-none" />
              <div className="absolute bottom-2 left-2 w-6 h-6 border-b-2 border-l-2 border-emerald-500 rounded-bl pointer-events-none" />
              <div className="absolute bottom-2 right-2 w-6 h-6 border-b-2 border-r-2 border-emerald-500 rounded-br pointer-events-none" />

              {!isCameraScannerActive ? (
                <div className="py-8 px-4 flex flex-col items-center text-center relative z-10 space-y-4">
                  <div className="w-14 h-14 rounded-full bg-slate-800 border border-slate-700 flex items-center justify-center text-emerald-400">
                    <Camera className="w-6 h-6" />
                  </div>
                  <div>
                    <h4 className="font-bold text-slate-200 text-sm">Interactive Camera Scanner</h4>
                    <p className="text-xs text-slate-400 max-w-xs mt-1">Activate your mobile/webcam to scan customer membership barcodes directly.</p>
                  </div>
                  <button
                    onClick={() => startCameraScanner(facingMode)}
                    className="px-5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold uppercase tracking-wider transition-all cursor-pointer shadow-sm"
                  >
                    Start Camera
                  </button>
                </div>
              ) : (
                <div className="w-full relative z-10">
                  <div id={scannerContainerId} className="w-full overflow-hidden rounded-xl border border-slate-800 bg-black min-h-[240px]" />
                  <div className="absolute left-4 right-4 h-0.5 bg-emerald-400/40 shadow-[0_0_12px_#10b981] top-1/2 pointer-events-none animate-pulse" />
                  <button
                    onClick={stopCameraScanner}
                    className="absolute bottom-3 right-3 px-3 py-1.5 bg-red-600 hover:bg-red-500 text-white rounded-lg text-[10px] font-bold uppercase tracking-wider transition-all z-20 cursor-pointer"
                  >
                    Stop Camera
                  </button>
                </div>
              )}

              {scannerError && (
                <div className="mt-4 mx-2 bg-amber-50 dark:bg-amber-950/50 border border-amber-100 dark:border-amber-900 rounded-xl p-3 flex items-start gap-2 text-left text-xs text-amber-800 dark:text-amber-300 relative z-10">
                  <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
                  <div>
                    <p className="font-bold text-amber-900 dark:text-amber-200 uppercase tracking-wider text-[10px]">Camera Access Warning</p>
                    <p className="mt-0.5 text-amber-700 dark:text-amber-300 leading-relaxed text-[10px]">{scannerError}</p>
                  </div>
                </div>
              )}

              {scanErrorState && (
                <div className="mt-4 mx-2 bg-red-50 dark:bg-red-950/50 border border-red-100 dark:border-red-900 rounded-xl p-3 flex items-start gap-2 text-left text-xs text-red-800 dark:text-red-300 relative z-10 w-full animate-bounce">
                  <AlertTriangle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
                  <div>
                    <p className="font-bold text-red-950 dark:text-red-200 uppercase tracking-wider text-[10px]">Access Denied: Card Blocked</p>
                    <p className="mt-0.5 text-red-700 dark:text-red-300 leading-relaxed text-[11px]">{scanErrorState}</p>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* SIMULATOR QUICK ACTIONS BLOCK */}
          <div className="border-t border-dashed border-slate-100 dark:border-slate-800 pt-5 space-y-3">
            <span className="text-[10px] font-black text-slate-400 uppercase tracking-widest block">
              ⚡ Live Scan Simulator (Sandbox Mode)
            </span>
            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              If camera access is blocked in this sandbox browser preview, simulate a card barcode scan by typing the member card code below (e.g. <span className="font-mono font-bold text-emerald-600 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-950/50 px-1 py-0.5 rounded">CUST-####</span>):
            </p>

            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="text"
                id="simulator-scan-code-input"
                placeholder="Type member token e.g. CUST-####"
                className="flex-1 px-4 py-2.5 bg-slate-50 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-xl text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-emerald-500"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    const val = (e.target as HTMLInputElement).value.trim();
                    if (val) triggerSimulatorScan(val);
                  }
                }}
              />
              <button
                type="button"
                onClick={() => {
                  const input = document.getElementById('simulator-scan-code-input') as HTMLInputElement;
                  if (input && input.value.trim()) {
                    triggerSimulatorScan(input.value.trim());
                  } else {
                    alert('Please type a valid membership code.');
                  }
                }}
                className="px-4 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold uppercase tracking-wider transition-all cursor-pointer whitespace-nowrap"
              >
                Simulate Scan
              </button>
            </div>
          </div>
        </div>
        )}

        {/* RIGHT COLUMN: TRANSACTION FORM & LIVE CALCULATOR */}

        {/* Shop stage 2: only the authenticated discount form is on the page */}
        {isShopSession && shopScanStage === 'scan' ? null : (
        <div
          ref={discountFormRef}
          className={
            isShopSession
              ? "lg:col-span-12 mx-auto w-full max-w-2xl scroll-mt-6"
              : "lg:col-span-6 scroll-mt-6"
          }
          id="qr-transaction-calculator-container"
        >
          <form onSubmit={handleRecordTransaction} className="bg-slate-50 dark:bg-slate-900 border border-slate-200/60 dark:border-slate-800 rounded-2xl p-5 md:p-6 space-y-5 text-slate-800 dark:text-slate-100">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider">Step 2: Process Purchase Record</span>
              {scanDone && (
                <span className="bg-emerald-600 text-white px-2.5 py-1 rounded-full text-[9px] font-black uppercase tracking-wider flex items-center gap-1">
                  <CheckCircle2 className="w-3 h-3" />
                  <span>Card Authenticated</span>
                </span>
              )}
            </div>
            {isShopSession && (
              <button
                type="button"
                onClick={backToScanStage}
                className="text-[11px] font-bold text-emerald-700 dark:text-emerald-300 hover:underline uppercase tracking-wider cursor-pointer flex items-center gap-1.5"
              >
                ← Scan another member card
              </button>
            )}

            {/* Scanned Customer Input (Read-only status) */}
            <div>
              <label className="block text-xs font-bold text-slate-600 dark:text-slate-300 mb-1.5 uppercase tracking-wider">Scanned Advantage Card</label>
              <div className="relative">
                <User className="absolute left-3 top-3 w-4 h-4 text-slate-400" />
                <input
                  type="text"
                  readOnly
                  placeholder="Auto-filled: Scan a Member Card QR"
                  value={scannedCustomer ? `${scannedCustomer.name} (${scannedCustomer.qr_code})` : ''}
                  className="w-full pl-10 pr-4 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-100 placeholder-slate-400 rounded-xl text-sm font-semibold focus:outline-none"
                />
              </div>
              {scannedCustomer && (
                <span className="text-[10px] text-emerald-600 dark:text-emerald-400 font-bold mt-1.5 block">
                  ✓ Active privilege matched for cardholder: {scannedCustomer.name}
                </span>
              )}
            </div>

            {/* Partner shop — autoselected by scanning the shop QR.
                No choosing needed: the scanned shop fills the form. */}
            <div>
              <label className="block text-xs font-bold text-slate-600 dark:text-slate-300 mb-1.5 uppercase tracking-wider">Partner Shop (auto-filled by shop QR)</label>
              {shopAutoSelected && activeShop ? (
                <div className="bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 rounded-xl p-3 flex items-center gap-3">
                  {activeShop.profile_picture ? (
                    <img src={activeShop.profile_picture} alt={activeShop.shop_name} className="w-10 h-10 rounded-xl object-cover" />
                  ) : (
                    <span className="w-10 h-10 rounded-xl bg-emerald-600 text-white flex items-center justify-center font-black">
                      {activeShop.shop_name.charAt(0).toUpperCase()}
                    </span>
                  )}
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-bold text-slate-800 dark:text-slate-100 truncate">{activeShop.shop_name}</p>
                    <p className="text-[11px] font-bold text-emerald-700 dark:text-emerald-300">
                      {activeShop.discount_percent}% discount • {isShopSession ? 'your outlet, auto-filled' : 'QR autoselected'}
                    </p>
                  </div>
                  {!isShopSession && (
                    <button
                      type="button"
                      onClick={() => setShopAutoSelected(false)}
                      className="text-[11px] font-bold text-slate-500 dark:text-slate-400 hover:text-red-600 dark:hover:text-red-400 uppercase tracking-wider cursor-pointer shrink-0"
                    >
                      Change
                    </button>
                  )}
                </div>
              ) : (
                <div className="bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800 rounded-xl p-3 flex items-center gap-3">
                  <span className="w-10 h-10 rounded-xl bg-amber-600 text-white flex items-center justify-center font-black shrink-0">
                    🏪
                  </span>
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-bold text-slate-800 dark:text-slate-100 truncate">No shop selected</p>
                    <p className="text-[11px] font-bold text-amber-700 dark:text-amber-300">
                      {isShopSession
                        ? 'Your outlet fills automatically from your shop account once loaded.'
                        : 'Scan the shop QR above to select this outlet.'}
                    </p>
                  </div>
                </div>
              )}

              {/* Shop QR quick scan — guests only; logged-in shops
                  always record for their own (auto-filled) outlet. */}
              {!isShopSession && (
                <div className="mt-2 bg-slate-900 border border-slate-800 rounded-xl p-3">
                {!isShopCameraActive ? (
                  <button
                    type="button"
                    onClick={() => startShopCamera(facingMode)}
                    className="w-full py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-[11px] font-bold uppercase tracking-wider cursor-pointer flex items-center justify-center gap-2"
                  >
                    <Camera className="w-4 h-4" />
                    <span>Scan Shop QR to fill shop</span>
                  </button>
                ) : (
                  <div className="relative">
                    <div id={shopScannerContainerId} className="w-full overflow-hidden rounded-xl border border-slate-800 bg-black min-h-[180px]" />
                    <button
                      type="button"
                      onClick={stopShopCamera}
                      className="absolute bottom-2 right-2 px-3 py-1.5 bg-red-600 hover:bg-red-500 text-white rounded-lg text-[10px] font-bold uppercase tracking-wider cursor-pointer"
                    >
                      Stop
                    </button>
                  </div>
                )}
                <div className="flex gap-2 mt-2">
                  <input
                    type="text"
                    value={shopScanCode}
                    onChange={(e) => setShopScanCode(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        if (shopScanCode.trim()) handleShopQRScan(shopScanCode);
                      }
                    }}
                    placeholder="or type shop code e.g. SHOP-1234"
                    className="flex-1 min-w-0 px-3 py-2 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-xl text-xs font-semibold font-mono tracking-wider focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                  <button
                    type="button"
                    onClick={() => { if (shopScanCode.trim()) handleShopQRScan(shopScanCode); }}
                    className="shrink-0 px-3 py-2 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 rounded-xl text-[11px] font-bold uppercase tracking-wider cursor-pointer whitespace-nowrap"
                  >
                    Find
                  </button>
                </div>
                {shopScanMsg && (
                  <p className="mt-2 text-[11px] font-semibold text-amber-300">{shopScanMsg}</p>
                )}
                </div>
              )}
            </div>

            {/* Total purchase amount input */}
            <div>
              <label className="block text-xs font-bold text-slate-600 dark:text-slate-300 mb-1.5 uppercase tracking-wider">Gross Purchase Amount (RWF)</label>
              <div className="relative">
                <input
                  type="number"
                  required
                  min="1"
                  placeholder="e.g. 25000"
                  value={amountBefore}
                  onChange={(e) => {
                    const val = e.target.value;
                    setAmountBefore(val === '' ? '' : Number(val));
                  }}
                  className="w-full px-4 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-100 placeholder-slate-400 rounded-xl text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
                <span className="absolute right-4 top-3 text-xs font-bold text-slate-400">RWF</span>
              </div>
            </div>

            {/* Dynamic discount calculations breakdown */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-2 text-xs">
              <div className="flex justify-between items-center text-slate-500 dark:text-slate-400">
                <span>Total Purchase Amount:</span>
                <span className="font-bold text-slate-800 dark:text-slate-100">{rawAmount.toLocaleString()} RWF</span>
              </div>
              <div className="flex justify-between items-center text-emerald-600 dark:text-emerald-400 font-semibold">
                <span>Partner Outlet Discount ({discountPercent}%):</span>
                <span>- {discountVal.toLocaleString()} RWF</span>
              </div>
              <div className="border-t border-slate-100 dark:border-slate-800 pt-2 flex justify-between items-center font-bold text-sm uppercase">
                <span className="text-slate-500 dark:text-slate-400 text-[10px]">Net Payable to Merchant:</span>
                <span className="text-base text-emerald-600 dark:text-emerald-400 font-extrabold">{finalPayable.toLocaleString()} RWF</span>
              </div>
            </div>

            {/* Submit save button */}
            <button
              type="submit"
              disabled={isSubmittingTx || !scannedCustomer || !amountBefore}
              className={`w-full py-3 px-4 rounded-xl font-bold uppercase tracking-wider text-xs transition-all shadow-sm flex items-center justify-center gap-2 cursor-pointer ${
                scannedCustomer && amountBefore
                  ? 'bg-emerald-600 text-white hover:bg-emerald-700'
                  : 'bg-slate-200 dark:bg-slate-700 text-slate-400 border border-slate-200 dark:border-slate-800 cursor-not-allowed'
              }`}
            >
              <ShoppingBag className="w-4 h-4" />
              <span>{isSubmittingTx ? 'Processing transaction...' : 'Apply Discount & Save Record'}</span>
            </button>

            {txSuccess && (
              <div className="bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200 rounded-xl p-3 text-xs text-center font-semibold flex items-center justify-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                <span>{txSuccess}</span>
              </div>
            )}
          </form>
        </div>
        )}

      </div>
        )}

      </div>
      </div>

      {/* Card PIN Prompt modal (system/shop scanner — keeps terminal visible behind dialog) */}
      {showPinPrompt && pendingPinCustomer && (
        <div className="fixed inset-0 bg-slate-900/50 dark:bg-slate-950/75 backdrop-blur-sm flex items-center justify-center p-4 z-[65] mi-fade-in">
          <div className="max-w-sm w-full bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xl p-6 space-y-5 mi-sheet-up">
            <div className="text-center">
              <div className="w-14 h-14 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-400 flex items-center justify-center mx-auto mb-3">
                <svg className="w-7 h-7" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
              </div>
              <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200 dark:border-emerald-800 text-[11px] font-bold text-emerald-700 dark:text-emerald-300 mb-2">
                <span>{pendingPinCustomer.name}</span>
                <span>·</span>
                <span className="font-mono">{pendingPinCustomer.qr_code}</span>
              </div>
              <h2 className="text-base font-bold text-slate-800 dark:text-slate-100">Customer PIN Required</h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 leading-relaxed">
                Ask the customer for the 4-digit PIN of card{' '}
                <span className="font-mono font-bold text-emerald-600 dark:text-emerald-400">{pendingPinCustomer.qr_code}</span>{' '}
                to open the discount form.
              </p>
            </div>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                handlePinVerify();
              }}
              className="space-y-3"
            >
              <input
                type="password"
                inputMode="numeric"
                maxLength={4}
                value={enteredPin}
                onChange={(e) => {
                  setEnteredPin(e.target.value.replace(/\D/g, '').slice(0, 4));
                  setPinError(null);
                }}
                placeholder="••••"
                className="w-full px-4 py-3 bg-slate-50 dark:bg-slate-800/80 text-slate-900 dark:text-white border border-slate-300 dark:border-slate-700 rounded-xl text-center text-2xl tracking-[0.6em] font-black focus:outline-none focus:ring-2 focus:ring-emerald-500"
                autoFocus
              />
              {pinError && (
                <div className="bg-red-50 dark:bg-red-950/50 border border-red-100 dark:border-red-900 text-red-600 dark:text-red-400 p-3 rounded-xl text-xs text-center font-semibold">
                  {pinError}
                </div>
              )}
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={pinVerifying}
                  onClick={handlePinCancel}
                  className="flex-1 py-2.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 rounded-xl text-xs font-bold uppercase tracking-wider transition-all cursor-pointer disabled:opacity-60"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={enteredPin.length !== 4 || pinVerifying}
                  className="flex-1 py-2.5 bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-200 disabled:text-slate-400 dark:disabled:bg-slate-800 dark:disabled:text-slate-500 text-white rounded-xl text-xs font-bold uppercase tracking-wider transition-all cursor-pointer disabled:cursor-not-allowed flex items-center justify-center gap-1.5"
                >
                  {pinVerifying ? (
                    <CircularLoader inline size="xs" tone="white" label="Verifying…" />
                  ) : (
                    'Verify PIN'
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Discount Activation PIN Prompt modal */}
      {showDiscountPinPrompt && scannedCustomer && (
        <div className="fixed inset-0 bg-slate-900/50 dark:bg-slate-950/75 backdrop-blur-sm flex items-center justify-center p-4 z-[65] mi-fade-in">
          <div className="max-w-sm w-full bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xl p-6 space-y-5 mi-sheet-up">
            <div className="text-center">
              <div className="w-14 h-14 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-400 flex items-center justify-center mx-auto mb-3">
                <svg className="w-7 h-7" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
              </div>
              <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200 dark:border-emerald-800 text-[11px] font-bold text-emerald-700 dark:text-emerald-300 mb-2">
                <span>{scannedCustomer.name}</span>
                <span>·</span>
                <span className="font-mono">{scannedCustomer.qr_code}</span>
              </div>
              <h2 className="text-base font-bold text-slate-800 dark:text-slate-100">Enter Card PIN</h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 leading-relaxed">
                Enter the 4-digit PIN for <span className="font-mono font-bold text-emerald-600 dark:text-emerald-400">{scannedCustomer.qr_code}</span> to apply the discount.
              </p>
            </div>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (pinVerifying || discountPin.length !== 4) return;
                setPinVerifying(true);
                try {
                  const res = await db.verifyCardPin(scannedCustomer.qr_code, discountPin.trim());
                  if (res.valid) {
                    setVerifiedPinToken(res.pinToken);
                    setCardPinVerified(true);
                    setShowDiscountPinPrompt(false);
                    setDiscountPin('');
                    setDiscountPinError(null);
                    await executeTransaction(res.pinToken);
                  } else {
                    setDiscountPinError(res.error || 'Incorrect PIN. Please try again.');
                  }
                } finally {
                  setPinVerifying(false);
                }
              }}
              className="space-y-3"
            >
              <input
                type="password"
                inputMode="numeric"
                maxLength={4}
                value={discountPin}
                onChange={(e) => {
                  setDiscountPin(e.target.value.replace(/\D/g, '').slice(0, 4));
                  setDiscountPinError(null);
                }}
                placeholder="••••"
                className="w-full px-4 py-3 bg-slate-50 dark:bg-slate-800/80 text-slate-900 dark:text-white border border-slate-300 dark:border-slate-700 rounded-xl text-center text-2xl tracking-[0.6em] font-black focus:outline-none focus:ring-2 focus:ring-emerald-500"
                autoFocus
              />
              {discountPinError && (
                <div className="bg-red-50 dark:bg-red-950/50 border border-red-100 dark:border-red-900 text-red-600 dark:text-red-400 p-3 rounded-xl text-xs text-center font-semibold">
                  {discountPinError}
                </div>
              )}
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={pinVerifying}
                  onClick={() => { setShowDiscountPinPrompt(false); setDiscountPin(''); setDiscountPinError(null); }}
                  className="flex-1 py-2.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 rounded-xl text-xs font-bold uppercase tracking-wider transition-all cursor-pointer disabled:opacity-60"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={discountPin.length !== 4 || pinVerifying}
                  className="flex-1 py-2.5 bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-200 disabled:text-slate-400 dark:disabled:bg-slate-800 dark:disabled:text-slate-500 text-white rounded-xl text-xs font-bold uppercase tracking-wider transition-all cursor-pointer disabled:cursor-not-allowed flex items-center justify-center gap-1.5"
                >
                  {pinVerifying ? (
                    <CircularLoader inline size="xs" tone="white" label="Verifying…" />
                  ) : (
                    'Apply'
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
