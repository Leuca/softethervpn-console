import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getSession,
  login,
  logout,
  ManagedSessionApiError,
  ManagedLoginPayload,
} from "./sessionApi";

vi.mock("./connection", async (original) => ({
  ...(await original<typeof import("./connection")>()),
  connectionId: "a".repeat(43),
}));

const jsonResponse = (body: unknown, init?: ResponseInit): Response =>
  new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json" },
    ...init,
  });

describe("managed session API", () => {
  it("loads the current session", async () => {
    const session = {
      authenticated: true,
      connectionId: "a".repeat(43),
      host: "vpn.example.com",
      port: 443,
      hub: "",
    };
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(session));
    vi.stubGlobal("fetch", fetchMock);

    await expect(getSession()).resolves.toEqual(session);
    expect(fetchMock).toHaveBeenCalledWith(`/api/connections/${"a".repeat(43)}/session`, {
      cache: "no-store",
      credentials: "same-origin",
    });
  });

  it.each([
    {},
    { authenticated: null },
    { authenticated: "false" },
    { authenticated: 1 },
    { authenticated: false, certificateRecovery: {} },
    { authenticated: true, connectionId: "b".repeat(43), host: "other.test", port: 443, hub: "" },
  ])("rejects an invalid status response: %j", async (body) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));
    await expect(getSession()).rejects.toThrow("invalid session status");
  });

  it("posts login details without keeping the password in the response shape", async () => {
    const payload: ManagedLoginPayload = {
      host: "vpn.example.com",
      port: 443,
      hub: "",
      password: "secret",
      allowSelfSigned: true,
    };
    const session = { authenticated: true, host: "vpn.example.com", port: 443, hub: "" };
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(session));
    vi.stubGlobal("fetch", fetchMock);

    await expect(login(payload)).resolves.toEqual(session);
    expect(fetchMock).toHaveBeenCalledWith("/login", {
      credentials: "same-origin",
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    expect(session).not.toHaveProperty("password");
  });

  it("does not send credentials from an insecure context", async () => {
    vi.stubGlobal("isSecureContext", false);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      login({
        host: "vpn.example",
        port: 443,
        hub: "OPS",
        password: "secret",
        allowSelfSigned: true,
      }),
    ).rejects.toThrow("HTTPS");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("posts logout without a body", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(logout()).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledWith(`/api/connections/${"a".repeat(43)}/logout`, {
      credentials: "same-origin",
      method: "POST",
    });
  });

  it("uses the supplied connection ID for logout instead of the current one", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    const id = "b".repeat(43);

    await logout(id);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(`/api/connections/${id}/logout`, {
      credentials: "same-origin",
      method: "POST",
    });
  });

  it("throws a status-bearing error for failed requests", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ error: "Login failed" }, { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);

    const error = await getSession().catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(ManagedSessionApiError);
    expect(error).toMatchObject({
      name: "ManagedSessionApiError",
      message: "Login failed",
      status: 401,
    } satisfies Partial<ManagedSessionApiError>);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});
