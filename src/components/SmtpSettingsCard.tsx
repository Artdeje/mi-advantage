import React, { useCallback, useEffect, useState } from "react";
import { getSupabase } from "../lib/supabaseClient";
import {
  AlertTriangle,
  CheckCircle2,
  Edit,
  Eye,
  EyeOff,
  Lock,
  Mail,
  RefreshCw,
  Trash2,
  X,
} from "./AdminIcons";
import { Copy, Save, Send, Server } from "lucide-react";

type EmailProvider = "smtp" | "brevo" | "resend" | "apps_script";

interface SmtpConfigView {
  configured: boolean;
  enabled: boolean;
  source: "database" | "env" | "none";
  provider: EmailProvider;
  host: string;
  port: number;
  username: string;
  fromEmail: string;
  fromName: string;
  webhookUrl: string;
  hasSavedPassword: boolean;
  hasEnvPassword: boolean;
  passHint: string;
  updatedBy: string;
  updatedAt: string | null;
  decryptError: boolean;
  encryptionKeyConfigured: boolean;
}

const APPS_SCRIPT_SNIPPET = `function doPost(e) {
  var data = JSON.parse(e.postData.contents);
  // Optional secret: replace "YOUR_SECRET" if you set a relay token in Settings
  // if (data.secret !== "YOUR_SECRET") return ContentService.createTextOutput(JSON.stringify({ ok: false, error: "Unauthorized" })).setMimeType(ContentService.MimeType.JSON);
  if (data.action === "ping") {
    return ContentService.createTextOutput(JSON.stringify({ ok: true })).setMimeType(ContentService.MimeType.JSON);
  }
  MailApp.sendEmail({
    to: data.to,
    subject: data.subject,
    htmlBody: data.html,
    name: data.fromName || "Mi Advantage"
  });
  return ContentService.createTextOutput(JSON.stringify({ ok: true })).setMimeType(ContentService.MimeType.JSON);
}`;

const PROVIDER_LABELS: Record<EmailProvider, string> = {
  smtp: "SMTP",
  brevo: "Brevo API (443)",
  resend: "Resend API (443)",
  apps_script: "Gmail Apps Script (443)",
};

