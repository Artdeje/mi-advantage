// Safe storage wrappers for restricted mobile browsers, private browsing, and
// embedded social WebViews (WhatsApp, Instagram, Facebook) where localStorage /
// sessionStorage access or JSON parsing can throw SecurityError or QuotaExceededError.

const memoryLocal = new Map<string, string>();
const memorySession = new Map<string, string>();

export function safeGetItem(key: string): string | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      const val = window.localStorage.getItem(key);
      if (val !== null) return val;
    }
  } catch {
    /* storage blocked — fall back to memory */
  }
  return memoryLocal.has(key) ? (memoryLocal.get(key) as string) : null;
}

export function safeSetItem(key: string, value: string): void {
  memoryLocal.set(key, value);
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(key, value);
    }
  } catch {
    /* storage full or blocked — memory copy still keeps session alive */
  }
}

export function safeRemoveItem(key: string): void {
  memoryLocal.delete(key);
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.removeItem(key);
    }
  } catch {
    /* ignore */
  }
}

export function safeGetJson<T>(key: string): T | null {
  const raw = safeGetItem(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    safeRemoveItem(key);
    return null;
  }
}

export function safeSetJson(key: string, value: unknown): void {
  try {
    safeSetItem(key, JSON.stringify(value));
  } catch {
    /* ignore serialization failure */
  }
}

export function safeSessionGet(key: string): string | null {
  try {
    if (typeof window !== "undefined" && window.sessionStorage) {
      const val = window.sessionStorage.getItem(key);
      if (val !== null) return val;
    }
  } catch {
    /* ignore */
  }
  return memorySession.has(key) ? (memorySession.get(key) as string) : null;
}

export function safeSessionSet(key: string, value: string): void {
  memorySession.set(key, value);
  try {
    if (typeof window !== "undefined" && window.sessionStorage) {
      window.sessionStorage.setItem(key, value);
    }
  } catch {
    /* ignore */
  }
}

export function safeSessionRemove(key: string): void {
  memorySession.delete(key);
  try {
    if (typeof window !== "undefined" && window.sessionStorage) {
      window.sessionStorage.removeItem(key);
    }
  } catch {
    /* ignore */
  }
}
