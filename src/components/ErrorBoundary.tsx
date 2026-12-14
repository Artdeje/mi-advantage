import React from "react";
import { safeSessionGet, safeSessionSet } from "../lib/safeStorage";

function isChunkLoadError(error: Error | null): boolean {
  const msg = String(error?.message || "");
  return (
    error?.name === "ChunkLoadError" ||
    /Failed to fetch dynamically imported module|Importing a module script failed|Loading chunk .* failed|Expected a JavaScript/i.test(msg)
  );
}

function hardRefreshApp() {
  try {
    if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
      navigator.serviceWorker.getRegistrations().then((regs) => {
        regs.forEach((r) => r.active?.postMessage({ type: "CLEAR_CACHES" }));
      }).catch(() => {});
    }
  } catch { /* ignore */ }
  window.location.reload();
}

interface ErrorBoundaryProps {
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
}

export class AdminErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error("AdminDashboard render error:", error, info);
    if (isChunkLoadError(error) && !safeSessionGet("mi_chunk_reload")) {
      safeSessionSet("mi_chunk_reload", "1");
      hardRefreshApp();
    }
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="max-w-lg mx-auto my-16 p-6 bg-white rounded-2xl border border-red-200 shadow-sm text-center">
          <div className="w-12 h-12 rounded-full bg-red-50 text-red-500 flex items-center justify-center mx-auto mb-4 text-2xl">⚠</div>
          <h2 className="text-lg font-bold text-slate-800 mb-2">Dashboard Error</h2>
          <pre className="text-[10px] text-left bg-slate-900 text-slate-200 p-3 rounded-lg overflow-auto max-h-40">{this.state.error?.message || "Unknown error"}</pre>
          <button
            onClick={() => {
              this.setState({ hasError: false, error: null });
              hardRefreshApp();
            }}
            className="mt-4 px-4 py-2 bg-emerald-600 text-white rounded-lg text-xs font-bold cursor-pointer"
          >
            Retry
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

export class AppErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error("Application render error:", error, info);
    if (isChunkLoadError(error) && !safeSessionGet("mi_chunk_reload")) {
      safeSessionSet("mi_chunk_reload", "1");
      hardRefreshApp();
    }
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex items-center justify-center p-4">
          <div className="max-w-md w-full p-6 bg-white dark:bg-slate-900 rounded-2xl border border-red-200 dark:border-red-900 shadow-lg text-center space-y-4">
            <div className="w-12 h-12 rounded-full bg-red-50 dark:bg-red-950/60 text-red-500 flex items-center justify-center mx-auto text-2xl">
              ⚠
            </div>
            <h2 className="text-lg font-bold text-slate-800 dark:text-slate-100">Connection / Load Error</h2>
            {this.state.error?.message && (
              <pre className="text-[10px] text-left bg-slate-900 text-slate-200 p-3 rounded-lg overflow-auto max-h-32">
                {this.state.error.message}
              </pre>
            )}
            <div className="flex gap-2 justify-center">
              <button
                type="button"
                onClick={() => {
                  this.setState({ hasError: false, error: null });
                  hardRefreshApp();
                }}
                className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold uppercase tracking-wider cursor-pointer"
              >
                Reload Page
              </button>
              <a
                href="/"
                className="px-4 py-2 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-xl text-xs font-bold uppercase tracking-wider"
              >
                Home
              </a>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
