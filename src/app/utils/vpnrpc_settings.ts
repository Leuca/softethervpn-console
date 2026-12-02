// Import the vpnrpc.ts RPC stub.
import * as VPN from "vpnrpc/dist/vpnrpc";
import { consoleMode } from "@app/consoleMode";
import { connectionId, connectionPath } from "@app/managed/connection";

const isTransientLoadFailure = (error: unknown): boolean => {
  const message = String(error);
  return (
    message === "TypeError: Load failed" ||
    message === "TypeError: Failed to fetch" ||
    message === "TypeError: NetworkError when attempting to fetch resource."
  );
};

const canRetryRpcMethod = (method: string): boolean =>
  /^(Get|Enum|Is|Read|Check|Test|Query|List|Download|GetLinkStatus$)/.test(method);

const retryTransientLoadFailure = <T>(method: string, request: () => Promise<T>): Promise<T> =>
  request().catch((error) => {
    if (!canRetryRpcMethod(method) || !isTransientLoadFailure(error)) {
      throw error;
    }

    return request();
  });

export const createManagedRpc = (id: string | null): VPN.VpnServerRpc => {
  const stub = new VPN.VpnServerRpc();
  const transport = id ? new VPN.JsonRpcClient(`${connectionPath(id)}/rpc`, {}, true, false) : null;
  stub.CallAsync = (method, params) => {
    if (!transport) return Promise.reject(new Error("No managed connection selected."));
    return transport.CallAsync(method, params);
  };
  return stub;
};

const client = consoleMode === "managed" ? createManagedRpc(connectionId) : new VPN.VpnServerRpc();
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
      return retryTransientLoadFailure(method, () => value.apply(target, args));
    };
  },
}) as VPN.VpnServerRpc;
