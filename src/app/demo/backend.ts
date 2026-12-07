import { JsonRpcError, JsonRpcException, VpnRpcUserAuthType } from "vpnrpc/dist/vpnrpc";
import { positionPrefix, storageNamespace, validId } from "@app/managed/connection";
import type { ManagedSession } from "@app/managed/sessionApi";
import { demoCertificates } from "./certificates";
import { demoCapabilities, lastLogin, makeHub, makeModel, Hub, Model, Row } from "./fixtures";
import { demoProfiles } from "./profiles";

const sessionKey = (id: string) => storageNamespace + ".session." + id;
const modelKey = (host: string) => storageNamespace + ".state.v1." + host;
const transientFields = new Set([
  "AdminPasswordPlainText_str",
  "Auth_Password_str",
  "ClientK_bin",
  "HashedPassword_bin",
  "PlainPassword_str",
  "ProxyPassword_str",
]);

export function getDemoSession(id: string): ManagedSession {
  if (!validId.test(id)) return { authenticated: false };
  const [site, scope] = (localStorage.getItem(sessionKey(id)) ?? "").split(":");
  if ((site !== "hq" && site !== "branch") || (scope !== "server" && scope !== "hub")) {
    return { authenticated: false };
  }
  const profile = demoProfiles[site];
  return {
    authenticated: true,
    connectionId: id,
    host: profile.host,
    port: 443,
    hub: scope === "hub" ? profile.hub : "",
  };
}

export function startDemoSession(host: string, hubScope: boolean): ManagedSession {
  const site = host.trim().toLowerCase() === demoProfiles.branch.host ? "branch" : "hq";
  // Fail before signing in if this tab cannot save changes.
  sessionStorage.getItem(modelKey(demoProfiles[site].host));
  const id = btoa(String.fromCharCode(...Array.from(crypto.getRandomValues(new Uint8Array(32)))))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  localStorage.setItem(sessionKey(id), `${site}:${hubScope ? "hub" : "server"}`);
  return getDemoSession(id);
}

export function endDemoSession(id: string) {
  if (!validId.test(id)) return;
  localStorage.removeItem(sessionKey(id));
}

type StoredModel = {
  hubs: [string, Omit<Hub, "users"> & { users: [string, Row][] }][];
  listeners: [number, boolean][];
};

function modelFor(host: string): Model {
  const saved = sessionStorage.getItem(modelKey(host));
  if (!saved) return makeModel(host);
  try {
    const snapshot = JSON.parse(saved) as StoredModel;
    return {
      hubs: new Map(
        snapshot.hubs.map(([name, hub]) => [
          name,
          {
            ...hub,
            // Older preview snapshots derived last login from their session list.
            lastLogin: hub.lastLogin ?? (hub.sessions.length ? lastLogin : null),
            users: new Map(hub.users),
          },
        ]),
      ),
      listeners: new Map(snapshot.listeners),
    };
  } catch {
    throw new Error("Could not read the saved sample data. Reset the demo to continue.");
  }
}

export function resetDemo() {
  for (const { host } of Object.values(demoProfiles)) sessionStorage.removeItem(modelKey(host));
  for (const key of Object.keys(sessionStorage)) {
    if (key.startsWith(positionPrefix)) sessionStorage.removeItem(key);
  }
}

const activeSessions = (hub: Hub) => (hub.online ? hub.sessions : []);
const hubRow = (name: string, hub: Hub) => ({
  HubName_str: name,
  HubType_u32: 0,
  Online_bool: hub.online,
  NumSessions_u32: activeSessions(hub).length,
  NumUsers_u32: hub.users.size,
  NumGroups_u32: 0,
  LastLoginTime_dt: hub.lastLogin,
});

const aclRows = (hub: Hub) =>
  [...hub.acl]
    .sort(
      (a, b) =>
        Number(a.Priority_u32) - Number(b.Priority_u32) ||
        Number(Boolean(a.Discard_bool)) - Number(Boolean(b.Discard_bool)),
    )
    .map((rule, index) => ({ ...rule, Id_u32: index + 1 }));

