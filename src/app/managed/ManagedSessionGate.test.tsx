import * as React from "react";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type Mock, afterEach, describe, expect, it, vi } from "vitest";
import { ManagedSessionGate, useManagedSession } from "./ManagedSessionGate";
import { MANAGED_LOGIN_HINTS_KEY } from "./ManagedLoginForm";
import { ManagedSession, getSession, login, logout } from "./sessionApi";
import { connectionUrl, openConnection, rememberPosition } from "./connection";
import { ConnectionSwitcher } from "./ConnectionSwitcher";
import { directoryPrefix, indexConnection, knownIds } from "./connectionDirectory";
import { ThemeProvider } from "@app/ThemeContext";
import { createManagedRpc } from "@app/utils/vpnrpc_settings";

vi.mock("./connection", async (original) => ({
  ...(await original<typeof import("./connection")>()),
  connectionId: "a".repeat(43),
  openConnection: vi.fn(),
}));

vi.mock("./sessionApi", () => ({
  getSession: vi.fn(),
  login: vi.fn(),
  logout: vi.fn(),
}));

const getSessionMock = getSession as unknown as Mock;
const loginMock = login as unknown as Mock;
const logoutMock = logout as unknown as Mock;

const ManagedApp = () => {
  const session = useManagedSession();

  return (
    <div>
      Managed app
      {session && (
        <ConnectionSwitcher
          current={session.current}
          onExpired={session.expired}
          onLogoutAll={session.confirmLogoutAll}
          busy={session.isLoggingOut}
        />
      )}
      <button type="button" onClick={session?.logout}>
        Log out
      </button>
    </div>
  );
};

const renderGate = () =>
  render(
    <ThemeProvider>
      <ManagedSessionGate>
        <ManagedApp />
      </ManagedSessionGate>
    </ThemeProvider>,
  );

