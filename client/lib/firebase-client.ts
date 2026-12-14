"use client";

import { getApp, getApps, initializeApp, type FirebaseApp, type FirebaseOptions } from "firebase/app";
import { getAuth, GoogleAuthProvider, signInWithPopup, type Auth } from "firebase/auth";
import { fetchWithBackendResilience } from "./backend-url";

export interface FirebaseConfigResponse {
  ok?: boolean;
  enabled?: boolean;
  config?: FirebaseOptions | null;
}

let cachedConfig: FirebaseOptions | null = null;
let cachedEnabled: boolean | null = null;
let configPromise: Promise<FirebaseOptions | null> | null = null;

export function resetFirebaseConfigCache(): void {
  cachedEnabled = null;
  configPromise = null;
}

function initFirebaseAuthFromConfig(config: FirebaseOptions): { app: FirebaseApp; auth: Auth } {
  const app = getApps().length > 0 ? getApp() : initializeApp(config);
  const auth = getAuth(app);
  return { app, auth };
}

export async function preloadFirebaseGoogleAuth(): Promise<boolean> {
  if (cachedConfig && cachedEnabled === true) {
    initFirebaseAuthFromConfig(cachedConfig);
    return true;
  }
  if (cachedEnabled === false) return false;
  if (!configPromise) {
    configPromise = fetchWithBackendResilience(
      "/api/auth/firebase-config",
      {
        method: "GET",
        cache: "no-store"
      },
      { primaryRetryDelaysMs: [1500] }
    )
      .then((res) => (res.ok ? (res.json() as Promise<FirebaseConfigResponse>) : null))
      .then((data) => {
        if (data?.enabled && data.config && data.config.apiKey && data.config.projectId) {
          cachedConfig = data.config;
          cachedEnabled = true;
          initFirebaseAuthFromConfig(cachedConfig);
          return cachedConfig;
        }
        cachedEnabled = false;
        return null;
      })
      .catch(() => {
        configPromise = null;
        return null;
      });
  }
  const cfg = await configPromise;
  return Boolean(cfg);
}

export function formatFirebaseGoogleError(err: unknown): string {
  const anyErr = err as { code?: string; message?: string };
  const code = typeof anyErr?.code === "string" ? anyErr.code : "";
  const host = typeof window !== "undefined" ? window.location.hostname : "this domain";

  switch (code) {
    case "auth/popup-blocked":
      return "Your browser blocked the Google sign-in popup. Please allow popups for this site and try again.";
    case "auth/popup-closed-by-user":
      return "Google sign-in popup was closed before completing sign in.";
    case "auth/cancelled-popup-request":
      return "Google sign-in was cancelled. Please try again.";
    case "auth/unauthorized-domain":
      return `Domain "${host}" is not authorized in Firebase Console yet. Add it under Authentication → Settings → Authorized domains.`;
    case "auth/operation-not-allowed":
      return "Google Sign-In is not enabled in Firebase Console yet (Authentication → Sign-in method → Google).";
    case "auth/network-request-failed":
      return "Network error contacting Google Sign-In. Check your connection and try again.";
    case "auth/invalid-api-key":
      return "Firebase API key configuration is invalid.";
    case "auth/account-exists-with-different-credential":
      return "An account already exists with this email using another sign-in method.";
    default:
      return anyErr?.message || "Google sign-in could not be completed. Please try again.";
  }
}

export async function signInWithGooglePopup(): Promise<{ idToken: string; email: string }> {
  // Ensure synchronous initiation when config is already preloaded so popups aren't blocked
  let config = cachedConfig;
  if (!config) {
    await preloadFirebaseGoogleAuth();
    config = cachedConfig;
  }
  if (!config) {
    throw new Error("Google Sign-In via Firebase is not configured on this server.");
  }

  const { auth } = initFirebaseAuthFromConfig(config);
  const provider = new GoogleAuthProvider();
  provider.addScope("email");
  provider.addScope("profile");
  provider.setCustomParameters({ prompt: "select_account" });

  const credential = await signInWithPopup(auth, provider);
  const idToken = await credential.user.getIdToken();
  const email = credential.user.email || "";

  // App session is stored in MongoDB-backed HttpOnly JWT cookies; clear client Firebase cache quietly
  await auth.signOut().catch(() => {});

  return { idToken, email };
}
