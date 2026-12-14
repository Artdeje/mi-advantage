const API_BASE =
  (typeof import.meta !== "undefined" && (import.meta as any).env?.VITE_API_URL) || "";
const TOKEN_KEY = "mi_auth_token";

async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit = {},
  timeoutMs = 15000,
): Promise<Response> {
  if (typeof AbortController === "undefined" || init.signal) {
    return fetch(input, init);
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

export interface ApiResponse<T> {
  data: T | null;
  error: { message: string } | null;
}

class ApiClient {
  private baseUrl: string;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl;
  }

  // --- Token management ---
  setToken(token: string) {
    localStorage.setItem(TOKEN_KEY, token);
  }
  getToken(): string | null {
    return localStorage.getItem(TOKEN_KEY);
  }
  clearToken() {
    localStorage.removeItem(TOKEN_KEY);
  }

  private authHeaders(): Record<string, string> {
    const token = this.getToken();
    if (token) return { Authorization: `Bearer ${token}` };
    return {};
  }

  from(table: string) {
    return new QueryBuilder(this.baseUrl, table, this.authHeaders.bind(this));
  }

  // Raw authenticated GET for non-table endpoints (e.g. /api/db/partners).
  async get<T>(path: string): Promise<ApiResponse<T>> {
    try {
      const res = await fetchWithTimeout(
        `${this.baseUrl}${path}`,
        { headers: this.authHeaders(), cache: "no-store" },
        15000,
      );
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        return { data: null, error: { message: body.error || res.statusText } };
      }
      return { data: (await res.json()) as T, error: null };
    } catch (err: any) {
      const msg =
        err?.name === "AbortError"
          ? "Request timed out. Check your connection and try again."
          : err?.message || "Request failed";
      return { data: null, error: { message: msg } };
    }
  }

  // Generic server endpoint call (Bearer-protected) — used for non-table
  // routes.
  async post(path: string, body?: unknown): Promise<{ ok: boolean; data: any }> {
    const res = await fetchWithTimeout(
      `${this.baseUrl}${path}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...this.authHeaders() },
        body: JSON.stringify(body ?? {}),
      },
      30000,
    );
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, data };
  }

  // --- Auth endpoints (server-side session) ---
  async login(email: string, password: string) {
    const res = await fetchWithTimeout(
      `${this.baseUrl}/api/db/auth/login`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password }),
      },
      20000,
    );
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        data: null,
        error: body as { error: string; code?: string; userType?: string },
      };
    }
    // Store the session token
    this.setToken(body.token);
    return {
      data: body as { token: string; user: any },
      error: null,
    };
  }

  async logout() {
    try {
      await fetchWithTimeout(
        `${this.baseUrl}/api/db/auth/logout`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...this.authHeaders(),
          },
        },
        6000,
      );
    } catch { /* safe */ }
    this.clearToken();
  }

  // Validate the stored token against the lightweight auth endpoint (no DB
  // round-trips — the heavy /api/db/test table sweep took seconds per call).
  // Network failure or slow mobile handshakes return TRUE (offline resilience):
  // an unreachable server is not proof of an expired session.
  async validateSession(): Promise<boolean> {
    const token = this.getToken();
    if (!token) return false;
    try {
      const res = await fetchWithTimeout(
        `${this.baseUrl}/api/db/auth/validate`,
        { headers: this.authHeaders(), cache: "no-store" },
        6000,
      );
      // Only treat explicit 401/403 as an expired/invalid session; transient
      // 5xx/429/proxy hiccups must not kick an active user back to /login.
      if (res.status === 401 || res.status === 403) return false;
      return true;
    } catch {
      return true;
    }
  }

  // --- Public shop self-registration (server hashes password & emails OTP) ---
  async registerShop(payload: {
    shop_name: string;
    email: string;
    password: string;
    contract?: string;
    rdb_certificate?: string;
    business_type?: string;
    discount_scope?: string;
    location?: string;
    description?: string;
  }) {
    const res = await fetchWithTimeout(
      `${this.baseUrl}/api/db/auth/register-shop`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
      30000,
    );
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, emailSent: false, error: body.error || "Shop registration failed" };
    return { ok: true, emailSent: Boolean(body.emailSent), error: null as string | null };
  }

  // --- Geolocation / Rwandan Cities ---
  async getLocations(includeAll = false) {
    const qs = includeAll ? "?all=true" : "";
    const res = await fetchWithTimeout(
      `${this.baseUrl}/api/db/locations${qs}`,
      { headers: includeAll ? this.authHeaders() : {}, cache: "no-store" },
      15000,
    );
    const body = await res.json().catch(() => []);
    if (!res.ok || !Array.isArray(body)) return [];
    return body;
  }

  async createLocation(payload: { name: string; province?: string; is_active?: boolean }) {
    const res = await fetchWithTimeout(
      `${this.baseUrl}/api/db/locations`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...this.authHeaders() },
        body: JSON.stringify(payload),
      },
      15000,
    );
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return { location: null, error: body.error || "Failed to add city." };
    return { location: body, error: null as string | null };
  }

  async updateLocation(id: string, payload: { name?: string; province?: string; is_active?: boolean }) {
    const res = await fetchWithTimeout(
      `${this.baseUrl}/api/db/locations/${encodeURIComponent(id)}`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json", ...this.authHeaders() },
        body: JSON.stringify(payload),
      },
      15000,
    );
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return { location: null, error: body.error || "Failed to update city." };
    return { location: body, error: null as string | null };
  }

  async deleteLocation(id: string) {
    const res = await fetchWithTimeout(
      `${this.baseUrl}/api/db/locations/${encodeURIComponent(id)}`,
      {
        method: "DELETE",
        headers: { ...this.authHeaders() },
      },
      15000,
    );
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return { success: false, error: body.error || "Failed to delete city." };
    return { success: true, error: null as string | null };
  }

  // --- Public resend signup verification OTP (server-side only) ---
  async resendVerification(email: string, userType: "admin" | "shop") {
    const res = await fetchWithTimeout(
      `${this.baseUrl}/api/db/auth/resend-verification`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, userType }),
      },
      20000,
    );
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        ok: false,
        emailSent: false,
        error: body.error || "Could not resend verification code",
      };
    }
    return {
      ok: true,
      emailSent: Boolean(body.emailSent),
      error: null as string | null,
    };
  }

  // --- Authenticated password change (admin/manager or shop) ---
  async changePassword(currentPassword: string, newPassword: string) {
    const res = await fetchWithTimeout(
      `${this.baseUrl}/api/db/auth/change-password`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...this.authHeaders() },
        body: JSON.stringify({ currentPassword, newPassword }),
      },
      20000,
    );
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, error: body.error || "Password change failed" };
    return { ok: true, error: null as string | null };
  }

  // --- Server-side card PIN verification (returns short-lived signed pin_token) ---
  async verifyCardPin(qrCode: string, pin: string) {
    const res = await fetchWithTimeout(
      `${this.baseUrl}/api/db/auth/verify-card-pin`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...this.authHeaders() },
        body: JSON.stringify({ qr_code: qrCode, pin }),
      },
      15000,
    );
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return { valid: false, pinToken: null as string | null, error: body.error || "Incorrect PIN." };
    return { valid: true, pinToken: (body.pin_token as string) || null, error: null as string | null };
  }

  // --- Public validated guest checkout sale ---
  async createGuestSale(payload: {
    shop_id: string;
    customer_id?: string;
    qr_code?: string;
    amount_before_discount: number;
    pin?: string;
    pin_token?: string;
  }) {
    const res = await fetchWithTimeout(
      `${this.baseUrl}/api/db/auth/guest-sale`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
      20000,
    );
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return { sale: null as any, error: body.error || "Checkout failed" };
    return { sale: body.sale as any, error: null as string | null };
  }

  // Placeholder for Supabase Auth compatibility (unused in MySQL mode)
  auth = {
    signUp: async (_opts: any) => ({ data: null, error: null }),
    signOut: async () => { this.clearToken(); return { error: null }; },
  };
}

class QueryBuilder {
  private baseUrl: string;
  private table: string;
  private getAuthHeaders: () => Record<string, string>;
  private filters: [string, string, any][] = [];
  private ilikeFilters: [string, any][] = [];
  private inFilters: [string, any[]][] = [];
  // Comparison filters used by incremental polling (created_at_gt, etc.).
  private compareFilters: [string, string, any][] = [];
  private orderCol: string | null = null;
  private orderAsc = true;
  private limitCount: number | null = null;
  private rangeFrom: number | null = null;
  private rangeTo: number | null = null;
  private singleMode = false;
  private selectCols = "*";
  private operation: "select" | "insert" | "update" | "delete" | "upsert" = "select";
  private body: any = null;
  private returnResult = false;

  constructor(baseUrl: string, table: string, getAuthHeaders: () => Record<string, string>) {
    this.baseUrl = baseUrl;
    this.table = table;
    this.getAuthHeaders = getAuthHeaders;
  }

  select(cols = "*"): this {
    this.selectCols = cols;
    if (this.operation !== "select") {
      this.returnResult = true;
    } else {
      this.operation = "select";
    }
    return this;
  }

  insert(rows: any[]): this {
    this.operation = "insert";
    this.body = rows;
    return this;
  }

  update(data: any): this {
    this.operation = "update";
    this.body = data;
    return this;
  }

  delete(): this {
    this.operation = "delete";
    return this;
  }

  upsert(rows: any[], _opts?: { onConflict?: string }): this {
    this.operation = "upsert";
    this.body = rows;
    return this;
  }

  eq(col: string, val: any): this {
    this.filters.push(["eq", col, val]);
    return this;
  }

  ilike(col: string, val: any): this {
    this.ilikeFilters.push([col, val]);
    return this;
  }

  in(col: string, vals: any[]): this {
    this.inFilters.push([col, vals]);
    return this;
  }

  gt(col: string, val: any): this {
    this.compareFilters.push(["gt", col, val]);
    return this;
  }

  gte(col: string, val: any): this {
    this.compareFilters.push(["gte", col, val]);
    return this;
  }

  lt(col: string, val: any): this {
    this.compareFilters.push(["lt", col, val]);
    return this;
  }

  lte(col: string, val: any): this {
    this.compareFilters.push(["lte", col, val]);
    return this;
  }

  order(col: string, opts: { ascending: boolean }): this {
    this.orderCol = col;
    this.orderAsc = opts.ascending;
    return this;
  }

  limit(n: number): this {
    this.limitCount = n;
    return this;
  }

  // Inclusive row range (PostgREST). Lets callers page past the 1000-row cap.
  range(from: number, to: number): this {
    this.rangeFrom = from;
    this.rangeTo = to;
    return this;
  }

  single(): this {
    this.singleMode = true;
    return this;
  }

  maybeSingle(): this {
    this.singleMode = true;
    return this;
  }

  async then<TResult>(
    resolve: (result: ApiResponse<any>) => TResult,
  ): Promise<TResult> {
    try {
      const result = await this.execute();
      return resolve(result);
    } catch (err: any) {
      return resolve({ data: null, error: { message: err?.message || "Request failed" } });
    }
  }

  private async execute(): Promise<ApiResponse<any>> {
    const headers = {
      "Content-Type": "application/json",
      ...this.getAuthHeaders(),
    };

    // INSERT
    if (this.operation === "insert") {
      const res = await fetchWithTimeout(
        `${this.baseUrl}/api/db/${this.table}`,
        {
          method: "POST",
          headers,
          body: JSON.stringify(this.body),
        },
        25000,
      );
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.statusText }));
        return { data: null, error: { message: err.error || "Insert failed" } };
      }
      return { data: null, error: null };
    }

    // UPSERT
    if (this.operation === "upsert") {
      const res = await fetchWithTimeout(
        `${this.baseUrl}/api/db/${this.table}/upsert`,
        {
          method: "POST",
          headers,
          body: JSON.stringify(this.body),
        },
        25000,
      );
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.statusText }));
        return { data: null, error: { message: err.error || "Upsert failed" } };
      }
      return { data: null, error: null };
    }

    // UPDATE with .eq()
    if (this.operation === "update") {
      // Batch update with .in()
      if (this.inFilters.length > 0) {
        const [col, ids] = this.inFilters[0];
        if (col === "id") {
          const res = await fetchWithTimeout(
            `${this.baseUrl}/api/db/batch-update/${this.table}`,
            {
              method: "POST",
              headers,
              body: JSON.stringify({ ids, data: this.body }),
            },
            25000,
          );
          if (!res.ok) {
            const err = await res.json().catch(() => ({ error: res.statusText }));
            return { data: null, error: { message: err.error || "Batch update failed" } };
          }
          return { data: null, error: null };
        }
      }

      // Single row update by id
      const idFilter = this.filters.find(([op, col]) => op === "eq" && col === "id");
      if (idFilter) {
        const id = idFilter[2];
        const res = await fetchWithTimeout(
          `${this.baseUrl}/api/db/${this.table}/${id}`,
          {
            method: "PUT",
            headers,
            body: JSON.stringify(this.body),
          },
          25000,
        );
        if (!res.ok) {
          const err = await res.json().catch(() => ({ error: res.statusText }));
          return { data: null, error: { message: err.error || "Update failed" } };
        }
        const data = await res.json();
        return { data, error: null };
      }

      // Update by non-id filter
      if (this.filters.length > 0) {
        const filters: Record<string, any> = {};
        for (const [, col, val] of this.filters) {
          filters[col] = val;
        }
        const res = await fetchWithTimeout(
          `${this.baseUrl}/api/db/${this.table}`,
          {
            method: "PUT",
            headers,
            body: JSON.stringify({ data: this.body, filters }),
          },
          25000,
        );
        if (!res.ok) {
          const err = await res.json().catch(() => ({ error: res.statusText }));
          return { data: null, error: { message: err.error || "Update failed" } };
        }
        return { data: null, error: null };
      }
    }

    // DELETE
    if (this.operation === "delete") {
      const idFilter = this.filters.find(([op, col]) => op === "eq" && col === "id");
      if (idFilter) {
        const id = idFilter[2];
        const res = await fetchWithTimeout(
          `${this.baseUrl}/api/db/${this.table}/${id}`,
          {
            method: "DELETE",
            headers: this.getAuthHeaders(),
          },
          20000,
        );
        if (!res.ok) {
          const err = await res.json().catch(() => ({ error: res.statusText }));
          return { data: null, error: { message: err.error || "Delete failed" } };
        }
        return { data: null, error: null };
      }
    }

    // SELECT - build query string
    const params = new URLSearchParams();

    for (const [, col, val] of this.filters) {
      params.set(col, String(val));
    }

    for (const [col, val] of this.ilikeFilters) {
      params.set(`${col}_ilike`, String(val));
    }

    for (const [op, col, val] of this.compareFilters) {
      params.set(`${col}_${op}`, String(val));
    }

    // Column projection: keeps heavy fields (base64 logos, contracts) out of
    // the 2-second polling payloads.
    if (this.selectCols && this.selectCols !== "*") {
      params.set("select", this.selectCols);
    }

    if (this.orderCol) {
      params.set("order", this.orderCol);
      params.set("ascending", String(this.orderAsc));
    }

    if (this.limitCount !== null) {
      params.set("limit", String(this.limitCount));
    }

    if (this.rangeFrom !== null && this.rangeTo !== null) {
      params.set("offset", String(this.rangeFrom));
      params.set("limit", String(this.rangeTo - this.rangeFrom + 1));
    }

    if (this.singleMode) {
      params.set("single", "true");
    }

    const qs = params.toString();
    const url = `${this.baseUrl}/api/db/${this.table}${qs ? "?" + qs : ""}`;

    const res = await fetchWithTimeout(
      url,
      { headers: this.getAuthHeaders(), cache: "no-store" },
      15000,
    );
    if (!res.ok) {
      // A 304 (Not Modified) is not an error — the browser cache revalidated
      // the request. Re-fetch it with the cache bypassed so the caller still
      // gets the rows instead of an empty list.
      if (res.status === 304) {
        try {
          const retry = await fetchWithTimeout(
            url,
            {
              headers: { ...this.getAuthHeaders(), "Cache-Control": "no-cache" },
              cache: "reload",
            },
            15000,
          );
          if (retry.ok) {
            const retryData = await retry.json();
            return this.singleMode
              ? { data: retryData || null, error: null }
              : { data: retryData, error: null };
          }
        } catch {
          /* fall through to the generic error below */
        }
      }
      const err = await res.json().catch(() => ({ error: res.statusText }));
      return { data: null, error: { message: err.error || "Query failed" } };
    }

    const data = await res.json();

    if (this.singleMode) {
      return { data: data || null, error: null };
    }

    return { data, error: null };
  }
}

// --- Singleton client ---
let _client = new ApiClient(API_BASE);

export const getSupabase = (): ApiClient => _client;

export const updateSupabaseClient = (
  _url: string,
  _key: string,
): { url: string; key: string } => {
  return { url: _url, key: _key };
};

export const resetSupabaseClient = (): { url: string; key: string } => {
  _client = new ApiClient(API_BASE);
  return { url: "", key: "" };
};
