import { VpnAccess, VpnRpcClientAuthType } from "vpnrpc/dist/vpnrpc";
import { demoProfiles } from "./profiles";

export type Row = Record<string, unknown>;
export type Hub = {
  online: boolean;
  lastLogin: string | null;
  sessions: Row[];
  users: Map<string, Row>;
  acl: Row[];
  aclRevision: number;
  links: Row[];
};
export type Model = { hubs: Map<string, Hub>; listeners: Map<number, boolean> };

export const lastLogin = "2026-11-18T14:37:00Z";
export const makeHub = (lastLogin: string | null = null): Hub => ({
  online: true,
  lastLogin,
  sessions: [],
  users: new Map(),
  acl: [],
  aclRevision: 0,
  links: [],
});

const userFixture = (name: string, realName: string, logins: number): Row => ({
  Name_str: name,
  Realname_utf: realName,
  NumLogin_u32: logins,
  AuthType_u32: 1,
  LastLoginTime_dt: lastLogin,
  ExpireTime_dt: new Date(0).toISOString(),
});

const sessionFixture = (user: string, ordinal: number, subnet: string): Row => ({
  Name_str: `SID-${user.toUpperCase()}-${ordinal}`,
  Username_str: user,
  Hostname_str: `${user}.client.example`,
  Client_Ip_Address_ip: subnet + ordinal,
  CurrentNumTcp_u32: ordinal <= 2 ? 2 : 1,
  MaxNumTcp_u32: 4,
  PacketSize_u64: ordinal * 17408,
  PacketNum_u64: ordinal * 24,
  VLanId_u32: ordinal <= 2 ? 10 : 0,
});

const access = (note: string, priority: number, fields: Partial<VpnAccess> = {}): Row => ({
  ...new VpnAccess({
    Note_utf: note,
    Priority_u32: priority,
    Active_bool: true,
    SrcIpAddress_ip: "0.0.0.0",
    SrcSubnetMask_ip: "0.0.0.0",
    DestIpAddress_ip: "0.0.0.0",
    DestSubnetMask_ip: "0.0.0.0",
    ...fields,
  }),
});

export const demoCapabilities = [
  ["b_support_config_hub", "Virtual Hub configuration", 1],
  ["b_support_ipv6_acl", "IPv6 access rules", 1],
  ["b_support_check_tcp_state", "TCP state matching", 1],
  ["i_max_access_lists", "Maximum number of access rules per hub", 128],
] as const;

export const makeModel = (host: string): Model => {
  const isBranch = host === demoProfiles.branch.host;
  const profile = isBranch ? demoProfiles.branch : demoProfiles.hq;
  const remote = isBranch ? demoProfiles.hq : demoProfiles.branch;
  const primary = makeHub(lastLogin);
  const secondary = makeHub(isBranch ? null : lastLogin);
  const users = isBranch
    ? [userFixture("sam", "Sam Nguyen", 8), userFixture("drew", "Drew Okafor", 4)]
    : [
        userFixture("alex", "Alex Rivera", 42),
        userFixture("jamie", "Jamie Chen", 25),
        userFixture("morgan", "Morgan Blake", 17),
        userFixture("riley", "Riley Patel", 12),
      ];
  primary.users = new Map(users.map((user) => [String(user.Name_str), user] as const));
  const ops = userFixture("taylor", "Taylor Singh", 11);
  if (!isBranch) secondary.users.set("taylor", ops);
  primary.sessions = isBranch
    ? [sessionFixture("sam", 7, "198.51.100.")]
    : ["alex", "jamie", "morgan"].map((user, i) => sessionFixture(user, i + 1, "192.0.2."));
  secondary.sessions = isBranch ? [] : [sessionFixture("taylor", 4, "192.0.2.")];
  secondary.online = !isBranch;

  const subnet = {
    SrcIpAddress_ip: isBranch ? "198.51.100.0" : "192.0.2.0",
    SrcSubnetMask_ip: "255.255.255.0",
  };
  primary.acl = isBranch
    ? [
        access("Branch office DNS", 100, {
          ...subnet,
          Protocol_u32: 17,
          DestPortStart_u32: 53,
          DestPortEnd_u32: 53,
        }),
        access("Block remote desktop", 200, {
          Discard_bool: true,
          Protocol_u32: 6,
          DestPortStart_u32: 3389,
          DestPortEnd_u32: 3389,
        }),
      ]
    : [
        access("Engineering HTTPS", 100, {
          ...subnet,
          Protocol_u32: 6,
          DestPortStart_u32: 443,
          DestPortEnd_u32: 443,
        }),
        access("Block guest subnet", 200, {
          SrcIpAddress_ip: "203.0.113.0",
          SrcSubnetMask_ip: "255.255.255.0",
          Discard_bool: true,
        }),
        access("Maintenance SSH", 300, {
          Active_bool: false,
          Protocol_u32: 6,
          DestPortStart_u32: 22,
          DestPortEnd_u32: 22,
        }),
      ];
  primary.links = [
    {
      HubName_Ex_str: profile.hub,
      AccountName_utf: isBranch ? "Headquarters uplink" : "Branch uplink",
      Hostname_str: remote.host,
      HubName_str: remote.hub,
      Port_u32: 443,
      Online_bool: !isBranch,
      AuthType_u32: VpnRpcClientAuthType.Anonymous,
    },
  ];

  return {
    hubs: new Map([
      [profile.hub, primary],
      [isBranch ? "LAB" : "OPERATIONS", secondary],
    ]),
    listeners: new Map(
      isBranch
        ? [
            [443, true],
            [992, false],
          ]
        : [
            [443, true],
            [992, true],
            [5555, false],
          ],
    ),
  };
};