const aclRevision = (hub: Hub) => String(hub.aclRevision);
const MAX_DEMO_RULES = demoCapabilities[3][2];

function rpcError(code: number, message: string): never {
  throw new JsonRpcException(new JsonRpcError(code, message));
}

export function callDemo(id: string | null, method: string, params: unknown): Row {
  const session = id ? getDemoSession(id) : { authenticated: false as const };
  if (!session.authenticated) rpcError(52, "Sign in to a demo server first.");
  const model = modelFor(session.host);
  const input = (params ?? {}) as Row;
  const suppliedHub = String(input.HubName_Ex_str ?? input.HubName_str ?? "");
  const hubName = suppliedHub.toUpperCase();
  const name = String(input.Name_str ?? "");
  const port = Number(input.Port_u32);
  const isBranch = session.host === demoProfiles.branch.host;
  const save = () => {
    const snapshot: StoredModel = {
      hubs: Array.from(model.hubs, ([key, hub]) => [key, { ...hub, users: Array.from(hub.users) }]),
      listeners: Array.from(model.listeners),
    };
    sessionStorage.setItem(
      modelKey(session.host),
      JSON.stringify(snapshot, (key, value: unknown) => {
        // The demo doesn't authenticate clients. No credentials belong in the snapshot.
        if (transientFields.has(key)) return undefined;
        return value instanceof Uint8Array
          ? btoa(Array.from(value, (byte) => String.fromCharCode(byte)).join(""))
          : value;
      }),
    );
    return {};
  };
  const requireServerAdmin = () => {
    if (session.hub) rpcError(52, "This action requires server administrator privileges.");
  };
  const requireHub = () => {
    if (session.hub && session.hub !== hubName)
      rpcError(52, "This Virtual Hub is outside your scope.");
    const hub = model.hubs.get(hubName);
    if (!hub) rpcError(8, "Virtual Hub does not exist.");
    return hub;
  };

  switch (method) {
    case "EnumConnection":
      requireServerAdmin();
      return { ConnectionList: [] };
    case "GetFarmSetting":
      return { ServerType_u32: 0 };
    case "GetDDnsClientStatus":
      return { CurrentHostName_str: session.host };
    case "GetAzureStatus":
      return { IsEnabled_bool: false };
    case "GetCaps": {
      const CapsList = demoCapabilities.map(
        ([CapsName_str, CapsDescrption_utf, CapsValue_u32]) => ({
          CapsName_str,
          CapsDescrption_utf,
          CapsValue_u32,
        }),
      );
      return {
        ...Object.fromEntries(
          CapsList.map((cap) => [`caps_${cap.CapsName_str}_u32`, cap.CapsValue_u32]),
        ),
        CapsList,
      };
    }
    case "GetServerInfo":
      return {
        ServerProductName_str: "SoftEther VPN Server",
        ServerVersionString_str: isBranch ? "4.44 Build 9807" : "5.02 Build 5187",
        ServerHostName_str: session.host,
        ServerType_u32: 0,
      };
    case "GetServerPublicCert":
      return { Cert_bin: demoCertificates[isBranch ? "branch" : "hq"] };
    case "GetServerStatus": {
      const hubs = session.hub
        ? [model.hubs.get(session.hub)].filter((hub): hub is Hub => !!hub)
        : Array.from(model.hubs.values());
      const sessions = hubs.flatMap(activeSessions);
      return {
        ServerType_u32: 0,
        NumHubTotal_u32: hubs.length,
        NumSessionsTotal_u32: sessions.length,
        NumTcpConnections_u32: sessions.reduce(
          (sum, row) => sum + Number(row.CurrentNumTcp_u32),
          0,
        ),
      };
    }
    case "EnumHub": {
      const HubList = Array.from(model.hubs)
        .filter(([name]) => !session.hub || name === session.hub)
        .map(([name, hub]) => hubRow(name, hub));
      return { HubList, NumHub_u32: HubList.length };
    }
    case "GetHubStatus": {
      const hub = requireHub();
      return { ...hubRow(hubName, hub), NumAccessLists_u32: hub.acl.length };
    }
    case "CreateHub":
      requireServerAdmin();
      if (
        !suppliedHub ||
        suppliedHub.length > 255 ||
        /[^A-Za-z0-9 ()_#%&.-]|^[ .]|[ .]$/.test(suppliedHub)
      )
        rpcError(38, "Invalid Virtual Hub name.");
      if (model.hubs.has(hubName)) rpcError(57, "Virtual Hub already exists.");
      model.hubs.set(hubName, { ...makeHub(), online: Boolean(input.Online_bool) });
      return save();
    case "DeleteHub":
      requireServerAdmin();
      requireHub();
      model.hubs.delete(hubName);
      return save();
    case "SetHubOnline": {
      const hub = requireHub();
      hub.online = Boolean(input.Online_bool);
      if (!hub.online) hub.sessions = [];
      return save();
    }
    case "EnumUser":
      return {
        UserList: Array.from(requireHub().users.values(), (user) => ({
          Name_str: user.Name_str,
          Realname_utf: user.Realname_utf,
          GroupName_str: user.GroupName_str,
          AuthType_u32: user.AuthType_u32,
          NumLogin_u32: user.NumLogin_u32,
          LastLoginTime_dt: user.LastLoginTime_dt,
          ExpireTime_dt: user.ExpireTime_dt,
        })),
      };
    case "GetUser":
    case "SetUser":
    case "CreateUser":
    case "DeleteUser": {
      const { users } = requireHub();
      if (!name.trim()) rpcError(38, "Enter a user name.");
      const key = name.toLowerCase();
      const previous = users.get(key);
      if (method === "CreateUser" && previous) rpcError(66, "User already exists.");
      if (method !== "CreateUser" && !previous) rpcError(29, "User does not exist.");
      if (method === "GetUser") return structuredClone({ ...previous, HubName_str: hubName });
      if (method === "DeleteUser") {
        users.delete(key);
      } else {
        if (
          name === "*" &&
          input.AuthType_u32 !== VpnRpcUserAuthType.Radius &&
          input.AuthType_u32 !== VpnRpcUserAuthType.NTDomain
        )
          rpcError(38, "Wildcard users require RADIUS or NT-domain authentication.");
        if (input.GroupName_str) rpcError(65, "Group does not exist.");
        users.set(key, {
          ...input,
          NumLogin_u32: previous?.NumLogin_u32 ?? 0,
          LastLoginTime_dt: previous?.LastLoginTime_dt ?? null,
        });
      }
      return save();
    }
    case "EnumListener":
      return {
        ListenerList: Array.from(model.listeners)
          .sort(([a], [b]) => a - b)
          .map(([port, enabled]) => ({
            Ports_u32: port,
            Enables_bool: enabled,
            Errors_bool: false,
          })),
      };
    case "CreateListener":
    case "EnableListener":
    case "DeleteListener":
      requireServerAdmin();
      if (!Number.isInteger(port) || port < 1 || port > 65535) rpcError(38, "Enter a valid port.");
      if (method === "CreateListener" && model.listeners.has(port))
        rpcError(54, "Listener already exists.");
      if (method !== "CreateListener" && !model.listeners.has(port))
        rpcError(53, "Listener does not exist.");
      if (method === "DeleteListener") model.listeners.delete(port);
      else model.listeners.set(port, Boolean(input.Enable_bool));
      return save();
    case "GetHubAdminOptions":
      requireHub();
      return { AdminOptionList: [] };
    case "EnumAccess": {
      const hub = requireHub();
      return { AccessList: aclRows(hub), AclRevision_str: aclRevision(hub) };
    }
    case "AddAccess":
    case "SetAccessListIfCurrent":
    case "DeleteAccessIfCurrent": {
      const hub = requireHub();
      if (method !== "AddAccess" && input.AclRevision_str !== aclRevision(hub))
        rpcError(29, "The access list changed. Refresh it before trying again.");
      const rows = aclRows(hub);
      if (method === "DeleteAccessIfCurrent") {
        const index = rows.findIndex((row) => row.Id_u32 === input.Id_u32);
        if (index < 0) rpcError(29, "Access list rule does not exist.");
        hub.acl = rows.filter((_, i) => i !== index);
      } else {
        const incoming = method === "AddAccess" ? input.AccessListSingle : input.AccessList;
        if (!Array.isArray(incoming) || (method === "AddAccess" && incoming.length !== 1))
          rpcError(38, "Invalid access list.");
        const next: Row[] = method === "AddAccess" ? [...rows, ...incoming] : incoming;
        if (next.length > MAX_DEMO_RULES) rpcError(38, "The demo access list is full.");
        if (
          next.some((row) => {
            const priority = row?.Priority_u32;
            return (
              typeof priority !== "number" ||
              !Number.isInteger(priority) ||
              priority < 1 ||
              priority > 0xffffffff
            );
          })
        )
          rpcError(38, "Invalid access list priority.");
        hub.acl = next;
      }
      hub.aclRevision += 1;
      return save();
    }
    case "EnumSession":
      return { SessionList: activeSessions(requireHub()) };
    case "GetSessionStatus":
    case "DeleteSession": {
      const hub = requireHub();
      const row = activeSessions(hub).find((item) => item.Name_str === name);
      if (!row) rpcError(29, "Session does not exist.");
      if (method === "GetSessionStatus") {
        return {
          Username_str: row.Username_str,
          Client_Ip_Address_ip: row.Client_Ip_Address_ip,
          SessionStatus_ClientHostName_str: row.Hostname_str,
          ServerName_str: session.host,
          Connected_bool: true,
          Active_bool: true,
        };
      }
      hub.sessions = hub.sessions.filter((item) => item !== row);
      return save();
    }
    case "EnumLink": {
      const hub = requireHub();
      return {
        LinkList: hub.links.map((link) => ({
          AccountName_utf: link.AccountName_utf,
          Hostname_str: link.Hostname_str,
          TargetHubName_str: link.HubName_str,
          Online_bool: link.Online_bool,
          Connected_bool: hub.online && link.Online_bool,
        })),
      };
    }
    case "GetLink":
    case "GetLinkStatus":
    case "CreateLink":
    case "SetLink":
    case "DeleteLink":
    case "SetLinkOnline":
    case "SetLinkOffline": {
      const hub = requireHub();
      const account = String(input.AccountName_utf ?? "").trim();
      if (!account) rpcError(38, "Enter a cascade setting name.");
      const index = hub.links.findIndex(
        (row) => String(row.AccountName_utf).toLowerCase() === account.toLowerCase(),
      );
      const link = hub.links[index];
      if (method === "CreateLink" && link) rpcError(59, "Cascade connection already exists.");
      if (method !== "CreateLink" && !link) rpcError(29, "Cascade connection does not exist.");
      if (method === "GetLink") return link;
      if (method === "GetLinkStatus")
        return {
          Connected_bool: hub.online && link.Online_bool,
          ServerName_str: link.Hostname_str,
          ServerPort_u32: link.Port_u32,
          ServerProductName_str: "Simulated destination",
        };
      if (method === "DeleteLink") hub.links.splice(index, 1);
      else if (method === "SetLinkOnline" || method === "SetLinkOffline")
        link.Online_bool = method === "SetLinkOnline";
      else {
        const details: Row = {
          ...input,
          Online_bool: link?.Online_bool ?? Boolean(input.Online_bool),
        };
        if (link) hub.links[index] = details;
        else hub.links.push(details);
      }
      return save();
    }
    default:
      return rpcError(33, "This operation is not available in the demo.");
  }
}
