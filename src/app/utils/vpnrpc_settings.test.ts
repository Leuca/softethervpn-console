import { afterEach, expect, it, vi } from "vitest";
import * as VPN from "vpnrpc/dist/vpnrpc";

vi.mock("@app/consoleMode", () => ({ consoleMode: "managed" }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
  window.history.replaceState(null, "", "/");
});

it.each([200, 503])(
  "retries an admission-rejected GetCaps once on the same connection (next: %s)",
  async (status) => {
    const id = "a".repeat(43);
    window.history.replaceState(null, "", "/?connection=" + id);
    const { api } = await import("./vpnrpc_settings");
    vi.useFakeTimers();
    const busy = () =>
      new Response(null, { status: 503, headers: { "X-Gateway-Admission": "busy" } });
    const caps = { CapsList: [], caps_b_local_bridge_u32: 1 };
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(busy())
      .mockResolvedValueOnce(
        status === 200 ? new Response(JSON.stringify({ result: caps })) : busy(),
      );
    vi.stubGlobal("fetch", fetch);
    const result = api.GetCaps();
    const check =
      status === 200
        ? expect(result).resolves.toEqual(caps)
        : expect(result).rejects.toThrow(/503/);
    window.history.replaceState(null, "", "/?connection=" + "b".repeat(43));
    await vi.advanceTimersByTimeAsync(999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await check;
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0]).toEqual(fetch.mock.calls[1]);
    expect(fetch.mock.calls[0][0]).toBe(`/api/connections/${id}/rpc`);
    expect(JSON.parse(fetch.mock.calls[0][1].body).method).toBe("GetCaps");
  },
);

it("does not retry an upstream 503 or replay a managed write", async () => {
  window.history.replaceState(null, "", "/?connection=" + "a".repeat(43));
  const { api: rpc } = await import("./vpnrpc_settings");
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", fetch);
  await expect(rpc.GetCaps()).rejects.toThrow(/503/);
  const post = vi
    .spyOn(VPN.HttpClient.prototype, "PostAsync")
    .mockRejectedValue(new Error("HTTP Error: 503"));
  await expect(rpc.CallAsync("SetHub", {})).rejects.toThrow(/503/);
  expect(post).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("does not log raw RPC requests or responses in development", async () => {
  vi.stubEnv("NODE_ENV", "development");
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const post = vi.spyOn(VPN.HttpClient.prototype, "PostAsync").mockResolvedValue({
    Body: JSON.stringify({ jsonrpc: "2.0", id: "1", result: { value: "dummy response" } }),
  });
  const { createManagedRpc } = await import("./vpnrpc_settings");
  const id = "a".repeat(43);

  await expect(createManagedRpc(id).CallAsync("Test", { value: "dummy request" })).resolves.toEqual(
    {
      value: "dummy response",
    },
  );
  expect(post).toHaveBeenCalledOnce();
  expect(JSON.parse(post.mock.calls[0][2])).toMatchObject({
    method: "Test",
    params: { value: "dummy request" },
  });
  expect(log).not.toHaveBeenCalled();
});

it("declares the JSON media type for integrated development RPCs", async () => {
  vi.stubEnv("NODE_ENV", "development");
  vi.doMock("@app/consoleMode", () => ({ consoleMode: "integrated" }));
  try {
    const post = vi.spyOn(VPN.HttpClient.prototype, "PostAsync").mockResolvedValue({
      Body: JSON.stringify({ jsonrpc: "2.0", id: "1", result: {} }),
    });
    const { api } = await import("./vpnrpc_settings");
    await api.GetServerInfo();
    expect(post.mock.calls[0].slice(0, 2)).toEqual([
      "/api/",
      { "Content-Type": "application/json" },
    ]);
  } finally {
    vi.doMock("@app/consoleMode", () => ({ consoleMode: "managed" }));
  }
});

it("keeps generated methods and read retries bound to the original document connection", async () => {
  const a = "a".repeat(43);
  const b = "b".repeat(43);
  window.history.replaceState(null, "", `/?connection=${a}`);
  const { api, createManagedRpc } = await import("./vpnrpc_settings");
  const urls: string[] = [];
  const other = createManagedRpc(b);
  vi.spyOn(VPN.JsonRpcClient.prototype, "CallAsync").mockImplementation(async function (
    this: VPN.JsonRpcClient,
  ) {
    urls.push(this.BaseUrl);
    if (urls.length === 1) {
      window.history.replaceState(null, "", `/?connection=${b}`);
      await other.CallAsync("SetHub", {});
      throw new TypeError("Failed to fetch");
    }
    return {};
  });
  await api.GetServerInfo();
  expect(urls).toEqual([a, b, a].map((id) => `/api/connections/${id}/rpc`));
  await expect(createManagedRpc(null).GetServerInfo()).rejects.toThrow("No managed connection");
});
