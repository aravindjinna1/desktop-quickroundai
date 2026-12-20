"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  DEFAULT_INTERVIEW_TEMPLATE,
  DEFAULT_SCREENSHOT_PROMPT
} from "@/shared/interview-helpers";
import {
  assembleLiveTranscriptSegments,
  mergeTranscriptOverlap,
  resolveStreamInterimText,
  type TranscriptSegment
} from "@/shared/listen-transcript";
import {
  DEFAULT_WORKSPACE_OPACITY,
  WORKSPACE_OPACITY_STORAGE_KEY,
  clampWorkspaceOpacity,
  computeWorkspaceCssAlphas,
  isWorkspaceRoute,
  stepWorkspaceOpacity
} from "@/shared/workspace-opacity";
import type {
  AnswerStyleId,
  ApiKeysMap,
  BookmarkItem,
  ChatAttachment,
  ChatDetail,
  ChatSseEvent,
  ChatSummary,
  DesktopUpdaterStatus,
  TemplateSettings
} from "@/shared/types";
import { isStrictAdminEmail } from "@/shared/admin";
import type { UsageTimerState } from "@/shared/usage-timer";
import { authFetch, clearAuthStorage, fetchAuthMe, getAuthToken } from "../lib/api-client";
import { apiUrl } from "../lib/backend-url";
import { useLiveStorefront } from "../lib/use-live-pricing";
import {
  AudioListenController,
  ListenError,
  type ListenAudioSource
} from "../lib/audio-listen";
import { browserSpeechClient } from "../lib/browser-speech";
import { hasDesktopLocalSpeechBridge } from "../shared/listen-connection";
import type { DesktopSpeechStatusSnapshot } from "../shared/types";
import {
  captureDisplayFrameDataUrl,
  requestDisplayMediaWithoutFocusSwitch
} from "../lib/display-capture";
import {
  buildScreenContextForInput,
  downscaleImageDataUrl,
  imageFileOrBlobToPngDataUrl
} from "../lib/image-utils";
import { ChatFeed, type UiChatMessage } from "./ChatFeed";
import { ComposerBar } from "./ComposerBar";
import { RegionCropModal } from "./RegionCropModal";
import { RightMenuDrawer } from "./RightMenuDrawer";
import { SettingsModal } from "./SettingsModal";
import { Sidebar } from "./Sidebar";
import { UsageTimerModal, type UsageTimerModalReason } from "./UsageTimerModal";
import { WorkspaceHeader } from "./WorkspaceHeader";

const DEFAULT_API_KEYS: ApiKeysMap = {
  gemini: "",
  deepai: "",
  chatgpt: "",
  deepseek: "",
  perplexity: "",
  duckai: "",
  claude: ""
};

const DEFAULT_SETTINGS: TemplateSettings = {
  role: "",
  experience: "",
  techStack: "",
  companyName: "",
  keyDetails: "",
  resumeText: "",
  jobDescription: "",
  customTemplate: DEFAULT_INTERVIEW_TEMPLATE,
  answerStyle: "deep_technical",
  preferredBrowser: "chrome",
  interviewMode: true,
  autoSendOnSilence: false,
  contextWindowEnabled: true,
  teleprompterMode: false,
  autoFallbackEnabled: false,
  regionSelectBeforeOcr: false,
  compactMode: false,
  updatedAt: null
};

