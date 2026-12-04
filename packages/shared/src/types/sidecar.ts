export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number | string;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: unknown;
  error?: JsonRpcError;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: Record<string, unknown>;
}

export interface SidecarCapabilities {
  pythonVersion: string;
  pymobiledevice3Installed: boolean;
  pymobiledevice3Version?: string;
  tunneldReachable: boolean;
  tunneldUrl: string;
  tunnelDevices: Array<{
    udid: string;
    address: string;
    port: number;
  }>;
}