describe("ManagedSessionGate", () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    sessionStorage.clear();
  });

  it("shows a first-load spinner while checking the session", () => {
    getSessionMock.mockReturnValue(new Promise(() => undefined));

    renderGate();

    expect(screen.getByLabelText("Loading managed session")).toBeInTheDocument();
  });

  it("renders children when a managed session already exists", async () => {
    getSessionMock.mockResolvedValue({
      authenticated: true,
      host: "vpn.example.com",
      port: 443,
      hub: "",
    });

    renderGate();

    expect(await screen.findByText("Managed app")).toBeInTheDocument();
  });

  it("renders the login form when no managed session exists", async () => {
    getSessionMock.mockResolvedValue({ authenticated: false } satisfies ManagedSession);

    renderGate();

    expect(await screen.findByRole("button", { name: "Log in" })).toBeInTheDocument();
    expect(
      screen.getByRole("button", {
        name: "Appearance, color scheme: System, contrast: System",
      }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Managed app")).not.toBeInTheDocument();
  });

  it("returns to login only for the selected connection when its certificate stops verifying", async () => {
    const id = "a".repeat(43);
    const other = "b".repeat(43);
    getSessionMock.mockResolvedValue({
      authenticated: true,
      connectionId: id,
      host: "vpn.example.com",
      port: 443,
      hub: "",
    });
    indexConnection(other, true);
    rememberPosition(other, "/hubs/SALES", "?tab=users");
    renderGate();
    await screen.findByText("Managed app");
    rememberPosition(id, "/settings/encryption-and-network", "");

    const fetch = vi
      .fn()
      .mockImplementationOnce(async () => new Response(null, { status: 502 }))
      .mockImplementation(
        async () =>
          new Response(null, {
            status: 502,
            headers: { "X-Gateway-Connection": "certificate-unverified" },
          }),
      );
    vi.stubGlobal("fetch", fetch);

    await expect(createManagedRpc(id).CallAsync("GetServerPublicCert", {})).rejects.toThrow(/502/);
    await expect(createManagedRpc(other).CallAsync("GetServerPublicCert", {})).rejects.toThrow(
      /502/,
    );
    expect(screen.getByText("Managed app")).toBeInTheDocument();

    getSessionMock.mockResolvedValue({
      authenticated: false,
      certificateRecovery: { host: "vpn.example.com", port: 443, hub: "" },
    });
    await act(async () => {
      await expect(createManagedRpc(id).CallAsync("GetServerPublicCert", {})).rejects.toThrow(
        /502/,
      );
    });
    expect(await screen.findByRole("button", { name: "Log in" })).toBeInTheDocument();
    expect(screen.getByText("Server certificate could not be verified")).toBeInTheDocument();
    expect(screen.getByText(/Verify the server address and certificate/)).toBeInTheDocument();
    expect(screen.queryByText("Managed app")).not.toBeInTheDocument();
    expect(knownIds()).toEqual([other]);
    expect(new URL(connectionUrl(id)).hash).toBe("");
    expect(new URL(connectionUrl(other)).hash).toBe("#/hubs/SALES?tab=users");
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("recovers a sibling tab only after the gateway confirms closure, with strict TLS", async () => {
    const current = {
      authenticated: true as const,
      connectionId: "a".repeat(43),
      host: "vpn.example.com",
      port: 4443,
      hub: "SALES",
    };
    const hints = JSON.stringify({ ...current, hub: "OTHER", allowSelfSigned: true });
    localStorage.setItem(MANAGED_LOGIN_HINTS_KEY, hints);
    getSessionMock.mockResolvedValue(current);
    renderGate();
    await screen.findByText("Managed app");
    const receiveRemoval = async (id: string) =>
      act(async () => {
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: directoryPrefix + id,
            oldValue: "1",
            newValue: null,
            storageArea: localStorage,
          }),
        );
      });
    await receiveRemoval("b".repeat(43));
    expect(getSessionMock).toHaveBeenCalledTimes(1);
    await receiveRemoval(current.connectionId);
    expect(getSessionMock).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Managed app")).toBeInTheDocument();
    getSessionMock.mockResolvedValue({ authenticated: false, certificateRecovery: current });
    await receiveRemoval(current.connectionId);
    expect(screen.getByText("Server certificate could not be verified")).toBeInTheDocument();
    loginMock.mockResolvedValue(current);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Password"), "retry");
    await user.click(screen.getByRole("button", { name: "Log in" }));
    expect(loginMock).toHaveBeenCalledWith({
      host: current.host,
      port: current.port,
      hub: current.hub,
      password: "retry",
      allowSelfSigned: false,
    });
    expect(localStorage.getItem(MANAGED_LOGIN_HINTS_KEY)).toBe(hints);
  });

  it("withholds login until a retry confirms the recovery endpoint", async () => {
    const endpoint = { host: "strict.test", port: 4443, hub: "SALES" };
    localStorage.setItem(
      MANAGED_LOGIN_HINTS_KEY,
      JSON.stringify({
        host: "remembered.test",
        port: 443,
        hub: "",
        allowSelfSigned: true,
      }),
    );
    getSessionMock.mockRejectedValueOnce(new Error("503")).mockResolvedValue({
      authenticated: false,
      certificateRecovery: endpoint,
    });
    const user = userEvent.setup();
    renderGate();
    const retry = await screen.findByRole("button", { name: "Retry session check" });
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    expect(loginMock).not.toHaveBeenCalled();
    await user.click(retry);
    expect(await screen.findByLabelText("Server host")).toHaveValue("strict.test");
    loginMock.mockResolvedValue({ ...endpoint, authenticated: true, connectionId: "c".repeat(43) });
    await user.type(screen.getByLabelText("Password"), "retry");
    await user.click(screen.getByRole("button", { name: "Log in" }));
    expect(loginMock).toHaveBeenCalledExactlyOnceWith({
      ...endpoint,
      password: "retry",
      allowSelfSigned: false,
    });
  });

  it("ignores a certificate response delivered after successful logout", async () => {
    const id = "a".repeat(43);
    getSessionMock.mockResolvedValue({
      authenticated: true,
      connectionId: id,
      host: "private.test",
      port: 443,
      hub: "PRIVATE",
    });
    logoutMock.mockResolvedValue(undefined);
    let deliver!: (response: Response) => void;
    vi.stubGlobal(
      "fetch",
      () =>
        new Promise<Response>((resolve) => {
          deliver = resolve;
        }),
    );
    const user = userEvent.setup();
    renderGate();
    await screen.findByText("Managed app");
    const rpc = createManagedRpc(id).CallAsync("Test", {});
    await user.click(screen.getByRole("button", { name: "Log out" }));
    await screen.findByRole("button", { name: "Log in" });
    await user.type(screen.getByLabelText("Server host"), "next.test");
    await act(async () => {
      deliver(
        new Response(null, {
          status: 502,
          headers: { "X-Gateway-Connection": "certificate-unverified" },
        }),
      );
      await expect(rpc).rejects.toThrow(/502/);
    });
    expect(screen.queryByText("Server certificate could not be verified")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Server host")).toHaveValue("next.test");
    expect(knownIds(true)).toEqual([]);
  });

  it("opens a fresh document bound to the login connection", async () => {
    getSessionMock.mockResolvedValue({ authenticated: false } satisfies ManagedSession);
    loginMock.mockResolvedValue({
      authenticated: true,
      connectionId: "a".repeat(43),
      host: "vpn.example.com",
      port: 443,
      hub: "",
    });
    const user = userEvent.setup();

    renderGate();

    await user.type(await screen.findByLabelText("Server host"), "vpn.example.com");
    await user.type(screen.getByLabelText("Password"), "secret");
    await user.click(screen.getByRole("button", { name: "Log in" }));

    expect(openConnection).toHaveBeenCalledWith("a".repeat(43));
    expect(knownIds()).toEqual(["a".repeat(43)]);
    expect(screen.queryByText("Managed app")).not.toBeInTheDocument();
  });

  it("also forgets disconnected locations while showing the login page", async () => {
    getSessionMock.mockResolvedValue({ authenticated: false });
    const id = "c".repeat(43);
    indexConnection(id, true);
    rememberPosition(id, "/hubs/SALES", "?tab=users");
    renderGate();
    await screen.findByRole("button", { name: "Log in" });
    expect(new URL(connectionUrl(id)).hash).toBe("#/hubs/SALES?tab=users");

    localStorage.removeItem(directoryPrefix + id);
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: directoryPrefix + id,
        oldValue: "1",
        newValue: null,
        storageArea: localStorage,
      }),
    );
    expect(new URL(connectionUrl(id)).hash).toBe("");
    expect(getSessionMock).toHaveBeenCalledTimes(1);
  });

  it("returns to login for an expired current connection and keeps the other server selectable", async () => {
    const a = {
      authenticated: true,
      connectionId: "a".repeat(43),
      host: "alpha.test",
      port: 443,
      hub: "",
    };
    const b = { ...a, connectionId: "b".repeat(43), host: "beta.test" };
    indexConnection(b.connectionId, true);
    getSessionMock
      .mockResolvedValueOnce(a)
      .mockImplementation(async (id) => (id === b.connectionId ? b : { authenticated: false }));
    renderGate();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /Switch connection: alpha/ }));
    expect(await screen.findByRole("button", { name: "Log in" })).toBeInTheDocument();
    expect(screen.queryByText("Managed app")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Open connections/ }));
    expect(await screen.findByRole("menuitem", { name: /beta.test/ })).toHaveAttribute(
      "href",
      expect.stringContaining("?connection=" + b.connectionId),
    );
    expect(knownIds()).toEqual([b.connectionId]);
    expect(logoutMock).not.toHaveBeenCalled();
  });

  it("returns to the login form after logout", async () => {
    const id = "a".repeat(43);
    getSessionMock.mockResolvedValue({
      authenticated: true,
      connectionId: id,
      host: "vpn.example.com",
      port: 443,
      hub: "",
    });
    logoutMock.mockResolvedValue(undefined);
    const user = userEvent.setup();

    renderGate();

    await user.click(await screen.findByRole("button", { name: "Log out" }));

    expect(logoutMock).toHaveBeenCalledOnce();
    expect(logoutMock).toHaveBeenCalledWith(id);
    expect(await screen.findByRole("button", { name: "Log in" })).toBeInTheDocument();
    expect(screen.queryByText("Managed app")).not.toBeInTheDocument();
  });

  it("disconnects both sessions to the same server only after confirmation", async () => {
    const a = {
      authenticated: true,
      host: "vpn.example.com",
      port: 443,
      hub: "",
      connectionId: "a".repeat(43),
    };
    const b = { ...a, connectionId: "b".repeat(43) };
    indexConnection(b.connectionId, true);
    getSessionMock.mockImplementation(async (id) => (id === b.connectionId ? b : a));
    logoutMock.mockResolvedValue(undefined);
    const user = userEvent.setup();
    renderGate();
    const openConfirmation = async () => {
      await user.click(await screen.findByRole("button", { name: /Switch connection: vpn/ }));
      await user.click(screen.getByRole("menuitem", { name: "Disconnect all connections" }));
      return screen.findByRole("dialog", { name: /Disconnect all\?/ });
    };
    expect(await openConfirmation()).toHaveAccessibleDescription(/unsaved changes in tabs/i);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(logoutMock).not.toHaveBeenCalled();
    expect(knownIds()).toHaveLength(2);
    await openConfirmation();
    await user.click(screen.getByRole("button", { name: "Disconnect all" }));
    expect(await screen.findByRole("button", { name: "Log in" })).toBeInTheDocument();
    expect(logoutMock).toHaveBeenCalledTimes(2);
    expect(logoutMock).toHaveBeenCalledWith(a.connectionId);
    expect(logoutMock).toHaveBeenCalledWith(b.connectionId);
    expect(knownIds()).toEqual([]);
  });

  it("reports partial failure after signing out the current session and retries from login", async () => {
    const a = {
      authenticated: true,
      host: "alpha.test",
      port: 443,
      hub: "",
      connectionId: "a".repeat(43),
    };
    const b = { ...a, host: "beta.test", connectionId: "b".repeat(43) };
    indexConnection(b.connectionId, true);
    rememberPosition(b.connectionId, "/hubs/SALES", "?tab=users");
    getSessionMock.mockImplementation(async (id) => (id === b.connectionId ? b : a));
    logoutMock.mockImplementation(async (id) => {
      if (id === b.connectionId) throw new Error("Offline");
    });
    const user = userEvent.setup();
    renderGate();
    const disconnectAll = async (label: RegExp) => {
      await user.click(await screen.findByRole("button", { name: label }));
      await user.click(screen.getByRole("menuitem", { name: "Disconnect all connections" }));
      await user.click(await screen.findByRole("button", { name: "Disconnect all" }));
    };
    await screen.findByRole("button", { name: /Switch connection: alpha/ });
    // Keep the current connection in the batch even without a directory entry.
    localStorage.removeItem(directoryPrefix + a.connectionId);
    await disconnectAll(/Switch connection: alpha/);
    expect(await screen.findByRole("button", { name: "Log in" })).toBeInTheDocument();
    expect(
      await screen.findByText("Could not disconnect 1 of 2 connections. Try again."),
    ).toBeInTheDocument();
    expect(knownIds()).toEqual([b.connectionId]);
    expect(new URL(connectionUrl(b.connectionId)).hash).toBe("#/hubs/SALES?tab=users");
    logoutMock.mockClear().mockResolvedValue(undefined);
    await disconnectAll(/Open connections/);
    expect(logoutMock).toHaveBeenCalledExactlyOnceWith(b.connectionId);
    expect(knownIds()).toEqual([]);
    expect(new URL(connectionUrl(b.connectionId)).hash).toBe("");
  });
});
