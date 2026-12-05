import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.restoreAllMocks();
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
    const post = vi
      .spyOn(VPN.HttpClient.prototype, "PostAsync")
      .mockImplementationOnce(async () => {
        window.history.replaceState(null, "", `/?connection=${"b".repeat(43)}`);
        throw new TypeError("Failed to fetch");
      })
      .mockResolvedValue({
        Body: JSON.stringify({ jsonrpc: "2.0", id: "1", result: { Cert_bin: "Y2VydA==" } }),
      });
    const { readServerPublicCertificate } = await import("./serverCertificate");
    await expect(readServerPublicCertificate()).resolves.toBe("Y2VydA==");
    expect(post).toHaveBeenCalledTimes(2);
    for (const [url, , body] of post.mock.calls) {
      expect(url).toBe(mode === "managed" ? `/api/connections/${id}/rpc` : "/api/");
      expect(JSON.parse(body)).toMatchObject({ method: "GetServerPublicCert", params: {} });
    }

    const { api } = await import("./vpnrpc_settings");
    post.mockClear().mockRejectedValue(new TypeError("Failed to fetch"));
    await expect(api.CallAsync("SetServerCert", {})).rejects.toThrow("Failed to fetch");
    expect(post).toHaveBeenCalledOnce();

    post.mockClear();
    await expect(api.GetServerCert()).rejects.toThrow("Failed to fetch");
    expect(post).toHaveBeenCalledOnce();
    expect(JSON.parse(post.mock.calls[0][2]).method).toBe("GetServerCert");
  },
);
