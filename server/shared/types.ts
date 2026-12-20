export type ProviderId =
  | "gemini"
  | "deepai"
  | "chatgpt"
  | "deepseek"
  | "perplexity"
  | "duckai"
  | "claude";

export type BrowserId =
  | "chrome"
  | "edge"
  | "firefox"
  | "safari"
  | "opera"
  | "brave"
  | "camoufox"
  | "tilion";

export interface BridgeRuntimeStatus {
  browserId: BrowserId;
  browserName: string;
  connectionMode: string | null;
  environment: "local-desktop" | "cloud-headless";
  activeProvider: ProviderId | null;
  warmedProviders: ProviderId[];
  busy: boolean;
  ready: boolean;
  prewarming?: boolean;
  sessionKey?: string;
  loginRequired?: boolean;
  error?: string | null;
}

export type AnswerStyleId =
  | "deep_technical"
  | "quick_spoken"
  | "coding_dsa"
  | "system_design"
  | "behavioral_star";

export interface AnswerStylePreset {
  id: AnswerStyleId;
  label: string;
  shortLabel: string;
  description: string;
  instruction: string;
}

export interface ApiKeysMap {
  gemini: string;
  deepai: string;
  chatgpt: string;
  deepseek: string;
  perplexity: string;
  duckai: string;
  claude: string;
}

export interface InterviewProfile {
  role: string;
  experience: string;
  techStack: string;
  companyName: string;
  keyDetails: string;
  resumeText: string;
  jobDescription: string;
}

export interface TemplateSettings extends InterviewProfile {
  customTemplate: string;
  answerStyle: AnswerStyleId;
  preferredBrowser: BrowserId;
  interviewMode: boolean;
  autoSendOnSilence: boolean;
  contextWindowEnabled: boolean;
  teleprompterMode: boolean;
  autoFallbackEnabled: boolean;
  regionSelectBeforeOcr: boolean;
  compactMode: boolean;
  updatedAt: string | Date | null;
}

export interface PublicUser {
  id: string;
  fullName: string;
  email: string;
  emailVerified?: boolean;
  authProvider?: "local" | "google";
  avatarUrl?: string;
  role?: "admin" | "user" | "beta_tester" | "vip" | "moderator";
  isAdmin?: boolean;
  status?: "active" | "suspended";
  betaFeatures?: string[];
  createdAt?: string | Date;
}

export interface ChatAttachment {
  id?: string;
  name: string;
  mimeType: string;
  kind: "image" | "text";
  imageDataUrl?: string;
  textContent?: string;
  ocrText?: string;
  source?: "upload" | "paste" | "screen" | string;
  size?: number;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  provider?: string;
  attachments?: Array<{
    name: string;
    kind: "image" | "text";
    imageDataUrl?: string;
  }>;
  createdAt: string | Date;
}

export interface ChatSummary {
  id: string;
  title: string;
  provider: string;
  updatedAt: string | Date;
  createdAt: string | Date;
  preview: string;
  messageCount?: number;
}

export interface ChatDetail {
  id: string;
  title: string;
  provider: string;
  messages: ChatMessage[];
  createdAt: string | Date;
  updatedAt: string | Date;
}

export interface BookmarkItem {
  id: string;
  chatId: string | null;
  question: string;
  answer: string;
  provider: string;
  answerStyle: string;
  topic: string;
  notes: string;
  createdAt: string | Date;
}

export interface DbStatusInfo {
  mode: "connecting" | "atlas" | "unavailable";
  database: string;
  atlasError: string | null;
}

export type ContactCategory =
  | "audio_setup"
  | "stealth_ocr"
  | "billing_plans"
  | "account_access"
  | "bug_report"
  | "general_inquiry";

export type ContactPriority = "standard" | "upcoming_interview" | "urgent_today";

export interface ContactTicketSummary {
  id: string;
  ticketId: string;
  fullName: string;
  email: string;
  category: ContactCategory;
  priority: ContactPriority;
  subject: string;
  status: "open" | "in_review" | "resolved";
  createdAt: string | Date;
}

export type LocalSpeechEngineId =
  | "local-streaming"
  | "local-moonshine"
  | "local-whisper"
  | "browser-moonshine-webgpu"
  | "browser-moonshine-wasm"
  | "browser-whisper-webgpu"
  | "browser-whisper-wasm";

export interface SpeechEngineInfo {
  engine: LocalSpeechEngineId;
  model: string;
  label: string;
}

export type ChatSseEvent =
  | { type: "chat"; chatId: string }
  | { type: "info"; provider?: string; text: string }
  | { type: "chunk"; text: string; delta?: string }
  | { type: "done"; text: string; provider: string; chatId: string }
  | { type: "error"; error: string; hint?: string };

export type ListenWsServerMessage =
  | { type: "ready"; engine: LocalSpeechEngineId; model: string; label: string }
  | { type: "interim"; text: string; seq?: number; durationMs?: number }
  | { type: "transcript"; text: string; engine?: string; durationMs?: number; seq?: number }
  | { type: "stopped" }
  | { type: "pong"; ts?: number }
  | { type: "error"; error: string };

export interface DesktopActivityState {
  streaming: boolean;
  listening: boolean;
  readingScreen: boolean;
  busyAiOpsCount: number;
  interviewActive: boolean;
  hasDraft: boolean;
  modalOpen: boolean;
  route: string;
}

