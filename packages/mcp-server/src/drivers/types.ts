import type {
  DeeplinkResult,
  DoctorCheckItem,
  InstallResult,
  LifecycleAction,
  LifecycleResult,
  MobileDevice,
  Platform,
  ScreenshotResult,
} from "@mobile-pilot/shared";

export interface LaunchOptions {
  args?: string[];
  env?: Record<string, string>;
  activity?: string;
}

export interface PlatformDriver {
  readonly platform: Platform;
  listDevices(): Promise<MobileDevice[]>;
  doctorChecks(): Promise<DoctorCheckItem[]>;
  installApp(device: MobileDevice, artifactPath: string, bundleId?: string): Promise<InstallResult>;
  lifecycle(
    device: MobileDevice,
    bundleId: string,
    action: LifecycleAction,
    options?: LaunchOptions,
  ): Promise<LifecycleResult>;
  openDeeplink(device: MobileDevice, url: string, bundleId?: string): Promise<DeeplinkResult>;
  takeScreenshot(device: MobileDevice, outputPath: string): Promise<ScreenshotResult>;
}
