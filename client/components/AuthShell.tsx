"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type FormEvent, type MouseEvent } from "react";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  ArrowRight,
  Camera,
  Eye,
  EyeOff,
  Headphones,
  Loader2,
  ShieldCheck
} from "lucide-react";
import { FcGoogle } from "./BrandSvgIcons";
import type { PublicUser } from "@/shared/types";
import {
  REMEMBER_EMAIL_KEY,
  REMEMBER_FLAG_KEY,
  safeStorageGet,
  safeStorageRemove,
  safeStorageSet,
  storeAuthToken
} from "../lib/api-client";
import {
  type BackendPreferenceMode,
  apiUrl,
  fetchWithBackendResilience,
  getActiveFailoverBackendBase,
  getFallbackBackendUrl,
  getStoredBackendPreference,
  isCombinedSelfHostedLocation,
  setActiveFailoverBackendBase,
  setStoredBackendPreference
} from "../lib/backend-url";
import {
  formatFirebaseGoogleError,
  preloadFirebaseGoogleAuth,
  resetFirebaseConfigCache,
  signInWithGooglePopup
} from "../lib/firebase-client";
import { BrandLogo } from "./BrandLogo";

export type AuthMode = "login" | "register" | "forgot" | "reset";

interface AuthShellProps {
  initialMode?: AuthMode;
  initialToken?: string;
}

type FieldErrors = Partial<
  Record<"fullName" | "email" | "password" | "confirmPassword", string>
>;