export interface DesktopUpdaterStatus {
  currentVersion: string;
  phase: "idle" | "checking" | "available" | "downloading" | "downloaded" | "installing" | "error";
  availableVersion: string | null;
  downloadedVersion: string | null;
  downloadPercent: number;
  lastCheckedAt: number | null;
  lastError: string | null;
  installOnQuitArmed: boolean;
}

export type DesktopSpeechPhase = "idle" | "loading" | "ready" | "error";

export interface DesktopSpeechStatusSnapshot {
  phase: DesktopSpeechPhase;
  progressPercent: number;
  engine: LocalSpeechEngineId | null;
  model: string | null;
  label: string | null;
  streamingReady: boolean;
  asrReady: boolean;
  error: string | null;
}

export type DesktopSpeechEvent =
  | {
      type: "interim";
      sessionId: string;
      text: string;
      seq?: number;
      isPartialStream?: boolean;
      durationMs?: number;
    }
  | {
      type: "final";
      sessionId: string;
      text: string;
      engine?: LocalSpeechEngineId | string;
      label?: string;
      durationMs?: number;
      seq?: number;
    }
  | {
      type: "error";
      sessionId: string;
      error: string;
    };

export interface DesktopBridgeApi {
  isElectron: boolean;
  readScreen?: () => Promise<{ ok: boolean; text?: string; error?: string; confidence?: number | null; lineCount?: number; charCount?: number }>;
  captureScreenImage?: () => Promise<{ ok: boolean; imageDataUrl?: string; error?: string }>;
  getListenCapabilities?: () => Promise<{
    ok: boolean;
    isElectron: boolean;
    autoAllowSystemAudio: boolean;
    localSpeechAvailable?: boolean;
    platform: string;
  }>;
  getSpeechStatus?: () => Promise<{ ok: boolean } & DesktopSpeechStatusSnapshot>;
  prewarmSpeech?: () => Promise<{ ok: boolean } & DesktopSpeechStatusSnapshot>;
  startSpeechSession?: (options?: { source?: string }) => Promise<{
    ok: boolean;
    sessionId: string;
    engine?: LocalSpeechEngineId;
    model?: string;
    label?: string;
    status?: DesktopSpeechStatusSnapshot;
  }>;
  pushSpeechPcm?: (sessionId: string, pcmInt16Data: Int16Array | ArrayBuffer) => Promise<{ ok: boolean; error?: string }>;
  endSpeechUtterance?: (sessionId: string, rolling?: boolean) => Promise<{ ok: boolean }>;
  stopSpeechSession?: (sessionId: string) => Promise<{ ok: boolean }>;
  transcribeSpeechPcm?: (pcmInt16Data: Int16Array | ArrayBuffer) => Promise<{
    ok: boolean;
    text?: string;
    skippedSilence?: boolean;
    engine?: LocalSpeechEngineId | string;
    label?: string;
    durationMs?: number;
    error?: string;
  }>;
  onSpeechEvent?: (callback: (payload: DesktopSpeechEvent) => void) => () => void;
  onSpeechStatus?: (callback: (status: DesktopSpeechStatusSnapshot) => void) => () => void;
  getAppInfo?: () => Promise<{
    ok: boolean;
    name: string;
    version: string;
    isPackaged: boolean;
    remoteMode: boolean;
    platform: string;
    updater?: DesktopUpdaterStatus;
  }>;
  installDesktopUpdate?: () => Promise<{ ok: boolean; reason?: string }>;
  retryRemoteLoad?: () => Promise<{ ok: boolean }>;
  setActivityState?: (state: DesktopActivityState) => Promise<{ ok: boolean; busy: boolean }>;
  setOpacity?: (val: number) => Promise<{ ok: boolean; opacity: number; applied?: boolean }>;
  setWorkspaceActive?: (
    active: boolean,
    opacity?: number
  ) => Promise<{ ok: boolean; active: boolean; opacity: number }>;
  setAlwaysOnTop?: (flag: boolean) => Promise<{ ok: boolean; alwaysOnTop: boolean }>;
  setContentProtection?: (flag: boolean) => Promise<{ ok: boolean; contentProtection: boolean }>;
  setCompactMode?: (flag: boolean) => Promise<{ ok: boolean; compact: boolean }>;
  toggleWindow?: () => Promise<{ ok: boolean; hidden: boolean }>;
  closeWindow?: () => Promise<{ ok: boolean }>;
  getWindowVisibility?: () => Promise<{ ok: boolean; hidden: boolean }>;
  onWindowVisibilityChange?: (callback: (payload: { hidden: boolean }) => void) => () => void;
  onShortcut?: (callback: (action: string, value?: number) => void) => () => void;
  onUpdateStatus?: (callback: (status: DesktopUpdaterStatus) => void) => () => void;
  onFrontendUpdate?: (
    callback: (payload: { available: boolean; deferred: boolean; fingerprint?: string }) => void
  ) => () => void;
}

declare global {
  interface Window {
    aiBridgeDesktop?: DesktopBridgeApi;
  }
}

export type CandidateReviewStatus = "pending" | "approved" | "rejected";

export interface CandidateReviewSubmission {
  id: string;
  name: string;
  initials: string;
  city: string;
  country: string;
  company: string;
  role: string;
  track: "product" | "consulting";
  trackLabel: string;
  roundsCleared: string;
  workflowUsed: string;
  breakthrough: string;
  shortQuote: string;
  fullStory: string;
  status: CandidateReviewStatus;
  submitterEmail: string | null;
  createdAt: string | Date;
  updatedAt: string | Date;
}

