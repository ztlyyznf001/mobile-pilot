export interface DeviceItem {
  id: string;
  platform: "ios" | "android";
  kind: "physical" | "simulator" | "emulator";
  name: string;
  model?: string;
  osVersion?: string;
  connection: string;
  state: string;
  capabilities: {
    uiAutomation: boolean;
    screenshot: boolean;
    logs: boolean;
    webview: boolean;
    sandbox: boolean;
    degradedReasons: string[];
  };
}

export interface WorkbenchPrefs {
  selectedDeviceId?: string;
  workspaceRoot?: string;
  bundleId?: string;
  activeTab?: "screen" | "logs" | "webview" | "sandbox";
  savedDeeplinks?: string[];
}

export interface WorkbenchInitData {
  timestamp: string;
  devices: DeviceItem[];
  prefs: WorkbenchPrefs;
  detectedProject?: {
    ios?: { defaultBundleId?: string; defaultScheme?: string };
    android?: { defaultApplicationId?: string; defaultVariant?: string };
  };
}

export interface UiElementItem {
  id: number;
  role: string;
  text?: string;
  label?: string;
  value?: string;
  identifier?: string;
  bounds: { x: number; y: number; width: number; height: number };
  center: { x: number; y: number };
  clickable: boolean;
  enabled: boolean;
  focused?: boolean;
}

export interface ScreenFrameData {
  success: boolean;
  deviceId: string;
  platform: "ios" | "android";
  backend: string;
  currentScreen?: string;
  coordWidth: number;
  coordHeight: number;
  elements: UiElementItem[];
  screenshotPath?: string;
  warnings: string[];
  imageDataUrl?: string;
  capturedAt: string;
}

export interface LiveActionItem {
  seq: number;
  deviceId: string;
  actor: "agent" | "user";
  action: string;
  label?: string;
  x?: number;
  y?: number;
  endX?: number;
  endY?: number;
  timestamp: number;
}

export interface LiveFrameData {
  ok: boolean;
  deviceId: string;
  unchanged: boolean;
  seq: number;
  backend: string;
  fps: number;
  wdaActive: boolean;
  coordWidth: number;
  coordHeight: number;
  imageDataUrl?: string;
  capturedAt?: string;
  streamUrl?: string;
  eventsUrl?: string;
  recentActions: LiveActionItem[];
  lastActionSeq: number;
  error?: string;
}

export interface LogEntryItem {
  id: number;
  timestamp: string;
  level: "verbose" | "debug" | "info" | "warn" | "error" | "fatal";
  source: string;
  tag?: string;
  process?: string;
  pid?: number;
  message: string;
}

export interface CrashFrameItem {
  index: number;
  binary?: string;
  address?: string;
  symbol: string;
  file?: string;
  line?: number;
  isAppFrame: boolean;
}

export interface CrashReportItem {
  id: string;
  platform: "ios" | "android";
  kind: string;
  process: string;
  bundleId?: string;
  timestamp?: string;
  exceptionType?: string;
  signal?: string;
  terminationReason?: string;
  symbolicated: boolean;
  frames: CrashFrameItem[];
  excerpt: string;
}

export interface WebViewTargetItem {
  id: string;
  platform: "ios" | "android";
  appName?: string;
  bundleId?: string;
  title: string;
  url: string;
  type: string;
  backend: string;
}

export interface SandboxEntryItem {
  name: string;
  path: string;
  kind: "file" | "dir" | "symlink" | "unknown";
  size?: number;
  modifiedAt?: string;
}

export interface HostCaps {
  canMessage: boolean;
  canUpdateContext: boolean;
  canServerTools: boolean;
}