interface ValidationDetail {
  path?: string;
  message?: string;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function parseModeFromLocation(search: string): { mode: AuthMode; token: string } {
  const params = new URLSearchParams(search);
  const modeParam = (params.get("mode") || "").trim().toLowerCase();
  const token = (params.get("token") || "").trim();
  if (token) return { mode: "reset", token };
  if (modeParam === "register") return { mode: "register", token: "" };
  if (modeParam === "forgot") return { mode: "forgot", token: "" };
  if (modeParam === "reset") return { mode: "reset", token: "" };
  return { mode: "login", token: "" };
}

function shouldHandleClientNav(e: MouseEvent<HTMLAnchorElement>): boolean {
  return !(e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0);
}

export function AuthShell({ initialMode = "login", initialToken = "" }: AuthShellProps) {
  const router = useRouter();
  const queryClient = useQueryClient();

  const resolvedInitialMode: AuthMode = initialToken ? "reset" : initialMode;

  const [mode, setMode] = useState<AuthMode>(resolvedInitialMode);
  const [activeResetToken, setActiveResetToken] = useState<string>(initialToken);
  const [rememberMe, setRememberMe] = useState<boolean>(true);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [isGoogleSubmitting, setIsGoogleSubmitting] = useState<boolean>(false);
  const [googleAuthAvailable, setGoogleAuthAvailable] = useState<boolean>(true);
  const [showPass, setShowPass] = useState<boolean>(false);
  const [showConfirmPass, setShowConfirmPass] = useState<boolean>(false);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [statusMsg, setStatusMsg] = useState<{
    type: "error" | "success" | "info";
    text: string;
    previewUrl?: string;
    resetUrl?: string;
  } | null>(null);
  const [tokenValidState, setTokenValidState] = useState<"checking" | "valid" | "invalid">(
    resolvedInitialMode === "reset" ? (initialToken ? "checking" : "invalid") : "valid"
  );
  const [backendPref, setBackendPref] = useState<BackendPreferenceMode>("auto");
  const [isSelfHostedHost, setIsSelfHostedHost] = useState<boolean>(false);
  const [serverConnState, setServerConnState] = useState<
    "checking" | "online" | "fallback" | "waking"
  >("checking");

  // Uncontrolled input refs preserve text typed even before hydration completes
  const loginEmailRef = useRef<HTMLInputElement | null>(null);
  const loginPasswordRef = useRef<HTMLInputElement | null>(null);
  const regNameRef = useRef<HTMLInputElement | null>(null);
  const regEmailRef = useRef<HTMLInputElement | null>(null);
  const regPasswordRef = useRef<HTMLInputElement | null>(null);
  const forgotEmailRef = useRef<HTMLInputElement | null>(null);
  const resetPasswordRef = useRef<HTMLInputElement | null>(null);
  const resetConfirmRef = useRef<HTMLInputElement | null>(null);

  const clearFieldError = useCallback((field: keyof FieldErrors) => {
    setFieldErrors((prev) => {
      if (!prev[field]) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  }, []);

  const probeBackendHealth = useCallback(async () => {
    setServerConnState("checking");
    try {
      const res = await fetchWithBackendResilience(
        "/api/health?warm=1",
        { method: "GET", cache: "no-store" },
        { primaryRetryDelaysMs: [1500], attemptTimeoutMs: 7000 }
      );
      if (res.ok) {
        setServerConnState(getActiveFailoverBackendBase() !== null ? "fallback" : "online");
      } else {
        setServerConnState("waking");
      }
    } catch {
      setServerConnState("waking");
    }
  }, []);

  const handleBackendPreferenceChange = useCallback(
    (nextPref: BackendPreferenceMode) => {
      setBackendPref(nextPref);
      setStoredBackendPreference(nextPref);
      setActiveFailoverBackendBase(null);
      resetFirebaseConfigCache();
      setStatusMsg(null);
      void preloadFirebaseGoogleAuth().then((enabled) => {
        setGoogleAuthAvailable(enabled);
      });
      void probeBackendHealth();
    },
    [probeBackendHealth]
  );

  // Load saved remember-me & server preference once on mount, and pre-wake backend quietly
  useEffect(() => {
    setBackendPref(getStoredBackendPreference());
    setIsSelfHostedHost(isCombinedSelfHostedLocation());

    const savedEmail = safeStorageGet("local", REMEMBER_EMAIL_KEY);
    const savedRememberFlag = safeStorageGet("local", REMEMBER_FLAG_KEY);
    if (savedRememberFlag === "false") {
      setRememberMe(false);
    }
    if (savedEmail) {
      if (loginEmailRef.current && !loginEmailRef.current.value) {
        loginEmailRef.current.value = savedEmail;
      }
      if (forgotEmailRef.current && !forgotEmailRef.current.value) {
        forgotEmailRef.current.value = savedEmail;
      }
    }
    void probeBackendHealth();
    preloadFirebaseGoogleAuth().then((enabled) => {
      setGoogleAuthAvailable(enabled);
    });
  }, [probeBackendHealth]);

  // Sync if server props change (e.g. client Link navigation to /auth?mode=...)
  useEffect(() => {
    const nextMode: AuthMode = initialToken ? "reset" : initialMode;
    setMode(nextMode);
    setActiveResetToken(initialToken);
    setFieldErrors({});
    setStatusMsg(null);
    if (nextMode === "reset") {
      setTokenValidState(initialToken ? "checking" : "invalid");
    }
  }, [initialMode, initialToken]);

  // Support browser Back/Forward across history.pushState mode transitions
  useEffect(() => {
    const onPopState = () => {
      const parsed = parseModeFromLocation(window.location.search);
      setMode(parsed.mode);
      setActiveResetToken(parsed.token);
      setFieldErrors({});
      setStatusMsg(null);
      setShowPass(false);
      setShowConfirmPass(false);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  // Verify reset token when in reset mode
  useEffect(() => {
    if (mode !== "reset") return;
    const tok = activeResetToken.trim();
    if (!tok) {
      setTokenValidState("invalid");
      return;
    }
    let active = true;
    setTokenValidState("checking");
    fetchWithBackendResilience(`/api/auth/verify-reset-token?token=${encodeURIComponent(tok)}`)
      .then((res) => res.json())
      .then((data: { valid?: boolean; error?: string }) => {
        if (!active) return;
        if (data.valid) {
          setTokenValidState("valid");
        } else {
          setTokenValidState("invalid");
          setStatusMsg({ type: "error", text: data.error || "Invalid or expired reset link." });
        }
      })
      .catch(() => {
        if (active) setTokenValidState("invalid");
      });
    return () => {
      active = false;
    };
  }, [mode, activeResetToken]);

  const switchMode = useCallback((nextMode: AuthMode) => {
    const currentEmail =
      loginEmailRef.current?.value.trim() || regEmailRef.current?.value.trim() || "";

    if (nextMode !== "reset") {
      setActiveResetToken("");
    }
    setMode(nextMode);
    setFieldErrors({});
    setStatusMsg(null);
    setShowPass(false);
    setShowConfirmPass(false);

    if (typeof window !== "undefined") {
      const nextUrl = `/auth?mode=${nextMode}`;
      if (`${window.location.pathname}${window.location.search}` !== nextUrl) {
        window.history.pushState(null, "", nextUrl);
      }
      if (nextMode === "forgot" && currentEmail) {
        queueMicrotask(() => {
          if (forgotEmailRef.current && !forgotEmailRef.current.value) {
            forgotEmailRef.current.value = currentEmail;
          }
        });
      }
    }
  }, []);

  function applyServerErrors(
    data: { error?: string; details?: ValidationDetail[] },
    fallbackMessage: string
  ) {
    const nextFieldErrors: FieldErrors = {};
    if (Array.isArray(data.details)) {
      for (const item of data.details) {
        const key = item.path as keyof FieldErrors | undefined;
        if (
          key &&
          (key === "fullName" ||
            key === "email" ||
            key === "password" ||
            key === "confirmPassword") &&
          item.message &&
          !nextFieldErrors[key]
        ) {
          nextFieldErrors[key] = item.message;
        }
      }
    }
    setFieldErrors(nextFieldErrors);
    setStatusMsg({ type: "error", text: data.error || fallbackMessage });
  }

  function completeAuthRedirect(token: string, user: PublicUser | undefined, email: string) {
    storeAuthToken(token, rememberMe);
    if (rememberMe) {
      safeStorageSet("local", REMEMBER_EMAIL_KEY, email.trim());
      safeStorageSet("local", REMEMBER_FLAG_KEY, "true");
    } else {
      safeStorageRemove("local", REMEMBER_EMAIL_KEY);
      safeStorageSet("local", REMEMBER_FLAG_KEY, "false");
    }
    queryClient.setQueryData(["auth-me"], {
      authenticated: true,
      user: user ?? null
    });
    queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== "auth-me" });
    if (typeof window !== "undefined") {
      void fetchWithBackendResilience(
        "/api/bridge/prewarm",
        {
          method: "POST",
          keepalive: true,
          credentials: "include",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`
          },
          body: JSON.stringify({
            provider: "deepai",
            browser: "chrome",
            directApiMode: false
          })
        },
        { primaryRetryDelaysMs: [1200] }
      ).catch(() => {});
    }
    router.replace("/workspace");
  }

  async function fetchAuthWithRetry(path: string, init: RequestInit): Promise<Response> {
    return fetchWithBackendResilience(path, init, {
      primaryRetryDelaysMs: [1800, 3200, 5000, 6000],
      attemptTimeoutMs: 12000,
      onStatus: (msg) => {
        setStatusMsg({ type: "info", text: msg });
      }
    });
  }

  async function handleGoogleAuth() {
    if (isSubmitting || isGoogleSubmitting) return;
    setFieldErrors({});
    setStatusMsg(null);
    setIsGoogleSubmitting(true);

    let popupSucceeded = false;
    try {
      const { idToken, email } = await signInWithGooglePopup();
      popupSucceeded = true;
      const res = await fetchAuthWithRetry("/api/auth/google", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ idToken, rememberMe })
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        token?: string;
        user?: PublicUser;
        error?: string;
        details?: ValidationDetail[];
      };
      if (!res.ok || !data.token) {
        applyServerErrors(data, "Google authentication failed.");
        return;
      }
      setServerConnState(getActiveFailoverBackendBase() !== null ? "fallback" : "online");
      completeAuthRedirect(data.token, data.user, data.user?.email || email);
    } catch (err) {
      if (popupSucceeded) {
        setServerConnState("waking");
        setStatusMsg({
          type: "error",
          text: "Unable to reach the server right now (it may be waking up or restarting). Please wait a few seconds or switch the server option below."
        });
      } else {
        setStatusMsg({ type: "error", text: formatFirebaseGoogleError(err) });
      }
    } finally {
      setIsGoogleSubmitting(false);
    }
  }

  async function handleLoginSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (isSubmitting || isGoogleSubmitting) return;

    const email = (loginEmailRef.current?.value || "").trim();
    const password = loginPasswordRef.current?.value || "";

    const errors: FieldErrors = {};
    if (!EMAIL_RE.test(email)) {
      errors.email = "Please enter a valid email address.";
    }
    if (password.length < 1) {
      errors.password = "Please enter your password.";
    }

    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      setStatusMsg(null);
      return;
    }

    setFieldErrors({});
    setStatusMsg(null);
    setIsSubmitting(true);

    try {
      const res = await fetchAuthWithRetry("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ email, password, rememberMe })
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        token?: string;
        user?: PublicUser;
        error?: string;
        details?: ValidationDetail[];
      };
      if (!res.ok || !data.token) {
        applyServerErrors(data, "Sign in failed.");
        return;
      }
      setServerConnState(getActiveFailoverBackendBase() !== null ? "fallback" : "online");
      completeAuthRedirect(data.token, data.user, email);
    } catch {
      setServerConnState("waking");
      setStatusMsg({
        type: "error",
        text: "Unable to reach the server right now (it may be waking up or restarting). Try switching the Server option below or retry in a few seconds."
      });
    } finally {
      setIsSubmitting(false);
    }
  }

  async function handleRegisterSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (isSubmitting || isGoogleSubmitting) return;

    const fullName = (regNameRef.current?.value || "").trim();
    const email = (regEmailRef.current?.value || "").trim();
    const password = regPasswordRef.current?.value || "";

    const errors: FieldErrors = {};
    if (fullName.length < 2) {
      errors.fullName = "Full name must be at least 2 characters.";
    } else if (fullName.length > 100) {
      errors.fullName = "Full name must be 100 characters or fewer.";
    }
    if (!EMAIL_RE.test(email)) {
      errors.email = "Please enter a valid email address.";
    }
    if (password.length < 7) {
      errors.password = "Password must be more than 6 characters (minimum 7 characters).";
    } else if (password.length > 128) {
      errors.password = "Password must be 128 characters or fewer.";
    }

    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      setStatusMsg(null);
      return;
    }

    setFieldErrors({});
    setStatusMsg(null);
    setIsSubmitting(true);

    try {
      const res = await fetchAuthWithRetry("/api/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ fullName, email, password, rememberMe })
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        token?: string;
        user?: PublicUser;
        error?: string;
        details?: ValidationDetail[];
      };
      if (!res.ok || !data.token) {
        applyServerErrors(data, "Registration failed.");
        return;
      }
      setServerConnState(getActiveFailoverBackendBase() !== null ? "fallback" : "online");
      completeAuthRedirect(data.token, data.user, email);
    } catch {
      setServerConnState("waking");
      setStatusMsg({
        type: "error",
        text: "Unable to reach the server right now (it may be waking up or restarting). Try switching the Server option below or retry in a few seconds."
      });
    } finally {
      setIsSubmitting(false);
    }
  }

  async function handleForgotSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (isSubmitting) return;

    const email = (forgotEmailRef.current?.value || "").trim();
    if (!EMAIL_RE.test(email)) {
      setFieldErrors({ email: "Please enter a valid email address." });
      setStatusMsg(null);
      return;
    }

    setFieldErrors({});
    setStatusMsg(null);
    setIsSubmitting(true);

    try {
      const res = await fetchAuthWithRetry("/api/auth/forgot-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email })
      });
      const data = (await res.json().catch(() => ({}))) as {
        message?: string;
        error?: string;
        email?: string;
        previewUrl?: string | null;
        resetUrl?: string | null;
        resetPath?: string | null;
        details?: ValidationDetail[];
      };
      if (!res.ok) {
        applyServerErrors(data, "Could not send reset link.");
        return;
      }

      let resetTarget = data.resetPath || "";
      if (!resetTarget && data.resetUrl) {
        try {
          const parsed = new URL(data.resetUrl);
          resetTarget = `${parsed.pathname}${parsed.search}`;
        } catch {
          resetTarget = data.resetUrl;
        }
      }

      if (resetTarget) {
        let extractedToken = "";
        try {
          const parsed = new URL(resetTarget, window.location.origin);
          extractedToken = (parsed.searchParams.get("token") || "").trim();
        } catch {
          extractedToken = "";
        }
        if (extractedToken) {
          setActiveResetToken(extractedToken);
          setTokenValidState("valid");
          setMode("reset");
          window.history.pushState(null, "", resetTarget);
          setStatusMsg({
            type: "success",
            text: `Reset link verified for ${data.email || email}. Choose your new password below.`,
            previewUrl: data.previewUrl || undefined,
            resetUrl: resetTarget
          });
          return;
        }
      }

      setStatusMsg({
        type: "success",
        text: data.message || `Password reset instructions sent to ${data.email || email}.`,
        previewUrl: data.previewUrl || undefined,
        resetUrl: resetTarget || undefined
      });
    } catch {
      setStatusMsg({ type: "error", text: "Network error requesting password reset." });
    } finally {
      setIsSubmitting(false);
    }
  }

  async function handleResetSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (isSubmitting) return;

    const token = activeResetToken.trim();
    const password = resetPasswordRef.current?.value || "";
    const confirmPassword = resetConfirmRef.current?.value || "";

    const errors: FieldErrors = {};
    if (password.length < 7) {
      errors.password = "Password must be more than 6 characters (minimum 7 characters).";
    }
    if (confirmPassword.length < 7) {
      errors.confirmPassword = "Confirm Password is required.";
    } else if (password !== confirmPassword) {
      errors.confirmPassword = "Password and Confirm Password do not match.";
    }

    if (!token) {
      setStatusMsg({ type: "error", text: "Missing or invalid reset token." });
      return;
    }

    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      setStatusMsg(null);
      return;
    }

    setFieldErrors({});
    setStatusMsg(null);
    setIsSubmitting(true);

    try {
      const res = await fetchAuthWithRetry("/api/auth/reset-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, password, confirmPassword })
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        message?: string;
        error?: string;
        details?: ValidationDetail[];
      };
      if (!res.ok || !data.ok) {
        applyServerErrors(data, "Password reset failed.");
        return;
      }
      setStatusMsg({
        type: "success",
        text: data.message || "Password updated. Redirecting to Sign In..."
      });
      setTimeout(() => switchMode("login"), 900);
    } catch {
      setStatusMsg({ type: "error", text: "Network error resetting password." });
    } finally {
      setIsSubmitting(false);
    }
  }

  const editorialCopy: Record<
    AuthMode,
    { kicker: string; headline: string; accentWord: string; body: string }
  > = {
    login: {
      kicker: "Welcome Back · Private Copilot Workspace",
      headline: "Step back into your",
      accentWord: "interview workspace.",
      body: "Pick up right where you left off with your saved resume context, target job descriptions, revision bookmarks, and live audio presets."
    },
    register: {
      kicker: "30-Min Free Trial · Valid 10 Days · ₹0",
      headline: "Start your live interview",
      accentWord: "free trial today.",
      body: "Unlock 16kHz AudioWorklet speaker capture, 30-second audio replay, stealth screen OCR, and all 5 answer presets in under two minutes."
    },
    forgot: {
      kicker: "Account Recovery · Secure One-Time Link",
      headline: "Recover access without",
      accentWord: "losing your prep.",
      body: "Enter the email linked to your Quick Round AI workspace and we will issue an encrypted, single-use reset link immediately."
    },
    reset: {
      kicker: "Credential Update · Argon2id Protected",
      headline: "Set a fresh password for",
      accentWord: "your workspace.",
      body: "Choose a strong new password to protect your interview transcripts, saved resume highlights, and custom API settings."
    }
  };

  const activeEditorial = editorialCopy[mode];

  const inputClassName =
    "w-full px-4 py-3 text-sm bg-[#f8fafc] rounded-2xl text-[#0f172a] placeholder:text-[#94a3b8] shadow-[inset_0_0_0_1px_rgba(203,213,225,0.85)] transition-all duration-150 focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#a78bfa]/70 focus:shadow-[0_8px_20px_-8px_rgba(124,58,237,0.22)] disabled:opacity-55 disabled:cursor-not-allowed";

  const primaryBtnClassName =
    "w-full py-3.5 px-5 rounded-2xl bg-[#7c3aed] hover:bg-[#e11d48] disabled:opacity-60 disabled:hover:bg-[#7c3aed] text-sm font-semibold text-white shadow-[0_14px_30px_-8px_rgba(124,58,237,0.42)] hover:shadow-[0_18px_34px_-8px_rgba(225,29,72,0.4)] transition-all duration-200 hover:-translate-y-0.5 active:translate-y-0 flex items-center justify-center gap-2 cursor-pointer whitespace-nowrap";

  const googleBtnClassName =
    "w-full py-3 px-4 rounded-2xl bg-white hover:bg-[#f8fafc] disabled:opacity-60 text-sm font-semibold text-[#0f172a] shadow-[inset_0_0_0_1px_rgba(203,213,225,0.95),0_2px_8px_-2px_rgba(15,23,42,0.06)] hover:shadow-[inset_0_0_0_1px_rgba(124,58,237,0.45),0_10px_24px_-10px_rgba(124,58,237,0.2)] transition-all duration-200 hover:-translate-y-0.5 active:translate-y-0 flex items-center justify-center gap-2.5 cursor-pointer whitespace-nowrap";

  return (
    <div className="qr-landing min-h-screen bg-[#fcfbff] text-[#0f172a] relative overflow-hidden flex flex-col">
      {/* Subtle Atmospheric Aura matching Home Page */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-[560px] bg-[radial-gradient(ellipse_65%_50%_at_18%_0%,rgba(167,139,250,0.18),transparent_65%),radial-gradient(ellipse_55%_48%_at_86%_8%,rgba(52,211,153,0.12),transparent_62%)]"
      />

      {/* Floating Frosted Navigation matching Home Page Top Bar Contract */}
      <header className="relative z-20 pt-3 px-4 sm:px-6">
        <div className="max-w-[1160px] mx-auto rounded-2xl bg-white/90 backdrop-blur-md shadow-[0_10px_35px_-10px_rgba(15,23,42,0.1),0_2px_8px_-2px_rgba(15,23,42,0.04)] px-5 py-3 flex items-center justify-between gap-8">
          <Link
            href="/"
            className="inline-flex items-center gap-2.5 font-landing-sans text-[17px] font-extrabold tracking-tight text-[#0f172a] hover:text-[#7c3aed] transition-colors whitespace-nowrap shrink-0"
          >
            <BrandLogo size={26} variant="badge" />
            <span>Quick Round AI</span>
          </Link>

          <nav
            aria-label="Home sections"
            className="hidden md:flex items-center gap-7 text-sm font-medium text-[#475569]"
          >
            <Link
              href="/#showcase"
              className="hover:text-[#7c3aed] transition-colors whitespace-nowrap shrink-0"
            >
              Demo
            </Link>
            <Link
              href="/#features"
              className="hover:text-[#7c3aed] transition-colors whitespace-nowrap shrink-0"
            >
              Features
            </Link>
            <Link
              href="/#pricing"
              className="hover:text-[#7c3aed] transition-colors whitespace-nowrap shrink-0"
            >
              Pricing
            </Link>
            <Link
              href="/#reviews"
              className="hover:text-[#7c3aed] transition-colors whitespace-nowrap shrink-0"
            >
              Reviews
            </Link>
            <Link
              href="/contact"
              className="hover:text-[#7c3aed] transition-colors whitespace-nowrap shrink-0"
            >
              Contact
            </Link>
          </nav>

          <Link
            href="/"
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#f8fafc] hover:bg-[#f5f3ff] text-xs sm:text-sm font-semibold text-[#334155] hover:text-[#6d28d9] shadow-[inset_0_0_0_1px_rgba(226,232,240,0.9)] transition-colors whitespace-nowrap shrink-0"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Back to Home</span>
          </Link>
        </div>
      </header>

      {/* Main Centered Split Auth Canvas */}
      <main className="relative z-10 flex-1 flex items-center justify-center px-4 sm:px-6 py-8 sm:py-12">
        <div className="w-full max-w-[1060px] grid grid-cols-1 lg:grid-cols-12 gap-10 lg:gap-12 items-center">
          {/* Left Editorial SaaS Column (Desktop) */}
          <aside className="hidden lg:flex lg:col-span-5 flex-col justify-between space-y-8 pr-2">
            <div>
              <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#6d28d9] mb-3">
                {activeEditorial.kicker}
              </p>
              <h1 className="font-landing-display text-[2.35rem] leading-[1.08] font-semibold tracking-[-0.02em] text-[#0f172a] [text-wrap:balance]">
                {activeEditorial.headline}{" "}
                <em className="italic font-semibold bg-gradient-to-r from-[#7c3aed] via-[#c026d3] to-[#e11d48] bg-clip-text text-transparent pr-1">
                  {activeEditorial.accentWord}
                </em>
              </h1>
              <p className="mt-4 text-[15px] text-[#475569] leading-relaxed">
                {activeEditorial.body}
              </p>
            </div>

            <div className="space-y-4">
              <div className="rounded-3xl bg-white/85 backdrop-blur-sm p-4.5 shadow-[0_14px_40px_-14px_rgba(15,23,42,0.07),0_2px_8px_-2px_rgba(15,23,42,0.03)] flex items-start gap-3.5">
                <span className="w-10 h-10 rounded-2xl bg-[#f5f3ff] text-[#7c3aed] flex items-center justify-center shrink-0">
                  <Headphones className="w-4.5 h-4.5" />
                </span>
                <div>
                  <p className="font-landing-sans text-sm font-bold text-[#0f172a]">
                    16kHz AudioWorklet &amp; 30s Replay
                  </p>
                  <p className="text-xs text-[#475569] mt-0.5 leading-relaxed">
                    Capture live interviewer questions silently—even through wired or Bluetooth earbuds.
                  </p>
                </div>
              </div>

              <div className="rounded-3xl bg-white/85 backdrop-blur-sm p-4.5 shadow-[0_14px_40px_-14px_rgba(15,23,42,0.07),0_2px_8px_-2px_rgba(15,23,42,0.03)] flex items-start gap-3.5">
                <span className="w-10 h-10 rounded-2xl bg-[#ecfdf5] text-[#059669] flex items-center justify-center shrink-0">
                  <Camera className="w-4.5 h-4.5" />
                </span>
                <div>
                  <p className="font-landing-sans text-sm font-bold text-[#0f172a]">
                    Stealth Screen Read &amp; 5 Round Presets
                  </p>
                  <p className="text-xs text-[#475569] mt-0.5 leading-relaxed">
                    Grab coding prompts with Alt+R and switch cleanly between Spoken, DSA, System Design, and STAR.
                  </p>
                </div>
              </div>

              <div className="rounded-3xl bg-white/85 backdrop-blur-sm p-4.5 shadow-[0_14px_40px_-14px_rgba(15,23,42,0.07),0_2px_8px_-2px_rgba(15,23,42,0.03)] flex items-start gap-3.5">
                <span className="w-10 h-10 rounded-2xl bg-[#fff1f2] text-[#e11d48] flex items-center justify-center shrink-0">
                  <ShieldCheck className="w-4.5 h-4.5" />
                </span>
                <div>
                  <p className="font-landing-sans text-sm font-bold text-[#0f172a]">
                    Argon2id Auth &amp; User-Scoped Data
                  </p>
                  <p className="text-xs text-[#475569] mt-0.5 leading-relaxed">
                    Rotating HTTP-only sessions keep your resumes, interview transcripts, and API settings private.
                  </p>
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-medium text-[#64748b]">
              <span className="tabular-nums text-[#0f172a] font-semibold">₹0 Free Trial</span>
              <span aria-hidden="true" className="text-[#cbd5e1]">
                ·
              </span>
              <span>30 minutes total usage (valid 10 days)</span>
              <span aria-hidden="true" className="text-[#cbd5e1]">
                ·
              </span>
              <span className="tabular-nums">Month 1 India Launch ₹99 Pro</span>
            </div>
          </aside>

          {/* Right Auth Form Card */}
          <section className="lg:col-span-7 w-full max-w-[490px] mx-auto">
            <div className="rounded-3xl bg-white p-6 sm:p-8 lg:p-9 shadow-[0_24px_70px_-18px_rgba(124,58,237,0.16),0_8px_24px_-6px_rgba(15,23,42,0.06)]">
              {mode !== "reset" && (
                <nav
                  aria-label="Authentication modes"
                  className="grid grid-cols-3 gap-1.5 p-1.5 bg-[#f1f5f9] rounded-2xl shadow-[inset_0_1px_2px_rgba(15,23,42,0.06)] mb-7"
                >
                  <a
                    href="/auth?mode=login"
                    onClick={(e) => {
                      if (!shouldHandleClientNav(e)) return;
                      e.preventDefault();
                      switchMode("login");
                    }}
                    aria-current={mode === "login" ? "page" : undefined}
                    className={`py-2.5 text-center text-xs font-semibold rounded-xl transition-all duration-150 cursor-pointer whitespace-nowrap block ${
                      mode === "login"
                        ? "bg-white text-[#6d28d9] shadow-[0_4px_14px_-4px_rgba(124,58,237,0.22),0_1px_3px_rgba(15,23,42,0.06)]"
                        : "text-[#475569] hover:text-[#0f172a]"
                    }`}
                  >
                    Sign In
                  </a>
                  <a
                    href="/auth?mode=register"
                    onClick={(e) => {
                      if (!shouldHandleClientNav(e)) return;
                      e.preventDefault();
                      switchMode("register");
                    }}
                    aria-current={mode === "register" ? "page" : undefined}
                    className={`py-2.5 text-center text-xs font-semibold rounded-xl transition-all duration-150 cursor-pointer whitespace-nowrap block ${
                      mode === "register"
                        ? "bg-white text-[#6d28d9] shadow-[0_4px_14px_-4px_rgba(124,58,237,0.22),0_1px_3px_rgba(15,23,42,0.06)]"
                        : "text-[#475569] hover:text-[#0f172a]"
                    }`}
                  >
                    Register
                  </a>
                  <a
                    href="/auth?mode=forgot"
                    onClick={(e) => {
                      if (!shouldHandleClientNav(e)) return;
                      e.preventDefault();
                      switchMode("forgot");
                    }}
                    aria-current={mode === "forgot" ? "page" : undefined}
                    className={`py-2.5 text-center text-xs font-semibold rounded-xl transition-all duration-150 cursor-pointer whitespace-nowrap block ${
                      mode === "forgot"
                        ? "bg-white text-[#6d28d9] shadow-[0_4px_14px_-4px_rgba(124,58,237,0.22),0_1px_3px_rgba(15,23,42,0.06)]"
                        : "text-[#475569] hover:text-[#0f172a]"
                    }`}
                  >
                    Forgot
                  </a>
                </nav>
              )}

              {statusMsg && (
                <div
                  role="alert"
                  className={`mb-6 rounded-2xl px-4 py-3 text-xs leading-relaxed font-medium ${
                    statusMsg.type === "error"
                      ? "bg-[#fff1f2] text-[#be123c] shadow-[inset_0_0_0_1px_rgba(244,63,94,0.25)]"
                      : statusMsg.type === "success"
                        ? "bg-[#ecfdf5] text-[#065f46] shadow-[inset_0_0_0_1px_rgba(52,211,153,0.3)]"
                        : "bg-[#f5f3ff] text-[#5b21b6] shadow-[inset_0_0_0_1px_rgba(167,139,250,0.3)]"
                  }`}
                >
                  <p>{statusMsg.text}</p>
                  {(statusMsg.previewUrl || statusMsg.resetUrl) && (
                    <div className="mt-2.5 flex flex-wrap gap-3">
                      {statusMsg.resetUrl && (
                        <a
                          href={statusMsg.resetUrl}
                          onClick={(e) => {
                            if (!shouldHandleClientNav(e)) return;
                            e.preventDefault();
                            const parsed = parseModeFromLocation(
                              new URL(statusMsg.resetUrl!, window.location.origin).search
                            );
                            if (parsed.token) {
                              setActiveResetToken(parsed.token);
                              setMode("reset");
                              window.history.pushState(null, "", statusMsg.resetUrl!);
                            }
                          }}
                          className="inline-flex items-center gap-1 underline font-semibold text-[#6d28d9] hover:text-[#e11d48]"
                        >
                          <span>Open Reset Link</span>
                          <ArrowRight className="w-3 h-3" />
                        </a>
                      )}
                      {statusMsg.previewUrl && (
                        <a
                          href={statusMsg.previewUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 underline font-semibold text-[#059669] hover:text-[#047857]"
                        >
                          <span>View Email Preview</span>
                        </a>
                      )}
                    </div>
                  )}
                </div>
              )}

              {mode === "login" && (
                <form noValidate onSubmit={handleLoginSubmit} className="space-y-5">
                  <div>
                    <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#6d28d9] mb-1">
                      Account Sign In
                    </p>
                    <h2 className="font-landing-display text-2xl sm:text-[1.7rem] font-semibold text-[#0f172a] tracking-tight">
                      Welcome back
                    </h2>
                    <p className="text-xs sm:text-[13px] text-[#475569] mt-1 leading-relaxed">
                      Sign in to access your interview chats, resume profile, and saved revision bookmarks.
                    </p>
                  </div>

                  {googleAuthAvailable && (
                    <div className="space-y-4">
                      <button
                        type="button"
                        data-testid="google-login-btn"
                        suppressHydrationWarning
                        disabled={isSubmitting || isGoogleSubmitting}
                        onClick={handleGoogleAuth}
                        className={googleBtnClassName}
                      >
                        {isGoogleSubmitting ? (
                          <Loader2 className="w-4.5 h-4.5 animate-spin text-[#7c3aed]" />
                        ) : (
                          <FcGoogle className="w-5 h-5 shrink-0" />
                        )}
                        <span>Continue with Google</span>
                      </button>

                      <div className="relative flex items-center">
                        <div className="flex-grow border-t border-[#e2e8f0]" />
                        <span className="mx-3 shrink-0 text-[11px] font-medium uppercase tracking-[0.12em] text-[#94a3b8]">
                          or sign in with email
                        </span>
                        <div className="flex-grow border-t border-[#e2e8f0]" />
                      </div>
                    </div>
                  )}

                  <div>
                    <label
                      className="block text-xs font-semibold text-[#334155] mb-1.5"
                      htmlFor="login-email"
                    >
                      Email Address
                    </label>
                    <input
                      id="login-email"
                      ref={loginEmailRef}
                      name="email"
                      type="email"
                      autoComplete="email"
                      placeholder="you@example.com"
                      suppressHydrationWarning
                      onChange={() => clearFieldError("email")}
                      className={inputClassName}
                    />
                    {fieldErrors.email && (
                      <p className="mt-1.5 text-xs font-medium text-[#e11d48]">
                        {fieldErrors.email}
                      </p>
                    )}
                  </div>

                  <div>
                    <label
                      className="block text-xs font-semibold text-[#334155] mb-1.5"
                      htmlFor="login-password"
                    >
                      Password
                    </label>
                    <div className="relative">
                      <input
                        id="login-password"
                        ref={loginPasswordRef}
                        name="password"
                        type={showPass ? "text" : "password"}
                        autoComplete="current-password"
                        placeholder="Enter password"
                        suppressHydrationWarning
                        onChange={() => clearFieldError("password")}
                        className={`${inputClassName} pr-11`}
                      />
                      <button
                        type="button"
                        suppressHydrationWarning
                        aria-label={showPass ? "Hide password" : "Show password"}
                        onClick={() => setShowPass((v) => !v)}
                        className="absolute right-3 top-1/2 -translate-y-1/2 p-1.5 rounded-lg text-[#64748b] hover:text-[#7c3aed] hover:bg-[#f5f3ff] transition-colors cursor-pointer"
                      >
                        {showPass ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                      </button>
                    </div>
                    {fieldErrors.password && (
                      <p className="mt-1.5 text-xs font-medium text-[#e11d48]">
                        {fieldErrors.password}
                      </p>
                    )}
                  </div>

                  <div className="flex items-center justify-between gap-3 pt-0.5">
                    <label className="inline-flex items-center gap-2 text-xs font-medium text-[#475569] cursor-pointer select-none">
                      <input
                        type="checkbox"
                        suppressHydrationWarning
                        checked={rememberMe}
                        onChange={(e) => setRememberMe(e.target.checked)}
                        className="w-4 h-4 rounded border-[#cbd5e1] accent-[#7c3aed] cursor-pointer"
                      />
                      <span>Keep me signed in</span>
                    </label>
                    <a
                      href="/auth?mode=forgot"
                      onClick={(e) => {
                        if (!shouldHandleClientNav(e)) return;
                        e.preventDefault();
                        switchMode("forgot");
                      }}
                      className="text-xs font-semibold text-[#6d28d9] hover:text-[#e11d48] transition-colors cursor-pointer whitespace-nowrap"
                    >
                      Forgot password?
                    </a>
                  </div>

                  <button
                    type="submit"
                    suppressHydrationWarning
                    disabled={isSubmitting || isGoogleSubmitting}
                    className={primaryBtnClassName}
                  >
                    {isSubmitting && <Loader2 className="w-4 h-4 animate-spin" />}
                    <span>Sign In</span>
                    {!isSubmitting && <ArrowRight className="w-4 h-4" />}
                  </button>

                  <p className="pt-2 text-center text-xs text-[#64748b]">
                    New to Quick Round AI?{" "}
                    <a
                      href="/auth?mode=register"
                      onClick={(e) => {
                        if (!shouldHandleClientNav(e)) return;
                        e.preventDefault();
                        switchMode("register");
                      }}
                      className="font-semibold text-[#6d28d9] hover:text-[#e11d48] transition-colors"
                    >
                      Start 30-min Free Trial
                    </a>
                  </p>
                </form>
              )}

              {mode === "register" && (
                <form noValidate onSubmit={handleRegisterSubmit} className="space-y-5">
                  <div>
                    <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#059669] mb-1">
                      30-Min Free Trial · ₹0
                    </p>
                    <h2 className="font-landing-display text-2xl sm:text-[1.7rem] font-semibold text-[#0f172a] tracking-tight">
                      Create account
                    </h2>
                    <p className="text-xs sm:text-[13px] text-[#475569] mt-1 leading-relaxed">
                      Save your resume profile, round presets, and private workspace settings securely.
                    </p>
                  </div>

                  {googleAuthAvailable && (
                    <div className="space-y-4">
                      <button
                        type="button"
                        data-testid="google-register-btn"
                        suppressHydrationWarning
                        disabled={isSubmitting || isGoogleSubmitting}
                        onClick={handleGoogleAuth}
                        className={googleBtnClassName}
                      >
                        {isGoogleSubmitting ? (
                          <Loader2 className="w-4.5 h-4.5 animate-spin text-[#7c3aed]" />
                        ) : (
                          <FcGoogle className="w-5 h-5 shrink-0" />
                        )}
                        <span>Sign up with Google</span>
                      </button>

                      <div className="relative flex items-center">
                        <div className="flex-grow border-t border-[#e2e8f0]" />
                        <span className="mx-3 shrink-0 text-[11px] font-medium uppercase tracking-[0.12em] text-[#94a3b8]">
                          or register with email
                        </span>
                        <div className="flex-grow border-t border-[#e2e8f0]" />
                      </div>
                    </div>
                  )}

                  <div>
                    <label
                      className="block text-xs font-semibold text-[#334155] mb-1.5"
                      htmlFor="reg-name"
                    >
                      Full Name
                    </label>
                    <input
                      id="reg-name"
                      ref={regNameRef}
                      name="fullName"
                      type="text"
                      autoComplete="name"
                      placeholder="Alex Rivera"
                      suppressHydrationWarning
                      onChange={() => clearFieldError("fullName")}
                      className={inputClassName}
                    />
                    {fieldErrors.fullName && (
                      <p className="mt-1.5 text-xs font-medium text-[#e11d48]">
                        {fieldErrors.fullName}
                      </p>
                    )}
                  </div>

                  <div>
                    <label
                      className="block text-xs font-semibold text-[#334155] mb-1.5"
                      htmlFor="reg-email"
                    >
                      Email Address
                    </label>
                    <input
                      id="reg-email"
                      ref={regEmailRef}
                      name="email"
                      type="email"
                      autoComplete="email"
                      placeholder="you@example.com"
                      suppressHydrationWarning
                      onChange={() => clearFieldError("email")}
                      className={inputClassName}
                    />
                    {fieldErrors.email && (
                      <p className="mt-1.5 text-xs font-medium text-[#e11d48]">
                        {fieldErrors.email}
                      </p>
                    )}
                  </div>

                  <div>
                    <label
                      className="block text-xs font-semibold text-[#334155] mb-1.5"
                      htmlFor="reg-password"
                    >
                      Password (min 7 characters)
                    </label>
                    <div className="relative">
                      <input
                        id="reg-password"
                        ref={regPasswordRef}
                        name="password"
                        type={showPass ? "text" : "password"}
                        autoComplete="new-password"
                        placeholder="Choose a strong password"
                        suppressHydrationWarning
                        onChange={() => clearFieldError("password")}
                        className={`${inputClassName} pr-11`}
                      />
                      <button
                        type="button"
                        suppressHydrationWarning
                        aria-label={showPass ? "Hide password" : "Show password"}
                        onClick={() => setShowPass((v) => !v)}
                        className="absolute right-3 top-1/2 -translate-y-1/2 p-1.5 rounded-lg text-[#64748b] hover:text-[#7c3aed] hover:bg-[#f5f3ff] transition-colors cursor-pointer"
                      >
                        {showPass ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                      </button>
                    </div>
                    {fieldErrors.password && (
                      <p className="mt-1.5 text-xs font-medium text-[#e11d48]">
                        {fieldErrors.password}
                      </p>
                    )}
                  </div>

                  <label className="inline-flex items-center gap-2 text-xs font-medium text-[#475569] cursor-pointer select-none">
                    <input
                      type="checkbox"
                      suppressHydrationWarning
                      checked={rememberMe}
                      onChange={(e) => setRememberMe(e.target.checked)}
                      className="w-4 h-4 rounded border-[#cbd5e1] accent-[#7c3aed] cursor-pointer"
                    />
                    <span>Keep me signed in on this device</span>
                  </label>

                  <button
                    type="submit"
                    suppressHydrationWarning
                    disabled={isSubmitting || isGoogleSubmitting}
                    className={primaryBtnClassName}
                  >
                    {isSubmitting && <Loader2 className="w-4 h-4 animate-spin" />}
                    <span>Create Account</span>
                    {!isSubmitting && <ArrowRight className="w-4 h-4" />}
                  </button>

                  <p className="pt-2 text-center text-xs text-[#64748b]">
                    Already have an account?{" "}
                    <a
                      href="/auth?mode=login"
                      onClick={(e) => {
                        if (!shouldHandleClientNav(e)) return;
                        e.preventDefault();
                        switchMode("login");
                      }}
                      className="font-semibold text-[#6d28d9] hover:text-[#e11d48] transition-colors"
                    >
                      Sign In
                    </a>
                  </p>
                </form>
              )}

              {mode === "forgot" && (
                <form noValidate onSubmit={handleForgotSubmit} className="space-y-5">
                  <div>
                    <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#6d28d9] mb-1">
                      Password Recovery
                    </p>
                    <h2 className="font-landing-display text-2xl sm:text-[1.7rem] font-semibold text-[#0f172a] tracking-tight">
                      Reset password
                    </h2>
                    <p className="text-xs sm:text-[13px] text-[#475569] mt-1 leading-relaxed">
                      Enter your account email and we will issue a secure one-time reset link.
                    </p>
                  </div>

                  <div>
                    <label
                      className="block text-xs font-semibold text-[#334155] mb-1.5"
                      htmlFor="forgot-email"
                    >
                      Email Address
                    </label>
                    <input
                      id="forgot-email"
                      ref={forgotEmailRef}
                      name="email"
                      type="email"
                      autoComplete="email"
                      placeholder="you@example.com"
                      suppressHydrationWarning
                      onChange={() => clearFieldError("email")}
                      className={inputClassName}
                    />
                    {fieldErrors.email && (
                      <p className="mt-1.5 text-xs font-medium text-[#e11d48]">
                        {fieldErrors.email}
                      </p>
                    )}
                  </div>

                  <button
                    type="submit"
                    suppressHydrationWarning
                    disabled={isSubmitting}
                    className={primaryBtnClassName}
                  >
                    {isSubmitting && <Loader2 className="w-4 h-4 animate-spin" />}
                    <span>Send Reset Link</span>
                    {!isSubmitting && <ArrowRight className="w-4 h-4" />}
                  </button>

                  <a
                    href="/auth?mode=login"
                    onClick={(e) => {
                      if (!shouldHandleClientNav(e)) return;
                      e.preventDefault();
                      switchMode("login");
                    }}
                    className="block w-full py-2 text-center text-xs font-semibold text-[#475569] hover:text-[#6d28d9] transition-colors cursor-pointer"
                  >
                    Back to Sign In
                  </a>
                </form>
              )}

              {mode === "reset" && (
                <form noValidate onSubmit={handleResetSubmit} className="space-y-5">
                  <div>
                    <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#6d28d9] mb-1">
                      Account Security
                    </p>
                    <h2 className="font-landing-display text-2xl sm:text-[1.7rem] font-semibold text-[#0f172a] tracking-tight">
                      Set new password
                    </h2>
                    <p className="text-xs sm:text-[13px] text-[#475569] mt-1 leading-relaxed">
                      {tokenValidState === "checking"
                        ? "Verifying your reset token..."
                        : tokenValidState === "invalid"
                          ? "This reset link is invalid or expired."
                          : "Choose a new password for your Quick Round AI account."}
                    </p>
                  </div>

                  <input
                    type="hidden"
                    name="token"
                    value={activeResetToken}
                    readOnly
                    suppressHydrationWarning
                  />

                  <div>
                    <label
                      className="block text-xs font-semibold text-[#334155] mb-1.5"
                      htmlFor="reset-password"
                    >
                      New Password
                    </label>
                    <div className="relative">
                      <input
                        id="reset-password"
                        ref={resetPasswordRef}
                        name="password"
                        type={showPass ? "text" : "password"}
                        placeholder="Minimum 7 characters"
                        suppressHydrationWarning
                        disabled={tokenValidState === "invalid"}
                        onChange={() => clearFieldError("password")}
                        className={`${inputClassName} pr-11`}
                      />
                      <button
                        type="button"
                        suppressHydrationWarning
                        aria-label={showPass ? "Hide password" : "Show password"}
                        onClick={() => setShowPass((v) => !v)}
                        className="absolute right-3 top-1/2 -translate-y-1/2 p-1.5 rounded-lg text-[#64748b] hover:text-[#7c3aed] hover:bg-[#f5f3ff] transition-colors cursor-pointer"
                      >
                        {showPass ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                      </button>
                    </div>
                    {fieldErrors.password && (
                      <p className="mt-1.5 text-xs font-medium text-[#e11d48]">
                        {fieldErrors.password}
                      </p>
                    )}
                  </div>

                  <div>
                    <label
                      className="block text-xs font-semibold text-[#334155] mb-1.5"
                      htmlFor="reset-confirm"
                    >
                      Confirm Password
                    </label>
                    <div className="relative">
                      <input
                        id="reset-confirm"
                        ref={resetConfirmRef}
                        name="confirmPassword"
                        type={showConfirmPass ? "text" : "password"}
                        placeholder="Re-enter password"
                        suppressHydrationWarning
                        disabled={tokenValidState === "invalid"}
                        onChange={() => clearFieldError("confirmPassword")}
                        className={`${inputClassName} pr-11`}
                      />
                      <button
                        type="button"
                        suppressHydrationWarning
                        aria-label={
                          showConfirmPass ? "Hide confirm password" : "Show confirm password"
                        }
                        onClick={() => setShowConfirmPass((v) => !v)}
                        className="absolute right-3 top-1/2 -translate-y-1/2 p-1.5 rounded-lg text-[#64748b] hover:text-[#7c3aed] hover:bg-[#f5f3ff] transition-colors cursor-pointer"
                      >
                        {showConfirmPass ? (
                          <EyeOff className="w-4 h-4" />
                        ) : (
                          <Eye className="w-4 h-4" />
                        )}
                      </button>
                    </div>
                    {fieldErrors.confirmPassword && (
                      <p className="mt-1.5 text-xs font-medium text-[#e11d48]">
                        {fieldErrors.confirmPassword}
                      </p>
                    )}
                  </div>

                  <button
                    type="submit"
                    suppressHydrationWarning
                    disabled={isSubmitting || tokenValidState === "invalid"}
                    className={primaryBtnClassName}
                  >
                    {isSubmitting && <Loader2 className="w-4 h-4 animate-spin" />}
                    <span>Update Password</span>
                    {!isSubmitting && <ArrowRight className="w-4 h-4" />}
                  </button>

                  <a
                    href="/auth?mode=login"
                    onClick={(e) => {
                      if (!shouldHandleClientNav(e)) return;
                      e.preventDefault();
                      switchMode("login");
                    }}
                    className="block w-full py-2 text-center text-xs font-semibold text-[#475569] hover:text-[#6d28d9] transition-colors cursor-pointer"
                  >
                    Back to Sign In
                  </a>
                </form>
              )}

              <div className="mt-5 pt-4 border-t border-[#e2e8f0] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 text-[11px] text-[#64748b] min-w-0">
                <label
                  htmlFor="auth-backend-select"
                  className="font-medium text-[#475569] flex items-center gap-1.5 shrink-0"
                >
                  <span>Server:</span>
                  <span
                    data-testid="auth-server-status"
                    className={
                      serverConnState === "online"
                        ? "text-[#059669] font-semibold"
                        : serverConnState === "fallback"
                          ? "text-[#6d28d9] font-semibold"
                          : serverConnState === "waking"
                            ? "text-[#d97706] font-semibold"
                            : "text-[#64748b]"
                    }
                  >
                    {serverConnState === "online"
                      ? "Connected"
                      : serverConnState === "fallback"
                        ? "Fallback active"
                        : serverConnState === "waking"
                          ? "Waking / retrying"
                          : "Checking..."}
                  </span>
                </label>
                <select
                  id="auth-backend-select"
                  data-testid="auth-backend-select"
                  aria-label="Backend server option"
                  value={backendPref}
                  onChange={(e) =>
                    handleBackendPreferenceChange(e.target.value as BackendPreferenceMode)
                  }
                  className="w-full sm:w-auto sm:max-w-[220px] min-w-0 truncate rounded-lg border border-[#cbd5e1] bg-[#f8fafc] px-2.5 py-1 text-[11px] font-medium text-[#334155] focus:outline-none focus:border-[#7c3aed] cursor-pointer"
                >
                  <option value="auto">Auto (Primary + Fallback)</option>
                  <option value="render">Render (quickroundai.onrender.com)</option>
                  <option value="fallback">
                    {(() => {
                      try {
                        const h = new URL(getFallbackBackendUrl()).host;
                        return h.length > 26
                          ? `Fallback (${h.slice(0, 12)}...${h.slice(-10)})`
                          : `Fallback (${h})`;
                      } catch {
                        return "Fallback Server";
                      }
                    })()}
                  </option>
                  {isSelfHostedHost && <option value="local">Local / Same-Origin (/api)</option>}
                </select>
              </div>
            </div>
          </section>
        </div>
      </main>
    </div>
  );
}
