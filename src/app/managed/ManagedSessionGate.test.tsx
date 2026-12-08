import * as React from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type Mock, afterEach, describe, expect, it, vi } from "vitest";
import { ManagedSessionGate, useManagedSession } from "./ManagedSessionGate";
import { ManagedSession, getSession, login, logout } from "./sessionApi";
import { connectionUrl, openConnection, rememberPosition } from "./connection";
import { ConnectionSwitcher } from "./ConnectionSwitcher";
import { directoryPrefix, indexConnection, knownIds } from "./connectionDirectory";
import { ThemeProvider } from "@app/ThemeContext";

vi.mock("./connection", async (original) => ({
  ...(await original<typeof import("./connection")>()),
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
    const id = "a".repeat(43);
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
