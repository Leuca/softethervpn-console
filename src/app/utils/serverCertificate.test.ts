import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.doUnmock("@app/consoleMode");
  vi.resetModules();
  window.history.replaceState(null, "", "/");
});

it.each(["managed", "integrated"])(
  "retries only the public certificate read on the original connection in %s mode",
  async (mode) => {
    const id = "a".repeat(43);
    window.history.replaceState(null, "", `/?connection=${id}`);
    vi.doMock("@app/consoleMode", () => ({ consoleMode: mode }));
    const VPN = await import("vpnrpc/dist/vpnrpc");
    const body = JSON.stringify({ jsonrpc: "2.0", id: "1", result: { Cert_bin: "Y2VydA==" } });
    const post = vi
      .fn<(url: string, body: string) => Promise<void>>()
      .mockImplementationOnce(async () => {
        window.history.replaceState(null, "", `/?connection=${"b".repeat(43)}`);
        throw new TypeError("Failed to fetch");
      })
      .mockResolvedValue(undefined);
    if (mode === "managed") {
      vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        await post(url, init.body as string);
        return new Response(body);
      });
    } else {
      vi.spyOn(VPN.HttpClient.prototype, "PostAsync").mockImplementation(
        async (url, _, request) => {
          await post(url, request);
          return { Body: body };
        },
      );
    }
    const { readServerPublicCertificate } = await import("./serverCertificate");
    await expect(readServerPublicCertificate()).resolves.toBe("Y2VydA==");
    expect(post).toHaveBeenCalledTimes(2);
    for (const [url, request] of post.mock.calls) {
      expect(url).toBe(mode === "managed" ? `/api/connections/${id}/rpc` : "/api/");
      expect(JSON.parse(request)).toMatchObject({ method: "GetServerPublicCert", params: {} });
    }

    const { api } = await import("./vpnrpc_settings");
    post.mockClear().mockRejectedValue(new TypeError("Failed to fetch"));
    await expect(api.CallAsync("SetServerCert", {})).rejects.toThrow("Failed to fetch");
    expect(post).toHaveBeenCalledOnce();

    post.mockClear();
    await expect(api.GetServerCert()).rejects.toThrow("Failed to fetch");
    expect(post).toHaveBeenCalledOnce();
    expect(JSON.parse(post.mock.calls[0][1]).method).toBe("GetServerCert");
  },
);
