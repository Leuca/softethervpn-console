import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VpnRpcUserAuthType as Auth } from "vpnrpc/dist/vpnrpc";

const fake = {
  host: "not-a-demo-server.example",
  port: 5555,
  hub: "",
  password: "made-up-for-the-demo",
  allowSelfSigned: false,
};

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal("__CONSOLE_MODE__", "demo");
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unexpected network request")));
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});

afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
});

describe("browser-only demo", () => {
  it("accepts fake credentials without storing the supplied host, hub, port, or password", async () => {
    const { getSession, login } = await import("@app/managed/sessionApi");
    const session = await login({ ...fake, hub: "arbitrary-hub" });
    expect(session).toMatchObject({
      authenticated: true,
      host: "hq.vpn.example",
      port: 443,
      hub: "ENGINEERING",
    });
    if (!session.authenticated) throw new Error("Demo login failed");
    const prefix = "softether-vpn-console-demo.session.";
    expect(Object.keys(localStorage)).toEqual([prefix + session.connectionId]);
    expect(localStorage.getItem(prefix + session.connectionId)).toBe("hq:hub");
    expect(await getSession(session.connectionId)).toEqual(session);
    await expect(login({ ...fake, password: "" })).rejects.toThrow("made-up password");
  });

  it("binds the SDK to the selected fixture, never a gateway, and drops it on logout", async () => {
    const { login } = await import("@app/managed/sessionApi");
    const session = await login({ ...fake, host: "branch.vpn.example" });
    if (!session.authenticated) throw new Error("Demo login failed");
    window.history.replaceState(null, "", "/?connection=" + session.connectionId);
    vi.resetModules();
    const { api } = await import("@app/utils/vpnrpc_settings");
    const { getSession, logout } = await import("@app/managed/sessionApi");
    expect((await api.GetServerInfo()).ServerHostName_str).toBe("branch.vpn.example");
    await expect(api.CallAsync("UnimplementedDemoMethod", {})).rejects.toMatchObject({
      Error: { code: 33 },
    });
    await logout();
    expect(await getSession()).toEqual({ authenticated: false });
    await expect(api.GetServerInfo()).rejects.toMatchObject({ Error: { code: 52 } });
  });

  it("shares sample settings within a fixture but enforces the selected administrator scope", async () => {
    const { startDemoSession, callDemo } = await import("./backend");
    const a = startDemoSession("hq.vpn.example", false);
    const b = startDemoSession("hq.vpn.example", true);
    if (!a.authenticated || !b.authenticated) throw new Error("Demo login failed");
    const request = { HubName_str: "ENGINEERING", Name_str: "demo-user" };
    callDemo(a.connectionId, "CreateUser", { ...request, Auth_Password_str: "discard-me" });
    expect(callDemo(a.connectionId, "GetUser", request)).not.toHaveProperty("Auth_Password_str");
    expect(callDemo(b.connectionId, "GetUser", request)).toMatchObject({ Name_str: "demo-user" });
    expect(() => callDemo(b.connectionId, "EnumUser", { HubName_str: "OPERATIONS" })).toThrow(
      /outside your scope/i,
    );
    expect(() => callDemo(b.connectionId, "CreateListener", { Port_u32: 4040 })).toThrow(
      /administrator privileges/i,
    );
    callDemo(a.connectionId, "SetUser", { ...request, Note_utf: "edited" });
    expect(callDemo(a.connectionId, "GetUser", request)).toMatchObject({ Note_utf: "edited" });
    callDemo(a.connectionId, "DeleteUser", request);
    expect(() => callDemo(a.connectionId, "GetUser", request)).toThrow(/does not exist/i);
  });

  it("applies simulated hub and listener changes to subsequent reads", async () => {
    const { startDemoSession, callDemo } = await import("./backend");
    const session = startDemoSession("branch.vpn.example", false);
    if (!session.authenticated) throw new Error("Demo login failed");
    const call = (method: string, params = {}) => callDemo(session.connectionId, method, params);

    const hub = { HubName_str: "TEST", Online_bool: true };
    call("CreateHub", hub);
    expect(call("GetHubStatus", hub)).toMatchObject(hub);
    call("SetHubOnline", { ...hub, Online_bool: false });
    expect(call("GetHubStatus", hub)).toMatchObject({ Online_bool: false });
    call("DeleteHub", hub);
    expect(() => call("GetHubStatus", hub)).toThrow(/does not exist/i);

    const listener = { Port_u32: 4040, Enable_bool: true };
    call("CreateListener", listener);
    expect(() => call("CreateListener", listener)).toThrow(/already exists/i);
    call("EnableListener", { ...listener, Enable_bool: false });
    expect(call("EnumListener").ListenerList).toContainEqual({
      Ports_u32: 4040,
      Enables_bool: false,
      Errors_bool: false,
    });
    call("DeleteListener", listener);
    expect(call("EnumListener").ListenerList).not.toContainEqual(
      expect.objectContaining({ Ports_u32: 4040 }),
    );
  });

  it("retains each server's ACL through module reload and restores both fixtures on reset", async () => {
    const { callDemo, startDemoSession } = await import("./backend");
    const hq = startDemoSession("hq.vpn.example", false);
    const branch = startDemoSession("branch.vpn.example", false);
    if (!hq.authenticated || !branch.authenticated) throw new Error("Demo login failed");
    const engineering = { HubName_str: "ENGINEERING" };
    const branchHub = { HubName_str: "BRANCH" };
    const first = callDemo(hq.connectionId, "EnumAccess", engineering);
    const branchBefore = callDemo(branch.connectionId, "EnumAccess", branchHub);
    callDemo(hq.connectionId, "AddAccess", {
      ...engineering,
      AccessListSingle: [{ Note_utf: "Temporary rule", Priority_u32: 50 }],
    });
    expect(() =>
      callDemo(hq.connectionId, "DeleteAccessIfCurrent", {
        ...engineering,
        Id_u32: 1,
        AclRevision_str: first.AclRevision_str,
      }),
    ).toThrow(/changed/i);
    const latest = callDemo(hq.connectionId, "EnumAccess", engineering);
    const rules = latest.AccessList as Record<string, unknown>[];
    expect(rules[0]).toMatchObject({ Note_utf: "Temporary rule", Id_u32: 1 });
    callDemo(hq.connectionId, "SetAccessListIfCurrent", {
      ...engineering,
      AclRevision_str: latest.AclRevision_str,
      AccessList: rules.map((rule) =>
        rule.Id_u32 === 1 ? { ...rule, Active_bool: false, Note_utf: "Edited rule" } : rule,
      ),
    });
    callDemo(branch.connectionId, "AddAccess", {
      ...branchHub,
      AccessListSingle: [{ Note_utf: "Branch only", Priority_u32: 50 }],
    });
    vi.resetModules();
    const reloaded = await import("./backend");
    const hqAcl = reloaded.callDemo(hq.connectionId, "EnumAccess", engineering);
    expect(hqAcl.AccessList).toEqual([
      expect.objectContaining({ Note_utf: "Edited rule", Active_bool: false }),
      ...rules.slice(1).map((rule) => expect.objectContaining({ Note_utf: rule.Note_utf })),
    ]);
    const branchAcl = reloaded.callDemo(branch.connectionId, "EnumAccess", branchHub);
    expect(branchAcl.AccessList).toContainEqual(
      expect.objectContaining({ Note_utf: "Branch only" }),
    );
    expect(branchAcl.AccessList).not.toContainEqual(
      expect.objectContaining({ Note_utf: "Edited rule" }),
    );
    reloaded.callDemo(hq.connectionId, "DeleteAccessIfCurrent", {
      ...engineering,
      Id_u32: 1,
      AclRevision_str: hqAcl.AclRevision_str,
    });
    expect(
      reloaded.callDemo(hq.connectionId, "EnumAccess", engineering).AccessList,
    ).not.toContainEqual(expect.objectContaining({ Note_utf: "Edited rule" }));

    sessionStorage.setItem("softether-vpn-console.position.not-a-demo-connection", "unchanged");
    reloaded.resetDemo();
    expect(reloaded.getDemoSession(hq.connectionId)).toEqual(hq);
    expect(reloaded.callDemo(hq.connectionId, "EnumAccess", engineering)).toEqual(first);
    expect(reloaded.callDemo(branch.connectionId, "EnumAccess", branchHub)).toEqual(branchBefore);
    expect(sessionStorage.getItem("softether-vpn-console.position.not-a-demo-connection")).toBe(
      "unchanged",
    );
  });

  const headquarters = async () => {
    const { callDemo, startDemoSession } = await import("./backend");
    const session = startDemoSession("hq.vpn.example", false);
    if (!session.authenticated) throw new Error("Demo login failed");
    return (method: string, params = {}) =>
      callDemo(session.connectionId, method, { HubName_str: "ENGINEERING", ...params });
  };

  it("orders Pass before Discard at equal priority before assigning rule IDs", async () => {
    const call = await headquarters();
    call("AddAccess", {
      AccessListSingle: [{ Priority_u32: 200, Discard_bool: false, Note_utf: "New pass" }],
    });
    expect(call("EnumAccess").AccessList).toMatchObject([
      { Id_u32: 1, Note_utf: "Engineering HTTPS" },
      { Id_u32: 2, Note_utf: "New pass" },
      { Id_u32: 3, Note_utf: "Block guest subnet" },
      { Id_u32: 4, Note_utf: "Maintenance SSH" },
    ]);
  });

  it("disconnects a configured cascade while its local hub is offline", async () => {
    const call = await headquarters();
    for (const online of [true, false, true]) {
      call("SetHubOnline", { Online_bool: online });
      expect(call("EnumLink").LinkList).toMatchObject([
        { Online_bool: true, Connected_bool: online },
      ]);
      expect(call("GetLinkStatus", { AccountName_utf: "Branch uplink" })).toMatchObject({
        Connected_bool: online,
      });
    }
  });

  it("rejects unsafe hub names without inserting a hub", async () => {
    const call = await headquarters();
    const before = call("EnumHub");
    for (const name of [
      ".",
      "..",
      ".lead",
      "trail.",
      "a/b",
      "\u00df",
      " spaced",
      "a".repeat(256),
    ]) {
      expect(() => call("CreateHub", { HubName_str: name })).toThrow();
    }
    expect(call("EnumHub")).toEqual(before);
    call("CreateHub", { HubName_str: "Test (A)-2_#%&.Lab" });
    expect(call("GetHubStatus", { HubName_str: "TEST (A)-2_#%&.LAB" }).HubName_str).toBe(
      "TEST (A)-2_#%&.LAB",
    );
  });

  it("rejects nonexistent groups on create and edit without changing users", async () => {
    const call = await headquarters();
    const before = call("EnumUser");
    const alex = call("GetUser", { Name_str: "alex" });
    for (const [method, name] of [
      ["CreateUser", "new"],
      ["SetUser", "alex"],
    ]) {
      expect(() => call(method, { Name_str: name, GroupName_str: "missing" })).toThrow(/group/i);
    }
    expect(call("EnumUser")).toEqual(before);
    expect(call("GetUser", { Name_str: "alex" })).toEqual(alex);
  });

  it("only creates or updates wildcard users with RADIUS or NT-domain authentication", async () => {
    const call = await headquarters();
    const wildcard = { Name_str: "*" };
    for (const [allowed, other] of [
      [Auth.Radius, Auth.NTDomain],
      [Auth.NTDomain, Auth.Radius],
    ]) {
      expect(() => call("CreateUser", { ...wildcard, AuthType_u32: Auth.Anonymous })).toThrow(
        /wildcard/i,
      );
      expect(() => call("GetUser", wildcard)).toThrow(/does not exist/i);
      call("CreateUser", { ...wildcard, AuthType_u32: allowed });
      call("SetUser", { ...wildcard, AuthType_u32: other, Note_utf: "keep me" });
      const saved = call("GetUser", wildcard);
      expect(saved).toMatchObject({ AuthType_u32: other, Note_utf: "keep me" });
      expect(() => call("SetUser", { ...wildcard, AuthType_u32: Auth.Password })).toThrow(
        /wildcard/i,
      );
      expect(call("GetUser", wildcard)).toEqual(saved);
      call("DeleteUser", wildcard);
    }
  });

  it("preserves hub login history independently of live sessions", async () => {
    const call = await headquarters();
    const ops = { HubName_str: "OPERATIONS" };
    const timestamp = call("GetHubStatus", ops).LastLoginTime_dt;
    expect(timestamp).toEqual(expect.any(String));
    call("DeleteSession", { ...ops, Name_str: "SID-TAYLOR-4" });
    expect(call("GetHubStatus", ops)).toMatchObject({
      NumSessions_u32: 0,
      LastLoginTime_dt: timestamp,
    });
    call("SetHubOnline", { Online_bool: false });
    expect(call("EnumHub").HubList).toContainEqual(
      expect.objectContaining({ HubName_str: "ENGINEERING", LastLoginTime_dt: timestamp }),
    );
    call("CreateHub", { HubName_str: "NEW" });
    expect(call("GetHubStatus", { HubName_str: "NEW" }).LastLoginTime_dt).toBeNull();
  });

  it("keeps session rows and counts consistent after a disconnect", async () => {
    const { callDemo, startDemoSession } = await import("./backend");
    const hq = startDemoSession("hq.vpn.example", false);
    if (!hq.authenticated) throw new Error("Demo login failed");
    const hub = { HubName_str: "ENGINEERING" };
    const session = { ...hub, Name_str: "SID-ALEX-1" };
    expect(callDemo(hq.connectionId, "GetSessionStatus", session)).toMatchObject({
      Username_str: "alex",
      Client_Ip_Address_ip: "192.0.2.1",
    });
    callDemo(hq.connectionId, "DeleteSession", session);
    expect(callDemo(hq.connectionId, "GetHubStatus", hub)).toMatchObject({ NumSessions_u32: 2 });
    expect(callDemo(hq.connectionId, "GetServerStatus", {})).toMatchObject({
      NumSessionsTotal_u32: 3,
    });
    expect(callDemo(hq.connectionId, "EnumSession", hub).SessionList).not.toContainEqual(
      expect.objectContaining({ Name_str: "SID-ALEX-1" }),
    );
  });

  it("keeps public cascade settings but not client credentials, including across reload", async () => {
    const { callDemo, startDemoSession } = await import("./backend");
    const hq = startDemoSession("hq.vpn.example", false);
    if (!hq.authenticated) throw new Error("Demo login failed");
    const local = { HubName_Ex_str: "ENGINEERING", AccountName_utf: "demo-link" };
    callDemo(hq.connectionId, "CreateLink", {
      ...local,
      HubName_str: "BRANCH",
      Hostname_str: "branch.vpn.example",
      Online_bool: true,
      ClientX_bin: new Uint8Array([10, 11]),
      ClientK_bin: new Uint8Array([20, 21]),
      HashedPassword_bin: new Uint8Array([30, 31]),
      PlainPassword_str: "private-fixture",
      ProxyPassword_str: "proxy-fixture",
    });
    vi.resetModules();
    const reloaded = await import("./backend");
    const details = reloaded.callDemo(hq.connectionId, "GetLink", local);
    expect(details).toMatchObject({ HubName_str: "BRANCH", ClientX_bin: "Cgs=" });
    for (const key of [
      "ClientK_bin",
      "HashedPassword_bin",
      "PlainPassword_str",
      "ProxyPassword_str",
    ]) {
      expect(details).not.toHaveProperty(key);
      expect(JSON.stringify({ ...sessionStorage })).not.toContain(key);
    }
    reloaded.callDemo(hq.connectionId, "SetLinkOffline", {
      HubName_str: "ENGINEERING",
      AccountName_utf: local.AccountName_utf,
    });
    expect(reloaded.callDemo(hq.connectionId, "GetLinkStatus", local)).toMatchObject({
      Connected_bool: false,
      ServerProductName_str: "Simulated destination",
    });
  });
});