export default function SmtpSettingsCard({
  onModalChange,
}: {
  onModalChange?: (open: boolean) => void;
}) {
  const apiBase = import.meta.env.VITE_API_URL || "";
  const [config, setConfig] = useState<SmtpConfigView | null>(null);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<{ type: "ok" | "err"; text: string } | null>(null);
  const [testing, setTesting] = useState(false);

  // Hidden-until-Edit modal state
  const [modalOpen, setModalOpen] = useState(false);
  const [provider, setProvider] = useState<EmailProvider>("smtp");
  const [host, setHost] = useState("smtp.gmail.com");
  const [port, setPort] = useState("587");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPass, setShowPass] = useState(false);
  const [fromEmail, setFromEmail] = useState("");
  const [fromName, setFromName] = useState("Mi Advantage");
  const [webhookUrl, setWebhookUrl] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [testTo, setTestTo] = useState("");
  const [saving, setSaving] = useState(false);
  const [testingModal, setTestingModal] = useState(false);
  const [clearingPass, setClearingPass] = useState(false);
  const [copiedScript, setCopiedScript] = useState(false);
  const [modalNotice, setModalNotice] = useState<{ type: "ok" | "err"; text: string } | null>(null);

  const authHeaders = () => {
    const h: Record<string, string> = { "Content-Type": "application/json" };
    const token = getSupabase().getToken();
    if (token) h.Authorization = `Bearer ${token}`;
    return h;
  };

  const setOpenState = (open: boolean) => {
    setModalOpen(open);
    onModalChange?.(open);
  };

  const loadConfig = useCallback(async () => {
    try {
      const res = await fetch(`${apiBase}/api/db/settings/smtp`, { headers: authHeaders() });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.config) {
        setConfig(data.config);
      }
    } catch {
      /* ignore transient */
    } finally {
      setLoading(false);
    }
  }, [apiBase]);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  const openEditModal = () => {
    setProvider(config?.provider || "smtp");
    setHost(config?.host || "smtp.gmail.com");
    setPort(String(config?.port || 587));
    setUsername(config?.username || "");
    setPassword("");
    setShowPass(false);
    setFromEmail(config?.fromEmail || config?.username || "");
    setFromName(config?.fromName || "Mi Advantage");
    setWebhookUrl(config?.webhookUrl || "");
    setEnabled(config ? Boolean(config.enabled) : true);
    setTestTo(config?.fromEmail || config?.username || "");
    setModalNotice(null);
    setCopiedScript(false);
    setOpenState(true);
  };

  const closeEditModal = () => {
    setPassword("");
    setShowPass(false);
    setModalNotice(null);
    setOpenState(false);
  };

  const handleQuickTest = async () => {
    setNotice(null);
    setTesting(true);
    try {
      const res = await fetch(`${apiBase}/api/db/settings/smtp/test`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({}),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok || !out.ok) {
        setNotice({
          type: "err",
          text: out.error || "Email connection test failed. Click Edit to configure delivery.",
        });
      } else {
        const via =
          out.provider && out.provider !== "smtp"
            ? `${PROVIDER_LABELS[out.provider as EmailProvider] || out.provider}`
            : `${out.host}:${out.port}`;
        setNotice({
          type: "ok",
          text: `Email verified (${via}, from ${out.fromEmail || out.username || "Gmail"}). Ready for live signup OTP emails.`,
        });
      }
    } catch (e: any) {
      setNotice({ type: "err", text: e?.message || "Network error testing email delivery." });
    } finally {
      setTesting(false);
    }
  };

  const handleModalTest = async () => {
    setModalNotice(null);
    setTestingModal(true);
    try {
      const res = await fetch(`${apiBase}/api/db/settings/smtp/test`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({
          provider,
          host: host.trim(),
          port: Number(port) || 587,
          username: username.trim(),
          ...(password.trim() ? { password } : {}),
          fromEmail: fromEmail.trim() || username.trim(),
          fromName: fromName.trim() || "Mi Advantage",
          webhookUrl: webhookUrl.trim(),
          ...(testTo.trim() ? { testTo: testTo.trim() } : {}),
        }),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok || !out.ok) {
        setModalNotice({ type: "err", text: out.error || "Email verification failed." });
      } else {
        const via = provider === "smtp" ? `${out.host}:${out.port}` : PROVIDER_LABELS[provider];
        setModalNotice({
          type: "ok",
          text: out.testEmailSent
            ? `Verified (${via}) and test email delivered to ${testTo.trim()}!`
            : `Email delivery verified cleanly (${via}).`,
        });
      }
    } catch (e: any) {
      setModalNotice({ type: "err", text: e?.message || "Network error testing email." });
    } finally {
      setTestingModal(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setModalNotice(null);
    setNotice(null);
    setSaving(true);
    try {
      const res = await fetch(`${apiBase}/api/db/settings/smtp`, {
        method: "PUT",
        headers: authHeaders(),
        body: JSON.stringify({
          provider,
          host: host.trim(),
          port: Number(port) || 587,
          username: username.trim(),
          ...(password.trim() ? { password } : {}),
          fromEmail: fromEmail.trim() || username.trim(),
          fromName: fromName.trim() || "Mi Advantage",
          webhookUrl: webhookUrl.trim(),
          enabled,
        }),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) {
        setModalNotice({ type: "err", text: out.error || "Failed to save email settings." });
        return;
      }
      if (out.config) setConfig(out.config);
      setNotice({ type: "ok", text: "Email settings saved securely." });
      closeEditModal();
    } catch (e: any) {
      setModalNotice({ type: "err", text: e?.message || "Network error saving email settings." });
    } finally {
      setSaving(false);
    }
  };

  const handleClearPassword = async () => {
    if (!confirm("Remove the saved password / API key from the database?")) return;
    setClearingPass(true);
    setModalNotice(null);
    try {
      const res = await fetch(`${apiBase}/api/db/settings/smtp/password`, {
        method: "DELETE",
        headers: authHeaders(),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) {
        setModalNotice({ type: "err", text: out.error || "Could not remove saved secret." });
        return;
      }
      if (out.config) setConfig(out.config);
      setPassword("");
      setModalNotice({ type: "ok", text: "Saved credential removed." });
    } finally {
      setClearingPass(false);
    }
  };

  const handleCopySnippet = async () => {
    try {
      await navigator.clipboard.writeText(APPS_SCRIPT_SNIPPET);
      setCopiedScript(true);
      setTimeout(() => setCopiedScript(false), 2000);
    } catch {
      /* ignore clipboard deny */
    }
  };

  const busy = saving || testingModal || clearingPass;
  const currentProvider: EmailProvider = config?.provider || "smtp";
  const sameEditingProvider = config?.provider === provider;

  const canVerifyModal =
    provider === "smtp"
      ? Boolean(username.trim())
      : provider === "apps_script"
        ? Boolean(webhookUrl.trim())
        : Boolean((fromEmail.trim() || username.trim()) && (password.trim() || (sameEditingProvider && config?.hasSavedPassword)));

  return (
    <div
      className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm p-6 mt-6"
      id="admin-smtp-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-slate-100 dark:border-slate-800">
        <div className="flex items-center gap-2.5">
          <h3 className="text-base font-bold text-slate-800 dark:text-slate-100 uppercase tracking-wider flex items-center gap-2">
            <Server className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span>Email / SMTP Settings</span>
          </h3>
          {!loading && (
            <span
              className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase border ${
                config?.configured && config.enabled
                  ? "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800"
                  : config?.configured
                    ? "bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-900"
                    : "bg-red-50 text-red-700 border-red-200 dark:bg-red-950/50 dark:text-red-300 dark:border-red-900"
              }`}
            >
              {config?.configured && config.enabled
                ? currentProvider === "smtp"
                  ? "SMTP Ready"
                  : "HTTPS API Ready"
                : config?.configured
                  ? "Paused"
                  : "Not Configured"}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          <button
            id="smtp-test-btn"
            type="button"
            disabled={testing || loading}
            onClick={() => void handleQuickTest()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-bold text-slate-700 dark:text-slate-200 cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${testing ? "animate-spin" : ""}`} />
            <span>{testing ? "Testing…" : "Test Email"}</span>
          </button>
          <button
            id="smtp-edit-btn"
            type="button"
            onClick={openEditModal}
            aria-label="Edit Email Settings"
            title="Edit Email Settings"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer shadow-sm"
          >
            <Edit className="w-3.5 h-3.5" />
            <span>Edit</span>
          </button>
        </div>
      </div>

      {/* Compact read-only summary (no exposed inputs unless Edit is clicked) */}
      <div className="flex flex-wrap gap-2 mt-4 text-xs">
        <span className="px-3 py-1.5 rounded-xl bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 font-semibold text-slate-700 dark:text-slate-200">
          Mode: <span className="font-mono">{PROVIDER_LABELS[currentProvider]}</span>
        </span>
        {currentProvider === "smtp" ? (
          <span className="px-3 py-1.5 rounded-xl bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 font-semibold text-slate-700 dark:text-slate-200">
            Host: <span className="font-mono">{config?.host || "smtp.gmail.com"}:{config?.port || 587}</span>
          </span>
        ) : currentProvider === "apps_script" ? (
          <span className="px-3 py-1.5 rounded-xl bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 font-semibold text-slate-700 dark:text-slate-200 max-w-[260px] truncate">
            Relay: <span className="font-mono">{config?.webhookUrl || "Not set"}</span>
          </span>
        ) : null}
        <span className="px-3 py-1.5 rounded-xl bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 font-semibold text-slate-700 dark:text-slate-200">
          Sender: <span className="font-mono">{config?.fromEmail || config?.username || "Not set"}</span>
        </span>
        <span className="px-3 py-1.5 rounded-xl bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 font-semibold text-slate-700 dark:text-slate-200">
          Auth: <span className="font-mono">{config?.configured ? (config.passHint || "Configured") : "Missing"}</span>
        </span>
      </div>

      {notice && (
        <div
          id="smtp-status-notice"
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

      {/* HIDDEN MODAL FORM — shown ONLY when Edit icon is clicked */}
      {modalOpen && (
        <div
          id="smtp-settings-modal"
          role="dialog"
          aria-modal="true"
          aria-label="Edit Email Settings"
          onClick={() => !busy && closeEditModal()}
          className="fixed inset-0 z-50 bg-slate-900/70 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl max-w-lg w-full max-h-[90vh] overflow-y-auto shadow-2xl p-5 sm:p-6 space-y-4 relative"
          >
            <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-100 dark:border-slate-800">
              <h4 className="text-base font-bold text-slate-800 dark:text-slate-100 flex items-center gap-2">
                <Mail className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                <span>Configure Email Delivery (Signup OTP)</span>
              </h4>
              <button
                type="button"
                onClick={closeEditModal}
                disabled={busy}
                aria-label="Close"
                className="p-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-500 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {modalNotice && (
              <div
                className={`px-3 py-2.5 rounded-xl text-xs font-semibold border flex items-start gap-2 ${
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
                <span className="break-words">{modalNotice.text}</span>
              </div>
            )}

            {/* Delivery Method Selector */}
            <div>
              <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1.5">
                Delivery Provider
              </label>
              <div className="grid grid-cols-2 gap-2">
                {(["apps_script", "brevo", "resend", "smtp"] as EmailProvider[]).map((p) => (
                  <button
                    key={p}
                    id={`smtp-provider-${p}`}
                    type="button"
                    onClick={() => { setProvider(p); setModalNotice(null); }}
                    className={`px-3 py-2 rounded-xl border text-[11px] font-bold text-left transition-all cursor-pointer ${
                      provider === p
                        ? "border-emerald-600 bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300"
                        : "border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800"
                    }`}
                  >
                    {PROVIDER_LABELS[p]}
                  </button>
                ))}
              </div>
            </div>

            {provider === "smtp" && (
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Presets:</span>
                <button
                  type="button"
                  onClick={() => { setHost("smtp.gmail.com"); setPort("587"); }}
                  className="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 text-[11px] font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                >
                  Gmail (587)
                </button>
                <button
                  type="button"
                  onClick={() => { setHost("smtp.gmail.com"); setPort("465"); }}
                  className="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 text-[11px] font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                >
                  Gmail (465 SSL)
                </button>
                <button
                  type="button"
                  onClick={() => { setHost("smtp-relay.brevo.com"); setPort("2525"); }}
                  className="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 text-[11px] font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                >
                  Brevo SMTP (2525)
                </button>
                <button
                  type="button"
                  onClick={() => { setHost("smtp.hostinger.com"); setPort("465"); }}
                  className="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 text-[11px] font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                >
                  Hostinger (465)
                </button>
              </div>
            )}

            <form onSubmit={handleSave} className="space-y-3.5 text-xs">
              {provider === "smtp" && (
                <>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div className="sm:col-span-2">
                      <label className="block font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 mb-1">
                        SMTP Host *
                      </label>
                      <input
                        id="smtp-form-host"
                        type="text"
                        required
                        value={host}
                        onChange={(e) => setHost(e.target.value)}
                        placeholder="smtp.gmail.com"
                        className="w-full px-3.5 py-2 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-xl text-sm font-mono focus:outline-none focus:ring-2 focus:ring-emerald-500"
                      />
                    </div>
                    <div>
                      <label className="block font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 mb-1">
                        Port *
                      </label>
                      <input
                        id="smtp-form-port"
                        type="number"
                        min={1}
                        max={65535}
                        required
                        value={port}
                        onChange={(e) => setPort(e.target.value)}
                        placeholder="587"
                        className="w-full px-3.5 py-2 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-xl text-sm font-mono focus:outline-none focus:ring-2 focus:ring-emerald-500"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 mb-1">
                        SMTP Username / Email *
                      </label>
                      <input
                        id="smtp-form-username"
                        type="email"
                        required
                        value={username}
                        onChange={(e) => setUsername(e.target.value)}
                        placeholder="noreply@yourdomain.com"
                        className="w-full px-3.5 py-2 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                      />
                    </div>
                    <div>
                      <label className="block font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 mb-1">
                        Password / App Password
                      </label>
                      <div className="relative">
                        <Lock className="absolute left-3 top-2.5 w-4 h-4 text-slate-400" />
                        <input
                          id="smtp-form-password"
                          type={showPass ? "text" : "password"}
                          autoComplete="new-password"
                          value={password}
                          onChange={(e) => setPassword(e.target.value)}
                          placeholder={sameEditingProvider && config?.hasSavedPassword ? `Saved (${config.passHint})` : "16-char Gmail App Password"}
                          className="w-full pl-9 pr-9 py-2 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-xl text-sm font-mono focus:outline-none focus:ring-2 focus:ring-emerald-500"
                        />
                        <button
                          type="button"
                          onClick={() => setShowPass((v) => !v)}
                          aria-label={showPass ? "Hide password" : "Show password"}
                          className="absolute right-2.5 top-2 text-slate-400 hover:text-slate-600 cursor-pointer"
                        >
                          {showPass ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                        </button>
                      </div>
                    </div>
                  </div>
                </>
              )}

              {provider === "apps_script" && (
                <>
                  <div>
                    <label className="block font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 mb-1">
                      Apps Script Web App URL *
                    </label>
                    <input
                      id="smtp-form-webhook-url"
                      type="url"
                      required
                      value={webhookUrl}
                      onChange={(e) => setWebhookUrl(e.target.value)}
                      placeholder="https://script.google.com/macros/s/.../exec"
                      className="w-full px-3.5 py-2 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-xl text-sm font-mono focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    />
                  </div>
                  <div>
                    <label className="block font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 mb-1">
                      Optional Relay Secret
                    </label>
                    <div className="relative">
                      <Lock className="absolute left-3 top-2.5 w-4 h-4 text-slate-400" />
                      <input
                        id="smtp-form-password"
                        type={showPass ? "text" : "password"}
                        autoComplete="new-password"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder={sameEditingProvider && config?.hasSavedPassword ? `Saved (${config.passHint})` : "Optional shared secret token"}
                        className="w-full pl-9 pr-9 py-2 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-xl text-sm font-mono focus:outline-none focus:ring-2 focus:ring-emerald-500"
                      />
                      <button
                        type="button"
                        onClick={() => setShowPass((v) => !v)}
                        aria-label={showPass ? "Hide secret" : "Show secret"}
                        className="absolute right-2.5 top-2 text-slate-400 hover:text-slate-600 cursor-pointer"
                      >
                        {showPass ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                      </button>
                    </div>
                  </div>
                  <div className="rounded-xl bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 p-3 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold uppercase tracking-wider text-[10px] text-slate-500">
                        Google Apps Script (script.google.com)
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleCopySnippet()}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-[10px] font-bold text-emerald-700 dark:text-emerald-300 cursor-pointer"
                      >
                        <Copy className="w-3 h-3" />
                        <span>{copiedScript ? "Copied" : "Copy Script"}</span>
                      </button>
                    </div>
                    <pre className="text-[10px] font-mono text-slate-600 dark:text-slate-300 overflow-x-auto leading-snug max-h-28">
                      {APPS_SCRIPT_SNIPPET}
                    </pre>
                  </div>
                </>
              )}

              {(provider === "brevo" || provider === "resend") && (
                <div>
                  <label className="block font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 mb-1">
                    {provider === "brevo" ? "Brevo v3 API Key *" : "Resend API Key *"}
                  </label>
                  <div className="relative">
                    <Lock className="absolute left-3 top-2.5 w-4 h-4 text-slate-400" />
                    <input
                      id="smtp-form-password"
                      type={showPass ? "text" : "password"}
                      autoComplete="new-password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder={
                        sameEditingProvider && config?.hasSavedPassword
                          ? `Saved (${config.passHint})`
                          : provider === "brevo"
                            ? "xkeysib-..."
                            : "re_..."
                      }
                      className="w-full pl-9 pr-9 py-2 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-xl text-sm font-mono focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPass((v) => !v)}
                      aria-label={showPass ? "Hide API key" : "Show API key"}
                      className="absolute right-2.5 top-2 text-slate-400 hover:text-slate-600 cursor-pointer"
                    >
                      {showPass ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 mb-1">
                    {provider === "brevo" || provider === "resend" ? "Verified From Email *" : "From Email"}
                  </label>
                  <input
                    id="smtp-form-from"
                    type="email"
                    required={provider === "brevo" || provider === "resend"}
                    value={fromEmail}
                    onChange={(e) => setFromEmail(e.target.value)}
                    placeholder="artdeje1@gmail.com"
                    className="w-full px-3.5 py-2 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                </div>
                <div>
                  <label className="block font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 mb-1">
                    Sender Name
                  </label>
                  <input
                    type="text"
                    value={fromName}
                    onChange={(e) => setFromName(e.target.value)}
                    placeholder="Mi Advantage"
                    className="w-full px-3.5 py-2 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                </div>
              </div>

              <div className="flex items-center justify-between gap-3 p-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/40">
                <span className="font-bold text-slate-700 dark:text-slate-200">
                  Enable Outbound OTP Emails
                </span>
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

              {/* Optional Send Test Email row */}
              <div className="flex flex-col sm:flex-row gap-2 pt-1">
                <input
                  id="smtp-form-test-to"
                  type="email"
                  value={testTo}
                  onChange={(e) => setTestTo(e.target.value)}
                  placeholder="Recipient for test email (optional)"
                  className="flex-1 px-3 py-2 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-xl text-xs focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
                <button
                  type="button"
                  disabled={busy || !canVerifyModal}
                  onClick={() => void handleModalTest()}
                  className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-bold text-slate-700 dark:text-slate-200 cursor-pointer disabled:opacity-40"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>{testingModal ? "Testing…" : testTo.trim() ? "Verify & Send Test" : "Verify"}</span>
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-3 border-t border-slate-100 dark:border-slate-800">
                <button
                  id="smtp-form-save-btn"
                  type="submit"
                  disabled={busy}
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>{saving ? "Saving…" : "Save Email Settings"}</span>
                </button>
                <button
                  type="button"
                  onClick={closeEditModal}
                  disabled={busy}
                  className="px-4 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-xs font-bold cursor-pointer"
                >
                  Cancel
                </button>
                {config?.hasSavedPassword && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleClearPassword()}
                    className="sm:ml-auto inline-flex items-center gap-1 px-3 py-2.5 rounded-xl border border-red-200 dark:border-red-900 bg-red-50/70 dark:bg-red-950/40 text-red-600 dark:text-red-400 text-xs font-bold cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Clear Saved Secret</span>
                  </button>
                )}
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
