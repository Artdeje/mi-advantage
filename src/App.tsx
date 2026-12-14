import React, { useState, useEffect, useCallback } from "react";
import { BrowserRouter, Routes, Route, Navigate, useNavigate, useLocation } from "react-router-dom";
import { db } from "./lib/supabase";
import { getSupabase } from "./lib/supabaseClient";
import { AuthUser, Customization } from "./types";
import CircularLoader from "./components/CircularLoader";
import { AppErrorBoundary } from "./components/ErrorBoundary";
import NetworkStatusBanner from "./components/NetworkStatusBanner";
import { applyTheme, getInitialTheme } from "./lib/theme";

// Load routes on demand so first paint on slow cellular connections only
// downloads the entry shell and the single requested page.
const WelcomePage = React.lazy(() => import("./components/WelcomePage"));
const CustomerPortal = React.lazy(() => import("./components/CustomerPortal"));
const LoginPage = React.lazy(() => import("./pages/LoginPage"));
const RegisterPage = React.lazy(() => import("./pages/RegisterPage"));
const ShopRegistrationPage = React.lazy(() => import("./pages/ShopRegistrationPage"));
const AdminDashboard = React.lazy(() => import("./components/AdminDashboard"));
const ShopDashboard = React.lazy(() => import("./components/ShopDashboard"));

// Legacy cards and counter QRs still encode HashRouter URLs
// (e.g. https://…/#/scan?card=CUST-001). Rewrite them to clean BrowserRouter
// paths before the router reads the location, so already-printed QRs keep
// working on every device.
function normalizeLegacyHashUrl() {
  if (typeof window === "undefined") return;
  try {
    const hash = window.location.hash || "";
    if (!hash.startsWith("#/")) return;
    const target = hash.slice(1);
    const q = target.indexOf("?");
    const pathname = q === -1 ? target : target.slice(0, q);
    const search = q === -1 ? "" : target.slice(q);
    const base = window.location.pathname.replace(/\/+$/, "");
    window.history.replaceState(null, "", (base || "") + pathname + search);
  } catch {
    /* ignore restricted WebView history errors */
  }
}

normalizeLegacyHashUrl();
// Also normalize a legacy link pasted into an already-open tab (hash-only
// navigation does not reload the app).
window.addEventListener("hashchange", normalizeLegacyHashUrl);

function AuthRedirect() {
  const location = useLocation();
  return <Navigate to={`/login?redirect=${encodeURIComponent(location.pathname + location.search)}`} replace />;
}

// Public pages must never wait for session validation: a customer scanning a
// card (or a shop opening its counter QR) can land here while the server is
// still cold-starting, and a "Verifying session..." spinner looks like a
// broken page. Only protected routes gate on the session check.
const PUBLIC_PATHS = new Set([
  "/",
  "/scan",
  "/login",
  "/register",
  "/register-shop",
]);

