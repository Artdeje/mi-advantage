import React, { useState, useEffect, useRef } from 'react';
import { db, getCustomerCardBlockReason, getCardScanOutcome, buildShopUrl } from '../lib/supabase';
import { escapeHtml } from '../lib/escapeHtml';
import { getSupabase } from '../lib/supabaseClient';
import { readImageAsDataUrl } from '../lib/imageUtil';
import { Shop, Sale, Customer, Product, Customization, LocationItem } from '../types';
import { motion, AnimatePresence } from 'motion/react';
import type { Html5Qrcode } from 'html5-qrcode';
import ShopCounterQr, { downloadShopQrSvg, printShopQrSvg } from './ShopCounterQr';
import {
  Store, Camera, RefreshCw, ShoppingBag, CheckCircle2, AlertTriangle,
  User, Users, DollarSign, Tag, TrendingUp, History, Upload, UserCheck,
  Search, Filter, ArrowUpDown, FileText, Printer, LayoutDashboard, Settings, BarChart3,
  Mail, Lock, Eye, EyeOff, ImageIcon, XCircle, Menu, QrCode,
  Edit, LogOut, X, ChevronRight, Plus, Download, MapPin,
} from './AdminIcons';
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, PieChart, Pie, Cell, Legend } from 'recharts';
import ThemeToggle from './ThemeToggle';
import LiveBadge from './LiveBadge';
import CircularLoader from './CircularLoader';
import { useLiveRefresh } from '../lib/useLiveRefresh';