export function WorkspaceShell() {
  const router = useRouter();
  const pathname = usePathname();
  const queryClient = useQueryClient();

  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [sidebarTab, setSidebarTab] = useState<"chats" | "revision">("chats");
  const [searchQuery, setSearchQuery] = useState("");
  const [activeChatId, setActiveChatId] = useState<string | null>(null);
  const [messages, setMessages] = useState<UiChatMessage[]>([]);

  const [settings, setSettings] = useState<TemplateSettings>(DEFAULT_SETTINGS);
  const [apiKeys, setApiKeys] = useState<ApiKeysMap>(DEFAULT_API_KEYS);

  const [prompt, setPrompt] = useState("");
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [isStreaming, setIsStreaming] = useState(false);
  const [streamingText, setStreamingText] = useState("");
  const [streamingInfo, setStreamingInfo] = useState("");

  const [isListening, setIsListening] = useState(false);
  const [listenSource, setListenSource] = useState<ListenAudioSource | null>(null);
  const [hasRingAudio, setHasRingAudio] = useState(false);
  const [hasCachedScreen, setHasCachedScreen] = useState(false);
  const [isReadingScreen, setIsReadingScreen] = useState(false);
  const [interimTranscript, setInterimTranscript] = useState("");
  const [statusBanner, setStatusBanner] = useState<{
    text: string;
    tone: "info" | "success" | "warn" | "error";
    actionLink?: { label: string; href: string };
  } | null>(null);
  const [showFallbackBar, setShowFallbackBar] = useState(false);

  const [menuDrawerOpen, setMenuDrawerOpen] = useState(false);
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const [cropModalImage, setCropModalImage] = useState<string | null>(null);

  const [isElectron, setIsElectron] = useState(false);
  const [desktopUpdate, setDesktopUpdate] = useState<DesktopUpdaterStatus | null>(null);
  const [opacity, setOpacity] = useState(DEFAULT_WORKSPACE_OPACITY);
  const [alwaysOnTop, setAlwaysOnTop] = useState(true);
  const [hideFromScreenShare, setHideFromScreenShare] = useState(true);
  const [busyAiOpsCount, setBusyAiOpsCount] = useState(0);

  const [usageTimer, setUsageTimer] = useState<UsageTimerState | null>(null);
  const [remainingSeconds, setRemainingSeconds] = useState(0);
  const [timerSessionStarted, setTimerSessionStarted] = useState(false);
  const [timerModalReason, setTimerModalReason] = useState<UsageTimerModalReason>(null);
  const [timerBusy, setTimerBusy] = useState(false);
  const [timerModalError, setTimerModalError] = useState<string | null>(null);
  const [bridgeReadyState, setBridgeReadyState] = useState<"idle" | "warming" | "ready" | "error">(
    "idle"
  );
  const [speechStatus, setSpeechStatus] = useState<{
    phase: "idle" | "loading" | "ready" | "error";
    progressPercent: number;
    engine: string | null;
    model: string | null;
    label: string | null;
    error: string | null;
  }>(() => browserSpeechClient.getStatus());

  const abortRef = useRef<AbortController | null>(null);
  const listenRef = useRef<AudioListenController | null>(null);
  const redirectedToAuthRef = useRef(false);
  const bridgeReadyStateRef = useRef<"idle" | "warming" | "ready" | "error">("idle");
  bridgeReadyStateRef.current = bridgeReadyState;
  const prewarmInFlightRef = useRef(false);
  const prewarmRetryDoneRef = useRef(false);
  const prewarmRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const opacityRef = useRef(opacity);
  opacityRef.current = opacity;
  const promptRef = useRef(prompt);
  promptRef.current = prompt;
  const committedPromptRef = useRef("");
  const liveSegmentsRef = useRef<Map<number, TranscriptSegment>>(new Map());
  const liveTargetDraftRef = useRef("");
  const activeLiveSeqRef = useRef<number | null>(null);
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const lastIpcShortcutRef = useRef<{ action: string; at: number }>({ action: "", at: 0 });
  const sendQuestionRef = useRef<(customPrompt?: string, attachmentsOverride?: ChatAttachment[]) => void>(() => {});
  const usageTimerRef = useRef<UsageTimerState | null>(null);
  usageTimerRef.current = usageTimer;
  const remainingSecondsRef = useRef(0);
  remainingSecondsRef.current = remainingSeconds;
  const pendingDeltaRef = useRef(0);
  const tickFlushingRef = useRef(false);
  const initialPopupShownRef = useRef(false);
  const timerSessionStartedRef = useRef(false);
  const sessionStartedAtRef = useRef<number | null>(null);
  const sessionTickedSecondsRef = useRef(0);
  const workspaceLockedRef = useRef(false);

  // Auth Guard Query
  const meQuery = useQuery({
    queryKey: ["auth-me"],
    queryFn: fetchAuthMe,
    staleTime: 0,
    refetchOnMount: "always"
  });
  const { config: liveProductConfig } = useLiveStorefront();
  const isStrictAdmin = Boolean(
    meQuery.data?.user?.isAdmin && isStrictAdminEmail(meQuery.data?.user?.email)
  );

  useEffect(() => {
    if (!meQuery.isFetching && meQuery.isSuccess && !meQuery.data.authenticated) {
      if (!redirectedToAuthRef.current) {
        redirectedToAuthRef.current = true;
        router.replace("/auth?mode=login");
      }
    }
  }, [meQuery.isFetching, meQuery.isSuccess, meQuery.data, router]);

  // Settings Query
  const settingsQuery = useQuery({
    queryKey: ["user-settings"],
    enabled: Boolean(meQuery.data?.authenticated),
    queryFn: async () => {
      const res = await authFetch("/api/settings");
      if (!res.ok) throw new Error("Failed to load settings");
      return (await res.json()) as {
        apiKeys: ApiKeysMap;
        templateSettings: TemplateSettings;
      };
    }
  });

  useEffect(() => {
    if (!settingsQuery.data) return;
    if (settingsQuery.data.apiKeys) {
      setApiKeys({ ...DEFAULT_API_KEYS, ...settingsQuery.data.apiKeys });
    }
    if (settingsQuery.data.templateSettings) {
      const merged = { ...DEFAULT_SETTINGS, ...settingsQuery.data.templateSettings };
      setSettings(merged);
    }
  }, [settingsQuery.data]);

  // Chats List Query
  const chatsQuery = useQuery({
    queryKey: ["chats-list", searchQuery],
    enabled: Boolean(meQuery.data?.authenticated),
    queryFn: async () => {
      const params = new URLSearchParams({ limit: "100" });
      if (searchQuery.trim()) params.set("q", searchQuery.trim());
      const res = await authFetch(`/api/chats?${params.toString()}`);
      if (!res.ok) throw new Error("Failed to load chats");
      const data = (await res.json()) as { chats?: ChatSummary[] };
      return data.chats || [];
    }
  });

  // Bookmarks Query
  const bookmarksQuery = useQuery({
    queryKey: ["bookmarks-list"],
    enabled: Boolean(meQuery.data?.authenticated),
    queryFn: async () => {
      const res = await authFetch("/api/bookmarks?limit=100");
      if (!res.ok) throw new Error("Failed to load bookmarks");
      const data = (await res.json()) as { bookmarks?: BookmarkItem[] };
      return data.bookmarks || [];
    }
  });

  useEffect(() => {
    if (typeof window === "undefined") return;
    setIsElectron(Boolean(window.aiBridgeDesktop?.isElectron));
    const bridge = window.aiBridgeDesktop;
    if (bridge?.isElectron && bridge.getAppInfo) {
      void bridge.getAppInfo().then((info) => {
        if (info.ok && info.updater) setDesktopUpdate(info.updater);
      }).catch(() => {});
    }
    const unsubscribeUpdate = bridge?.onUpdateStatus?.((status) => setDesktopUpdate(status));
    try {
      const savedOpacity = window.localStorage.getItem(WORKSPACE_OPACITY_STORAGE_KEY);
      if (savedOpacity !== null) {
        setOpacity(clampWorkspaceOpacity(savedOpacity));
      }
    } catch {}
    const mq = window.matchMedia("(max-width: 767px)");
    if (mq.matches) {
      setSidebarOpen(false);
    }
    const onMqChange = (e: MediaQueryListEvent) => {
      if (e.matches) setSidebarOpen(false);
    };
    mq.addEventListener("change", onMqChange);
    return () => {
      mq.removeEventListener("change", onMqChange);
      unsubscribeUpdate?.();
    };
  }, []);

  // Usage Timer Query (Free 30m w/ 3 pauses, or separate Pro/Premium active-AI timers stored in users DB)
  const usageTimerQuery = useQuery({
    queryKey: ["usage-timer"],
    enabled: Boolean(meQuery.data?.authenticated),
    staleTime: 0,
    refetchOnMount: "always",
    queryFn: async () => {
      const res = await authFetch("/api/usage-timer");
      if (!res.ok) throw new Error("Failed to load usage timer");
      const data = (await res.json()) as { timer?: UsageTimerState };
      if (!data.timer) throw new Error("Invalid timer payload");
      return data.timer;
    }
  });

  const applyServerTimerState = useCallback((next: UsageTimerState) => {
    setUsageTimer(next);
    usageTimerRef.current = next;
    const adjustedRemaining = Math.max(0, next.remainingSeconds - pendingDeltaRef.current);
    setRemainingSeconds(adjustedRemaining);
    remainingSecondsRef.current = adjustedRemaining;

    if (next.isExpired || adjustedRemaining <= 0) {
      setTimerModalReason("expired");
    } else if (next.isPaused) {
      setTimerModalReason("paused");
    }
  }, []);

  useEffect(() => {
    const serverTimer = usageTimerQuery.data;
    if (!serverTimer) return;
    setUsageTimer(serverTimer);
    usageTimerRef.current = serverTimer;
    const adjustedRemaining = Math.max(0, serverTimer.remainingSeconds - pendingDeltaRef.current);
    setRemainingSeconds(adjustedRemaining);
    remainingSecondsRef.current = adjustedRemaining;

    if (!initialPopupShownRef.current) {
      initialPopupShownRef.current = true;
      if (serverTimer.isExpired || adjustedRemaining <= 0) {
        setTimerModalReason("expired");
      } else if (serverTimer.isPaused) {
        setTimerModalReason("paused");
      } else if (serverTimer.tier === "free") {
        setTimerModalReason("initial");
      }
    } else if (serverTimer.isExpired || adjustedRemaining <= 0) {
      setTimerModalReason("expired");
    }
  }, [usageTimerQuery.data]);

  const workspaceLocked = Boolean(
    usageTimer && (usageTimer.isPaused || usageTimer.isExpired || remainingSeconds <= 0)
  );
  const lockReason: "paused" | "expired" | null = usageTimer
    ? usageTimer.isExpired || remainingSeconds <= 0
      ? "expired"
      : usageTimer.isPaused
        ? "paused"
        : null
    : null;
  workspaceLockedRef.current = workspaceLocked;

  const stopActiveWorkspaceAi = useCallback(() => {
    if (abortRef.current) {
      abortRef.current.abort();
    }
    if (listenRef.current?.isListening()) {
      void listenRef.current.stop();
    }
  }, []);

  const flushPendingTimerDelta = useCallback(
    async (keepalive = false) => {
      const delta = Math.trunc(pendingDeltaRef.current);
      if (delta <= 0) return;

      if (keepalive) {
        pendingDeltaRef.current = 0;
        const token = getAuthToken();
        void fetch(apiUrl("/api/usage-timer/tick"), {
          method: "POST",
          keepalive: true,
          credentials: "include",
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {})
          },
          body: JSON.stringify({ deltaSeconds: Math.min(180, delta) })
        }).catch(() => {});
        return;
      }

      if (tickFlushingRef.current) return;
      tickFlushingRef.current = true;
      pendingDeltaRef.current = 0;

      try {
        const res = await authFetch("/api/usage-timer/tick", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ deltaSeconds: Math.min(180, delta) })
        });
        const data = (await res.json().catch(() => ({}))) as {
          timer?: UsageTimerState;
          blockedReason?: string;
        };
        if (data.timer) {
          applyServerTimerState(data.timer);
          if (data.timer.isExpired || data.timer.isPaused) {
            stopActiveWorkspaceAi();
          }
        } else if (res.status === 402 || res.status === 423) {
          void queryClient.invalidateQueries({ queryKey: ["usage-timer"] });
        }
      } catch {
        pendingDeltaRef.current += delta;
      } finally {
        tickFlushingRef.current = false;
      }
    },
    [applyServerTimerState, queryClient, stopActiveWorkspaceAi]
  );

  // Silently warm default backend runtime when workspace loads
  const isAuthenticated = Boolean(meQuery.data?.authenticated);
  const isWorkspacePage = isWorkspaceRoute(pathname);
  void busyAiOpsCount;

  const activateTimerSession = useCallback(() => {
    const cur = usageTimerRef.current;
    if (cur && (cur.isPaused || cur.isExpired || remainingSecondsRef.current <= 0)) {
      return;
    }
    if (!timerSessionStartedRef.current) {
      timerSessionStartedRef.current = true;
      sessionStartedAtRef.current = Date.now();
      sessionTickedSecondsRef.current = 0;
      setTimerSessionStarted(true);
    }
  }, []);

  const reconcileSessionElapsed = useCallback(() => {
    if (!timerSessionStartedRef.current || sessionStartedAtRef.current === null) {
      return pendingDeltaRef.current;
    }
    const elapsedSec = Math.max(
      1,
      Math.round((Date.now() - sessionStartedAtRef.current) / 1000)
    );
    const missing = Math.max(0, elapsedSec - sessionTickedSecondsRef.current);
    sessionStartedAtRef.current = null;
    sessionTickedSecondsRef.current = 0;
    timerSessionStartedRef.current = false;
    setTimerSessionStarted(false);

    if (missing > 0) {
      const applied = Math.min(remainingSecondsRef.current, missing);
      if (applied > 0) {
        const nextRem = Math.max(0, remainingSecondsRef.current - applied);
        remainingSecondsRef.current = nextRem;
        setRemainingSeconds(nextRem);
        pendingDeltaRef.current += applied;
        if (nextRem <= 0) {
          setTimerModalReason("expired");
        }
      }
    }
    return pendingDeltaRef.current;
  }, []);

  // Unified workspace countdown (Free & Paid): stays idle until the user's first AI question/interaction,
  // then counts down continuously every second until leaving the workspace, exiting the app, or expiring.
  useEffect(() => {
    if (!isAuthenticated || !isWorkspacePage || !usageTimer) return;
    if (usageTimer.isPaused || usageTimer.isExpired || remainingSecondsRef.current <= 0) {
      timerSessionStartedRef.current = false;
      sessionStartedAtRef.current = null;
      sessionTickedSecondsRef.current = 0;
      setTimerSessionStarted(false);
      stopActiveWorkspaceAi();
      return;
    }
    if (!timerSessionStarted) return;

    if (sessionStartedAtRef.current === null) {
      sessionStartedAtRef.current = Date.now();
      sessionTickedSecondsRef.current = 0;
    }

    const flushThreshold = usageTimer.tier === "free" ? 5 : 5;
    const interval = setInterval(() => {
      const nextRem = Math.max(0, remainingSecondsRef.current - 1);
      remainingSecondsRef.current = nextRem;
      setRemainingSeconds(nextRem);
      sessionTickedSecondsRef.current += 1;
      pendingDeltaRef.current += 1;

      if (nextRem <= 0) {
        timerSessionStartedRef.current = false;
        sessionStartedAtRef.current = null;
        sessionTickedSecondsRef.current = 0;
        setTimerSessionStarted(false);
        stopActiveWorkspaceAi();
        setTimerModalReason("expired");
        void flushPendingTimerDelta(false);
      } else if (pendingDeltaRef.current >= flushThreshold) {
        void flushPendingTimerDelta(false);
      }
    }, 1000);

    return () => {
      clearInterval(interval);
    };
  }, [
    isAuthenticated,
    isWorkspacePage,
    timerSessionStarted,
    usageTimer?.tier,
    usageTimer?.isPaused,
    usageTimer?.isExpired,
    flushPendingTimerDelta,
    stopActiveWorkspaceAi
  ]);

  // Pause & flush elapsed seconds to users DB only when leaving /workspace, closing the window, or exiting the app
  useEffect(() => {
    if (!isAuthenticated || !isWorkspacePage) return;
    const onUnload = () => {
      reconcileSessionElapsed();
      void flushPendingTimerDelta(true);
    };
    window.addEventListener("pagehide", onUnload);
    window.addEventListener("beforeunload", onUnload);
    return () => {
      window.removeEventListener("pagehide", onUnload);
      window.removeEventListener("beforeunload", onUnload);
      onUnload();
    };
  }, [isAuthenticated, isWorkspacePage, flushPendingTimerDelta, reconcileSessionElapsed]);

  const handlePauseTimer = useCallback(async () => {
    if (timerBusy) return;
    setTimerBusy(true);
    setTimerModalError(null);
    stopActiveWorkspaceAi();
    reconcileSessionElapsed();
    const pendingDelta = Math.max(0, Math.min(180, Math.trunc(pendingDeltaRef.current)));
    pendingDeltaRef.current = 0;

    try {
      const res = await authFetch("/api/usage-timer/pause", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pendingDeltaSeconds: pendingDelta })
      });
      const data = (await res.json().catch(() => ({}))) as {
        timer?: UsageTimerState;
        error?: string;
      };
      if (!res.ok || !data.timer) {
        throw new Error(data.error || "Unable to pause countdown.");
      }
      applyServerTimerState(data.timer);
      setTimerModalReason("paused");
      setStatusBanner(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not pause timer.";
      setTimerModalError(msg);
      setStatusBanner({ text: msg, tone: "error" });
    } finally {
      setTimerBusy(false);
    }
  }, [applyServerTimerState, reconcileSessionElapsed, stopActiveWorkspaceAi, timerBusy]);

  const handleResumeTimer = useCallback(async () => {
    if (timerBusy) return;
    setTimerBusy(true);
    setTimerModalError(null);
    try {
      const res = await authFetch("/api/usage-timer/resume", { method: "POST" });
      const data = (await res.json().catch(() => ({}))) as {
        timer?: UsageTimerState;
        error?: string;
      };
      if (!res.ok || !data.timer) {
        throw new Error(data.error || "Unable to resume countdown.");
      }
      applyServerTimerState(data.timer);
      setTimerModalReason(null);
      activateTimerSession();
      setStatusBanner({ text: "Countdown resumed — workspace unlocked.", tone: "success" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not resume timer.";
      setTimerModalError(msg);
      setStatusBanner({ text: msg, tone: "error" });
    } finally {
      setTimerBusy(false);
    }
  }, [activateTimerSession, applyServerTimerState, timerBusy]);

  const handleGoToPricing = useCallback(
    (planId?: string) => {
      reconcileSessionElapsed();
      void flushPendingTimerDelta(true);
      setTimerModalReason(null);
      const target = planId ? `/?plan=${encodeURIComponent(planId)}#pricing` : "/#pricing";
      router.push(target);
    },
    [flushPendingTimerDelta, reconcileSessionElapsed, router]
  );

  const openUpgradeModalForCurrentState = useCallback(() => {
    setTimerModalError(null);
    const cur = usageTimerRef.current;
    if (cur?.isExpired || remainingSecondsRef.current <= 0) {
      setTimerModalReason("expired");
    } else if (cur?.isPaused) {
      setTimerModalReason("paused");
    } else {
      setTimerModalReason("initial");
    }
  }, []);

  const handleDismissTimerModal = useCallback(() => {
    setTimerModalReason(null);
  }, []);

  // Apply overlay opacity ONLY while authenticated inside /workspace; always restore 100% opacity when leaving.
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!isAuthenticated || !isWorkspacePage) {
      void window.aiBridgeDesktop?.setWorkspaceActive?.(false);
      return;
    }
    void window.aiBridgeDesktop?.setWorkspaceActive?.(true, opacityRef.current);
    return () => {
      void window.aiBridgeDesktop?.setWorkspaceActive?.(false);
    };
  }, [isAuthenticated, isWorkspacePage]);

  // Keep Electron informed when an interview, AI stream, audio capture, or draft is active
  // so background remote-frontend updates never interrupt live work.
  useEffect(() => {
    if (typeof window === "undefined" || !window.aiBridgeDesktop?.setActivityState) return;
    void window.aiBridgeDesktop.setActivityState({
      streaming: isStreaming,
      listening: isListening,
      readingScreen: isReadingScreen,
      busyAiOpsCount,
      interviewActive: Boolean(timerSessionStarted && !workspaceLocked),
      hasDraft: Boolean(prompt.trim() || attachments.length > 0),
      modalOpen: Boolean(settingsModalOpen || cropModalImage || timerModalReason),
      route: pathname || "/workspace"
    });
  }, [
    attachments.length,
    busyAiOpsCount,
    cropModalImage,
    isListening,
    isReadingScreen,
    isStreaming,
    pathname,
    prompt,
    settingsModalOpen,
    timerModalReason,
    timerSessionStarted,
    workspaceLocked
  ]);

  useEffect(() => {
    return () => {
      if (typeof window !== "undefined") {
        void window.aiBridgeDesktop?.setActivityState?.({
          streaming: false,
          listening: false,
          readingScreen: false,
          busyAiOpsCount: 0,
          interviewActive: false,
          hasDraft: false,
          modalOpen: false,
          route: "/"
        });
      }
    };
  }, []);

  const handleOpacityChange = useCallback((val: number) => {
    const next = clampWorkspaceOpacity(val);
    setOpacity(next);
    try {
      window.localStorage.setItem(WORKSPACE_OPACITY_STORAGE_KEY, String(next));
    } catch {}
    void window.aiBridgeDesktop?.setOpacity?.(next);
  }, []);

  const triggerWorkspacePrewarm = useCallback(async (forceRetry = false) => {
    if (prewarmInFlightRef.current) return;
    if (!forceRetry && bridgeReadyStateRef.current === "ready") return;
    prewarmInFlightRef.current = true;
    setBridgeReadyState("warming");
    try {
      const res = await authFetch("/api/bridge/prewarm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: "deepai",
          browser: "chrome",
          directApiMode: false
        })
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        status?: { ready?: boolean };
      };
      if (res.ok && data?.status?.ready) {
        prewarmRetryDoneRef.current = false;
        setBridgeReadyState("ready");
      } else {
        setBridgeReadyState("error");
        if (!prewarmRetryDoneRef.current) {
          prewarmRetryDoneRef.current = true;
          if (prewarmRetryTimerRef.current) clearTimeout(prewarmRetryTimerRef.current);
          prewarmRetryTimerRef.current = setTimeout(() => {
            void triggerWorkspacePrewarm(true);
          }, 2000);
        }
      }
    } catch {
      setBridgeReadyState("error");
      if (!prewarmRetryDoneRef.current) {
        prewarmRetryDoneRef.current = true;
        if (prewarmRetryTimerRef.current) clearTimeout(prewarmRetryTimerRef.current);
        prewarmRetryTimerRef.current = setTimeout(() => {
          void triggerWorkspacePrewarm(true);
        }, 2000);
      }
    } finally {
      prewarmInFlightRef.current = false;
    }
  }, []);

  useEffect(() => {
    if (!isWorkspacePage) return;
    if (!isAuthenticated && !getAuthToken()) return;
    void triggerWorkspacePrewarm(false);

    let unsubscribeSpeech = () => {};
    if (typeof window !== "undefined" && hasDesktopLocalSpeechBridge(window.aiBridgeDesktop)) {
      const desktop = window.aiBridgeDesktop!;
      const applyDesktopSnap = (snap: DesktopSpeechStatusSnapshot | null | undefined) => {
        if (!snap) return;
        setSpeechStatus({
          phase: snap.phase || "idle",
          progressPercent: typeof snap.progressPercent === "number" ? snap.progressPercent : 0,
          engine: snap.engine || null,
          model: snap.model || null,
          label: snap.label || null,
          error: snap.error || null
        });
      };
      if (typeof desktop.onSpeechStatus === "function") {
        unsubscribeSpeech = desktop.onSpeechStatus(applyDesktopSnap);
      }
      if (typeof desktop.getSpeechStatus === "function") {
        void desktop
          .getSpeechStatus()
          .then((res) => applyDesktopSnap(res))
          .catch(() => {});
      }
      if (typeof desktop.prewarmSpeech === "function") {
        void desktop
          .prewarmSpeech()
          .then((res) => applyDesktopSnap(res))
          .catch(() => {});
      }
    } else {
      unsubscribeSpeech = browserSpeechClient.subscribe(setSpeechStatus);
      if (browserSpeechClient.isSupported()) {
        void browserSpeechClient.prewarm().catch(() => {});
      }
    }

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible" && bridgeReadyStateRef.current !== "ready") {
        void triggerWorkspacePrewarm(true);
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      unsubscribeSpeech();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (prewarmRetryTimerRef.current) {
        clearTimeout(prewarmRetryTimerRef.current);
        prewarmRetryTimerRef.current = null;
      }
    };
  }, [isAuthenticated, isWorkspacePage, triggerWorkspacePrewarm]);

  const syncComposedPrompt = useCallback(() => {
    const composed = assembleLiveTranscriptSegments(
      committedPromptRef.current,
      Array.from(liveSegmentsRef.current.values())
    );
    promptRef.current = composed;
    setPrompt(composed);
    return composed;
  }, []);

  const resetComposerText = useCallback((nextText = "") => {
    committedPromptRef.current = nextText;
    liveSegmentsRef.current.clear();
    liveTargetDraftRef.current = "";
    activeLiveSeqRef.current = null;
    promptRef.current = nextText;
    setPrompt(nextText);
  }, []);

  // Initialize AudioListenController once
  useEffect(() => {
    const controller = new AudioListenController({
      onListeningChange: (listening) => {
        setIsListening(listening);
        if (listening) {
          committedPromptRef.current = promptRef.current.trim();
          liveSegmentsRef.current.clear();
          liveTargetDraftRef.current = "";
          activeLiveSeqRef.current = null;
          setInterimTranscript("");
          return;
        }

        if (activeLiveSeqRef.current !== null && liveTargetDraftRef.current) {
          const prevSlot = liveSegmentsRef.current.get(activeLiveSeqRef.current);
          if (!prevSlot?.finalized) {
            liveSegmentsRef.current.set(activeLiveSeqRef.current, {
              seq: activeLiveSeqRef.current,
              text: liveTargetDraftRef.current,
              finalized: true
            });
          }
        }
        const frozen = assembleLiveTranscriptSegments(
          committedPromptRef.current,
          Array.from(liveSegmentsRef.current.values())
        );
        committedPromptRef.current = frozen;
        liveSegmentsRef.current.clear();
        liveTargetDraftRef.current = "";
        activeLiveSeqRef.current = null;
        promptRef.current = frozen;
        setPrompt(frozen);
        setInterimTranscript("");
      },
      onAudioSourceChange: (source) => setListenSource(source),
      onStatus: (text, tone = "info") => setStatusBanner({ text, tone }),
      onInterimTranscript: (text, seq, isPartialStream) => {
        if (!text) {
          liveTargetDraftRef.current = "";
          setInterimTranscript("");
          return;
        }
        const slotSeq = typeof seq === "number" ? seq : 0;
        const existingSlot = liveSegmentsRef.current.get(slotSeq);
        if (existingSlot?.finalized) {
          return;
        }

        if (activeLiveSeqRef.current !== null && slotSeq > activeLiveSeqRef.current) {
          const prevSeq = activeLiveSeqRef.current;
          const prevSlot = liveSegmentsRef.current.get(prevSeq);
          const prevFull = liveTargetDraftRef.current || prevSlot?.text || "";
          if (prevFull && !prevSlot?.finalized) {
            liveSegmentsRef.current.set(prevSeq, {
              seq: prevSeq,
              text: prevFull,
              finalized: false
            });
          }
        }
        activeLiveSeqRef.current = slotSeq;

        const stableText = resolveStreamInterimText(
          existingSlot?.text || "",
          text,
          Boolean(isPartialStream)
        );
        if (stableText === existingSlot?.text && liveTargetDraftRef.current === stableText) {
          return;
        }

        setInterimTranscript(stableText);
        liveTargetDraftRef.current = stableText;
        liveSegmentsRef.current.set(slotSeq, {
          seq: slotSeq,
          text: stableText,
          finalized: false
        });
        syncComposedPrompt();
      },
      onFinalTranscript: (text, _engineLabel, seq) => {
        setHasRingAudio(true);
        if (typeof seq === "number" && controller.isListening()) {
          if (activeLiveSeqRef.current === seq) {
            liveTargetDraftRef.current = "";
            setInterimTranscript("");
          }
          liveSegmentsRef.current.set(seq, {
            seq,
            text,
            finalized: true
          });
          syncComposedPrompt();
          return;
        }

        // Last 30s replay or post-stop commit
        committedPromptRef.current = mergeTranscriptOverlap(committedPromptRef.current, text);
        liveTargetDraftRef.current = "";
        setInterimTranscript("");
        syncComposedPrompt();
      },
      onAutoSendTrigger: () => {
        if (activeLiveSeqRef.current !== null && liveTargetDraftRef.current) {
          const curSeq = activeLiveSeqRef.current;
          liveSegmentsRef.current.set(curSeq, {
            seq: curSeq,
            text: liveTargetDraftRef.current,
            finalized: true
          });
          liveTargetDraftRef.current = "";
        }
        const assembled = syncComposedPrompt();
        committedPromptRef.current = assembled;
        if (assembled.trim()) {
          sendQuestionRef.current();
        }
      },
      onDisplayStreamChange: (hasVideo) => setHasCachedScreen(hasVideo),
      onAudioLevel: () => {
        if (controller.hasRingAudio(1)) {
          setHasRingAudio(true);
        }
      }
    });
    listenRef.current = controller;
    return () => {
      controller.destroy();
      listenRef.current = null;
    };
  }, [syncComposedPrompt]);

  useEffect(() => {
    listenRef.current?.setAutoSendEnabled(Boolean(settings.autoSendOnSilence));
  }, [settings.autoSendOnSilence]);

  const sendQuestion = useCallback(
    async (overridePrompt?: string, attachmentsOverride?: ChatAttachment[]) => {
      if (isStreaming) return;
      if (workspaceLockedRef.current) {
        openUpgradeModalForCurrentState();
        return;
      }
      const currentPrompt = (overridePrompt !== undefined ? overridePrompt : promptRef.current).trim();
      const currentAttachments = attachmentsOverride ?? (overridePrompt !== undefined ? [] : attachmentsRef.current);

      if (!currentPrompt && currentAttachments.length === 0) return;

      // Start session countdown immediately on the first question/message (not after AI replies)
      activateTimerSession();

      const userDisplayAttachments = currentAttachments.map((a) => ({
        name: a.name,
        kind: a.kind,
        imageDataUrl: a.kind === "image" ? a.imageDataUrl : undefined
      }));

      const displayPrompt =
        currentPrompt ||
        (currentAttachments.length > 0 ? "[Attached screenshot / files]" : "");

      const tempUserMsg: UiChatMessage = {
        id: `temp-u-${Date.now()}`,
        role: "user",
        text: displayPrompt,
        attachments: userDisplayAttachments,
        createdAt: new Date().toISOString()
      };

      setMessages((prev) => [...prev, tempUserMsg]);
      if (overridePrompt === undefined || attachmentsOverride !== undefined) {
        resetComposerText("");
        attachmentsRef.current = [];
        setAttachments([]);
      }
      setIsStreaming(true);
      setStreamingText("");
      setStreamingInfo("Connecting...");
      setStatusBanner(null);

      const ctrl = new AbortController();
      abortRef.current = ctrl;

      let resolvedChatId = activeChatId;
      let latestAccumulated = "";

      try {
        const res = await authFetch("/api/chat/stream", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: ctrl.signal,
          body: JSON.stringify({
            message: currentPrompt,
            provider: "deepai",
            browser: "chrome",
            directApiMode: false,
            interviewMode: settings.interviewMode,
            answerStyle: settings.answerStyle,
            contextWindowEnabled: settings.contextWindowEnabled,
            teleprompterMode: settings.teleprompterMode,
            autoFallbackEnabled: true,
            customTemplate: settings.customTemplate,
            interviewProfile: {
              role: settings.role,
              experience: settings.experience,
              techStack: settings.techStack,
              companyName: settings.companyName,
              keyDetails: settings.keyDetails,
              resumeText: settings.resumeText,
              jobDescription: settings.jobDescription
            },
            attachments: currentAttachments,
            chatId: activeChatId
          })
        });

        if (!res.ok) {
          const errBody = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
          if (
            res.status === 402 ||
            res.status === 423 ||
            errBody.code === "USAGE_TIMER_EXPIRED" ||
            errBody.code === "USAGE_TIMER_PAUSED"
          ) {
            void queryClient.invalidateQueries({ queryKey: ["usage-timer"] });
            setTimerModalReason(
              res.status === 423 || errBody.code === "USAGE_TIMER_PAUSED" ? "paused" : "expired"
            );
          }
          throw new Error(errBody.error || `Request failed (${res.status})`);
        }

        const reader = res.body?.getReader();
        if (!reader) throw new Error("Streaming reader unavailable.");
        const decoder = new TextDecoder();
        let sseBuffer = "";

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          sseBuffer += decoder.decode(value, { stream: true });

          const events = sseBuffer.split("\n\n");
          sseBuffer = events.pop() || "";

          for (const rawEvent of events) {
            const lines = rawEvent.split("\n");
            for (const line of lines) {
              if (!line.startsWith("data:")) continue;
              const jsonStr = line.slice(5).trim();
              if (!jsonStr) continue;
              let evt: ChatSseEvent | null = null;
              try {
                evt = JSON.parse(jsonStr) as ChatSseEvent;
              } catch {
                continue;
              }
              if (!evt) continue;

              if (evt.type === "chat" && evt.chatId) {
                resolvedChatId = evt.chatId;
                setActiveChatId(evt.chatId);
              } else if (evt.type === "info") {
                setStreamingInfo("Generating response...");
              } else if (evt.type === "chunk") {
                latestAccumulated = evt.text || latestAccumulated;
                setStreamingText(latestAccumulated);
                setStreamingInfo("Streaming...");
              } else if (evt.type === "done") {
                latestAccumulated = evt.text || latestAccumulated;
                if (evt.chatId) {
                  resolvedChatId = evt.chatId;
                  setActiveChatId(evt.chatId);
                }
              } else if (evt.type === "error") {
                throw new Error(evt.error || "Unable to generate a response right now.");
              }
            }
          }
        }

        if (latestAccumulated) {
          setIsStreaming(false);
          setStreamingText("");
          setStreamingInfo("");
          setMessages((prev) => [
            ...prev,
            {
              id: `a-${Date.now()}`,
              role: "assistant",
              text: latestAccumulated,
              provider: "Quick Round AI",
              createdAt: new Date().toISOString()
            }
          ]);
        }
        await queryClient.invalidateQueries({ queryKey: ["chats-list"] });
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") {
          if (latestAccumulated) {
            setMessages((prev) => [
              ...prev,
              {
                id: `a-stopped-${Date.now()}`,
                role: "assistant",
                text: `${latestAccumulated}\n\n*[Generation stopped]*`,
                provider: "Quick Round AI",
                createdAt: new Date().toISOString()
              }
            ]);
          }
        } else {
          setStatusBanner({
            text: err instanceof Error ? err.message : "Unable to generate a response right now.",
            tone: "error"
          });
        }
      } finally {
        setIsStreaming(false);
        setStreamingText("");
        setStreamingInfo("");
        abortRef.current = null;
        if (resolvedChatId) {
          void queryClient.invalidateQueries({ queryKey: ["chats-list"] });
        }
      }
    },
    [activateTimerSession, activeChatId, isStreaming, queryClient, settings]
  );

  sendQuestionRef.current = sendQuestion;

  function handleStopStreaming() {
    if (abortRef.current) {
      abortRef.current.abort();
    }
  }

  async function handleSelectChat(chatId: string) {
    try {
      const res = await authFetch(`/api/chats/${encodeURIComponent(chatId)}`);
      if (!res.ok) return;
      const data = (await res.json()) as { chat?: ChatDetail };
      if (!data.chat) return;
      setActiveChatId(data.chat.id);
      setMessages(
        (data.chat.messages || []).map((m) => ({
          ...m,
          attachments: m.attachments
        }))
      );
      if (typeof window !== "undefined" && window.innerWidth < 768) {
        setSidebarOpen(false);
      }
    } catch {
      setStatusBanner({ text: "Could not load conversation.", tone: "error" });
    }
  }

  function handleNewChat() {
    setActiveChatId(null);
    setMessages([]);
    setStatusBanner(null);
    if (typeof window !== "undefined" && window.innerWidth < 768) {
      setSidebarOpen(false);
    }
  }

  async function handleRenameChat(chatId: string, title: string) {
    const res = await authFetch(`/api/chats/${encodeURIComponent(chatId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title })
    });
    if (res.ok) {
      await queryClient.invalidateQueries({ queryKey: ["chats-list"] });
    }
  }

  async function handleDeleteChat(chatId: string) {
    const res = await authFetch(`/api/chats/${encodeURIComponent(chatId)}`, {
      method: "DELETE"
    });
    if (res.ok) {
      if (activeChatId === chatId) {
        setActiveChatId(null);
        setMessages([]);
      }
      await queryClient.invalidateQueries({ queryKey: ["chats-list"] });
    }
  }

  async function handleSaveBookmark(
    msgId: string,
    question: string,
    answer: string,
    providerLabel: string
  ) {
    const res = await authFetch("/api/bookmarks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chatId: activeChatId,
        question,
        answer,
        provider: providerLabel,
        answerStyle: settings.answerStyle
      })
    });
    if (res.ok) {
      setMessages((prev) =>
        prev.map((m) => (m.id === msgId ? { ...m, bookmarkSaved: true } : m))
      );
      setStatusBanner({ text: "Saved to Revision Bookmarks.", tone: "success" });
      await queryClient.invalidateQueries({ queryKey: ["bookmarks-list"] });
    }
  }

  async function handleDeleteBookmark(bookmarkId: string) {
    const res = await authFetch(`/api/bookmarks/${encodeURIComponent(bookmarkId)}`, {
      method: "DELETE"
    });
    if (res.ok) {
      await queryClient.invalidateQueries({ queryKey: ["bookmarks-list"] });
    }
  }

  async function handleGenerateQuiz() {
    if (workspaceLockedRef.current) {
      openUpgradeModalForCurrentState();
      return;
    }
    activateTimerSession();
    const res = await authFetch("/api/bookmarks/quiz", { method: "POST" });
    const data = (await res.json().catch(() => ({}))) as {
      quizPrompt?: string;
      error?: string;
    };
    if (!res.ok || !data.quizPrompt) {
      setStatusBanner({
        text: data.error || "Could not generate mock quiz.",
        tone: "error"
      });
      return;
    }
    setActiveChatId(null);
    setMessages([]);
    void sendQuestion(data.quizPrompt);
  }

  const updateSettings = useCallback(
    async (patch: Partial<TemplateSettings>) => {
      const next = { ...settingsRef.current, ...patch };
      settingsRef.current = next;
      setSettings(next);
      if (patch.compactMode !== undefined && window.aiBridgeDesktop?.setCompactMode) {
        await window.aiBridgeDesktop.setCompactMode(Boolean(patch.compactMode)).catch(() => {});
      }
      const res = await authFetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ templateSettings: patch })
      });
      if (res.ok) {
        await queryClient.invalidateQueries({ queryKey: ["user-settings"] });
      }
    },
    [queryClient]
  );

  async function handleSaveSettingsModal(payload: {
    templateSettings: Partial<TemplateSettings>;
    apiKeys: ApiKeysMap;
  }) {
    const res = await authFetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) {
      throw new Error(data.error || "Failed to save settings.");
    }
    setSettings((prev) => ({ ...prev, ...payload.templateSettings }));
    setApiKeys(payload.apiKeys);
    setStatusBanner({ text: "Profile & resume settings saved.", tone: "success" });
    await queryClient.invalidateQueries({ queryKey: ["user-settings"] });
  }

  async function handleAddFiles(fileList: FileList | File[], source: "upload" | "paste" = "upload") {
    if (workspaceLockedRef.current) {
      openUpgradeModalForCurrentState();
      return;
    }
    const files = Array.from(fileList);
    if (!files.length) return;
    const added: ChatAttachment[] = [];

    for (const file of files) {
      if (attachmentsRef.current.length + added.length >= 8) break;
      if (file.type.startsWith("image/")) {
        try {
          const pngDataUrl = await imageFileOrBlobToPngDataUrl(file);
          added.push({
            id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            name: file.name || "pasted-image.png",
            mimeType: "image/png",
            kind: "image",
            imageDataUrl: pngDataUrl,
            source,
            size: file.size
          });
        } catch {
          setStatusBanner({ text: `Could not read image ${file.name}.`, tone: "error" });
        }
      } else {
        try {
          const text = await file.text();
          if (text.trim()) {
            added.push({
              id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
              name: file.name || "attachment.txt",
              mimeType: file.type || "text/plain",
              kind: "text",
              textContent: text.slice(0, 12000),
              source,
              size: file.size
            });
          }
        } catch {
          setStatusBanner({ text: `Could not read file ${file.name}.`, tone: "error" });
        }
      }
    }

    if (added.length > 0) {
      setAttachments((prev) => [...prev, ...added].slice(0, 8));
      for (const att of added) {
        if (att.kind === "image" && att.imageDataUrl && att.id) {
          void preExtractAttachmentOcr(att.id, att.imageDataUrl, false);
        }
      }
    }
  }

  function preExtractAttachmentOcr(attId: string, dataUrl: string, updateBanner = true) {
    void (async () => {
      try {
        const res = await authFetch("/api/ocr", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ imageDataUrl: dataUrl, silent: true })
        });
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          text?: string;
        };
        if (!res.ok || !data.ok || !data.text) return;
        const cleanText = data.text.trim();
        if (!cleanText) return;

        let stillAttached = false;
        const nextList = attachmentsRef.current.map((item) => {
          if (item.id === attId) {
            stillAttached = true;
            return { ...item, ocrText: cleanText };
          }
          return item;
        });
        if (stillAttached) {
          attachmentsRef.current = nextList;
          setAttachments(nextList);
          if (updateBanner) {
            setStatusBanner({
              text: "Screenshot + extracted screen text ready to send.",
              tone: "success"
            });
          }
        }
      } catch {
        // Silent fallback: server will extract OCR on submit if needed
      }
    })();
  }

  function attachCapturedImage(dataUrl: string, name = "screen-capture.png") {
    const attId = `screen-${Date.now()}`;
    const filtered = attachmentsRef.current.filter((item) => item.source !== "screen");
    const nextAtt: ChatAttachment = {
      id: attId,
      name,
      mimeType: "image/png",
      kind: "image",
      imageDataUrl: dataUrl,
      source: "screen"
    };
    const nextList = [...filtered, nextAtt].slice(0, 8);
    attachmentsRef.current = nextList;
    setAttachments(nextList);
    if (!promptRef.current.trim()) {
      resetComposerText(DEFAULT_SCREENSHOT_PROMPT);
    }
    setStatusBanner({
      text: "Screen captured and attached — extracting screen text in background...",
      tone: "info"
    });
    preExtractAttachmentOcr(attId, dataUrl, true);
  }

  async function runOcrAndInsert(imageDataUrl: string) {
    if (workspaceLockedRef.current) {
      openUpgradeModalForCurrentState();
      return;
    }
    activateTimerSession();
    const attId = `screen-${Date.now()}`;
    const filtered = attachmentsRef.current.filter((item) => item.source !== "screen");
    const screenAtt: ChatAttachment = {
      id: attId,
      name: "screen-crop.png",
      mimeType: "image/png",
      kind: "image",
      imageDataUrl,
      source: "screen"
    };
    const withImage = [...filtered, screenAtt].slice(0, 8);
    attachmentsRef.current = withImage;
    setAttachments(withImage);
    if (!promptRef.current.trim()) {
      resetComposerText(DEFAULT_SCREENSHOT_PROMPT);
    }

    setBusyAiOpsCount((n) => n + 1);
    setStatusBanner({ text: "Extracting screen text (image attached)...", tone: "info" });
    try {
      const res = await authFetch("/api/ocr", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ imageDataUrl })
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        text?: string;
        error?: string;
      };
      if (!res.ok || !data.ok || !data.text) {
        if (res.status === 402 || res.status === 423) {
          void queryClient.invalidateQueries({ queryKey: ["usage-timer"] });
          setTimerModalReason(res.status === 423 ? "paused" : "expired");
        }
        setStatusBanner({
          text: data.error
            ? `${data.error} Screenshot image remains attached.`
            : "No readable text found — screenshot image remains attached.",
          tone: "warn"
        });
        return;
      }
      const cleanText = data.text.trim();
      const updatedList = attachmentsRef.current.map((item) =>
        item.id === attId ? { ...item, ocrText: cleanText } : item
      );
      attachmentsRef.current = updatedList;
      setAttachments(updatedList);
      resetComposerText(buildScreenContextForInput(cleanText, promptRef.current));
      setStatusBanner({
        text: "Screen image attached and OCR text inserted.",
        tone: "success"
      });
    } finally {
      setBusyAiOpsCount((n) => Math.max(0, n - 1));
    }
  }

  const presentCapturedScreen = (dataUrl: string, submitAfterCapture = false) => {
    activateTimerSession();
    if (settings.regionSelectBeforeOcr && !submitAfterCapture) {
      setStatusBanner({
        text: "Screen captured silently — drag a region to crop, run OCR, or attach for Vision AI.",
        tone: "success"
      });
      setCropModalImage(dataUrl);
    } else {
      if (submitAfterCapture) {
        if (isStreaming) {
          setStatusBanner({ text: "Wait for the current answer to finish before analyzing another screen.", tone: "warn" });
          return;
        }
        const screenshot: ChatAttachment = {
          id: `screen-${Date.now()}`,
          name: "screen-capture.png",
          mimeType: "image/png",
          kind: "image",
          imageDataUrl: dataUrl,
          source: "screen"
        };
        const nextAttachments = [...attachmentsRef.current.filter((item) => item.source !== "screen"), screenshot].slice(0, 8);
        const nextPrompt = promptRef.current.trim() || DEFAULT_SCREENSHOT_PROMPT;
        attachmentsRef.current = nextAttachments;
        setAttachments(nextAttachments);
        resetComposerText(nextPrompt);
        setStatusBanner({ text: "Screen captured. Sending it for analysis...", tone: "info" });
        sendQuestionRef.current(nextPrompt, nextAttachments);
      } else {
        attachCapturedImage(dataUrl);
      }
    }
  };

  const handleReadScreen = useCallback(async (submitAfterCapture = false) => {
    if (isReadingScreen) return;
    if (workspaceLockedRef.current) {
      openUpgradeModalForCurrentState();
      return;
    }
    if (liveProductConfig && !liveProductConfig.features.screenOcrEnabled && !isStrictAdmin) {
      setStatusBanner({
        text: "Screen Read & OCR is currently disabled by the administrator.",
        tone: "warn"
      });
      return;
    }
    if (submitAfterCapture && isStreaming) {
      setStatusBanner({ text: "Wait for the current answer to finish before analyzing another screen.", tone: "warn" });
      return;
    }
    setIsReadingScreen(true);
    setStatusBanner({ text: "Capturing visible screen...", tone: "info" });

    const inIframe =
      typeof window !== "undefined" &&
      (() => {
        try {
          return window.self !== window.top;
        } catch {
          return true;
        }
      })();
    const fullWindowHref =
      typeof window !== "undefined" ? window.location.href : "/workspace";

    const showIframeBlockedBanner = () => {
      setShowFallbackBar(true);
      setStatusBanner({
        text: "Screen sharing is blocked inside this embedded preview frame. Open Full Window to allow screen capture, or paste/upload a screenshot below.",
        tone: "warn",
        actionLink: { label: "Open Full Window", href: fullWindowHref }
      });
    };

    try {
      // 1. Electron Stealth Silent Capture
      if (window.aiBridgeDesktop?.isElectron && window.aiBridgeDesktop.captureScreenImage) {
        const res = await window.aiBridgeDesktop.captureScreenImage();
        if (res?.ok && res.imageDataUrl) {
          const scaled = await downscaleImageDataUrl(res.imageDataUrl, 1440);
          presentCapturedScreen(scaled, submitAfterCapture);
          return;
        }
      }

      // 2. Cached browser DisplayMedia video track (zero extra prompt, zero tab redirect)
      const cached = listenRef.current?.getCachedDisplayStream();
      if (cached) {
        const frameUrl = await captureDisplayFrameDataUrl(cached, 1440);
        presentCapturedScreen(frameUrl, submitAfterCapture);
        return;
      }

      // 3. Check embedded iframe permissions policy cleanly before invoking getDisplayMedia
      const docPolicy =
        typeof document !== "undefined"
          ? (document as unknown as {
              permissionsPolicy?: { allowsFeature?: (f: string) => boolean };
              featurePolicy?: { allowsFeature?: (f: string) => boolean };
            })
          : null;
      const allowsDisplayCapture =
        docPolicy?.permissionsPolicy?.allowsFeature?.("display-capture") ??
        docPolicy?.featurePolicy?.allowsFeature?.("display-capture") ??
        true;

      if (!window.aiBridgeDesktop?.isElectron && inIframe && allowsDisplayCapture === false) {
        showIframeBlockedBanner();
        return;
      }

      if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
        if (inIframe) {
          showIframeBlockedBanner();
        } else {
          setShowFallbackBar(true);
          setStatusBanner({
            text: "Screen capture API unavailable here. Upload or paste (Ctrl+V) a screenshot below.",
            tone: "warn"
          });
        }
        return;
      }

      const startedAt = Date.now();
      let stream: MediaStream;
      try {
        stream = await requestDisplayMediaWithoutFocusSwitch({
          video: true,
          audio: false,
          selfBrowserSurface: "exclude",
          surfaceSwitching: "include",
          preferCurrentTab: false
        });
      } catch (captureErr) {
        const errMsg = captureErr instanceof Error ? captureErr.message : "";
        const errName = captureErr instanceof Error ? captureErr.name : "";
        const elapsedMs = Date.now() - startedAt;
        const policyBlocked =
          /permissions policy|disallowed|feature policy/i.test(errMsg) ||
          (inIframe && errName === "NotAllowedError" && elapsedMs < 250);

        if (policyBlocked) {
          showIframeBlockedBanner();
          return;
        }

        setShowFallbackBar(true);
        setStatusBanner({
          text:
            errName === "NotAllowedError"
              ? "Screen capture permission prompt was cancelled. Click Read Screen and choose a screen, window, or tab to share."
              : errMsg || "Could not capture screen. Upload or paste (Ctrl+V) an image below.",
          tone: "warn"
        });
        return;
      }

      listenRef.current?.setCachedDisplayStream(stream);
      const frameUrl = await captureDisplayFrameDataUrl(stream, 1440);
      presentCapturedScreen(frameUrl, submitAfterCapture);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Screen capture cancelled.";
      if (/permissions policy|disallowed|feature policy/i.test(msg)) {
        showIframeBlockedBanner();
      } else {
        setShowFallbackBar(true);
        setStatusBanner({ text: msg, tone: "warn" });
      }
    } finally {
      setIsReadingScreen(false);
    }
  }, [isReadingScreen, isStreaming, settings.regionSelectBeforeOcr]);

  const toggleListenSource = useCallback(async (targetSource: ListenAudioSource) => {
    const ctrl = listenRef.current;
    if (!ctrl) return;
    if (ctrl.isListening() && ctrl.getActiveSource() === targetSource) {
      await ctrl.stop();
      return;
    }
    if (workspaceLockedRef.current) {
      openUpgradeModalForCurrentState();
      return;
    }
    if (liveProductConfig && !isStrictAdmin) {
      if (targetSource === "system" && !liveProductConfig.features.audioListenEnabled) {
        setStatusBanner({
          text: "System Audio Listen is temporarily disabled by the administrator.",
          tone: "warn"
        });
        return;
      }
      if (targetSource === "mic" && !liveProductConfig.features.outsideMicEnabled) {
        setStatusBanner({
          text: "Outside Mic listening is temporarily disabled by the administrator.",
          tone: "warn"
        });
        return;
      }
    }
    try {
      await ctrl.start(targetSource);
      activateTimerSession();
    } catch (err) {
      const isIframeBlocked = err instanceof ListenError && err.code === "IFRAME_BLOCKED";
      setStatusBanner({
        text:
          err instanceof Error
            ? err.message
            : targetSource === "mic"
              ? "Could not start Outside Mic."
              : "Could not start Listen.",
        tone: isIframeBlocked ? "warn" : "error",
        ...(isIframeBlocked && typeof window !== "undefined"
          ? { actionLink: { label: "Open Top-Level Tab", href: window.location.href } }
          : {})
      });
    }
  }, [activateTimerSession, isStrictAdmin, liveProductConfig]);

  const handleToggleListen = useCallback(
    () => toggleListenSource("system"),
    [toggleListenSource]
  );

  const handleToggleMic = useCallback(
    () => toggleListenSource("mic"),
    [toggleListenSource]
  );

  const handleReplayLast30s = useCallback(async () => {
    const ctrl = listenRef.current;
    if (!ctrl) return;
    if (workspaceLockedRef.current) {
      openUpgradeModalForCurrentState();
      return;
    }
    activateTimerSession();
    setBusyAiOpsCount((n) => n + 1);
    setStatusBanner({ text: "Transcribing last 30 seconds...", tone: "info" });
    try {
      const result = await ctrl.transcribeLast30Seconds();
      if (!result?.text) {
        setStatusBanner({ text: "No clear speech detected in the last 30 seconds.", tone: "warn" });
      } else {
        setStatusBanner({ text: "Inserted transcript from the last 30 seconds.", tone: "success" });
      }
    } catch (err) {
      setStatusBanner({
        text: err instanceof Error ? err.message : "Could not replay last 30s audio.",
        tone: "warn"
      });
    } finally {
      setBusyAiOpsCount((n) => Math.max(0, n - 1));
    }
  }, [activateTimerSession, openUpgradeModalForCurrentState]);

  // Global keyboard shortcuts (Alt+L/V/A/R/X/M + Electron IPC shortcuts)
  useEffect(() => {
    const runRendererAction = (action: string) => {
      if (action === "toggle-menu") {
        setMenuDrawerOpen((v) => !v);
        return;
      }
      if (workspaceLockedRef.current) {
        openUpgradeModalForCurrentState();
        return;
      }
      if (action === "toggle-listen") void handleToggleListen();
      else if (action === "toggle-mic") void handleToggleMic();
      else if (action === "ask-last-30s") void handleReplayLast30s();
      else if (action === "read-screen") void handleReadScreen();
      else if (action === "clear-input") {
        resetComposerText("");
        setAttachments([]);
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.repeat) return;
      const k = e.key.toLowerCase();
      const c = e.code;
      let action: string | null = null;
      if (c === "KeyL" || k === "l") action = "toggle-listen";
      else if (c === "KeyV" || k === "v") action = "toggle-mic";
      else if (c === "KeyA" || k === "a") action = "ask-last-30s";
      else if (c === "KeyR" || k === "r") action = "read-screen";
      else if (c === "KeyX" || k === "x") action = "clear-input";
      else if (c === "KeyM" || k === "m") action = "toggle-menu";
      if (!action) return;

      e.preventDefault();
      if (
        lastIpcShortcutRef.current.action === action &&
        Date.now() - lastIpcShortcutRef.current.at < 250
      ) {
        return;
      }
      runRendererAction(action);
    };
    window.addEventListener("keydown", onKeyDown);

    const unsubscribeIpc = window.aiBridgeDesktop?.onShortcut?.((action, nextValue) => {
      lastIpcShortcutRef.current = { action, at: Date.now() };
      if (
        action === "toggle-listen" ||
        action === "toggle-mic" ||
        action === "ask-last-30s" ||
        action === "read-screen" ||
        action === "clear-input" ||
        action === "toggle-menu"
      ) {
        runRendererAction(action);
      } else if (action === "send-prompt") {
        sendQuestionRef.current();
      } else if (action === "capture-screen") {
        void handleReadScreen();
      } else if (action === "analyze-screen") {
        void handleReadScreen(true);
      } else if (action === "chat-mode") {
        const nextInterviewMode = !settingsRef.current.interviewMode;
        void updateSettings({ interviewMode: nextInterviewMode });
        setStatusBanner({
          text: nextInterviewMode ? "Interview Mode enabled." : "Chat Mode enabled.",
          tone: "success"
        });
      } else if (action === "delete-last-screenshot") {
        const current = attachmentsRef.current;
        const index = current.map((item) => item.source).lastIndexOf("screen");
        if (index < 0) {
          setStatusBanner({ text: "There is no screen capture to delete.", tone: "info" });
        } else {
          const next = current.filter((_item, itemIndex) => itemIndex !== index);
          attachmentsRef.current = next;
          setAttachments(next);
          setStatusBanner({ text: "Last screen capture removed.", tone: "success" });
        }
      } else if (action === "opacity-increase" || action === "opacity-decrease") {
        setOpacity((value) => {
          const updated =
            typeof nextValue === "number" && Number.isFinite(nextValue)
              ? clampWorkspaceOpacity(nextValue)
              : stepWorkspaceOpacity(value, action === "opacity-increase" ? 0.05 : -0.05);
          try {
            window.localStorage.setItem(WORKSPACE_OPACITY_STORAGE_KEY, String(updated));
          } catch {}
          return updated;
        });
      }
    });

    return () => {
      window.removeEventListener("keydown", onKeyDown);
      unsubscribeIpc?.();
    };
  }, [
    handleReadScreen,
    handleReplayLast30s,
    handleToggleListen,
    handleToggleMic,
    openUpgradeModalForCurrentState,
    resetComposerText,
    updateSettings
  ]);

  async function handleOcrServerCapture(mode: "active-tab" | "url", url?: string) {
    if (workspaceLockedRef.current) {
      openUpgradeModalForCurrentState();
      return;
    }
    activateTimerSession();
    setBusyAiOpsCount((n) => n + 1);
    setStatusBanner({ text: "Extracting page text...", tone: "info" });
    try {
      const res = await authFetch("/api/ocr-capture", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode, url })
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        text?: string;
        error?: string;
      };
      if (!res.ok || !data.ok || !data.text) {
        if (res.status === 402 || res.status === 423) {
          void queryClient.invalidateQueries({ queryKey: ["usage-timer"] });
          setTimerModalReason(res.status === 423 ? "paused" : "expired");
        }
        setStatusBanner({ text: data.error || "Could not extract page text.", tone: "error" });
        return;
      }
      resetComposerText(buildScreenContextForInput(data.text || "", promptRef.current));
      setShowFallbackBar(false);
      setStatusBanner({ text: "Page text extracted into composer.", tone: "success" });
    } finally {
      setBusyAiOpsCount((n) => Math.max(0, n - 1));
    }
  }

  async function handleLogout() {
    redirectedToAuthRef.current = true;
    if (prewarmRetryTimerRef.current) {
      clearTimeout(prewarmRetryTimerRef.current);
      prewarmRetryTimerRef.current = null;
    }
    reconcileSessionElapsed();
    await flushPendingTimerDelta(false);
    void window.aiBridgeDesktop?.setWorkspaceActive?.(false);
    void authFetch("/api/bridge/release", { method: "POST", keepalive: true }).catch(() => {});
    await queryClient.cancelQueries();
    await fetch(apiUrl("/api/auth/logout"), { method: "POST", credentials: "include" }).catch(() => {});
    clearAuthStorage();
    queryClient.setQueryData(["auth-me"], { authenticated: false, user: null });
    queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== "auth-me" });
    router.replace("/auth?mode=login");
  }

  if (meQuery.isLoading || !meQuery.data?.authenticated) {
    return (
      <div className="qr-workspace min-h-screen bg-[#14161b] text-white flex items-center justify-center text-sm font-medium">
        Loading workspace...
      </div>
    );
  }

  if (liveProductConfig?.maintenance?.enabled && !isStrictAdmin) {
    return (
      <div className="qr-workspace min-h-screen bg-[#14161b] text-white flex items-center justify-center p-6">
        <div className="max-w-md w-full rounded-2xl bg-[#1c1f26] border border-white/10 p-7 text-center space-y-4">
          <p className="text-xs font-semibold uppercase tracking-widest text-amber-400">
            Scheduled Maintenance
          </p>
          <h1 className="font-landing-display text-xl font-semibold text-white">
            Workspace Temporarily Paused
          </h1>
          <p className="text-sm text-[#cbd5e1] leading-relaxed">
            {liveProductConfig.maintenance.message ||
              "We are performing brief system maintenance and will be back shortly."}
          </p>
          <div className="pt-2 flex items-center justify-center gap-3">
            <button
              type="button"
              onClick={() => void handleLogout()}
              className="px-4 py-2 rounded-xl bg-white/10 hover:bg-white/15 text-xs font-semibold text-white cursor-pointer"
            >
              Sign Out
            </button>
          </div>
        </div>
      </div>
    );
  }

  const { canvasAlpha, glassAlpha, chromeAlpha } = computeWorkspaceCssAlphas(opacity);

  return (
    <div
      data-timer-running={timerSessionStarted && !workspaceLocked ? "true" : "false"}
      data-bridge-ready={bridgeReadyState}
      data-speech-phase={speechStatus.phase}
      data-speech-engine={speechStatus.engine || "none"}
      style={
        {
          "--ws-canvas-alpha": String(canvasAlpha),
          "--ws-glass-alpha": String(glassAlpha),
          "--ws-chrome-alpha": String(chromeAlpha),
          backgroundColor: `rgba(17, 19, 24, ${canvasAlpha})`,
          backgroundImage:
            "radial-gradient(ellipse 75% 50% at 50% -5%, rgba(167, 139, 250, 0.14), rgba(240, 171, 252, 0.06) 45%, transparent 86%)"
        } as React.CSSProperties
      }
      className={`qr-workspace h-screen w-full overflow-hidden backdrop-blur-xl text-white flex ${
        settings.compactMode ? "compact-mode" : ""
      }`}
    >
      {isElectron && desktopUpdate && !isStreaming && !isListening && !isReadingScreen &&
        busyAiOpsCount === 0 && !timerSessionStarted &&
        (desktopUpdate.phase === "checking" || desktopUpdate.phase === "available" || desktopUpdate.phase === "error" || desktopUpdate.phase === "downloading" || desktopUpdate.phase === "downloaded") && (
          <div className="fixed right-4 top-4 z-[100] w-[min(360px,calc(100vw-2rem))] rounded-xl border border-white/15 bg-[#17151f]/95 p-4 text-sm shadow-2xl backdrop-blur-xl">
            {desktopUpdate.phase === "checking" ? (
              <div className="text-white/75">Checking for QuickRoundAI updates…</div>
            ) : desktopUpdate.phase === "available" ? (
              <div className="text-white/75">QuickRoundAI update available. Downloading in the background…</div>
            ) : desktopUpdate.phase === "error" ? (
              <div className="text-amber-200">Update check failed. QuickRoundAI will retry automatically.</div>
            ) : desktopUpdate.phase === "downloading" ? (
              <>
                <div className="font-semibold text-white">Downloading QuickRoundAI update</div>
                <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-white/10">
                  <div className="h-full rounded-full bg-violet-400 transition-[width]" style={{ width: `${desktopUpdate.downloadPercent}%` }} />
                </div>
                <div className="mt-1 text-xs text-white/60">{desktopUpdate.downloadPercent}%</div>
              </>
            ) : (
              <>
                <div className="font-semibold text-white">A new QuickRoundAI update is ready!</div>
                <div className="mt-3 flex justify-end gap-2">
                  <button type="button" className="rounded-lg px-3 py-2 text-xs text-white/70 hover:bg-white/10" onClick={() => setDesktopUpdate(null)}>Later</button>
                  {window.aiBridgeDesktop?.installDesktopUpdate ? (
                    <button type="button" className="rounded-lg bg-violet-500 px-3 py-2 text-xs font-semibold text-white hover:bg-violet-400" onClick={() => void window.aiBridgeDesktop?.installDesktopUpdate?.()}>Restart Now</button>
                  ) : (
                    <span className="self-center text-xs text-white/60">Close the app to install the update.</span>
                  )}
                </div>
              </>
            )}
          </div>
        )}
      <Sidebar
        open={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        tab={sidebarTab}
        onTabChange={setSidebarTab}
        chats={chatsQuery.data || []}
        chatsLoading={chatsQuery.isLoading}
        activeChatId={activeChatId}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        onNewChat={handleNewChat}
        onSelectChat={(id) => void handleSelectChat(id)}
        onRenameChat={handleRenameChat}
        onDeleteChat={handleDeleteChat}
        bookmarks={bookmarksQuery.data || []}
        bookmarksLoading={bookmarksQuery.isLoading}
        onReuseBookmark={(bm) => {
          resetComposerText(bm.question || "");
          if (window.innerWidth < 768) setSidebarOpen(false);
        }}
        onDeleteBookmark={handleDeleteBookmark}
        onGenerateQuiz={handleGenerateQuiz}
        user={meQuery.data?.user || null}
        onLogout={handleLogout}
        workspaceLocked={workspaceLocked}
      />

      <div className="flex-1 flex flex-col min-w-0 h-full">
        {liveProductConfig?.announcement?.enabled && liveProductConfig.announcement.text && (
          <div className="px-4 py-1.5 text-center text-[11.5px] font-medium bg-[#2e1065]/90 border-b border-[#a78bfa]/25 text-[#ede9fe] shrink-0">
            {liveProductConfig.announcement.text}
          </div>
        )}
        <WorkspaceHeader
          sidebarOpen={sidebarOpen}
          onOpenSidebar={() => setSidebarOpen(true)}
          onOpenMenuDrawer={() => setMenuDrawerOpen(true)}
          opacity={opacity}
          onOpacityChange={handleOpacityChange}
          usageTimer={usageTimer}
          remainingSeconds={remainingSeconds}
          timerRunning={timerSessionStarted && !workspaceLocked}
          timerBusy={timerBusy}
          onPauseTimer={() => void handlePauseTimer()}
          onResumeTimer={() => void handleResumeTimer()}
          onOpenUpgradeModal={openUpgradeModalForCurrentState}
        />

        <ChatFeed
          messages={messages}
          streamingText={streamingText}
          streamingProvider="Quick Round AI"
          streamingInfo={streamingInfo}
          isStreaming={isStreaming}
          workspaceLocked={workspaceLocked}
          teleprompterMode={Boolean(settings.teleprompterMode)}
          onQuickPrompt={(text) => void sendQuestion(text)}
          onFollowUp={(instruction, prevQ, prevA) => {
            const followUpPrompt = activeChatId
              ? instruction
              : `${instruction}\n\n[Previous Q]: ${prevQ.slice(0, 300)}\n[Previous A]: ${prevA.slice(0, 600)}`;
            void sendQuestion(followUpPrompt);
          }}
          onSaveBookmark={handleSaveBookmark}
        />

        <ComposerBar
          workspaceLocked={workspaceLocked}
          lockReason={lockReason}
          onResumeTimer={() => void handleResumeTimer()}
          onOpenUpgradeModal={openUpgradeModalForCurrentState}
          prompt={prompt}
          onPromptChange={(val) => {
            resetComposerText(val);
            listenRef.current?.notifyComposerTextChanged();
          }}
          attachments={attachments}
          onAddFiles={handleAddFiles}
          onRemoveAttachment={(idOrIdx) => {
            setAttachments((prev) =>
              prev.filter((item, idx) =>
                typeof idOrIdx === "number" ? idx !== idOrIdx : item.id !== idOrIdx
              )
            );
          }}
          onSend={() => void sendQuestion()}
          onStopStreaming={handleStopStreaming}
          isStreaming={isStreaming}
          isListening={isListening}
          listenSource={listenSource}
          onToggleListen={handleToggleListen}
          onToggleMic={handleToggleMic}
          onReplayLast30s={handleReplayLast30s}
          hasRingAudio={hasRingAudio}
          onReadScreen={handleReadScreen}
          isReadingScreen={isReadingScreen}
          hasCachedScreen={hasCachedScreen}
          onStopCachedScreen={() => listenRef.current?.stopCachedDisplayStream()}
          interimTranscript={interimTranscript}
          statusBanner={statusBanner}
          onDismissBanner={() => setStatusBanner(null)}
          showFallbackBar={showFallbackBar}
          onToggleFallbackBar={setShowFallbackBar}
          onOcrActiveTab={() => handleOcrServerCapture("active-tab")}
          onOcrUrl={(url) => handleOcrServerCapture("url", url)}
        />
      </div>

      <RightMenuDrawer
        open={menuDrawerOpen}
        onClose={() => setMenuDrawerOpen(false)}
        user={meQuery.data?.user || null}
        settings={settings}
        onUpdateSettings={updateSettings}
        onOpenSettingsModal={() => setSettingsModalOpen(true)}
        usageTimer={usageTimer}
        remainingSeconds={remainingSeconds}
        timerRunning={timerSessionStarted && !workspaceLocked}
        onOpenUpgradeModal={openUpgradeModalForCurrentState}
        isElectron={isElectron}
        opacity={opacity}
        onOpacityChange={handleOpacityChange}
        alwaysOnTop={alwaysOnTop}
        onAlwaysOnTopChange={(flag) => {
          setAlwaysOnTop(flag);
          void window.aiBridgeDesktop?.setAlwaysOnTop?.(flag);
        }}
        hideFromScreenShare={hideFromScreenShare}
        onHideFromScreenShareChange={(flag) => {
          setHideFromScreenShare(flag);
          void window.aiBridgeDesktop?.setContentProtection?.(flag);
        }}
      />

      <SettingsModal
        open={settingsModalOpen}
        onClose={() => setSettingsModalOpen(false)}
        settings={settings}
        apiKeys={apiKeys}
        onSave={handleSaveSettingsModal}
      />

      <RegionCropModal
        open={Boolean(cropModalImage)}
        imageDataUrl={cropModalImage}
        onClose={() => setCropModalImage(null)}
        onAttachVisionImage={(imgUrl) => attachCapturedImage(imgUrl, "screen-crop.png")}
        onRunOcr={runOcrAndInsert}
      />

      <UsageTimerModal
        open={Boolean(timerModalReason)}
        reason={timerModalReason}
        timer={usageTimer}
        remainingSeconds={remainingSeconds}
        busy={timerBusy}
        errorMessage={timerModalError}
        onDismiss={handleDismissTimerModal}
        onResume={handleResumeTimer}
        onGoToPricing={handleGoToPricing}
      />
    </div>
  );
}
