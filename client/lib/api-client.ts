import type { PublicUser } from "@/shared/types";
import { fetchWithBackendResilience } from "./backend-url";

export const TOKEN_KEY = "ai_bridge_auth_token";
export const REMEMBER_EMAIL_KEY = "ai_bridge_remember_email";
export const REMEMBER_FLAG_KEY = "ai_bridge_remember_flag";

export function safeStorageGet(storage: "local" | "session", key: string): string {
  if (typeof window === "undefined") return "";
  try {
    const store = storage === "local" ? window.localStorage : window.sessionStorage;
    return store.getItem(key) || "";
  } catch {
    return "";
  }
}

export function safeStorageSet(storage: "local" | "session", key: string, value: string): void {
  if (typeof window === "undefined") return;
  try {
    const store = storage === "local" ? window.localStorage : window.sessionStorage;
    store.setItem(key, value);
  } catch {
    // Ignore storage quota/security errors in restricted browser contexts
  }
}

export function safeStorageRemove(storage: "local" | "session", key: string): void {
  if (typeof window === "undefined") return;
  try {
    const store = storage === "local" ? window.localStorage : window.sessionStorage;
    store.removeItem(key);
  } catch {
    // Ignore restricted storage errors
  }
}

let memoryAuthToken = "";

export function getAuthToken(): string {
  return (
    safeStorageGet("local", TOKEN_KEY) ||
    safeStorageGet("session", TOKEN_KEY) ||
    memoryAuthToken
  );
}

export function storeAuthToken(token: string, rememberMe: boolean): void {
  if (typeof window === "undefined" || !token) return;
  memoryAuthToken = token;
  if (rememberMe) {
    safeStorageSet("local", TOKEN_KEY, token);
    safeStorageRemove("session", TOKEN_KEY);
  } else {
    safeStorageSet("session", TOKEN_KEY, token);
    safeStorageRemove("local", TOKEN_KEY);
  }
}

export function clearAuthStorage(): void {
  memoryAuthToken = "";
  if (typeof window === "undefined") return;
  safeStorageRemove("local", TOKEN_KEY);
  safeStorageRemove("session", TOKEN_KEY);
}

let refreshInFlight: Promise<{ token: string; user: PublicUser | null } | null> | null = null;

async function tryRefreshAccessToken(): Promise<{ token: string; user: PublicUser | null } | null> {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    try {
      const res = await fetchWithBackendResilience(
        "/api/auth/refresh",
        {
          method: "POST",
          credentials: "include"
        },
        { primaryRetryDelaysMs: [1500, 3000] }
      );
      if (!res.ok) return null;
      const data = (await res.json().catch(() => ({}))) as {
        token?: string;
        rememberMe?: boolean;
        user?: PublicUser | null;
      };
      if (data.token) {
        storeAuthToken(data.token, Boolean(data.rememberMe));
        return { token: data.token, user: data.user ?? null };
      }
      return null;
    } catch {
      return null;
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

export async function fetchAuthMe(): Promise<{
  authenticated: boolean;
  user: PublicUser | null;
}> {
  const res = await authFetch("/api/auth/me");
  if (!res.ok) return { authenticated: false, user: null };
  const data = (await res.json().catch(() => ({}))) as {
    authenticated?: boolean;
    user?: PublicUser | null;
    hasRefreshSession?: boolean;
  };
  if (data.authenticated && data.user) {
    return { authenticated: true, user: data.user };
  }
  if (data.hasRefreshSession === false) {
    return { authenticated: false, user: null };
  }
  const refreshed = await tryRefreshAccessToken();
  if (refreshed?.user) {
    return { authenticated: true, user: refreshed.user };
  }
  return { authenticated: false, user: null };
}

export async function authFetch(url: string, options: RequestInit = {}): Promise<Response> {
  const buildHeaders = (overrideToken?: string | null) => {
    const headers = new Headers(options.headers || {});
    const token = overrideToken ?? getAuthToken();
    if (token && !headers.has("Authorization")) {
      headers.set("Authorization", `Bearer ${token}`);
    }
    return headers;
  };

  let response = await fetchWithBackendResilience(
    url,
    {
      ...options,
      headers: buildHeaders(),
      credentials: "include"
    },
    { primaryRetryDelaysMs: [1500, 3000, 4500] }
  );

  if (
    response.status === 401 &&
    !url.startsWith("/api/auth/login") &&
    !url.startsWith("/api/auth/register") &&
    !url.startsWith("/api/auth/google") &&
    !url.startsWith("/api/auth/refresh")
  ) {
    const refreshed = await tryRefreshAccessToken();
    if (refreshed?.token) {
      response = await fetchWithBackendResilience(
        url,
        {
          ...options,
          headers: buildHeaders(refreshed.token),
          credentials: "include"
        },
        { primaryRetryDelaysMs: [1500, 3000] }
      );
    } else {
      clearAuthStorage();
    }
  }

  return response;
}