function AppContent() {
  const navigate = useNavigate();
  const location = useLocation();
  const [currentUser, setCurrentUser] = useState<AuthUser | null>(db.currentUser);
  const [customization, setCustomization] = useState<Customization | null>(null);
  const [dashboardReady, setDashboardReady] = useState(false);
  const handleDashboardReady = useCallback(() => setDashboardReady(true), []);

  // Apply the saved (or system) theme before anything renders.
  useEffect(() => { applyTheme(getInitialTheme()); }, []);

  useEffect(() => {
    setDashboardReady(false);
  }, [currentUser?.id]);

  const loadBranding = useCallback(async () => {
    const cust = await db.getCustomization();
    setCustomization(cust);
    document.title = cust.title || "Mi Advantage";
    // CMS-managed favicon (Branding → Site Favicon); falls back to index.html.
    const iconUrl = (cust.favicon_url || "").trim();
    if (iconUrl) {
      let link = document.querySelector<HTMLLinkElement>("link[rel='icon']");
      if (!link) {
        link = document.createElement("link");
        link.rel = "icon";
        document.head.appendChild(link);
      }
      if (link.href !== iconUrl) link.href = iconUrl;
    }
  }, []);

  // Validate stored session token on mount (in the background so dashboards only show one loader)
  useEffect(() => {
    const validateSession = async () => {
      if (db.currentUser) {
        try {
          const valid = await getSupabase().validateSession();
          if (!valid) {
            db.currentUser = null;
            setCurrentUser(null);
          }
        } catch {
          // Server unreachable — keep local state for offline resilience
        }
      }
    };
    validateSession();
  }, []);

  useEffect(() => { loadBranding(); }, [loadBranding]);

  const handleLoginSuccess = (_role: "admin" | "shop", redirect?: string) => {
    setDashboardReady(false);
    setCurrentUser(db.currentUser);
    navigate(redirect || "/dashboard");
  };

  const handleLogout = async () => {
    await db.logout();
    setDashboardReady(false);
    setCurrentUser(null);
    navigate("/login");
  };

  const requestPath = (() => {
    const p = location.pathname.replace(/\/+$/, "") || "/";
    return p === "/index.html" ? "/" : p;
  })();

  const publicFallback = (
    <CircularLoader fullScreen size="lg" label="Loading…" />
  );

  if (PUBLIC_PATHS.has(requestPath)) {
    return (
      <React.Suspense fallback={publicFallback}>
        <Routes>
          <Route path="/" element={<WelcomePage />} />
          <Route path="/scan" element={<CustomerPortal />} />
          <Route
            path="/login"
            element={
              currentUser ? (
                <Navigate to="/dashboard" replace />
              ) : (
                <LoginPage onLoginSuccess={handleLoginSuccess} />
              )
            }
          />
          <Route path="/register" element={<RegisterPage onRegistered={() => navigate("/login")} />} />
          <Route path="/register-shop" element={<ShopRegistrationPage onRegistered={() => navigate("/login")} />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </React.Suspense>
    );
  }

  if (!currentUser) {
    return (
      <React.Suspense fallback={publicFallback}>
        <Routes>
          <Route path="/" element={<WelcomePage />} />
          <Route path="/scan" element={<CustomerPortal />} />
          <Route path="/login" element={<LoginPage onLoginSuccess={handleLoginSuccess} />} />
          <Route path="/register" element={<RegisterPage onRegistered={() => navigate("/login")} />} />
          <Route path="/register-shop" element={<ShopRegistrationPage onRegistered={() => navigate("/login")} />} />
          <Route path="*" element={<AuthRedirect />} />
        </Routes>
      </React.Suspense>
    );
  }

  const showDashboardLoader = !dashboardReady;

  return (
    <>
      {showDashboardLoader && (
        <div className="fixed inset-0 z-50">
          <CircularLoader
            fullScreen
            size="lg"
            label={currentUser.role === "shop" ? "Loading partner dashboard…" : "Loading dashboard…"}
          />
        </div>
      )}
      <React.Suspense fallback={null}>
        {currentUser.role === "shop" ? (
          <Routes>
            <Route
              path="/dashboard"
              element={
                <ShopDashboard
                  shopUser={currentUser}
                  onLogout={handleLogout}
                  onReady={handleDashboardReady}
                />
              }
            />
            <Route path="/scan" element={<CustomerPortal />} />
            <Route path="*" element={<Navigate to="/dashboard" replace />} />
          </Routes>
        ) : (
          <Routes>
            <Route path="/dashboard" element={<AdminDashboard onCustomizationChange={loadBranding} onLogout={handleLogout} onReady={handleDashboardReady} />} />
            <Route path="/admins" element={<AdminDashboard onCustomizationChange={loadBranding} onLogout={handleLogout} onReady={handleDashboardReady} />} />
            <Route path="/partners" element={<AdminDashboard onCustomizationChange={loadBranding} onLogout={handleLogout} onReady={handleDashboardReady} />} />
            <Route path="/customers" element={<AdminDashboard onCustomizationChange={loadBranding} onLogout={handleLogout} onReady={handleDashboardReady} />} />
            <Route path="/referrers" element={<AdminDashboard onCustomizationChange={loadBranding} onLogout={handleLogout} onReady={handleDashboardReady} />} />
            <Route path="/geolocation" element={<AdminDashboard onCustomizationChange={loadBranding} onLogout={handleLogout} onReady={handleDashboardReady} />} />
            <Route path="/reports" element={<AdminDashboard onCustomizationChange={loadBranding} onLogout={handleLogout} onReady={handleDashboardReady} />} />
            <Route path="/customize" element={<AdminDashboard onCustomizationChange={loadBranding} onLogout={handleLogout} onReady={handleDashboardReady} />} />
            <Route path="/payments" element={<AdminDashboard onCustomizationChange={loadBranding} onLogout={handleLogout} onReady={handleDashboardReady} />} />
            <Route path="/logs" element={<AdminDashboard onCustomizationChange={loadBranding} onLogout={handleLogout} onReady={handleDashboardReady} />} />
            <Route path="/scan" element={<CustomerPortal />} />
            <Route path="*" element={<Navigate to="/dashboard" replace />} />
          </Routes>
        )}
      </React.Suspense>
    </>
  );
}

export default function App() {
  return (
    <AppErrorBoundary>
      <BrowserRouter>
        <NetworkStatusBanner />
        <AppContent />
      </BrowserRouter>
    </AppErrorBoundary>
  );
}