export default function ShopDashboard({
  shopUser,
  onLogout,
  onReady,
}: {
  shopUser: { id: string; email: string };
  onLogout?: () => void;
  onReady?: () => void;
}) {
  const [shopDetails, setShopDetails] = useState<Shop | null>(null);
  const [customization, setCustomization] = useState<Customization | null>(null);
  const [sales, setSales] = useState<Sale[]>([]);
  const [loading, setLoading] = useState(true);

  const [activeTab, setActiveTab] = useState<'dashboard' | 'sales' | 'products' | 'account'>('dashboard');
  // Interactive bottom-navbar "More" pop-up on mobile (Settings + Logout)
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);

  // Scan verdict popup — blocked verdicts carry animated warning lights and
  // never navigate; a valid scan fills the dashboard form in place.
  const [scanVerdict, setScanVerdict] = useState<null | { kind: 'valid' | 'invalid' | 'renew'; message: string; detail: string }>(null);
  const scanVerdictTimer = useRef<number | null>(null);
  const showScanVerdict = (kind: 'valid' | 'invalid' | 'renew', message: string, detail: string) => {
    if (scanVerdictTimer.current) window.clearTimeout(scanVerdictTimer.current);
    setScanVerdict({ kind, message, detail });
    scanVerdictTimer.current = window.setTimeout(() => {
      setScanVerdict(null);
      scanVerdictTimer.current = null;
    }, kind === 'valid' ? 1200 : 3600);
  };

  // Scan panel visibility — the scanner lives behind the "Scan Card" button,
  // keeping the dashboard welcome view clean (stats + charts).
  const [scanOpen, setScanOpen] = useState(false);
  const [scanModalOpen, setScanModalOpen] = useState(false);
  // Sales trend range for the dashboard line chart.
  const [trendRange, setTrendRange] = useState<'daily' | 'weekly' | 'monthly' | 'annual'>('daily');

  // Profile management state
  const [profilePic, setProfilePic] = useState<string>('');
  const [dragActive, setDragActive] = useState(false);

  // Account / Settings management state (forms start collapsed behind edit icons)
  const [editingShopDetails, setEditingShopDetails] = useState(false);
  const [editingPassword, setEditingPassword] = useState(false);
  const [savingAccount, setSavingAccount] = useState(false);
  const [savingPassword, setSavingPassword] = useState(false);
  const [locations, setLocations] = useState<LocationItem[]>([]);
  const [accountShopName, setAccountShopName] = useState('');
  const [accountDiscount, setAccountDiscount] = useState<number | ''>('');
  const [accountEmail, setAccountEmail] = useState('');
  const [accountLocation, setAccountLocation] = useState('');
  const [accountDescription, setAccountDescription] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showCurrentPass, setShowCurrentPass] = useState(false);
  const [showNewPass, setShowNewPass] = useState(false);
  const [accountMsg, setAccountMsg] = useState('');
  const [accountMsgType, setAccountMsgType] = useState<'success' | 'error'>('success');

  // Scanner state
  const [scannedCustomer, setScannedCustomer] = useState<Customer | null>(null);
  const [scanDone, setScanDone] = useState(false);
  const [amountBefore, setAmountBefore] = useState<number | ''>('');
  const [isCameraActive, setIsCameraActive] = useState(false);
  const [facingMode, setFacingMode] = useState<'user' | 'environment'>('environment');
  const [scannerError, setScannerError] = useState<string | null>(null);
  // Customer PIN gate for the INTERNAL scanner: a card that carries an
  // activation PIN must be confirmed before its details are allowed to fill
  // the transaction form. External camera scans never reach this state.
  const [pendingPinCustomer, setPendingPinCustomer] = useState<Customer | null>(null);
  const [pinInput, setPinInput] = useState('');
  const [pinError, setPinError] = useState<string | null>(null);
  const [pinVerifying, setPinVerifying] = useState(false);

  // Ref for scanner
  const qrCodeInstanceRef = useRef<Html5Qrcode | null>(null);
  const containerId = 'shop-portal-scanner';
  const cameraStartTimerRef = useRef<number | null>(null);
  const scanSessionIdRef = useRef(0);
  // Guards against the camera firing multiple decodes for the same card
  // while a lookup is already in flight (caused repeat alerts / UI thrash
  // that looked like the page navigating away).
  const scanLockRef = useRef(false);
  // Anchor for the discount-applying form — we scroll to it after a scan.
  const discountFormRef = useRef<HTMLDivElement | null>(null);
  const amountInputRef = useRef<HTMLInputElement | null>(null);

  const scrollToDiscountForm = () => {
    // Let React render the filled form first, then bring it into view.
    setTimeout(() => {
      discountFormRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      amountInputRef.current?.focus({ preventScroll: true });
    }, 120);
  };

  // State messages
  const [txSuccess, setTxSuccess] = useState('');
  const [isSubmittingTx, setIsSubmittingTx] = useState(false);
  const [scanErrorState, setScanErrorState] = useState<string | null>(null);

  // Products / menu catalog state (full CRUD for this shop only)
  const [products, setProducts] = useState<Product[]>([]);
  const [productSearch, setProductSearch] = useState('');
  const [productModalOpen, setProductModalOpen] = useState(false);
  const [editingProductId, setEditingProductId] = useState<string | null>(null);
  const [productName, setProductName] = useState('');
  const [productPrice, setProductPrice] = useState<number | ''>('');
  const [productStock, setProductStock] = useState<number | ''>('');
  const [productDescription, setProductDescription] = useState('');
  const [productStatus, setProductStatus] = useState<'active' | 'hidden'>('active');
  const [productMsg, setProductMsg] = useState('');
  const [productMsgType, setProductMsgType] = useState<'success' | 'error'>('success');
  const [savingProduct, setSavingProduct] = useState(false);

  // Reports, filters and sorting
  const [searchTerm, setSearchTerm] = useState('');
  const [dateFilter, setDateFilter] = useState('all'); // 'all', 'today', '7days', '30days'
  const [sortBy, setSortBy] = useState('newest'); // 'newest', 'oldest', 'gross_desc', 'discount_desc'

  const getFilteredAndSortedSales = () => {
    let result = [...sales];

    // 1. Filter by search term
    if (searchTerm.trim() !== '') {
      const term = searchTerm.toLowerCase();
      result = result.filter(sale => 
        sale.customer_name.toLowerCase().includes(term)
      );
    }

    // 2. Filter by date range
    const now = new Date();
    const todayStr = now.toISOString().split('T')[0];
    
    if (dateFilter === 'today') {
      result = result.filter(sale => {
        const saleDate = new Date(sale.created_at).toISOString().split('T')[0];
        return saleDate === todayStr;
      });
    } else if (dateFilter === '7days') {
      const sevenDaysAgo = new Date();
      sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
      result = result.filter(sale => new Date(sale.created_at) >= sevenDaysAgo);
    } else if (dateFilter === '30days') {
      const thirtyDaysAgo = new Date();
      thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
      result = result.filter(sale => new Date(sale.created_at) >= thirtyDaysAgo);
    }

    // 3. Sort by
    if (sortBy === 'newest') {
      result.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
    } else if (sortBy === 'oldest') {
      result.sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
    } else if (sortBy === 'gross_desc') {
      result.sort((a, b) => b.amount_before_discount - a.amount_before_discount);
    } else if (sortBy === 'discount_desc') {
      result.sort((a, b) => b.discount_applied - a.discount_applied);
    }

    return result;
  };

  const handlePrintReport = () => {
    const reportWindow = window.open('', '_blank');
    if (!reportWindow) {
      alert('Pop-up blocked. Please allow pop-ups for this app to view the report.');
      return;
    }
    reportWindow.opener = null;

    const reportSales = getFilteredAndSortedSales();
    const repGross = reportSales.reduce((acc, curr) => acc + curr.amount_before_discount, 0);
    const repDiscount = reportSales.reduce((acc, curr) => acc + curr.discount_applied, 0);
    const repNet = reportSales.reduce((acc, curr) => acc + curr.final_amount, 0);

    const rowsHTML = reportSales.map((sale, index) => `
      <tr style="border-bottom: 1px solid #e2e8f0;">
        <td style="padding: 10px; font-size: 11px;">${index + 1}</td>
        <td style="padding: 10px; font-size: 11px; font-weight: bold;">${escapeHtml(sale.customer_name.toUpperCase())}</td>
        <td style="padding: 10px; font-size: 11px;">${escapeHtml(new Date(sale.created_at).toLocaleDateString())} at ${escapeHtml(new Date(sale.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))}</td>
        <td style="padding: 10px; font-size: 11px; text-align: right;">${sale.amount_before_discount.toLocaleString()} RWF</td>
        <td style="padding: 10px; font-size: 11px; text-align: right; color: #059669; font-weight: bold;">-${sale.discount_applied.toLocaleString()} RWF</td>
        <td style="padding: 10px; font-size: 11px; text-align: right; font-weight: bold;">${sale.final_amount.toLocaleString()} RWF</td>
      </tr>
    `).join('');

    reportWindow.document.write(`
      <html>
        <head>
          <title>${escapeHtml(shopDetails?.shop_name || 'Shop')} - Sales Report</title>
          <style>
            body { font-family: 'Inter', sans-serif; color: #1e293b; padding: 40px; margin: 0; background-color: #fff; }
            .header-container { display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid #059669; padding-bottom: 20px; margin-bottom: 30px; }
            .store-name { font-size: 22px; font-weight: 800; color: #064e3b; margin: 0 0 5px 0; text-transform: uppercase; }
            .meta-text { font-size: 11px; color: #64748b; margin: 2px 0; }
            .report-title { font-size: 16px; font-weight: 900; color: #0f172a; text-transform: uppercase; letter-spacing: 1px; margin: 0; }
            .stats-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 15px; margin-bottom: 30px; }
            .stat-card { background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 15px; text-align: left; }
            .stat-label { font-size: 9px; text-transform: uppercase; color: #64748b; font-weight: bold; margin-bottom: 5px; }
            .stat-val { font-size: 15px; font-weight: 800; color: #0f172a; }
            table { width: 100%; border-collapse: collapse; margin-top: 20px; }
            th { background-color: #f1f5f9; padding: 12px 10px; font-size: 9px; text-transform: uppercase; color: #475569; text-align: left; font-weight: bold; border-bottom: 2px solid #cbd5e1; }
            td { color: #334155; border-bottom: 1px solid #f1f5f9; }
            .footer-notes { margin-top: 50px; border-top: 1px dashed #cbd5e1; padding-top: 20px; display: flex; justify-content: space-between; font-size: 10px; color: #64748b; }
            @media print {
              body { padding: 20px; }
              button { display: none; }
            }
          </style>
        </head>
        <body>
          <div class="header-container">
            <div>
              <h1 class="store-name">${escapeHtml(shopDetails?.shop_name || 'Verified Partner Shop')}</h1>
              <p class="meta-text">Email ID: ${escapeHtml(shopUser.email)}</p>
              <p class="meta-text">Verified Partner Code: ${escapeHtml(shopUser.id.slice(0, 8).toUpperCase())}</p>
            </div>
            <div style="text-align: right;">
              <h2 class="report-title">Sales Audit Report</h2>
              <p class="meta-text">Generated on: ${escapeHtml(new Date().toLocaleDateString())} ${escapeHtml(new Date().toLocaleTimeString())}</p>
              <p class="meta-text">Active Filter: Date: ${escapeHtml(dateFilter.toUpperCase())} | Sort: ${escapeHtml(sortBy.toUpperCase())}</p>
            </div>
          </div>

          <div class="stats-grid">
            <div class="stat-card">
              <div class="stat-label">Total Transactions</div>
              <div class="stat-val">${reportSales.length} Scans</div>
            </div>
            <div class="stat-card">
              <div class="stat-label">Gross Value</div>
              <div class="stat-val">${repGross.toLocaleString()} RWF</div>
            </div>
            <div class="stat-card">
              <div class="stat-label">Discounts Saved</div>
              <div class="stat-val" style="color: #059669;">${repDiscount.toLocaleString()} RWF</div>
            </div>
            <div class="stat-card">
              <div class="stat-label">Net Store Earnings</div>
              <div class="stat-val">${repNet.toLocaleString()} RWF</div>
            </div>
          </div>

          <h3 style="font-size: 14px; text-transform: uppercase; margin-bottom: 10px; color: #1e293b;">Transaction Details Table</h3>
          <table>
            <thead>
              <tr>
                <th style="width: 40px;">#</th>
                <th>Cardholder Customer</th>
                <th>Scan Timestamp</th>
                <th style="text-align: right;">Gross Price</th>
                <th style="text-align: right;">Discount Rate</th>
                <th style="text-align: right;">Final Paid</th>
              </tr>
            </thead>
            <tbody>
              ${rowsHTML || '<tr><td colspan="6" style="padding: 30px; text-align: center; color: #94a3b8; font-weight: bold;">No transactions match the selected filters.</td></tr>'}
            </tbody>
          </table>

          <div class="footer-notes">
            <div>
              <p style="margin: 0; font-weight: bold;">Certified ${escapeHtml((customization?.card_wordmark || customization?.title || 'Loyalty Network').trim())} Loyalty Network</p>
              <p style="margin: 5px 0 0 0;">Compute rate: ${shopDetails?.discount_percent || 0}% Authorized Member Discount</p>
            </div>
            <div style="text-align: right;">
              <div style="width: 150px; border-bottom: 1px solid #cbd5e1; margin-bottom: 5px; display: inline-block;"></div>
              <p style="margin: 0; font-weight: bold;">Store Manager Signature / Seal</p>
            </div>
          </div>

          <script>
            window.onload = function() {
              setTimeout(function() {
                window.print();
              }, 500);
            };
          </script>
        </body>
      </html>
    `);
    reportWindow.document.close();
  };

  // Load shop data — one parallel round-trip instead of three sequential ones.
  // Datasets load INDEPENDENTLY (like the public partners list): a failed /
  // unauthorized call can no longer blank the whole dashboard.
  const loadData = async () => {
    setLoading(true);
    const [reports, stillValid] = await Promise.all([
      Promise.allSettled([
        db.getShops(),
        db.getSales(),
        db.getProducts(shopUser.id),
        db.getCustomization(),
        db.getLocations(false),
      ]),
      getSupabase().validateSession(),
    ]);
    const [shopsR, salesR, productsR, custR, locR] = reports;
    if (custR.status === 'fulfilled') setCustomization(custR.value); else setCustomization(null);
    if (locR.status === 'fulfilled') setLocations(locR.value);

    if (shopsR.status === 'fulfilled') {
      const currentShop = shopsR.value.find(s => s.id === shopUser.id);
      if (currentShop) {
        setShopDetails(currentShop);
        if (currentShop.profile_picture) {
          setProfilePic(currentShop.profile_picture);
        }
        setAccountShopName(currentShop.shop_name);
        setAccountDiscount(currentShop.discount_percent);
        setAccountEmail(currentShop.email);
        setAccountLocation(currentShop.location || '');
        setAccountDescription(currentShop.description || '');
      }
    }

    if (salesR.status === 'fulfilled') {
      const shopSales = salesR.value.filter(sale => sale.shop_id === shopUser.id);
      shopSales.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
      setSales(shopSales);
    }

    if (productsR.status === 'fulfilled') {
      setProducts(productsR.value);
    }

    // If the server session died (expiry / restart), the authenticated
    // panels would stay silently empty — recover by returning to login.
    if (!stillValid) {
      db.currentUser = null;
      onLogout?.();
      return;
    }
    setLoading(false);
  };

  useEffect(() => {
    loadData();
  }, [shopUser]);

  useEffect(() => {
    if (!loading || shopDetails) onReady?.();
  }, [loading, shopDetails, onReady]);

  // --- Live polling (2s) -------------------------------------------------
  // Updates data arrays only: account fields, the profile picture, the scanned
  // customer, and the transaction form are never touched by a poll.
  const refreshLive = async () => {
    const syncShopMeta = async () => {
      const lite = await db.getShopsLite();
      const current = lite.find((s) => s.id === shopUser.id);
      if (current) {
        setShopDetails((prev) => {
          if (
            prev &&
            prev.shop_name === current.shop_name &&
            prev.discount_percent === current.discount_percent &&
            prev.status === current.status &&
            prev.business_type === current.business_type &&
            prev.discount_scope === current.discount_scope &&
            prev.location === current.location &&
            prev.description === current.description
          ) {
            return prev;
          }
          return prev ? { ...prev, ...current } : current;
        });
      }
    };

    const mergeSales = (allSales: Sale[]) => {
      const sorted = allSales
        .filter((s) => s.shop_id === shopUser.id)
        .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
      setSales((prev) => {
        const key = (rows: Sale[]) =>
          rows.map((r) => `${r.id}:${r.final_amount}:${r.amount_before_discount}:${r.customer_name}`).join('|');
        return key(prev) === key(sorted) ? prev : sorted;
      });
    };

    const mergeProducts = (incoming: Product[]) => {
      setProducts((prev) => {
        const key = (rows: Product[]) =>
          rows.map((r) => `${r.id}:${r.name}:${r.price}:${r.stock}:${r.status}`).join('|');
        return key(prev) === key(incoming) ? prev : incoming;
      });
    };

    if (activeTab === 'account') {
      await syncShopMeta();
      return;
    }

    if (activeTab === 'dashboard') {
      const [salesR, productsR] = await Promise.allSettled([
        db.getSales(),
        db.getProducts(shopUser.id),
        syncShopMeta(),
      ]);
      if (salesR.status === 'fulfilled') mergeSales(salesR.value);
      if (productsR.status === 'fulfilled') mergeProducts(productsR.value);
      return;
    }

    if (activeTab === 'sales') {
      const [salesR] = await Promise.allSettled([db.getSales(), syncShopMeta()]);
      if (salesR.status === 'fulfilled') mergeSales(salesR.value);
      return;
    }

    if (activeTab === 'products') {
      const [productsR] = await Promise.allSettled([db.getProducts(shopUser.id), syncShopMeta()]);
      if (productsR.status === 'fulfilled') mergeProducts(productsR.value);
    }
  };

  // 2-second live refresh across all tabs. Paused while the scanner,
  // camera, or PIN prompt is open so an in-progress scan is never disturbed.
  const shopLive = useLiveRefresh(refreshLive, {
    intervalMs: 2000,
    enabled: true,
    pause: scanModalOpen || isCameraActive || !!pendingPinCustomer,
  });

  // Clean up scanner on unmount
  useEffect(() => {
    return () => {
      if (cameraStartTimerRef.current !== null) {
        window.clearTimeout(cameraStartTimerRef.current);
      }
      scanSessionIdRef.current += 1;
      if (qrCodeInstanceRef.current && qrCodeInstanceRef.current.isScanning) {
        qrCodeInstanceRef.current.stop().catch(console.error);
      }
    };
  }, []);

  // Close mobile "More" pop-up on Escape
  useEffect(() => {
    if (!moreMenuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMoreMenuOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [moreMenuOpen]);

  const switchShopTab = (tab: 'dashboard' | 'sales' | 'products' | 'account') => {
    setActiveTab(tab);
    setMoreMenuOpen(false);
    if (tab === 'account') {
      setEditingShopDetails(false);
      setEditingPassword(false);
    }
  };

  const toggleShopDetailsEdit = () => {
    setAccountMsg('');
    if (!editingShopDetails && shopDetails) {
      setAccountShopName(shopDetails.shop_name);
      setAccountDiscount(shopDetails.discount_percent);
      setAccountEmail(shopDetails.email);
      setAccountLocation(shopDetails.location || '');
      setAccountDescription(shopDetails.description || '');
    }
    setEditingShopDetails((v) => !v);
  };

  const togglePasswordEdit = () => {
    setAccountMsg('');
    if (editingPassword) {
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
    }
    setEditingPassword((v) => !v);
  };

  // Handle Drag & Drop for Profile Image Upload
  const handleDrag = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.type === "dragenter" || e.type === "dragover") {
      setDragActive(true);
    } else if (e.type === "dragleave") {
      setDragActive(false);
    }
  };

  const processFile = async (file: File) => {
    if (!file.type.startsWith('image/')) {
      alert('Please upload an image file (png, jpeg, webp).');
      return;
    }
    // Downscale through a canvas so the stored base64 stays small — the
    // picture rides inside the partners-panel list response.
    const base64 = await readImageAsDataUrl(file, 256, 0.72);
    setProfilePic(base64);
    // Save directly to the database
    const res = await db.updateShop(shopUser.id, { profile_picture: base64 });
    alert(res.error ? 'Could not update profile picture: ' + res.error : 'Shop profile picture updated successfully!');
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      processFile(e.dataTransfer.files[0]);
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files[0]) {
      processFile(e.target.files[0]);
    }
  };

  // QR Camera Controls
  const toggleFacingMode = async () => {
    const nextMode = facingMode === 'user' ? 'environment' : 'user';
    setFacingMode(nextMode);
    if (isCameraActive) {
      await stopCamera();
      await startCamera(nextMode);
    }
  };

  // Reset the scanner container so a new Html5Qrcode instance starts clean
  // (html5-qrcode injects its video/scan UI inside this div).
  const clearScannerContainer = () => {
    const el = document.getElementById(containerId);
    if (el) {
      el.innerHTML = '';
    }
  };

  const stopCamera = async () => {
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
      } catch (e) {
        console.error('Stop scanner error:', e);
      }
      try {
        active.clear();
      } catch { /* ignore */ }
    }
    setIsCameraActive(false);
  };

  const startCamera = async (mode: 'user' | 'environment') => {
    await stopCamera();
    const mySessionId = scanSessionIdRef.current;
    scanLockRef.current = false;
    setScannerError(null);
    setScanDone(false);
    setIsCameraActive(true);

    cameraStartTimerRef.current = window.setTimeout(async () => {
      cameraStartTimerRef.current = null;
      if (scanSessionIdRef.current !== mySessionId) return;
      // Loaded on demand so the dashboard shell stays light.
      const { Html5Qrcode } = await import('html5-qrcode');
      if (scanSessionIdRef.current !== mySessionId) return;
      const opposite = mode === 'user' ? 'environment' : 'user';

      // Enumerate real cameras; some devices (e.g. tablets) have no front camera.
      let cameras: Array<{ id: string; label: string }> = [];
      let chosenId: string | null = null;
      let chosenIsFront = false;
      try {
        cameras = await Html5Qrcode.getCameras();
        const front = cameras.find((c) =>
          /front|user/i.test(c.label || ''),
        );
        const back = cameras.find((c) =>
          /back|rear|environment/i.test(c.label || ''),
        );
        if (mode === 'user') {
          if (front) { chosenId = front.id; chosenIsFront = true; }
          else if (back) { chosenId = back.id; }
          else if (cameras.length) { chosenId = cameras[0].id; }
        } else {
          if (back) { chosenId = back.id; }
          else if (front) { chosenId = front.id; chosenIsFront = true; }
          else if (cameras.length) { chosenId = cameras[0].id; }
        }
      } catch {
        cameras = [];
      }
      if (scanSessionIdRef.current !== mySessionId) return;

      // Ordered attempts: exact device → requested facing → opposite facing → any camera.
      const attempts: Array<Record<string, unknown>> = [];
      if (chosenId) attempts.push({ deviceId: chosenId });
      attempts.push({ facingMode: mode });
      attempts.push({ facingMode: opposite });
      attempts.push({});

      let startedWith: 'user' | 'environment' | null = null;
      for (const constraints of attempts) {
        if (scanSessionIdRef.current !== mySessionId) break;
        try {
          clearScannerContainer();
          const scanner = new Html5Qrcode(containerId);
          qrCodeInstanceRef.current = scanner;
          await scanner.start(
            constraints,
            {
              fps: 10,
              qrbox: (w, h) => {
                const size = Math.min(w, h) * 0.7;
                return { width: size, height: size };
              },
            },
            (text) => {
              if (scanSessionIdRef.current !== mySessionId) return;
              handleDecodedQR(text);
            },
            () => {},
          );
          if (scanSessionIdRef.current !== mySessionId) {
            try {
              if (scanner.isScanning) await scanner.stop();
            } catch { /* ignore */ }
            return;
          }
          startedWith =
            constraints.deviceId
              ? (chosenIsFront ? 'user' : 'environment')
              : (constraints.facingMode === 'user' ? 'user' : 'environment');
          break;
        } catch (err) {
          console.warn('Camera attempt failed:', constraints, err);
          qrCodeInstanceRef.current = null;
        }
      }

      if (scanSessionIdRef.current !== mySessionId) return;
      if (!startedWith) {
        console.error('Shop scanner error: no camera feed available');
        setScannerError('No camera feed available on this device. Enter the member card code below.');
        setIsCameraActive(false);
        return;
      }
      setFacingMode(startedWith);
    }, 150);
  };

  // Close the scanner popup and release the camera.
  const closeScanModal = async () => {
    await stopCamera();
    setScanModalOpen(false);
  };

  // Internal scanner success: keep the operator on the dashboard and fill the
  // transaction form in place (no page jump, no second lookup on another page).
  const finishShopScan = async (
    customer: Customer,
    outcome: { message: string; detail: string },
  ) => {
    setScannedCustomer(customer);
    setScanDone(true);
    setScanErrorState(null);
    setPendingPinCustomer(null);
    setPinInput('');
    setPinError(null);
    const simInput = document.getElementById('shop-simulator-scan-input') as HTMLInputElement | null;
    if (simInput) simInput.value = '';
    await closeScanModal();
    setActiveTab('dashboard');
    setScanOpen(true);
    showScanVerdict('valid', outcome.message, outcome.detail);
    scrollToDiscountForm();
  };

  const handleShopPinVerify = async () => {
    if (!pendingPinCustomer || pinVerifying) return;
    setPinVerifying(true);
    try {
      const res = await db.verifyCardPin(pendingPinCustomer.qr_code, pinInput.trim());
      if (!res.valid) {
        setPinError(res.error || 'Incorrect PIN. Please try again.');
        return;
      }
      await finishShopScan(pendingPinCustomer, getCardScanOutcome(pendingPinCustomer));
    } finally {
      setPinVerifying(false);
    }
  };

  const cancelShopPin = () => {
    setPendingPinCustomer(null);
    setPinInput('');
    setPinError(null);
    setPinVerifying(false);
    const simInput = document.getElementById('shop-simulator-scan-input') as HTMLInputElement | null;
    if (simInput) simInput.value = '';
  };

  const handleDecodedQR = async (code: string) => {
    // Ignore repeat frames for a card we are already resolving.
    if (scanLockRef.current) return;
    scanLockRef.current = true;
    let keepLocked = false;
    try {
      const customer = await db.getCustomerByQRCode(code.trim());
      if (customer) {
        const outcome = getCardScanOutcome(customer);
        if (!outcome.valid) {
          // Verdict popup only — no navigation, no browser alert. The red
          // strip in the scanner card keeps the detailed block reason.
          setScanErrorState(outcome.detail);
          setScannedCustomer(null);
          setScanDone(false);
          const renew = outcome.message.toLowerCase().includes('renew');
          showScanVerdict(renew ? 'renew' : 'invalid', outcome.message, outcome.detail);
          return;
        }
        setScanErrorState(null);
        // PIN-protected card: close the scanner dialog cleanly (stopping camera so
        // it cannot re-fire or leave a double dark backdrop) before asking PIN.
        if (customer.has_pin || customer.activation_pin) {
          keepLocked = true;
          await closeScanModal();
          setScannedCustomer(null);
          setScanDone(false);
          setPendingPinCustomer(customer);
          setPinInput('');
          setPinError(null);
          return;
        }
        // Legacy cards without a PIN fill the form immediately.
        keepLocked = true;
        await finishShopScan(customer, outcome);
      } else {
        setScanErrorState(null);
        // Unknown card: verdict popup ONLY — never navigates anywhere.
        showScanVerdict(
          'invalid',
          'Card is invalid',
          `No member card matches "${code.trim()}". Scan or type a registered member card and try again.`,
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

  const handleSaveTransaction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!scannedCustomer || !shopDetails) return;

    // Double-check if the card is blocked to absolute block it
    const blockReason = getCustomerCardBlockReason(scannedCustomer);
    if (blockReason) {
      setScanErrorState(blockReason);
      setScannedCustomer(null);
      setScanDone(false);
      alert(blockReason);
      return;
    }

    if (!amountBefore || amountBefore <= 0) {
      alert('Please enter a valid purchase amount before discount.');
      return;
    }

    setIsSubmittingTx(true);
    try {
      const { sale, error } = await db.createSale(shopDetails.id, scannedCustomer.name, amountBefore, scannedCustomer.id);
      if (error) {
        alert(error);
      } else if (sale) {
        setTxSuccess(`Transaction created successfully! Scanned ${scannedCustomer.name} and saved ${sale.discount_applied.toLocaleString()} RWF.`);
        setScannedCustomer(null);
        setScanDone(false);
        setAmountBefore('');
        setScanErrorState(null);

        // Local refresh only — a full data reload here costs seconds and the
        // report list just needs the new record on top.
        setSales((prev) => [sale, ...prev.filter((s) => s.id !== sale.id)]);

        setTimeout(() => setTxSuccess(''), 5000);
      }
    } catch {
      alert('Failed to save transaction.');
    } finally {
      setIsSubmittingTx(false);
    }
  };

  // ---- Products / menu CRUD (scoped to this shop by server + client) ----
  const resetProductForm = () => {
    setProductModalOpen(false);
    setEditingProductId(null);
    setProductName('');
    setProductPrice('');
    setProductStock('');
    setProductDescription('');
    setProductStatus('active');
    setProductMsg('');
  };

  const openAddProductModal = () => {
    resetProductForm();
    setProductModalOpen(true);
  };

  const handleSaveProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    setProductMsg('');
    setSavingProduct(true);
    try {
      if (editingProductId) {
        const { error } = await db.updateProduct(editingProductId, {
          name: productName,
          price: productPrice === '' ? undefined : Number(productPrice),
          stock: productStock === '' ? undefined : Number(productStock),
          description: productDescription,
          status: productStatus,
        });
        if (error) {
          setProductMsg(error);
          setProductMsgType('error');
        } else {
          resetProductForm();
          setProductMsg('Product updated successfully.');
          setProductMsgType('success');
          setProducts(await db.getProducts(shopUser.id));
        }
      } else {
        const savedName = productName.trim();
        const { error } = await db.createProduct(shopUser.id, {
          name: productName,
          price: productPrice,
          stock: productStock,
          description: productDescription,
          status: productStatus,
        });
        if (error) {
          setProductMsg(error);
          setProductMsgType('error');
        } else {
          resetProductForm();
          setProductMsg(`Product "${savedName}" added to your menu.`);
          setProductMsgType('success');
          setProducts(await db.getProducts(shopUser.id));
        }
      }
    } catch {
      setProductMsg('Failed to save product. Check your connection.');
      setProductMsgType('error');
    } finally {
      setSavingProduct(false);
    }
    setTimeout(() => setProductMsg(''), 5000);
  };

  const handleEditProductClick = (p: Product) => {
    setEditingProductId(p.id);
    setProductName(p.name);
    setProductPrice(Number(p.price));
    setProductStock(Number(p.stock));
    setProductDescription(p.description || '');
    setProductStatus(p.status === 'hidden' ? 'hidden' : 'active');
    setProductMsg('');
    setProductModalOpen(true);
  };

  const handleDeleteProductClick = async (p: Product) => {
    if (!confirm(`Delete "${p.name}" from your menu? This cannot be undone.`)) return;
    const { error } = await db.deleteProduct(p.id);
    if (error) {
      setProductMsg(error);
      setProductMsgType('error');
    } else {
      if (editingProductId === p.id) resetProductForm();
      setProductMsg(`Product "${p.name}" deleted.`);
      setProductMsgType('success');
      setProducts(await db.getProducts(shopUser.id));
    }
    setTimeout(() => setProductMsg(''), 5000);
  };

  const filteredProducts = products.filter((p) =>
    p.name.toLowerCase().includes(productSearch.trim().toLowerCase()),
  );

  // Aggregated analytics calculation for this specific shop
  const totalSalesCount = sales.length;
  const totalAmountBefore = sales.reduce((acc, curr) => acc + curr.amount_before_discount, 0);
  const totalDiscountsGiven = sales.reduce((acc, curr) => acc + curr.discount_applied, 0);
  const totalEarnings = sales.reduce((acc, curr) => acc + curr.final_amount, 0);

  // Group performance daily (past 7 days)
  const getDailyPerformanceData = () => {
    const datesMap: { [date: string]: { date: string; amount: number; sales: number } } = {};
    
    // Seed last 7 days
    for (let i = 6; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const dateStr = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
      datesMap[dateStr] = { date: dateStr, amount: 0, sales: 0 };
    }

    sales.forEach(s => {
      const dateStr = new Date(s.created_at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
      if (datesMap[dateStr]) {
        datesMap[dateStr].amount += s.final_amount;
        datesMap[dateStr].sales += 1;
      }
    });

    return Object.values(datesMap);
  };

  const chartData = getDailyPerformanceData();

  // ---- Dashboard charts: top customers pie + ranged sales trend ----
  const PIE_COLORS = ['#059669', '#0d9488', '#3b82f6', '#8b5cf6', '#f59e0b', '#94a3b8'];

  const getTopCustomers = () => {
    const byCustomer = new Map<string, number>();
    sales.forEach((s) =>
      byCustomer.set(s.customer_name, (byCustomer.get(s.customer_name) || 0) + s.final_amount),
    );
    const sorted = [...byCustomer.entries()]
      .map(([name, value]) => ({ name, value }))
      .sort((a, b) => b.value - a.value);
    const top = sorted.slice(0, 5);
    const rest = sorted.slice(5).reduce((acc, c) => acc + c.value, 0);
    if (rest > 0) top.push({ name: 'Others', value: rest });
    return top;
  };
  const topCustomers = getTopCustomers();

  const getSalesTrend = () => {
    const now = new Date();
    const buckets: Array<{ key: string; label: string; amount: number; sales: number }> = [];
    if (trendRange === 'daily') {
      // Last 14 days, one bucket per day.
      for (let i = 13; i >= 0; i--) {
        const d = new Date(now);
        d.setDate(now.getDate() - i);
        const key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
        buckets.push({
          key,
          label: d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }),
          amount: 0,
          sales: 0,
        });
      }
      sales.forEach((s) => {
        const sd = new Date(s.created_at);
        const key = `${sd.getFullYear()}-${sd.getMonth()}-${sd.getDate()}`;
        const b = buckets.find((x) => x.key === key);
        if (b) { b.amount += s.final_amount; b.sales += 1; }
      });
    } else if (trendRange === 'weekly') {
      // Last 8 weeks, Monday-start buckets.
      const monday = new Date(now);
      const day = (monday.getDay() + 6) % 7;
      monday.setDate(now.getDate() - day);
      monday.setHours(0, 0, 0, 0);
      for (let i = 7; i >= 0; i--) {
        const d = new Date(monday);
        d.setDate(monday.getDate() - i * 7);
        const key = `w-${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
        buckets.push({
          key,
          label: d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }),
          amount: 0,
          sales: 0,
        });
      }
      sales.forEach((s) => {
        const sd = new Date(s.created_at);
        // Bucket by the Monday of the sale's own week (works for any day,
        // including later days of the current week).
        const sMonday = new Date(sd);
        sMonday.setDate(sd.getDate() - ((sd.getDay() + 6) % 7));
        sMonday.setHours(0, 0, 0, 0);
        const key = `w-${sMonday.getFullYear()}-${sMonday.getMonth()}-${sMonday.getDate()}`;
        const b = buckets.find((x) => x.key === key);
        if (b) { b.amount += s.final_amount; b.sales += 1; }
      });
    } else if (trendRange === 'monthly') {
      // Last 12 months.
      for (let i = 11; i >= 0; i--) {
        const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
        const key = `m-${d.getFullYear()}-${d.getMonth()}`;
        buckets.push({
          key,
          label: d.toLocaleDateString(undefined, { month: 'short', year: '2-digit' }),
          amount: 0,
          sales: 0,
        });
      }
      sales.forEach((s) => {
        const sd = new Date(s.created_at);
        const key = `m-${sd.getFullYear()}-${sd.getMonth()}`;
        const b = buckets.find((x) => x.key === key);
        if (b) { b.amount += s.final_amount; b.sales += 1; }
      });
    } else {
      // Annual: last 5 years.
      for (let i = 4; i >= 0; i--) {
        const y = now.getFullYear() - i;
        buckets.push({ key: `y-${y}`, label: String(y), amount: 0, sales: 0 });
      }
      sales.forEach((s) => {
        const key = `y-${new Date(s.created_at).getFullYear()}`;
        const b = buckets.find((x) => x.key === key);
        if (b) { b.amount += s.final_amount; b.sales += 1; }
      });
    }
    return buckets;
  };
  const trendData = getSalesTrend();

  const handleAccountSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setAccountMsg('');
    if (!shopDetails || savingAccount) return;
    setSavingAccount(true);
    try {
      const { error } = await db.updateShop(shopDetails.id, {
        shop_name: accountShopName,
        discount_percent: Number(accountDiscount),
        email: accountEmail,
        location: accountLocation.trim(),
        description: accountDescription.trim(),
      });
      if (error) {
        setAccountMsg(error);
        setAccountMsgType('error');
      } else {
        setAccountMsg('Shop details updated successfully.');
        setAccountMsgType('success');
        setEditingShopDetails(false);
        await loadData();
      }
    } catch {
      setAccountMsg('Failed to update shop details.');
      setAccountMsgType('error');
    } finally {
      setSavingAccount(false);
    }
    setTimeout(() => setAccountMsg(''), 5000);
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setAccountMsg('');
    if (!newPassword || !confirmPassword || !currentPassword) {
      setAccountMsg('All password fields are required.');
      setAccountMsgType('error');
      setTimeout(() => setAccountMsg(''), 4000);
      return;
    }
    if (newPassword !== confirmPassword) {
      setAccountMsg('New passwords do not match.');
      setAccountMsgType('error');
      setTimeout(() => setAccountMsg(''), 4000);
      return;
    }
    if (!shopDetails || savingPassword) return;

    setSavingPassword(true);
    try {
      const { success, error } = await db.changePassword(currentPassword, newPassword);
      if (!success || error) {
        setAccountMsg(error || 'Current password is incorrect.');
        setAccountMsgType('error');
      } else {
        setAccountMsg('Password changed successfully.');
        setAccountMsgType('success');
        setCurrentPassword('');
        setNewPassword('');
        setConfirmPassword('');
        setEditingPassword(false);
      }
    } catch {
      setAccountMsg('Failed to change password.');
      setAccountMsgType('error');
    } finally {
      setSavingPassword(false);
    }
    setTimeout(() => setAccountMsg(''), 5000);
  };

  if (loading && !shopDetails) {
    return onReady ? null : (
      <CircularLoader
        fullScreen
        size="lg"
        label="Loading partner dashboard…"
        sublabel="Syncing sales, products, and live discount rate"
      />
    );
  }

  return (
    <div className="max-w-7xl mx-auto px-3 sm:px-4 py-4 sm:py-6 pb-28 lg:pb-10 space-y-6 sm:space-y-8 relative z-10 font-sans" id="shop-dashboard-root">
      
      {/* SHOP METRICS HEADER & PROFILE */}
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200/80 dark:border-slate-800 shadow-sm p-4 sm:p-6 relative overflow-hidden text-slate-800 dark:text-slate-100" id="shop-header">
        <div className="absolute top-0 right-0 w-64 h-64 bg-emerald-500/5 rounded-full blur-3xl pointer-events-none" />

        <div className="relative z-10 flex flex-col md:flex-row md:items-center justify-between gap-4 sm:gap-6">
          <div className="flex flex-col sm:flex-row items-center gap-4 sm:gap-5 text-center sm:text-left">
            {/* PROFILE PICTURE VIEWER & EDITOR */}
            <div className="relative group cursor-pointer" id="profile-picture-container">
              <div className="w-16 h-16 sm:w-20 sm:h-20 rounded-2xl bg-slate-50 dark:bg-slate-900 border-2 border-emerald-500 overflow-hidden flex items-center justify-center shadow-sm relative">
                {profilePic ? (
                  <img src={profilePic} alt="Shop Profile" className="w-full h-full object-cover" />
                ) : (
                  <Store className="w-8 h-8 sm:w-10 sm:h-10 text-emerald-600 dark:text-emerald-400" />
                )}
                
                {/* Upload overlay (hover on desktop, tap-friendly badge on mobile) */}
                <label className="absolute inset-0 bg-black/70 opacity-0 group-hover:opacity-100 transition-opacity flex flex-col items-center justify-center text-white cursor-pointer">
                  <Upload className="w-4 h-4 mb-0.5 text-emerald-400" />
                  <span className="text-[10px] font-bold uppercase tracking-wider text-emerald-400">Upload</span>
                  <input type="file" accept="image/*" onChange={handleFileChange} className="hidden" />
                </label>
              </div>
              <label
                className="lg:hidden absolute -bottom-1 -right-1 w-6 h-6 rounded-full bg-emerald-600 text-white shadow flex items-center justify-center border-2 border-white dark:border-slate-900 cursor-pointer active:scale-95"
                title="Change shop photo"
                aria-label="Change shop photo"
              >
                <Upload className="w-3 h-3" />
                <input type="file" accept="image/*" onChange={handleFileChange} className="hidden" />
              </label>
            </div>

            <div className="min-w-0">
              <div className="flex flex-wrap items-center justify-center sm:justify-start gap-2 sm:gap-3 mb-1">
                <h1 className="text-xl sm:text-2xl font-bold text-slate-800 dark:text-slate-100 tracking-tight truncate">
                  {shopDetails ? shopDetails.shop_name : 'Partner Shop'}
                </h1>
                <span className="bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 text-xs font-semibold px-2.5 py-0.5 sm:px-3 sm:py-1 rounded-full border border-emerald-100 dark:border-emerald-900">
                  {shopDetails ? `${shopDetails.discount_percent}% Partner Discount` : '…' }
                </span>
              </div>
            <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 font-semibold break-all sm:break-normal">{shopUser.email} • Verified Partner Shop</p>
            </div>
          </div>

          <div className="flex items-center gap-2 sm:gap-3 justify-center flex-wrap">
            {customization?.logo_url && (
              <img
                src={customization.logo_url}
                alt="Platform Logo"
                className="h-7 w-auto object-contain rounded-md shrink-0"
              />
            )}
            <LiveBadge live={shopLive} />
            <ThemeToggle />
          </div>
        </div>

        {/* DESKTOP TAB NAVIGATION (phones use the sticky bottom tab bar with More pop-up) */}
        <div className="hidden lg:block mt-6 pt-6 border-t border-slate-100 dark:border-slate-800" id="shop-tab-navigation">
          <div
            id="shop-tab-nav-items"
            className="flex flex-wrap gap-2"
          >
            {[
              { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
              { id: 'products', label: 'Products', icon: ShoppingBag },
              { id: 'sales', label: 'Sales', icon: BarChart3 },
              { id: 'account', label: 'Settings', icon: Settings },
            ].map((tab) => {
              const Icon = tab.icon;
              const isActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  onClick={() => switchShopTab(tab.id as any)}
                  className={`px-4 py-2 rounded-xl text-xs font-semibold uppercase tracking-wider flex items-center gap-2 transition-all cursor-pointer ${
                    isActive
                      ? 'bg-emerald-600 text-white shadow-sm'
                      : 'bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
                  }`}
                >
                  <Icon className="w-4 h-4" />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* TAB BODY */}
      <div className="space-y-6">
        {activeTab === 'dashboard' && (
          <div className="space-y-6" id="shop-dashboard-tab">
            {/* FINANCIAL SUMMARY HIGHLIGHT CARDS - Dashboard analytics only */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 sm:gap-4" id="shop-stats-grids">
              <div className="mi-touch-card bg-white dark:bg-slate-900 rounded-2xl border border-slate-200/80 dark:border-slate-800 shadow-sm p-3 sm:p-4 flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-3.5 min-w-0">
                <div className="w-9 h-9 sm:w-11 sm:h-11 shrink-0 flex items-center justify-center bg-emerald-50 dark:bg-emerald-950/50 rounded-xl text-emerald-600 dark:text-emerald-400 border border-emerald-100 dark:border-emerald-900 shadow-sm">
                  <DollarSign className="w-4 h-4 sm:w-5 sm:h-5" />
                </div>
                <div className="min-w-0">
                  <span className="text-[10px] sm:text-xs uppercase tracking-wider font-semibold text-slate-500 dark:text-slate-400 block leading-tight break-words">Net Earnings</span>
                  <span className="text-base sm:text-lg font-bold text-slate-800 dark:text-slate-100 block truncate mt-0.5">{totalEarnings.toLocaleString()} RWF</span>
                </div>
              </div>

              <div className="mi-touch-card bg-white dark:bg-slate-900 rounded-2xl border border-slate-200/80 dark:border-slate-800 shadow-sm p-3 sm:p-4 flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-3.5 min-w-0">
                <div className="w-9 h-9 sm:w-11 sm:h-11 shrink-0 flex items-center justify-center bg-emerald-50 dark:bg-emerald-950/50 rounded-xl text-emerald-600 dark:text-emerald-400 border border-emerald-100 dark:border-emerald-900 shadow-sm">
                  <Tag className="w-4 h-4 sm:w-5 sm:h-5" />
                </div>
                <div className="min-w-0">
                  <span className="text-[10px] sm:text-xs uppercase tracking-wider font-semibold text-slate-500 dark:text-slate-400 block leading-tight break-words">Discounts Saved</span>
                  <span className="text-base sm:text-lg font-bold text-slate-800 dark:text-slate-100 block truncate mt-0.5">{totalDiscountsGiven.toLocaleString()} RWF</span>
                </div>
              </div>

              <div className="mi-touch-card bg-white dark:bg-slate-900 rounded-2xl border border-slate-200/80 dark:border-slate-800 shadow-sm p-3 sm:p-4 flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-3.5 min-w-0">
                <div className="w-9 h-9 sm:w-11 sm:h-11 shrink-0 flex items-center justify-center bg-emerald-50 dark:bg-emerald-950/50 rounded-xl text-emerald-600 dark:text-emerald-400 border border-emerald-100 dark:border-emerald-900 shadow-sm">
                  <ShoppingBag className="w-4 h-4 sm:w-5 sm:h-5" />
                </div>
                <div className="min-w-0">
                  <span className="text-[10px] sm:text-xs uppercase tracking-wider font-semibold text-slate-500 dark:text-slate-400 block leading-tight break-words">Gross Sales Value</span>
                  <span className="text-base sm:text-lg font-bold text-slate-800 dark:text-slate-100 block truncate mt-0.5">{totalAmountBefore.toLocaleString()} RWF</span>
                </div>
              </div>

              <div className="mi-touch-card bg-white dark:bg-slate-900 rounded-2xl border border-slate-200/80 dark:border-slate-800 shadow-sm p-3 sm:p-4 flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-3.5 min-w-0">
                <div className="w-9 h-9 sm:w-11 sm:h-11 shrink-0 flex items-center justify-center bg-emerald-50 dark:bg-emerald-950/50 rounded-xl text-emerald-600 dark:text-emerald-400 border border-emerald-100 dark:border-emerald-900 shadow-sm">
                  <History className="w-4 h-4 sm:w-5 sm:h-5" />
                </div>
                <div className="min-w-0">
                  <span className="text-[10px] sm:text-xs uppercase tracking-wider font-semibold text-slate-500 dark:text-slate-400 block leading-tight break-words">Transactions</span>
                  <span className="text-base sm:text-lg font-bold text-slate-800 dark:text-slate-100 block truncate mt-0.5">{totalSalesCount} Scans</span>
                </div>
              </div>
            </div>

            {/* DASHBOARD CHARTS: top customers + sales trend */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200/80 dark:border-slate-800 shadow-sm p-6 text-slate-800 dark:text-slate-100">
                <div className="flex items-center gap-2 mb-1">
                  <Users className="w-5 h-5 text-emerald-600 dark:text-emerald-400" />
                  <h3 className="text-base font-bold tracking-tight">Top Purchasing Customers</h3>
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400 mb-4">Ranked by total spent at your shop</p>
                {topCustomers.length === 0 ? (
                  <div className="py-12 text-center text-slate-400 text-xs uppercase tracking-wider font-semibold bg-slate-50 dark:bg-slate-900 border border-dashed border-slate-200 dark:border-slate-800 rounded-2xl">
                    No sales yet.
                  </div>
                ) : (
                  <div className="h-64 w-full text-xs font-semibold">
                    <ResponsiveContainer width="100%" height="100%">
                      <PieChart>
                        <Pie
                          data={topCustomers}
                          dataKey="value"
                          nameKey="name"
                          innerRadius={55}
                          outerRadius={90}
                          paddingAngle={2}
                        >
                          {topCustomers.map((entry, i) => (
                            <Cell key={i} fill={PIE_COLORS[i % PIE_COLORS.length]} />
                          ))}
                        </Pie>
                        <Tooltip
                          contentStyle={{ backgroundColor: '#fff', borderColor: '#e2e8f0', color: '#1e293b', borderRadius: '12px' }}
                          itemStyle={{ color: '#059669' }}
                          formatter={(v) => [`${Number(v).toLocaleString()} RWF`, 'Spent']}
                        />
                        <Legend />
                      </PieChart>
                    </ResponsiveContainer>
                  </div>
                )}
              </div>

              <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200/80 dark:border-slate-800 shadow-sm p-6 text-slate-800 dark:text-slate-100">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
                  <div className="flex items-center gap-2">
                    <TrendingUp className="w-5 h-5 text-emerald-600 dark:text-emerald-400" />
                    <h3 className="text-base font-bold tracking-tight">Sales Trend</h3>
                  </div>
                  <div className="flex gap-1.5">
                    {(['daily', 'weekly', 'monthly', 'annual'] as const).map((r) => (
                      <button
                        key={r}
                        onClick={() => setTrendRange(r)}
                        className={`px-2.5 py-1.5 rounded-lg text-[10px] font-bold uppercase tracking-wider cursor-pointer transition-all ${
                          trendRange === r
                            ? 'bg-emerald-600 text-white shadow-sm'
                            : 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-700'
                        }`}
                      >
                        {r === 'daily' ? 'Daily' : r === 'weekly' ? 'Weekly' : r === 'monthly' ? 'Monthly' : 'Annual'}
                      </button>
                    ))}
                  </div>
                </div>
                {trendData.every((d) => d.amount === 0) ? (
                  <div className="py-12 text-center text-slate-400 text-xs uppercase tracking-wider font-semibold bg-slate-50 dark:bg-slate-900 border border-dashed border-slate-200 dark:border-slate-800 rounded-2xl">
                    No sales in this period.
                  </div>
                ) : (
                  <div className="h-64 w-full text-[10px] font-semibold">
                    <ResponsiveContainer width="100%" height="100%">
                      <LineChart data={trendData} margin={{ top: 10, right: 10, left: -10, bottom: 5 }}>
                        <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" vertical={false} />
                        <XAxis dataKey="label" stroke="#64748b" fontSize={9} />
                        <YAxis stroke="#64748b" fontSize={9} />
                        <Tooltip
                          contentStyle={{ backgroundColor: '#fff', borderColor: '#e2e8f0', color: '#1e293b', borderRadius: '12px' }}
                          itemStyle={{ color: '#059669' }}
                          formatter={(v) => [`${Number(v).toLocaleString()} RWF`, 'Sales']}
                        />
                        <Line type="monotone" dataKey="amount" stroke="#059669" strokeWidth={3} dot={{ r: 3, stroke: '#fff', strokeWidth: 1 }} activeDot={{ r: 5 }} />
                      </LineChart>
                    </ResponsiveContainer>
                  </div>
                )}
              </div>
            </div>
            {scanOpen && (
            <div id="shop-scan-panel" className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200/80 dark:border-slate-800 shadow-sm p-6 text-slate-800 dark:text-slate-100 scroll-mt-6">
              <div className="flex items-center gap-4 mb-5">
                <div className="flex items-center gap-3">
                  <div className="p-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-400 border border-emerald-100 dark:border-emerald-900 shadow-sm">
                    <Camera className="w-5 h-5" />
                  </div>
                  <div>
                    <h2 className="text-base sm:text-lg font-bold text-slate-800 dark:text-slate-100 tracking-tight">QR Discount Scan & Calculator</h2>
                    <p className="text-xs text-slate-500 dark:text-slate-400">Scan customer cards and record transactions instantly</p>
                  </div>
                </div>
                
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-3 gap-5 mb-6">
                <div className="lg:col-span-1">
                  {/* MY COUNTER QR — staff scans it to sign into this account */}
                  <div className="bg-white dark:bg-slate-900 border border-cyan-200/80 dark:border-cyan-900/70 rounded-2xl p-5 mb-5 space-y-3.5">
                    {shopDetails?.qr_code ? (
                      <>
                        <div className="flex items-center justify-between gap-2">
                          <p className="text-[10px] font-black uppercase tracking-widest text-cyan-700 dark:text-cyan-300">My counter QR • active</p>
                          <span className="font-mono font-black text-[10px] text-slate-800 dark:text-slate-100 tracking-widest">{shopDetails.qr_code}</span>
                        </div>
                        <ShopCounterQr
                          shop={shopDetails}
                          qrValue={buildShopUrl(shopDetails)}
                          systemTitle={customization?.card_wordmark || customization?.title || 'Mi Advantage'}
                          className="w-48 max-w-full rounded-[18px] overflow-hidden mx-auto shadow-md [&>div]:w-full [&_svg]:w-full [&_svg]:h-auto"
                        />
                        <div className="flex gap-2 pt-0.5">
                          <button
                            type="button"
                            onClick={() => downloadShopQrSvg(shopDetails, buildShopUrl(shopDetails), customization?.card_wordmark || customization?.title || 'Mi Advantage')}
                            className="flex-1 py-2 bg-cyan-600 hover:bg-cyan-700 text-white rounded-xl text-[11px] font-bold uppercase tracking-wider cursor-pointer flex items-center justify-center gap-1.5"
                          >
                            <Download className="w-3.5 h-3.5" />
                            <span>SVG</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => printShopQrSvg(shopDetails, buildShopUrl(shopDetails), customization?.card_wordmark || customization?.title || 'Mi Advantage')}
                            className="flex-1 py-2 bg-slate-800 dark:bg-slate-100 hover:bg-slate-700 dark:hover:bg-white text-white dark:text-slate-900 rounded-xl text-[11px] font-bold uppercase tracking-wider cursor-pointer flex items-center justify-center gap-1.5"
                          >
                            <Printer className="w-3.5 h-3.5" />
                            <span>Print</span>
                          </button>
                        </div>
                      </>
                    ) : (
                      <div className="flex items-start gap-2.5 text-xs text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-900 rounded-xl p-3 w-full">
                        <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
                        <span>No counter QR yet. Ask your admin to generate it (Partners → Shop QR), then it appears here.</span>
                      </div>
                    )}
                  </div>
                </div>
                <div className="lg:col-span-2 space-y-5">
              <div ref={discountFormRef} id="shop-discount-form" className="bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5 rounded-2xl scroll-mt-6">
                <div className="flex items-center justify-between mb-4">
                  <span className="text-xs font-bold uppercase text-slate-700 dark:text-slate-200 tracking-wider">Transaction Data</span>
                  {scanDone && (
                    <div className="bg-emerald-600 text-white px-3 py-1 rounded-full text-[10px] font-bold uppercase tracking-wider flex items-center gap-1 shadow-sm">
                      <CheckCircle2 className="w-3 h-3" />
                      <span>Scan Completed</span>
                    </div>
                  )}
                </div>

                <form onSubmit={handleSaveTransaction} className="space-y-4">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Customer ID (Auto-Filled)</label>
                      <input
                        type="text"
                        readOnly
                        required
                        placeholder="Scan a member card"
                        value={scannedCustomer ? scannedCustomer.qr_code : ''}
                        className="w-full px-4 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-100 placeholder-slate-400 rounded-xl text-sm font-semibold font-mono"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Customer Name (Auto-Filled)</label>
                      <input
                        type="text"
                        readOnly
                        required
                        placeholder="Scan a member QR code to auto-populate customer details"
                        value={scannedCustomer ? scannedCustomer.name : ''}
                        className="w-full px-4 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-100 placeholder-slate-400 rounded-xl text-sm font-semibold"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Purchase Cost Before Discount (RWF)</label>
                    <div className="relative">
                      <input
                        ref={amountInputRef}
                        type="number"
                        required
                        min="1"
                        placeholder="Enter transaction total before discount"
                        value={amountBefore}
                        onChange={(e) => setAmountBefore(e.target.value === '' ? '' : Number(e.target.value))}
                        className="w-full px-4 py-3 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-100 placeholder-slate-400 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500 font-semibold"
                      />
                      <span className="absolute right-4 top-3 text-xs text-slate-400 font-bold">RWF</span>
                    </div>
                  </div>

                  {shopDetails && (
                    <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4 space-y-2 text-sm">
                      <div className="flex justify-between items-center text-slate-500 dark:text-slate-400 text-[11px] uppercase tracking-wider font-semibold">
                        <span>Gross Price:</span>
                        <span className="font-bold text-slate-800 dark:text-slate-100">{(amountBefore || 0).toLocaleString()} RWF</span>
                      </div>
                      <div className="flex justify-between items-center text-emerald-600 dark:text-emerald-400 text-[11px] font-bold uppercase tracking-wider">
                        <span>Discount Saved ({shopDetails.discount_percent}%):</span>
                        <span>- {Math.round(((Number(amountBefore) || 0) * shopDetails.discount_percent) / 100).toLocaleString()} RWF</span>
                      </div>
                      <div className="border-t border-slate-100 dark:border-slate-800 pt-2 flex justify-between items-center text-slate-800 dark:text-slate-100 font-bold text-base uppercase">
                        <span className="text-slate-500 dark:text-slate-400 text-xs tracking-wider font-semibold">Client Pays:</span>
                        <span className="text-xl text-emerald-600 dark:text-emerald-400 font-black tracking-tight">
                          {Math.max(0, (Number(amountBefore) || 0) - Math.round(((Number(amountBefore) || 0) * shopDetails.discount_percent) / 100)).toLocaleString()} RWF
                        </span>
                      </div>
                    </div>
                  )}

                  <button
                    type="submit"
                    disabled={isSubmittingTx || !scannedCustomer || !amountBefore}
                    className={`w-full py-3.5 px-4 rounded-xl font-bold uppercase tracking-wider text-xs transition-all shadow-sm flex items-center justify-center gap-2 cursor-pointer ${
                      scannedCustomer && amountBefore
                        ? 'bg-emerald-600 text-white hover:bg-emerald-700 shadow-sm'
                        : 'bg-slate-100 dark:bg-slate-800 text-slate-400 border border-slate-200 dark:border-slate-800 cursor-not-allowed'
                    }`}
                  >
                    <ShoppingBag className="w-4 h-4" />
                    <span>{isSubmittingTx ? 'Recording Transaction...' : 'Save Discount Sale'}</span>
                  </button>

                  {txSuccess && (
                    <div className="mt-2 bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200 rounded-xl p-3 text-xs text-center font-semibold">
                      {txSuccess}
                    </div>
                  )}
                </form>
              </div>
                </div>
              </div>
            </div>
            )}
          </div>
        )}

        {activeTab === 'products' && (
          <div className="space-y-6" id="shop-products-tab">
            <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200/80 dark:border-slate-800 shadow-sm p-6 text-slate-800 dark:text-slate-100">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-1">
                <div className="flex items-center gap-3">
                  <div className="p-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-400 border border-emerald-100 dark:border-emerald-900 shadow-sm">
                    <ShoppingBag className="w-5 h-5" />
                  </div>
                  <div>
                    <h2 className="text-base sm:text-lg font-bold text-slate-800 dark:text-slate-100 tracking-tight">Products Menu</h2>
                    <p className="text-xs text-slate-500 dark:text-slate-400">{products.length} item{products.length === 1 ? '' : 's'} in your catalog</p>
                  </div>
                </div>
                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5 w-full sm:w-auto">
                  <div className="relative w-full sm:w-64">
                    <Search className="w-4 h-4 text-slate-400 absolute left-3 top-3" />
                    <input
                      type="text"
                      placeholder="Search products..."
                      value={productSearch}
                      onChange={(e) => setProductSearch(e.target.value)}
                      className="w-full pl-9 pr-4 py-2 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs font-semibold rounded-xl text-slate-800 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                    />
                  </div>
                  <button
                    id="shop-add-product-btn"
                    type="button"
                    onClick={openAddProductModal}
                    className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 active:scale-[0.98] text-white rounded-xl text-xs font-bold uppercase tracking-wider flex items-center justify-center gap-1.5 shadow-sm cursor-pointer transition-all whitespace-nowrap shrink-0"
                  >
                    <Plus className="w-4 h-4" />
                    <span>Add Product</span>
                  </button>
                </div>
              </div>

              {!productModalOpen && productMsg && (
                <div className={`mt-4 rounded-xl p-3 text-xs font-semibold ${productMsgType === 'success' ? 'bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200' : 'bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300'}`}>
                  {productMsg}
                </div>
              )}

              {/* Protected Create / Edit Product modal (hidden until Add Product or Edit clicked) */}
              {productModalOpen && (
                <div
                  id="shop-product-modal"
                  role="dialog"
                  aria-modal="true"
                  aria-label={editingProductId ? 'Edit Product' : 'Add New Product'}
                  className="fixed inset-0 z-50 bg-slate-950/65 backdrop-blur-sm flex items-center justify-center p-4"
                  onClick={resetProductForm}
                >
                  <form
                    onSubmit={handleSaveProduct}
                    id="shop-product-form"
                    onClick={(e) => e.stopPropagation()}
                    className="w-full max-w-lg max-h-[90vh] overflow-y-auto bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl p-5 sm:p-6 space-y-4 mi-sheet-up"
                  >
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-sm font-bold text-slate-800 dark:text-slate-100 uppercase tracking-wider flex items-center gap-2">
                        <ShoppingBag className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                        <span>{editingProductId ? 'Edit Product' : 'Add New Product'}</span>
                      </span>
                      <button
                        type="button"
                        onClick={resetProductForm}
                        aria-label="Close product form"
                        className="p-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-500 dark:text-slate-400 cursor-pointer"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div className="sm:col-span-2">
                        <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">Product name *</label>
                        <input
                          type="text"
                          required
                          value={productName}
                          onChange={(e) => setProductName(e.target.value)}
                          placeholder="Product name"
                          className="w-full px-4 py-2.5 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-emerald-500"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">Price (RWF) *</label>
                        <input
                          type="number"
                          required
                          min="0"
                          value={productPrice}
                          onChange={(e) => setProductPrice(e.target.value === '' ? '' : Number(e.target.value))}
                          placeholder="Price"
                          className="w-full px-4 py-2.5 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-emerald-500"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">Stock *</label>
                        <input
                          type="number"
                          required
                          min="0"
                          step="1"
                          value={productStock}
                          onChange={(e) => setProductStock(e.target.value === '' ? '' : Number(e.target.value))}
                          placeholder="Stock"
                          className="w-full px-4 py-2.5 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-emerald-500"
                        />
                      </div>
                      <div className="sm:col-span-2">
                        <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">Description</label>
                        <textarea
                          rows={2}
                          value={productDescription}
                          onChange={(e) => setProductDescription(e.target.value)}
                          placeholder="Product description"
                          className="w-full px-4 py-2.5 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-emerald-500 resize-y"
                        />
                      </div>
                      <div className="sm:col-span-2">
                        <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">Visibility</label>
                        <div className="grid grid-cols-2 gap-2">
                          {(['active', 'hidden'] as const).map((st) => (
                            <button
                              key={st}
                              type="button"
                              onClick={() => setProductStatus(st)}
                              className={`py-2 rounded-xl text-xs font-bold uppercase tracking-wider cursor-pointer border transition-all ${
                                productStatus === st
                                  ? 'bg-emerald-600 text-white border-emerald-600'
                                  : 'bg-white dark:bg-slate-950 text-slate-500 dark:text-slate-400 border-slate-200 dark:border-slate-800 hover:border-emerald-300 dark:hover:border-emerald-700'
                              }`}
                            >
                              {st === 'active' ? 'Visible' : 'Hidden'}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                    {productMsg && (
                      <div className={`rounded-xl p-3 text-xs font-semibold ${productMsgType === 'success' ? 'bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200' : 'bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300'}`}>
                        {productMsg}
                      </div>
                    )}
                    <div className="flex items-center justify-end gap-2.5 pt-2">
                      <button
                        type="button"
                        onClick={resetProductForm}
                        className="px-4 py-2.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-xl text-xs font-bold uppercase tracking-wider cursor-pointer"
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        disabled={savingProduct}
                        className="px-6 py-2.5 bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-200 disabled:text-slate-400 text-white rounded-xl text-xs font-bold uppercase tracking-wider cursor-pointer"
                      >
                        {savingProduct ? 'Saving...' : editingProductId ? 'Save Changes' : 'Add Product'}
                      </button>
                    </div>
                  </form>
                </div>
              )}

              {/* Product list */}
              <div className="mt-5">
                {filteredProducts.length === 0 ? (
                  <div className="py-12 text-center text-slate-400 text-xs uppercase tracking-wider font-semibold bg-slate-50 dark:bg-slate-900 border border-dashed border-slate-200 dark:border-slate-800 rounded-2xl">
                    {products.length === 0 ? 'No products yet — click Add Product to create your first item.' : 'No products match your search.'}
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3">
                    {filteredProducts.map((p) => (
                      <div key={p.id} className="border border-slate-200 dark:border-slate-800 rounded-2xl p-4 bg-white dark:bg-slate-900 hover:shadow-sm transition-shadow flex flex-col gap-2">
                        <div className="flex items-start justify-between gap-2">
                          <p className="font-bold text-slate-800 dark:text-slate-100 text-sm leading-snug">{p.name}</p>
                          <span className={`shrink-0 px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${p.status === 'hidden' ? 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400' : 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-100 dark:border-emerald-900'}`}>
                            {p.status === 'hidden' ? 'Hidden' : 'Visible'}
                          </span>
                        </div>
                        {p.description ? (
                          <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed line-clamp-2">{p.description}</p>
                        ) : null}
                        <div className="flex items-center justify-between mt-auto pt-2 border-t border-slate-100 dark:border-slate-800">
                          <div>
                            <p className="text-base font-black text-emerald-700 dark:text-emerald-300">{Number(p.price).toLocaleString()} RWF</p>
                            <p className={`text-[11px] font-bold ${Number(p.stock) === 0 ? 'text-red-500' : 'text-slate-400'}`}>
                              {Number(p.stock) === 0 ? 'Out of stock' : `Stock: ${Number(p.stock)}`}
                            </p>
                          </div>
                          <div className="flex gap-1.5">
                            <button onClick={() => handleEditProductClick(p)} className="px-3 py-1.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg text-slate-600 dark:text-slate-300 text-[11px] font-bold uppercase cursor-pointer" title="Edit product">Edit</button>
                            <button onClick={() => handleDeleteProductClick(p)} className="px-3 py-1.5 bg-red-50 dark:bg-red-950/50 hover:bg-red-100 dark:hover:bg-red-900/40 rounded-lg text-red-600 dark:text-red-400 text-[11px] font-bold uppercase cursor-pointer" title="Delete product">Delete</button>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {activeTab === 'sales' && (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-8" id="shop-sales-tab">
            <div className="lg:col-span-6 space-y-6">
              <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200/80 dark:border-slate-800 shadow-sm p-6 text-slate-800 dark:text-slate-100">
                <div className="flex items-center gap-2 mb-4">
                  <TrendingUp className="w-5 h-5 text-emerald-600 dark:text-emerald-400" />
                  <h3 className="text-base font-bold text-slate-800 dark:text-slate-100 tracking-tight">Weekly Sales Analytics</h3>
                </div>
                <div className="h-56 w-full text-[10px] font-semibold">
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart data={chartData} margin={{ top: 10, right: 10, left: -20, bottom: 5 }}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" vertical={false} />
                      <XAxis dataKey="date" stroke="#64748b" fontSize={9} />
                      <YAxis stroke="#64748b" fontSize={9} />
                      <Tooltip 
                        contentStyle={{ backgroundColor: '#fff', borderColor: '#e2e8f0', color: '#1e293b', borderRadius: '12px' }}
                        itemStyle={{ color: '#059669' }}
                        formatter={(v) => [`${Number(v).toLocaleString()} RWF`, 'Sales']} 
                      />
                      <Line type="monotone" dataKey="amount" stroke="#059669" strokeWidth={3} dot={{ r: 4, stroke: '#fff', strokeWidth: 1 }} activeDot={{ r: 6 }} />
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              </div>
            </div>

            <div className="lg:col-span-6">
              <div
                id="shop-audit-reports-center"
                className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200/80 dark:border-slate-800 shadow-sm p-5 sm:p-6 text-slate-800 dark:text-slate-100 flex flex-col max-h-[70dvh] lg:h-[calc(100dvh-18.5rem)] lg:min-h-[360px]"
              >
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-4 shrink-0">
                  <div>
                    <h3 className="text-base font-extrabold text-slate-800 dark:text-slate-100 tracking-tight uppercase">Audit &amp; Reports Center</h3>
                  </div>
                  <button
                    type="button"
                    onClick={handlePrintReport}
                    className="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold uppercase tracking-wider flex items-center gap-1.5 transition-all shadow-sm cursor-pointer shrink-0"
                  >
                    <Printer className="w-3.5 h-3.5" />
                    <span>Get Report PDF</span>
                  </button>
                </div>

                <div className="space-y-3 mb-4 bg-slate-50 dark:bg-slate-900 p-3.5 rounded-2xl border border-slate-200/60 dark:border-slate-800 shrink-0">
                  <div className="relative">
                    <Search className="w-4 h-4 text-slate-400 absolute left-3 top-3" />
                    <input
                      type="text"
                      placeholder="Search customer name..."
                      value={searchTerm}
                      onChange={(e) => setSearchTerm(e.target.value)}
                      className="w-full pl-9 pr-4 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs font-semibold rounded-xl text-slate-800 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="block text-[10px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider mb-1">Date Period</label>
                      <select
                        value={dateFilter}
                        onChange={(e) => setDateFilter(e.target.value)}
                        className="w-full px-2 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-[11px] font-semibold text-slate-700 dark:text-slate-200 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                      >
                        <option value="all">All Records</option>
                        <option value="today">Today Only</option>
                        <option value="7days">Past 7 Days</option>
                        <option value="30days">Past 30 Days</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-[10px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider mb-1">Sorting Order</label>
                      <select
                        value={sortBy}
                        onChange={(e) => setSortBy(e.target.value)}
                        className="w-full px-2 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-[11px] font-semibold text-slate-700 dark:text-slate-200 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                      >
                        <option value="newest">Newest First</option>
                        <option value="oldest">Oldest First</option>
                        <option value="gross_desc">Highest Gross</option>
                        <option value="discount_desc">Max Savings</option>
                      </select>
                    </div>
                  </div>
                </div>

                <div className="flex justify-between items-center text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-3 px-1 shrink-0">
                  <span>Filtered Matches</span>
                  <span className="text-emerald-600 dark:text-emerald-400">{getFilteredAndSortedSales().length} of {sales.length} Sales</span>
                </div>

                <div className="flex-1 min-h-0 space-y-3 overflow-y-auto pr-1 scrollbar-thin" id="shop-compact-transactions">
                  {getFilteredAndSortedSales().length === 0 ? (
                    <div className="py-12 text-center text-slate-400 text-xs uppercase tracking-wider font-semibold bg-slate-50 dark:bg-slate-900 border border-dashed border-slate-200 dark:border-slate-800 rounded-2xl">
                      No matching transactions.
                    </div>
                  ) : (
                    getFilteredAndSortedSales().map((sale) => (
                      <div key={sale.id} className="p-3.5 border border-slate-100 dark:border-slate-800 bg-slate-50 dark:bg-slate-900 hover:bg-slate-100/50 dark:hover:bg-slate-800 rounded-xl flex items-center justify-between gap-3 text-xs transition-all">
                        <div>
                          <span className="font-extrabold text-slate-800 dark:text-slate-100 block truncate max-w-[160px] uppercase tracking-wide">{sale.customer_name}</span>
                          <span className="text-[10px] text-slate-400 font-semibold block mt-0.5">
                            {new Date(sale.created_at).toLocaleDateString()} at {new Date(sale.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                          </span>
                        </div>
                        <div className="text-right">
                          <span className="font-extrabold text-emerald-600 dark:text-emerald-400 block">
                            {(sale.final_amount).toLocaleString()} RWF
                          </span>
                          <span className="text-[10px] text-slate-400 font-semibold block mt-0.5">
                            Saved {sale.discount_applied.toLocaleString()} RWF
                          </span>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'account' && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-8" id="shop-account-tab">
            <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200/80 dark:border-slate-800 shadow-sm p-6 text-slate-800 dark:text-slate-100 space-y-6">
              <div>
                <h3 className="text-base font-bold tracking-tight uppercase mb-1 flex items-center gap-2">
                  <ImageIcon className="w-5 h-5 text-emerald-600 dark:text-emerald-400" />
                  Shop Profile Picture
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mb-4">Configure your official customer-facing profile image logo.</p>
                <div
                  onDragEnter={handleDrag}
                  onDragOver={handleDrag}
                  onDragLeave={handleDrag}
                  onDrop={handleDrop}
                  className={`border-2 border-dashed rounded-2xl p-6 text-center transition-all ${
                    dragActive
                      ? 'border-emerald-50 dark:border-emerald-900 shadow-sm'
                      : 'border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900 hover:border-slate-300 dark:hover:border-slate-600 hover:bg-slate-100/50 dark:hover:bg-slate-800'
                  }`}
                >
                  <input type="file" accept="image/*" onChange={handleFileChange} className="hidden" id="shop-profile-upload-input" />
                  <div className="flex flex-col items-center">
                    <div className="p-3 bg-white dark:bg-slate-900 rounded-full border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300 shadow-sm mb-3">
                      <ImageIcon className="w-6 h-6" />
                    </div>
                    <p className="text-xs font-bold text-slate-700 dark:text-slate-200 mb-1 uppercase tracking-wider">Drag & Drop Store Image</p>
                    <p className="text-[10px] text-slate-400 mb-4 uppercase tracking-widest font-semibold font-sans">Supports PNG, JPG, or WebP</p>
                    <label
                      htmlFor="shop-profile-upload-input"
                      className="px-4 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs uppercase tracking-wider rounded-xl cursor-pointer transition-all shadow-sm"
                    >
                      Browse Store File
                    </label>
                  </div>
                </div>
              </div>
            </div>

            <div className="space-y-6">
              {accountMsg && (
                <div className={`p-3.5 rounded-xl text-center font-bold text-xs border ${
                  accountMsgType === 'success' ? 'bg-emerald-50 dark:bg-emerald-950/50 border-emerald-100 dark:border-emerald-900 text-emerald-700 dark:text-emerald-300' : 'bg-red-50 dark:bg-red-950/50 border-red-100 dark:border-red-900 text-red-700 dark:text-red-300'
                }`}>
                  {accountMsg}
                </div>
              )}

              {/* SHOP DETAILS CARD (form hidden until edit icon clicked) */}
              <div
                id="shop-details-card"
                className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200/80 dark:border-slate-800 shadow-sm p-6 text-slate-800 dark:text-slate-100 space-y-4"
              >
                <div className="flex items-center justify-between gap-3">
                  <h3 className="text-base font-bold tracking-tight uppercase flex items-center gap-2">
                    <Store className="w-5 h-5 text-emerald-600 dark:text-emerald-400" />
                    Shop Details
                  </h3>
                  <button
                    id="edit-shop-details-btn"
                    type="button"
                    onClick={toggleShopDetailsEdit}
                    aria-expanded={editingShopDetails}
                    aria-label={editingShopDetails ? 'Close shop details form' : 'Edit shop details'}
                    title={editingShopDetails ? 'Close editor' : 'Edit shop details'}
                    className={`p-2 rounded-xl border transition-all cursor-pointer active:scale-95 flex items-center gap-1.5 text-xs font-bold ${
                      editingShopDetails
                        ? 'bg-slate-100 dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                        : 'bg-emerald-50/70 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-900 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-900/50'
                    }`}
                  >
                    {editingShopDetails ? <X className="w-4 h-4" /> : <Edit className="w-4 h-4" />}
                  </button>
                </div>

                {!editingShopDetails ? (
                  <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs pt-1">
                    <div className="rounded-xl bg-slate-50 dark:bg-slate-950/50 border border-slate-100 dark:border-slate-800 p-3">
                      <dt className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Shop Name</dt>
                      <dd className="mt-1 font-bold text-slate-800 dark:text-slate-100 truncate">
                        {shopDetails?.shop_name || accountShopName || '—'}
                      </dd>
                    </div>
                    <div className="rounded-xl bg-slate-50 dark:bg-slate-950/50 border border-slate-100 dark:border-slate-800 p-3">
                      <dt className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Discount %</dt>
                      <dd className="mt-1 font-bold text-emerald-600 dark:text-emerald-400">
                        {shopDetails ? `${shopDetails.discount_percent}%` : accountDiscount !== '' ? `${accountDiscount}%` : '—'}
                      </dd>
                    </div>
                    <div className="rounded-xl bg-slate-50 dark:bg-slate-950/50 border border-slate-100 dark:border-slate-800 p-3">
                      <dt className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Location</dt>
                      <dd className="mt-1 font-bold text-slate-800 dark:text-slate-100 truncate">
                        {(shopDetails?.location ?? accountLocation).trim() || '—'}
                      </dd>
                    </div>
                    <div className="rounded-xl bg-slate-50 dark:bg-slate-950/50 border border-slate-100 dark:border-slate-800 p-3">
                      <dt className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Email Address</dt>
                      <dd className="mt-1 font-semibold text-slate-700 dark:text-slate-200 break-all">
                        {shopDetails?.email || accountEmail || shopUser.email}
                      </dd>
                    </div>
                    <div className="sm:col-span-2 rounded-xl bg-slate-50 dark:bg-slate-950/50 border border-slate-100 dark:border-slate-800 p-3">
                      <dt className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Business Description</dt>
                      <dd className="mt-1 font-medium text-slate-600 dark:text-slate-300">
                        {(shopDetails?.description ?? accountDescription).trim() || '—'}
                      </dd>
                    </div>
                  </dl>
                ) : (
                  <form id="shop-details-form" onSubmit={handleAccountSave} className="space-y-4 pt-1 mi-fade-in">
                    <div>
                      <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">Shop Name</label>
                      <input
                        type="text"
                        required
                        value={accountShopName}
                        onChange={(e) => setAccountShopName(e.target.value)}
                        className="w-full px-4 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-500 font-semibold"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">Discount %</label>
                      <input
                        type="number"
                        required
                        min="0"
                        max="100"
                        value={accountDiscount}
                        onChange={(e) => setAccountDiscount(e.target.value === '' ? '' : Number(e.target.value))}
                        className="w-full px-4 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-500 font-semibold"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">Location</label>
                      <div className="relative">
                        <MapPin className="w-4 h-4 text-slate-400 absolute left-3.5 top-3 pointer-events-none" />
                        <select
                          id="shop-account-location"
                          value={accountLocation}
                          onChange={(e) => setAccountLocation(e.target.value)}
                          className="w-full pl-10 pr-4 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-500 font-semibold"
                        >
                          <option value="">{locations.length > 0 ? 'Select City / Location' : 'No locations added yet'}</option>
                          {accountLocation &&
                            !locations.some((l) => l.name.toLowerCase() === accountLocation.trim().toLowerCase()) && (
                              <option value={accountLocation}>{accountLocation}</option>
                            )}
                          {locations.map((loc) => (
                            <option key={loc.id} value={loc.name}>
                              {loc.name}{loc.province ? ` — ${loc.province}` : ''}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">Email Address</label>
                      <input
                        type="email"
                        required
                        value={accountEmail}
                        onChange={(e) => setAccountEmail(e.target.value)}
                        className="w-full px-4 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-500 font-semibold"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">Business Description (Join-page carousel)</label>
                      <textarea
                        rows={3}
                        value={accountDescription}
                        onChange={(e) => setAccountDescription(e.target.value)}
                        placeholder="Tell shoppers what your business offers..."
                        className="w-full px-4 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-500 font-semibold resize-y"
                      />
                    </div>
                    <div className="flex items-center gap-2.5">
                      <button
                        type="button"
                        onClick={toggleShopDetailsEdit}
                        className="px-4 py-2.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-xl text-xs font-bold uppercase tracking-wider transition-all cursor-pointer"
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        disabled={savingAccount}
                        className="flex-1 py-2.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white rounded-xl text-xs font-bold uppercase tracking-wider transition-all shadow-sm cursor-pointer flex items-center justify-center gap-2"
                      >
                        {savingAccount && <CircularLoader size="sm" inline />}
                        <span>{savingAccount ? 'Saving…' : 'Save Shop Details'}</span>
                      </button>
                    </div>
                  </form>
                )}
              </div>

              {/* CHANGE PASSWORD CARD (form hidden until edit icon clicked) */}
              <div
                id="shop-password-card"
                className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200/80 dark:border-slate-800 shadow-sm p-6 text-slate-800 dark:text-slate-100 space-y-4"
              >
                <div className="flex items-center justify-between gap-3">
                  <h3 className="text-base font-bold tracking-tight uppercase flex items-center gap-2">
                    <Lock className="w-5 h-5 text-emerald-600 dark:text-emerald-400" />
                    Change Password
                  </h3>
                  <button
                    id="edit-password-btn"
                    type="button"
                    onClick={togglePasswordEdit}
                    aria-expanded={editingPassword}
                    aria-label={editingPassword ? 'Close change password form' : 'Edit password'}
                    title={editingPassword ? 'Close editor' : 'Change password'}
                    className={`p-2 rounded-xl border transition-all cursor-pointer active:scale-95 flex items-center gap-1.5 text-xs font-bold ${
                      editingPassword
                        ? 'bg-slate-100 dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                        : 'bg-amber-50/70 dark:bg-amber-950/40 border-amber-200 dark:border-amber-900 text-amber-700 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-900/50'
                    }`}
                  >
                    {editingPassword ? <X className="w-4 h-4" /> : <Edit className="w-4 h-4" />}
                  </button>
                </div>

                {!editingPassword ? (
                  <div className="rounded-xl bg-slate-50 dark:bg-slate-950/50 border border-slate-100 dark:border-slate-800 p-3 flex items-center justify-between gap-3 text-xs">
                    <div>
                      <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Store Login Password</p>
                      <p className="mt-1 font-mono font-bold text-slate-700 dark:text-slate-200">••••••••••••</p>
                    </div>
                    <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400 text-right">
                      Tap the edit icon to change
                    </span>
                  </div>
                ) : (
                  <form id="shop-password-form" onSubmit={handleChangePassword} className="space-y-4 pt-1 mi-fade-in">
                    <div>
                      <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">Current Password</label>
                      <div className="relative">
                        <Lock className="absolute left-3.5 top-3 w-4 h-4 text-slate-400" />
                        <input
                          type={showCurrentPass ? 'text' : 'password'}
                          autoComplete="current-password"
                          required
                          value={currentPassword}
                          onChange={(e) => setCurrentPassword(e.target.value)}
                          className="w-full pl-11 pr-10 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                        />
                        <button type="button" onClick={() => setShowCurrentPass(!showCurrentPass)} className="absolute right-3 top-3 text-slate-400">
                          {showCurrentPass ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                        </button>
                      </div>
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">New Password</label>
                      <div className="relative">
                        <Lock className="absolute left-3.5 top-3 w-4 h-4 text-slate-400" />
                        <input
                          type={showNewPass ? 'text' : 'password'}
                          autoComplete="new-password"
                          required
                          value={newPassword}
                          onChange={(e) => setNewPassword(e.target.value)}
                          className="w-full pl-11 pr-10 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                        />
                        <button type="button" onClick={() => setShowNewPass(!showNewPass)} className="absolute right-3 top-3 text-slate-400">
                          {showNewPass ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                        </button>
                      </div>
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1 uppercase tracking-wider">Confirm New Password</label>
                      <div className="relative">
                        <Lock className="absolute left-3.5 top-3 w-4 h-4 text-slate-400" />
                        <input
                          type="password"
                          autoComplete="new-password"
                          required
                          value={confirmPassword}
                          onChange={(e) => setConfirmPassword(e.target.value)}
                          className="w-full pl-11 pr-4 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                        />
                      </div>
                    </div>
                    <div className="flex items-center gap-2.5">
                      <button
                        type="button"
                        onClick={togglePasswordEdit}
                        className="px-4 py-2.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-xl text-xs font-bold uppercase tracking-wider transition-all cursor-pointer"
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        disabled={savingPassword}
                        className="flex-1 py-2.5 bg-amber-600 hover:bg-amber-700 disabled:opacity-60 text-white rounded-xl text-xs font-bold uppercase tracking-wider transition-all shadow-sm cursor-pointer flex items-center justify-center gap-2"
                      >
                        {savingPassword && <CircularLoader size="sm" inline />}
                        <span>{savingPassword ? 'Updating…' : 'Update Password'}</span>
                      </button>
                    </div>
                  </form>
                )}
              </div>

              {onLogout && (
                <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200/80 dark:border-slate-800 shadow-sm p-5 flex items-center justify-between gap-4">
                  <div className="min-w-0">
                    <p className="text-xs font-bold uppercase tracking-wider text-slate-800 dark:text-slate-100">Session</p>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate mt-0.5">
                      Signed in as {shopUser.email}
                    </p>
                  </div>
                  <button
                    id="settings-logout-btn"
                    type="button"
                    onClick={onLogout}
                    className="shrink-0 px-4 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 active:scale-95 text-white border border-red-600 shadow-sm text-xs font-bold uppercase tracking-wider transition-all cursor-pointer flex items-center gap-2"
                  >
                    <LogOut className="w-4 h-4" />
                    <span>Logout</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* SCANNER POPUP — rendered at root level so mobile bottom Scan works on every tab */}
      {scanModalOpen && (
      <div className="fixed inset-0 bg-slate-900/50 dark:bg-slate-950/75 backdrop-blur-sm flex items-center justify-center p-4 z-50 mi-fade-in">
        <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-md w-full max-h-[90vh] overflow-y-auto shadow-2xl border border-slate-200 dark:border-slate-800 p-6 relative mi-sheet-up">
          <button onClick={closeScanModal} aria-label="Close scanner" title="Close scanner" className="absolute top-4 right-4 p-1.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg text-slate-500 dark:text-slate-400 cursor-pointer z-20">
            <XCircle className="w-4 h-4" />
          </button>
          <div className="flex items-center gap-3 mb-4">
            <div className="p-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-400 border border-emerald-100 dark:border-emerald-900 shadow-sm">
              <Camera className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-slate-800 dark:text-slate-100 tracking-tight">Scan Member Card</h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">The discount form fills automatically after a valid scan</p>
            </div>
          </div>
          <div className="flex items-center justify-between mb-3">
            <span className="text-xs font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider">Step 1: Scan Member Card</span>
            <button
              onClick={toggleFacingMode}
              className="px-3 py-1.5 bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-xs font-semibold rounded-xl flex items-center gap-1.5 transition-all cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>{facingMode === 'user' ? 'Rear' : 'Front'} Camera</span>
            </button>
          </div>
          <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4 flex flex-col items-center relative overflow-hidden min-h-[280px]">
          <div className="absolute top-2 left-2 w-8 h-8 border-t-2 border-l-2 border-emerald-500 rounded-tl-lg pointer-events-none" />
          <div className="absolute top-2 right-2 w-8 h-8 border-t-2 border-r-2 border-emerald-500 rounded-tr-lg pointer-events-none" />
          <div className="absolute bottom-2 left-2 w-8 h-8 border-b-2 border-l-2 border-emerald-500 rounded-bl-lg pointer-events-none" />
          <div className="absolute bottom-2 right-2 w-8 h-8 border-b-2 border-r-2 border-emerald-500 rounded-br-lg pointer-events-none" />

          {!isCameraActive ? (
            <div className="py-8 px-6 text-center flex flex-col items-center relative z-10">
              <div className="w-14 h-14 rounded-full bg-slate-800 border border-slate-700 flex items-center justify-center text-emerald-400 mb-3 animate-pulse">
                <Camera className="w-7 h-7" />
              </div>
              <h3 className="font-bold text-slate-100 text-sm uppercase tracking-wider mb-1">Scanner Idle</h3>
              <p className="text-xs text-slate-400 max-w-sm mb-5 leading-relaxed">
                Activate camera feed to scan customer QR cards, auto-fill name records, and apply store discounts.
              </p>
              <button
                onClick={() => startCamera(facingMode)}
                className="px-6 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold uppercase tracking-wider shadow-sm transition-all cursor-pointer"
              >
                Activate QR Scanner Camera
              </button>
            </div>
          ) : (
            <div className="w-full relative z-10 flex flex-col items-center">
              <div id={containerId} className="relative w-full max-w-[300px] mx-auto aspect-square rounded-xl overflow-hidden border border-slate-800 bg-black">
                <div className="absolute left-3 right-3 h-0.5 bg-emerald-400/40 shadow-[0_0_12px_#10b981] top-1/2 pointer-events-none z-10" />
              </div>
              <button
                onClick={stopCamera}
                className="mt-3 px-5 py-2 bg-red-600 hover:bg-red-500 text-white rounded-xl text-xs font-bold uppercase tracking-wider transition-all z-20 shadow cursor-pointer flex items-center gap-1.5"
              >
                <XCircle className="w-3.5 h-3.5" />
                Stop Scanner
              </button>
            </div>
          )}

          {scannerError && (
            <div className="mt-3 bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-900 rounded-xl p-3 flex items-start gap-2.5 text-left text-xs text-amber-800 dark:text-amber-300 relative z-10">
              <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
              <div>
                <p className="font-bold text-amber-900 dark:text-amber-200 uppercase tracking-wider">Camera Unavailable</p>
                <p className="mt-0.5 text-amber-700 dark:text-amber-300 leading-relaxed text-[11px]">{scannerError}</p>
              </div>
            </div>
          )}

          {scanErrorState && (
            <div className="mt-3 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 rounded-xl p-3 flex items-start gap-2.5 text-left text-xs text-red-800 dark:text-red-300 relative z-10 w-full animate-bounce">
              <AlertTriangle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
              <div>
                <p className="font-bold text-red-950 dark:text-red-200 uppercase tracking-wider">Access Denied: Card Blocked</p>
                <p className="mt-0.5 text-red-700 dark:text-red-300 leading-relaxed text-[11px]">{scanErrorState}</p>
              </div>
            </div>
          )}
          </div>

          <div className="border-t border-dashed border-slate-200 dark:border-slate-800 mt-5 pt-5">
            <h4 className="text-xs font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider mb-2 flex items-center gap-2">
              <UserCheck className="w-3.5 h-3.5" />
              <span>Manual Card Lookup</span>
            </h4>
            <p className="text-xs text-slate-500 dark:text-slate-400 mb-3 leading-relaxed">
              Enter a member card code if camera scanning is unavailable:
            </p>
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="text"
                id="shop-simulator-scan-input"
                placeholder="Enter card ID"
                className="flex-1 px-4 py-2 bg-slate-50 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-xl text-xs font-semibold text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-emerald-500"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    const val = (e.target as HTMLInputElement).value.trim();
                    if (val) handleDecodedQR(val);
                  }
                }}
              />
              <button
                type="button"
                onClick={() => {
                  const input = document.getElementById('shop-simulator-scan-input') as HTMLInputElement;
                  if (input && input.value.trim()) {
                    handleDecodedQR(input.value.trim());
                  } else {
                    alert('Please type a valid membership code.');
                  }
                }}
                className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold uppercase tracking-wider transition-all cursor-pointer whitespace-nowrap"
              >
                Lookup
              </button>
            </div>
          </div>
        </div>
      </div>
      )}

      {/* Internal scanner PIN gate — shown after closing the scanner modal cleanly */}
      {pendingPinCustomer && (
        <div className="fixed inset-0 bg-slate-900/50 dark:bg-slate-950/75 backdrop-blur-sm flex items-center justify-center p-4 z-[65] mi-fade-in">
          <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-sm w-full shadow-2xl border border-slate-200 dark:border-slate-800 p-6 space-y-5 mi-sheet-up">
            <div className="text-center">
              <div className="w-14 h-14 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-400 flex items-center justify-center mx-auto mb-3">
                <Lock className="w-7 h-7" />
              </div>
              <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200 dark:border-emerald-800 text-[11px] font-bold text-emerald-700 dark:text-emerald-300 mb-2">
                <span>{pendingPinCustomer.name}</span>
                <span>·</span>
                <span className="font-mono">{pendingPinCustomer.qr_code}</span>
              </div>
              <h3 className="text-base font-bold text-slate-800 dark:text-slate-100">Customer PIN Required</h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 leading-relaxed">
                Ask the customer for their 4-digit PIN to auto-fill card{' '}
                <span className="font-mono font-bold text-emerald-600 dark:text-emerald-400">{pendingPinCustomer.qr_code}</span>{' '}
                into the discount form.
              </p>
            </div>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleShopPinVerify();
              }}
              className="space-y-3"
            >
              <input
                type="password"
                inputMode="numeric"
                autoFocus
                maxLength={4}
                value={pinInput}
                onChange={(e) => {
                  setPinInput(e.target.value.replace(/\D/g, '').slice(0, 4));
                  setPinError(null);
                }}
                placeholder="••••"
                className="w-full text-center tracking-[0.6em] text-2xl font-black px-4 py-3 bg-slate-50 dark:bg-slate-800/80 text-slate-900 dark:text-white border border-slate-300 dark:border-slate-700 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-500"
              />
              {pinError && (
                <p className="text-xs font-semibold text-red-600 dark:text-red-400 text-center">{pinError}</p>
              )}
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={pinVerifying}
                  onClick={cancelShopPin}
                  className="flex-1 py-2.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 rounded-xl text-xs font-bold uppercase tracking-wider transition-all cursor-pointer disabled:opacity-60"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={pinInput.length !== 4 || pinVerifying}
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

      {/* Scan verdict popup — valid scans fill the form in place;
          blocked / unknown cards stay put with animated warning lights. */}
      {scanVerdict && (
        <div
          className="fixed inset-0 bg-slate-900/50 dark:bg-slate-950/75 backdrop-blur-sm flex items-center justify-center p-4 z-[60] mi-fade-in"
          onClick={() => { if (scanVerdictTimer.current) { window.clearTimeout(scanVerdictTimer.current); scanVerdictTimer.current = null; } setScanVerdict(null); }}
        >
          <div
            className={`bg-white dark:bg-slate-900 rounded-3xl max-w-sm w-full p-6 text-center shadow-2xl border-2 cursor-pointer mi-sheet-up ${
              scanVerdict.kind === 'valid'
                ? 'border-emerald-500'
                : scanVerdict.kind === 'renew'
                  ? 'border-amber-400 mi-warn-ring-amber'
                  : 'border-red-500 mi-warn-ring'
            }`}
            onClick={(e) => e.stopPropagation()}
          >
            {scanVerdict.kind !== 'valid' && (
              <div className="flex items-center justify-center gap-3 mb-3">
                <span className={`mi-lamp ${scanVerdict.kind === 'renew' ? 'mi-lamp-amber' : 'mi-lamp-red'}`} />
                <span className={`w-2 h-2 rounded-full ${scanVerdict.kind === 'renew' ? 'bg-amber-300' : 'bg-red-300'}`} />
                <span className={`mi-lamp ${scanVerdict.kind === 'renew' ? 'mi-lamp-red' : 'mi-lamp-amber'}`} />
              </div>
            )}
            <div className="flex justify-center">
              <span
                className={`w-14 h-14 rounded-2xl flex items-center justify-center ${
                  scanVerdict.kind === 'valid'
                    ? 'bg-emerald-600 text-white'
                    : scanVerdict.kind === 'renew'
                      ? 'bg-amber-500 text-white'
                      : 'bg-red-600 text-white'
                }`}
              >
                {scanVerdict.kind === 'valid' ? <CheckCircle2 className="w-7 h-7" /> : <AlertTriangle className="w-7 h-7" />}
              </span>
            </div>
            <p
              className={`mt-3 text-base font-black uppercase tracking-wider ${
                scanVerdict.kind === 'valid'
                  ? 'text-emerald-700 dark:text-emerald-300'
                  : scanVerdict.kind === 'renew'
                    ? 'text-amber-700 dark:text-amber-300'
                    : 'text-red-700 dark:text-red-300'
              }`}
            >
              {scanVerdict.message}
            </p>
            <p className="text-xs text-slate-600 dark:text-slate-300 mt-1 leading-relaxed">{scanVerdict.detail}</p>
            <button
              type="button"
              onClick={() => { if (scanVerdictTimer.current) { window.clearTimeout(scanVerdictTimer.current); scanVerdictTimer.current = null; } setScanVerdict(null); }}
              className={`mt-4 w-full py-2.5 text-white rounded-xl text-xs font-bold uppercase tracking-wider cursor-pointer transition-all ${
                scanVerdict.kind === 'valid'
                  ? 'bg-emerald-600 hover:bg-emerald-700'
                  : scanVerdict.kind === 'renew'
                    ? 'bg-amber-600 hover:bg-amber-700'
                    : 'bg-red-600 hover:bg-red-700'
              }`}
            >
              {scanVerdict.kind === 'valid' ? 'Continue to form' : 'Scan again'}
            </button>
          </div>
        </div>
      )}

      {/* Keep the last rows clear of the floating scan button on desktop */}
      {activeTab === 'dashboard' && <div className="hidden lg:block h-24" aria-hidden="true" />}

      {/* DESKTOP FLOATING SCAN ACTION */}
      {activeTab === 'dashboard' && (
        <button
          type="button"
          onClick={() => setScanModalOpen(true)}
          aria-label="Scan card"
          title="Scan card"
          className="hidden lg:flex group fixed bottom-6 left-1/2 -translate-x-1/2 z-40 flex-col items-center gap-1.5 bg-transparent border-0 p-0 cursor-pointer"
        >
          <span
            className="flex h-16 w-16 items-center justify-center rounded-[1.35rem] bg-emerald-600 hover:bg-emerald-700 text-white shadow-lg shadow-emerald-600/35 ring-1 ring-white/25 transition-all duration-150 group-hover:-translate-y-0.5 group-active:scale-95"
          >
            <QrCode className="w-8 h-8" />
          </span>
          <span className="text-xs font-black uppercase tracking-wider text-slate-700 dark:text-slate-100 drop-shadow-[0_1px_4px_rgba(0,0,0,0.35)]">
            Scan card
          </span>
        </button>
      )}

      {/* INTERACTIVE MOBILE "MORE" POP-UP MENU (Settings + Logout) */}
      {moreMenuOpen && (
        <div
          id="shop-mobile-more-popup"
          role="dialog"
          aria-modal="true"
          aria-label="Shop settings and account actions"
          className="lg:hidden fixed inset-0 z-40 flex items-end justify-center"
        >
          <div
            className="absolute inset-0 bg-slate-950/60 backdrop-blur-[3px] mi-fade-in"
            onClick={() => setMoreMenuOpen(false)}
          />
          <div className="relative z-10 w-full max-w-md mx-2.5 mb-[4.75rem] bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl shadow-2xl overflow-hidden mi-sheet-up">
            {/* Drag handle + shop header */}
            <div className="pt-2.5 px-4 pb-3 border-b border-slate-100 dark:border-slate-800">
              <div className="w-10 h-1 rounded-full bg-slate-200 dark:bg-slate-700 mx-auto mb-3" />
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-900 overflow-hidden flex items-center justify-center shrink-0">
                  {profilePic ? (
                    <img src={profilePic} alt="Shop logo" className="w-full h-full object-cover" />
                  ) : (
                    <Store className="w-5 h-5 text-emerald-600 dark:text-emerald-400" />
                  )}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-1.5">
                    <p className="text-sm font-bold text-slate-900 dark:text-white truncate">
                      {shopDetails?.shop_name || 'Partner Shop'}
                    </p>
                    {shopDetails && (
                      <span className="shrink-0 px-2 py-0.5 rounded-full text-[9px] font-bold uppercase tracking-wider bg-emerald-50 dark:bg-emerald-950/70 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
                        {shopDetails.discount_percent}% OFF
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate mt-0.5">
                    {shopUser.email}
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

            {/* Settings + Logout options */}
            <div className="p-3.5 space-y-3">
              <div>
                <p className="px-1 mb-2 text-[10px] font-bold uppercase tracking-widest text-slate-400">
                  Store Menu
                </p>
                <button
                  id="shop-more-settings-btn"
                  type="button"
                  onClick={() => switchShopTab('account')}
                  className={`mi-touch-card w-full text-left p-3.5 rounded-2xl border transition-all active:scale-[0.98] cursor-pointer flex items-center gap-3 ${
                    activeTab === 'account'
                      ? 'bg-emerald-600 border-emerald-600 text-white shadow-md shadow-emerald-600/20'
                      : 'bg-slate-50/80 dark:bg-slate-950/60 border-slate-200/80 dark:border-slate-800 text-slate-800 dark:text-slate-100 hover:border-emerald-300 dark:hover:border-emerald-700'
                  }`}
                >
                  <span
                    className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
                      activeTab === 'account'
                        ? 'bg-white/20 text-white'
                        : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-emerald-600 dark:text-emerald-400 shadow-2xs'
                    }`}
                  >
                    <Settings className="w-4 h-4" />
                  </span>
                  <div className="flex-1 min-w-0">
                    <span className="block text-xs font-bold leading-tight">Settings</span>
                    <span
                      className={`block text-[11px] leading-snug mt-0.5 truncate ${
                        activeTab === 'account' ? 'text-emerald-50' : 'text-slate-500 dark:text-slate-400'
                      }`}
                    >
                      Profile picture, shop details &amp; password
                    </span>
                  </div>
                  {activeTab === 'account' ? (
                    <span className="px-2 py-0.5 rounded-full bg-white/20 text-white text-[9px] font-bold uppercase tracking-wider shrink-0">
                      Active
                    </span>
                  ) : (
                    <ChevronRight className="w-4 h-4 text-slate-400 shrink-0" />
                  )}
                </button>
              </div>

              {onLogout && (
                <div className="pt-2 border-t border-slate-100 dark:border-slate-800">
                  <button
                    id="shop-more-logout-btn"
                    type="button"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      onLogout();
                    }}
                    className="w-full py-2.5 px-4 bg-red-600 hover:bg-red-700 active:scale-[0.98] text-white rounded-2xl text-xs font-bold uppercase tracking-wider border border-red-600 shadow-sm cursor-pointer flex items-center justify-center gap-2 transition-all"
                  >
                    <LogOut className="w-4 h-4" />
                    <span>Logout</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* MOBILE STICKY BOTTOM NAVIGATION BAR (one-tap Scan + More holding Settings & Logout) */}
      <nav
        aria-label="Shop mobile navigation"
        id="shop-mobile-bottom-nav"
        className="lg:hidden fixed bottom-0 left-0 right-0 z-40 bg-white/95 dark:bg-slate-900/95 backdrop-blur-md border-t border-slate-200 dark:border-slate-800 shadow-[0_-4px_20px_rgba(15,23,42,0.08)] pb-safe"
      >
        <div className="grid grid-cols-5 items-end px-1 pt-1.5 pb-1 max-w-lg mx-auto">
          {[
            { id: 'dashboard', label: 'Home', icon: LayoutDashboard },
            { id: 'products', label: 'Products', icon: ShoppingBag },
          ].map((tab) => {
            const Icon = tab.icon;
            const isActive = !moreMenuOpen && activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => switchShopTab(tab.id as any)}
                aria-current={isActive ? 'page' : undefined}
                className={`flex flex-col items-center justify-center gap-0.5 py-1.5 rounded-xl text-[10px] font-bold active:scale-95 transition-all cursor-pointer ${
                  isActive
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                <Icon className="w-5 h-5" />
                <span>{tab.label}</span>
              </button>
            );
          })}

          {/* Raised center Quick Scan action */}
          <button
            type="button"
            onClick={() => {
              setMoreMenuOpen(false);
              setScanModalOpen(true);
            }}
            aria-label="Scan member QR card"
            className="flex flex-col items-center justify-center -mt-5 pb-1 cursor-pointer active:scale-95 transition-transform"
          >
            <span className="w-13 h-13 rounded-2xl bg-emerald-600 hover:bg-emerald-700 text-white shadow-lg shadow-emerald-600/35 ring-4 ring-white dark:ring-slate-900 flex items-center justify-center">
              <QrCode className="w-6 h-6" />
            </span>
            <span className="text-[10px] font-black uppercase tracking-wider text-emerald-700 dark:text-emerald-400 mt-1">
              Scan
            </span>
          </button>

          {/* Sales tab */}
          <button
            type="button"
            onClick={() => switchShopTab('sales')}
            aria-current={!moreMenuOpen && activeTab === 'sales' ? 'page' : undefined}
            className={`flex flex-col items-center justify-center gap-0.5 py-1.5 rounded-xl text-[10px] font-bold active:scale-95 transition-all cursor-pointer ${
              !moreMenuOpen && activeTab === 'sales'
                ? 'text-emerald-600 dark:text-emerald-400'
                : 'text-slate-500 dark:text-slate-400'
            }`}
          >
            <BarChart3 className="w-5 h-5" />
            <span>Sales</span>
          </button>

          {/* More menu button (holds Settings and Logout) */}
          <button
            id="shop-mobile-more-btn"
            type="button"
            onClick={() => setMoreMenuOpen((v) => !v)}
            aria-expanded={moreMenuOpen}
            aria-controls="shop-mobile-more-popup"
            aria-label={moreMenuOpen ? 'Close more menu' : 'Open more menu'}
            className={`relative flex flex-col items-center justify-center gap-0.5 py-1.5 rounded-xl text-[10px] font-bold active:scale-95 transition-all cursor-pointer ${
              moreMenuOpen || activeTab === 'account'
                ? 'text-emerald-600 dark:text-emerald-400'
                : 'text-slate-500 dark:text-slate-400'
            }`}
          >
            <span className="relative inline-flex items-center justify-center">
              {moreMenuOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
              {!moreMenuOpen && activeTab === 'account' && (
                <span className="absolute -top-0.5 -right-1 w-2 h-2 rounded-full bg-emerald-500" />
              )}
            </span>
            <span>More</span>
          </button>
        </div>
      </nav>

    </div>
  );
}

