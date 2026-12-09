// Import the vpnrpc.ts RPC stub.
import * as VPN from "vpnrpc/dist/vpnrpc";
import { consoleMode, loadDemo } from "@app/consoleMode";
import {
  connectionEndedEvent,
  connectionId,
  connectionPath,
  type ConnectionEndedDetail,
} from "@app/managed/connection";

const isTransientLoadFailure = (error: unknown): boolean => {
  const message = String(error);
  return (
    message === "TypeError: Load failed" ||
    message === "TypeError: Failed to fetch" ||
    message === "TypeError: NetworkError when attempting to fetch resource."
  );
};

const canRetryRpcMethod = (method: string): boolean =>
  method !== "GetServerCert" &&
  /^(Get|Enum|Is|Read|Check|Test|Query|List|Download|GetLinkStatus$)/.test(method);

const admissionBusy = new Error("Gateway admission busy (HTTP 503). Try again later.");
const retryReadOnce = <T>(method: string, request: () => Promise<T>): Promise<T> =>
  request().catch(async (error) => {
    if (error === admissionBusy && startupReads.has(method)) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
    } else if (!canRetryRpcMethod(method) || !isTransientLoadFailure(error)) {
      throw error;
    }

    return request();
  });

const startupReads = new Set([
  "EnumConnection",
  "GetFarmSetting",
  "GetDDnsClientStatus",
  "GetAzureStatus",
  "GetCaps",
  "GetServerInfo",
]);

class ManagedTransport extends VPN.JsonRpcClient {
  constructor(private readonly id: string) {
    super(`${connectionPath(id)}/rpc`, {}, true, false);
  }

  override async CallInternalAsync(method: string, params: unknown): Promise<string> {
    // The SDK discards headers on non-2xx responses. Keep its RPC encoding and error decoding.
    const body = VPN.JsonRpcClient.ObjectToJson(new VPN.JsonRpcRequest(method, params, "1"));
    const response = await fetch(this.BaseUrl, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body,
    });
    if (
      startupReads.has(method) &&
      response.status === 503 &&
      response.headers.get("X-Gateway-Admission") === "busy"
    ) {
      await response.body?.cancel();
      throw admissionBusy;
    }
    if (!response.ok) {
      const reason = response.headers.get("X-Gateway-Connection");
      if (
        (response.status === 502 && reason === "certificate-unverified") ||
        (response.status === 401 && reason === "inactive")
      ) {
        window.dispatchEvent(
          new CustomEvent<ConnectionEndedDetail>(connectionEndedEvent, {
            detail: { id: this.id, reason },
          }),
        );
      }
      throw new VPN.HttpClientException(`HTTP Error: ${response.status} ${response.statusText}`);
    }
    return response.text();
  }
}

export const createManagedRpc = (id: string | null): VPN.VpnServerRpc => {
  const stub = new VPN.VpnServerRpc();
  const transport = id ? new ManagedTransport(id) : null;
  stub.CallAsync = (method, params) => {
    if (!transport) return Promise.reject(new Error("No managed connection selected."));
    return transport.CallAsync(method, params);
  };
  return stub;
};

const client = consoleMode === "managed" ? createManagedRpc(connectionId) : new VPN.VpnServerRpc();
if (consoleMode === "demo") {
  client.CallAsync = async <T>(method: string, params: unknown): Promise<T> =>
    (await loadDemo()).callDemo(connectionId, method, params) as T;
}
if (consoleMode === "integrated" && process.env.NODE_ENV === "development") {
  // The SDK's browser transport does not set Content-Type for its JSON string.
  const transport = new VPN.JsonRpcClient(
    "/api/",
    { "Content-Type": "application/json" },
    true,
    false,
  );
  client.CallAsync = transport.CallAsync.bind(transport);
}
export const api = new Proxy(client, {
  get(target, property, receiver) {
    const value = Reflect.get(target, property, receiver);

    if (typeof value !== "function") {
      return value;
    }

    return (...args: unknown[]) => {
      const method =
        property === "CallAsync" && typeof args[0] === "string" ? args[0] : String(property);
      return retryReadOnce(method, () => value.apply(target, args));
    };
  },
}) as VPN.VpnServerRpc;
