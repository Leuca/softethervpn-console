import * as React from "react";
import { webcrypto } from "node:crypto";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type Mock, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { unzipSync } from "fflate";
import { Users } from "./Users";
import { ClientCertificateGenerator } from "./ClientCertificateGenerator";
import { api } from "@app/utils/vpnrpc_settings";
import { downloadBlob } from "@app/utils/blob_utils";
import { generateClientCertificate, importPkcs12Certificate } from "@app/utils/clientCertificate";
import { extractPkcs12KeyPair } from "@app/utils/pkcs12";
import { CASCADE_PKCS12_ARCHIVE, PKCS12_PASSWORD } from "@app/utils/pkcs12.fixture";
import { PendingDraftsProvider } from "@app/managed/pendingDrafts";
import {
  SELF_SIGNED_CERT_B64,
  SELF_SIGNED_CERT_DER,
  SELF_SIGNED_CERT_PEM,
} from "@app/utils/x509.fixture";

vi.mock("@app/utils/vpnrpc_settings", () => ({
  api: {
    EnumUser: vi.fn(),
    CreateUser: vi.fn(),
    DeleteUser: vi.fn(),
    GetUser: vi.fn(),
    SetUser: vi.fn(),
  },
}));

vi.mock("@app/utils/clientCertificate", () => ({
  generateClientCertificate: vi.fn(),
  importPkcs12Certificate: vi.fn(),
}));
vi.mock("@app/utils/blob_utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/utils/blob_utils")>()),
  downloadBlob: vi.fn(),
}));

const enumUser = api.EnumUser as unknown as Mock;
const createUser = api.CreateUser as unknown as Mock;
const deleteUser = api.DeleteUser as unknown as Mock;
const getUser = api.GetUser as unknown as Mock;
const setUser = api.SetUser as unknown as Mock;
const extractPkcs12 = vi.mocked(importPkcs12Certificate);
const generate = vi.mocked(generateClientCertificate);
const download = vi.mocked(downloadBlob);
const testPassword = "archive-password-local-only";
const testPrivateKey = "test-private-key-local-only";
const testIdentity = () => ({
  certificateDer: SELF_SIGNED_CERT_DER(),
  certificatePem: SELF_SIGNED_CERT_PEM(),
  expiresAt: new Date("2036-07-01T00:00:00Z"),
  fingerprintSha256: "AB:CD:EF",
  exportPkcs12: vi.fn().mockResolvedValue(new Uint8Array([9, 8, 7, 6])),
  exportUnencryptedPrivateKeyPem: vi.fn().mockResolvedValue(testPrivateKey),
  exportPrivateKeyDer: vi.fn(() => {
    throw new Error("User editor must not stage a private key");
  }),
});
const secureBrowser = () => {
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("crypto", webcrypto);
};
const unzipBlob = async (blob: Blob) => {
  const zip = await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
  return unzipSync(new Uint8Array(zip));
};
const expectOnlyPublicCertificate = (payload: Record<string, unknown>) => {
  expect(payload.UserX_bin).toEqual(SELF_SIGNED_CERT_DER());
  const binaryFields = Object.keys(payload).filter((key) => key.endsWith("_bin"));
  expect(binaryFields.filter((key) => key !== "Serial_bin")).toEqual(["UserX_bin"]);
  expect(Array.from((payload.Serial_bin as Uint8Array | undefined) ?? [])).toEqual([]);
  expect(payload.Auth_Password_str ?? "").toBe("");
  const serialized = JSON.stringify(payload);
  expect(serialized).not.toContain(testPassword);
  expect(serialized).not.toContain(testPrivateKey);
};

const markedPemFile = () =>
  new File([SELF_SIGNED_CERT_PEM(), "Test note outside the certificate\n"], "user.pem", {
    type: "application/x-x509-ca-cert",
  });

const alice = {
  Name_str: "alice",
  GroupName_str: "",
  Realname_utf: "Alice A",
  Note_utf: "",
  AuthType_u32: 1, // Password
  NumLogin_u32: 4,
  LastLoginTime_dt: "2026-07-03T10:00:00.000Z",
  DenyAccess_bool: false,
  Expires_dt: "1970-01-01T09:00:00.000Z", // sentinel -> "Never"
};

describe("Users", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('lists users with auth label and a "Never" expiration', async () => {
    enumUser.mockResolvedValue({ UserList: [alice] });

    render(<Users hub="DEFAULT" />);

    expect(await screen.findByText("alice")).toBeInTheDocument();
    expect(screen.getByText("Password")).toBeInTheDocument();
    expect(screen.getByText("Never")).toBeInTheDocument();
    expect(enumUser.mock.calls[0][0]).toMatchObject({ HubName_str: "DEFAULT" });
  });

  it("creates an anonymous user", async () => {
    enumUser.mockResolvedValue({ UserList: [alice] });
    createUser.mockResolvedValue({});
    const user = userEvent.setup();

    render(<Users hub="DEFAULT" />);
    await screen.findByText("alice");
    await user.click(screen.getByRole("button", { name: /new user/i }));

    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText("User name"), "bob");
    await user.click(within(dialog).getByRole("button", { name: "Create" }));

    expect(createUser).toHaveBeenCalledOnce();
    expect(createUser.mock.calls[0][0]).toMatchObject({
      HubName_str: "DEFAULT",
      Name_str: "bob",
      AuthType_u32: 0, // Anonymous
    });
    // new accounts must not expire: ExpireTime is the epoch-era "never" sentinel
    expect(
      new Date(createUser.mock.calls[0][0].ExpireTime_dt).getUTCFullYear(),
    ).toBeLessThanOrEqual(1970);
  });

  it("reveals the password field and sends the password for password auth", async () => {
    enumUser.mockResolvedValue({ UserList: [alice] });
    createUser.mockResolvedValue({});
    const user = userEvent.setup();

    render(<Users hub="DEFAULT" />);
    await screen.findByText("alice");
    await user.click(screen.getByRole("button", { name: /new user/i }));

    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText("User name"), "carol");
    await user.selectOptions(within(dialog).getByLabelText("Authentication method"), "1");
    await user.type(within(dialog).getByLabelText("Password"), "s3cret");
    await user.click(within(dialog).getByRole("button", { name: "Create" }));

    expect(createUser.mock.calls[0][0]).toMatchObject({
      Name_str: "carol",
      AuthType_u32: 1,
      Auth_Password_str: "s3cret",
    });
  });

  it.each([
    markedPemFile(),
    new File([SELF_SIGNED_CERT_DER()], "user.cer", { type: "application/x-x509-ca-cert" }),
  ])("creates a user with only the DER certificate from $name", async (file) => {
    enumUser.mockResolvedValue({ UserList: [alice] });
    createUser.mockResolvedValue({});
    const user = userEvent.setup();

    render(<Users hub="DEFAULT" />);
    await screen.findByText("alice");
    await user.click(screen.getByRole("button", { name: /new user/i }));

    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText("User name"), "cert-user");
    await user.selectOptions(within(dialog).getByLabelText("Authentication method"), "2");
    expect(within(dialog).getByRole("button", { name: "Create" })).toBeDisabled();

    const fileInput = dialog.querySelector('input[type="file"]') as HTMLInputElement;
    await user.upload(fileInput, file);
    expect(
      await within(dialog).findByRole("button", { name: "View registered certificate" }),
    ).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Create" }));

    const sent = createUser.mock.calls[0][0];
    expect(sent).toMatchObject({ Name_str: "cert-user", AuthType_u32: 2 });
    expect(sent.UserX_bin).toBeInstanceOf(Uint8Array);
    expect(sent.UserX_bin).toEqual(SELF_SIGNED_CERT_DER());
  });

  it.each([
    ["RADIUS", "4", "RADIUS username", "RadiusUsername_utf", "radius-user"],
    ["NT domain", "5", "NT domain username", "NtUsername_utf", "nt-user"],
  ])(
    "creates a user with %s authentication",
    async (_label, authValue, fieldLabel, payloadKey, fieldValue) => {
      enumUser.mockResolvedValue({ UserList: [alice] });
      createUser.mockResolvedValue({});
      const user = userEvent.setup();

      render(<Users hub="DEFAULT" />);
      await screen.findByText("alice");
      await user.click(screen.getByRole("button", { name: /new user/i }));

      const dialog = await screen.findByRole("dialog");
      await user.type(within(dialog).getByLabelText("User name"), "external-user");
      await user.selectOptions(within(dialog).getByLabelText("Authentication method"), authValue);
      await user.type(within(dialog).getByLabelText(fieldLabel), fieldValue);
      await user.click(within(dialog).getByRole("button", { name: "Create" }));

      expect(createUser.mock.calls[0][0]).toMatchObject({
        Name_str: "external-user",
        AuthType_u32: Number(authValue),
        [payloadKey]: fieldValue,
      });
    },
  );

  it("creates a root-certificate user with optional common name and serial constraints", async () => {
    enumUser.mockResolvedValue({ UserList: [alice] });
    createUser.mockResolvedValue({});
    const user = userEvent.setup();

    render(<Users hub="DEFAULT" />);
    await screen.findByText("alice");
    await user.click(screen.getByRole("button", { name: /new user/i }));

    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText("User name"), "root-user");
    await user.selectOptions(within(dialog).getByLabelText("Authentication method"), "3");
    const create = within(dialog).getByRole("button", { name: "Create" });
    expect(create).toBeEnabled();

    await user.click(within(dialog).getByRole("checkbox", { name: "Set common name (CN)" }));
    expect(create).toBeDisabled();
    await user.type(within(dialog).getByLabelText("Common name"), "cert-user.example.com");
    expect(create).toBeEnabled();

    await user.click(within(dialog).getByRole("checkbox", { name: "Set serial number" }));
    expect(create).toBeDisabled();
    await user.type(within(dialog).getByLabelText("Serial number"), "0G");
    expect(create).toBeDisabled();
    await user.clear(within(dialog).getByLabelText("Serial number"));
    await user.type(within(dialog).getByLabelText("Serial number"), "01 AB");
    expect(create).toBeEnabled();

    await user.click(create);

    const sent = createUser.mock.calls[0][0];
    expect(sent).toMatchObject({
      Name_str: "root-user",
      AuthType_u32: 3,
      CommonName_utf: "cert-user.example.com",
    });
    expect(Array.from(sent.Serial_bin)).toEqual([1, 171]);
  });

  it("creates a user with group, expiration and security policy settings", async () => {
    enumUser.mockResolvedValue({ UserList: [alice] });
    createUser.mockResolvedValue({});
    const user = userEvent.setup();

    render(<Users hub="DEFAULT" />);
    await screen.findByText("alice");
    await user.click(screen.getByRole("button", { name: /new user/i }));

    let dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText("User name"), "managed-user");
    await user.type(within(dialog).getByLabelText("Group"), "sales");
    await user.click(within(dialog).getByRole("checkbox", { name: "Account expires" }));
    const expiration = await within(dialog).findByLabelText("Expiration date");
    fireEvent.change(expiration, { target: { value: "2027-03-04" } });

    await user.click(within(dialog).getByRole("button", { name: "Add security policy" }));
    expect(await screen.findByText("Security policy: managed-user")).toBeInTheDocument();
    await user.click(screen.getByRole("switch", { name: /apply a security policy/i }));
    await user.click(screen.getByRole("switch", { name: "Deny bridge operation" }));
    await user.click(screen.getByRole("button", { name: "Apply" }));

    dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Create" }));

    const sent = createUser.mock.calls[0][0];
    expect(sent).toMatchObject({
      Name_str: "managed-user",
      GroupName_str: "sales",
      UsePolicy_bool: true,
      "policy:Access_bool": true,
      "policy:NoBridge_bool": true,
    });
    expect(new Date(sent.ExpireTime_dt).toISOString()).toBe("2027-03-04T00:00:00.000Z");
  });

  it("edits a user and keeps the password when the field is blank", async () => {
    enumUser.mockResolvedValue({ UserList: [alice] });
    // GetUser may not echo HubName_str; the save must still target the hub.
    getUser.mockResolvedValue({ Name_str: "alice", Realname_utf: "Alice A", AuthType_u32: 1 });
    setUser.mockResolvedValue({});
    const user = userEvent.setup();

    render(<Users hub="DEFAULT" />);
    await screen.findByText("alice");
    await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
    await user.click(await screen.findByText("Edit"));

    const dialog = await screen.findByRole("dialog");
    const realname = within(dialog).getByLabelText("Real name");
    await user.clear(realname);
    await user.type(realname, "Alice B");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    expect(setUser).toHaveBeenCalledOnce();
    const sent = setUser.mock.calls[0][0];
    expect(sent.HubName_str).toBe("DEFAULT");
    expect(sent.Realname_utf).toBe("Alice B");
    // password left blank -> key omitted so the server keeps the current one
    expect(Object.prototype.hasOwnProperty.call(sent, "Auth_Password_str")).toBe(false);
  });

  it("keeps edited values open when the server rejects the save", async () => {
    enumUser.mockResolvedValue({ UserList: [alice] });
    getUser.mockResolvedValue({ Name_str: "alice", Realname_utf: "Alice A", AuthType_u32: 1 });
    setUser.mockRejectedValue(new Error("Update rejected"));
    const user = userEvent.setup();

    render(<Users hub="DEFAULT" />);
    await screen.findByText("alice");
    await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
    await user.click(await screen.findByText("Edit"));

    const dialog = await screen.findByRole("dialog");
    const realname = within(dialog).getByLabelText("Real name");
    await user.clear(realname);
    await user.type(realname, "Alice B");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    expect(await within(dialog).findByText("User operation failed")).toBeInTheDocument();
    expect(realname).toHaveValue("Alice B");
  });

  it("sends a new password when one is entered while editing", async () => {
    enumUser.mockResolvedValue({ UserList: [alice] });
    getUser.mockResolvedValue({ HubName_str: "DEFAULT", Name_str: "alice", AuthType_u32: 1 });
    setUser.mockResolvedValue({});
    const user = userEvent.setup();

    render(<Users hub="DEFAULT" />);
    await screen.findByText("alice");
    await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
    await user.click(await screen.findByText("Edit"));

    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText("New password"), "newpass");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    expect(setUser.mock.calls[0][0].Auth_Password_str).toBe("newpass");
  });

  it("edits root-certificate serial constraints", async () => {
    enumUser.mockResolvedValue({ UserList: [alice] });
    getUser.mockResolvedValue({
      HubName_str: "DEFAULT",
      Name_str: "alice",
      AuthType_u32: 3,
      CommonName_utf: "alice.example.com",
      Serial_bin: btoa(String.fromCharCode(1, 171)),
    });
    setUser.mockResolvedValue({});
    const user = userEvent.setup();

    render(<Users hub="DEFAULT" />);
    await screen.findByText("alice");
    await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
    await user.click(await screen.findByText("Edit"));

    const dialog = await screen.findByRole("dialog");
    const save = within(dialog).getByRole("button", { name: "Save" });
    expect(save).toBeDisabled();
    expect(within(dialog).getByRole("checkbox", { name: "Set common name (CN)" })).toBeChecked();
    expect(within(dialog).getByLabelText("Serial number")).toHaveValue("01 AB");

    await user.click(within(dialog).getByRole("checkbox", { name: "Set serial number" }));
    expect(save).toBeEnabled();
    await user.click(save);

    const sent = setUser.mock.calls[0][0];
    expect(sent.CommonName_utf).toBe("alice.example.com");
    expect(sent.Serial_bin).toBeInstanceOf(Uint8Array);
    expect(sent.Serial_bin.length).toBe(0);
  });

  it("shows the registered certificate for a user-certificate user", async () => {
    enumUser.mockResolvedValue({ UserList: [alice] });
    getUser.mockResolvedValue({
      HubName_str: "DEFAULT",
      Name_str: "alice",
      AuthType_u32: 2, // UserCert
      UserX_bin: SELF_SIGNED_CERT_B64, // RPC returns _bin fields as base64 strings
    });
    const user = userEvent.setup();

    render(<Users hub="DEFAULT" />);
    await screen.findByText("alice");
    await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
    await user.click(await screen.findByText("Edit"));

    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "View registered certificate" }));

    expect(await screen.findByText("Certificate: test.example.com")).toBeInTheDocument();
  });

  it("keeps the existing certificate as bytes when saving without re-upload", async () => {
    enumUser.mockResolvedValue({ UserList: [alice] });
    getUser.mockResolvedValue({
      HubName_str: "DEFAULT",
      Name_str: "alice",
      AuthType_u32: 2, // UserCert
      UserX_bin: SELF_SIGNED_CERT_B64,
    });
    setUser.mockResolvedValue({});
    const user = userEvent.setup();

    render(<Users hub="DEFAULT" />);
    await screen.findByText("alice");
    await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
    await user.click(await screen.findByText("Edit"));

    const dialog = await screen.findByRole("dialog");
    const note = within(dialog).getByLabelText("Note");
    await user.type(note, "keep cert");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    // Sent as decoded bytes, not the base64 string (which the client would
    // otherwise base64-encode a second time and corrupt).
    const sent = setUser.mock.calls[0][0];
    expect(sent.UserX_bin).toBeInstanceOf(Uint8Array);
    expect(sent.UserX_bin.length).toBe(SELF_SIGNED_CERT_DER().length);
  });

  it("rejects an invalid upload and saves only the DER certificate from a PEM file", async () => {
    enumUser.mockResolvedValue({ UserList: [alice] });
    getUser.mockResolvedValue({
      HubName_str: "DEFAULT",
      Name_str: "alice",
      AuthType_u32: 2, // UserCert, none registered yet
      UserX_bin: new Uint8Array(),
    });
    setUser.mockResolvedValue({});
    const user = userEvent.setup();

    render(<Users hub="DEFAULT" />);
    await screen.findByText("alice");
    await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
    await user.click(await screen.findByText("Edit"));

    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).queryByRole("button", { name: "View registered certificate" }),
    ).not.toBeInTheDocument();

    const fileInput = dialog.querySelector('input[type="file"]') as HTMLInputElement;
    await user.upload(fileInput, new File(["Not a certificate"], "invalid.pem"));
    expect(
      await within(dialog).findByText("The file is not a valid certificate (PEM or DER)."),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Save" })).toBeDisabled();
    expect(setUser).not.toHaveBeenCalled();
    await user.upload(fileInput, markedPemFile());

    // parse succeeded: the view button appears once bytes are staged
    expect(
      await within(dialog).findByRole("button", { name: "View registered certificate" }),
    ).toBeInTheDocument();

    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    const sent = setUser.mock.calls[0][0];
    expect(sent.UserX_bin).toBeInstanceOf(Uint8Array);
    expect(sent.UserX_bin).toEqual(SELF_SIGNED_CERT_DER());
  });

  it.each(["Create", "Save"])(
    "blocks %s during replacement and rejects trailing DER data",
    async (action) => {
      enumUser.mockResolvedValue({ UserList: [alice] });
      getUser.mockResolvedValue(alice);
      const rpc = action === "Create" ? createUser : setUser;
      rpc.mockResolvedValue({});
      const user = userEvent.setup();
      render(<Users hub="DEFAULT" />);
      await screen.findByText("alice");
      if (action === "Create") {
        await user.click(screen.getByRole("button", { name: "New user" }));
        await user.type(screen.getByLabelText("User name"), "bob");
      } else {
        await user.click(screen.getByRole("button", { name: /kebab toggle/i }));
        await user.click(await screen.findByText("Edit"));
      }
      await user.selectOptions(await screen.findByLabelText("Authentication method"), "2");
      const submit = screen.getByRole("button", { name: action });
      const input = screen
        .getByRole("dialog")
        .querySelector('input[type="file"]') as HTMLInputElement;
      await user.upload(input, markedPemFile());
      await waitFor(() => expect(submit).toBeEnabled());

      const read = FileReader.prototype.readAsArrayBuffer;
      let finish!: () => void;
      const spy = vi
        .spyOn(FileReader.prototype, "readAsArrayBuffer")
        .mockImplementationOnce(function (this: FileReader, blob) {
          finish = () => read.call(this, blob);
        });
      try {
        await user.upload(
          input,
          new File([SELF_SIGNED_CERT_DER(), "trailing marker"], "replacement.cer"),
        );
        expect(submit).toBeDisabled();
        await user.click(submit);
        expect(rpc).not.toHaveBeenCalled();
        finish();
        expect(await screen.findByText(/not a valid certificate/)).toBeVisible();
        expect(submit).toBeDisabled();
        expect(rpc).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
      await user.upload(input, markedPemFile());
      await waitFor(() => expect(submit).toBeEnabled());
      await user.click(submit);
      expectOnlyPublicCertificate(rpc.mock.calls[0][0]);
    },
  );

  it.each(["Create", "Save", "Cancel"])(
    "aborts a pending certificate read on %s and ignores late events in the next editor",
    async (action) => {
      const bob = { ...alice, Name_str: "bob" };
      enumUser.mockResolvedValue({ UserList: [alice, bob] });
      getUser.mockImplementation(({ Name_str }) =>
        Promise.resolve(Name_str === "alice" ? alice : bob),
      );
      createUser.mockResolvedValue({});
      setUser.mockResolvedValue({});
      const user = userEvent.setup();
      render(<Users hub="DEFAULT" />);
      const open = async (name: string) => {
        if (action === "Save") {
          const row = (await screen.findByText(name)).closest("tr")!;
          await user.click(within(row).getByRole("button", { name: /kebab toggle/i }));
          await user.click(await screen.findByText("Edit"));
        } else {
          await user.click(await screen.findByRole("button", { name: "New user" }));
          await user.type(screen.getByLabelText("User name"), name);
        }
        await user.selectOptions(await screen.findByLabelText("Authentication method"), "2");
      };
      await open("alice");
      const read = vi.spyOn(FileReader.prototype, "readAsArrayBuffer").mockImplementation(() => {});
      try {
        await user.upload(
          screen.getByRole("dialog").querySelector("input[type=file]")!,
          markedPemFile(),
        );
        const reader = read.mock.contexts[read.mock.contexts.length - 1] as FileReader;
        const abort = vi.spyOn(reader, "abort");
        if (action !== "Cancel") {
          await user.selectOptions(screen.getByLabelText("Authentication method"), "0");
        }
        await user.click(screen.getByRole("button", { name: action }));
        await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
        expect(abort).toHaveBeenCalledOnce();
        await open("bob");
        Object.defineProperty(reader, "result", { value: SELF_SIGNED_CERT_DER().buffer });
        act(() => {
          reader.dispatchEvent(new ProgressEvent("load"));
          reader.dispatchEvent(new ProgressEvent("error"));
        });
        expect(
          screen.queryByRole("button", { name: "View registered certificate" }),
        ).not.toBeInTheDocument();
        expect(
          screen.queryByText("The certificate file could not be read."),
        ).not.toBeInTheDocument();
        expect(
          screen.getByRole("button", { name: action === "Save" ? "Save" : "Create" }),
        ).toBeDisabled();
      } finally {
        read.mockRestore();
      }
    },
  );

  it("restores generator focus once, not when returning from a later policy edit", async () => {
    secureBrowser();
    enumUser.mockResolvedValue({ UserList: [] });
    const user = userEvent.setup();
    render(<Users hub="DEFAULT" />);
    await user.click(await screen.findByRole("button", { name: "New user" }));
    await user.selectOptions(screen.getByLabelText("Authentication method"), "2");
    await user.click(screen.getByRole("button", { name: "Generate certificate" }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Generate certificate" })).toHaveFocus(),
    );
    await user.selectOptions(screen.getByLabelText("Authentication method"), "1");
    await user.click(screen.getByRole("button", { name: "Add security policy" }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    const editor = await screen.findByLabelText("Authentication method");
    await waitFor(() =>
      expect(editor.closest('[role="dialog"]')?.contains(document.activeElement)).toBe(true),
    );
  });

  it("extracts a user certificate from a password-protected PKCS #12 archive", async () => {
    enumUser.mockResolvedValue({ UserList: [alice] });
    getUser.mockResolvedValue({
      HubName_str: "DEFAULT",
      Name_str: "alice",
      AuthType_u32: 2,
      UserX_bin: new Uint8Array(),
    });
    setUser.mockResolvedValue({});
    extractPkcs12.mockResolvedValue(SELF_SIGNED_CERT_DER());
    const user = userEvent.setup();

    render(<Users hub="DEFAULT" />);
    await screen.findByText("alice");
    await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
    await user.click(await screen.findByText("Edit"));

    let dialog = await screen.findByRole("dialog");
    const fileInput = dialog.querySelector('input[type="file"]') as HTMLInputElement;
    await user.upload(
      fileInput,
      new File([new Uint8Array([5, 6, 7, 8])], "user.p12", { type: "application/x-pkcs12" }),
    );
    await user.click(within(dialog).getByLabelText("PKCS #12 archive password"));
    await user.paste("archive-password");
    await user.click(within(dialog).getByRole("button", { name: "Add security policy" }));
    const policyHeading = await screen.findByText("Security policy: alice");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(policyHeading).not.toBeInTheDocument());
    dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByLabelText("User certificate or PKCS #12 file name")).toHaveValue(
      "user.p12",
    );
    expect(within(dialog).getByLabelText("PKCS #12 archive password")).toHaveValue(
      "archive-password",
    );
    const openArchiveBtn = within(dialog).getByRole("button", { name: "Open archive" });
    await waitFor(() => expect(openArchiveBtn).toBeEnabled());
    await user.click(openArchiveBtn);
    await within(dialog).findByText("User certificate is ready.");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    expect(extractPkcs12).toHaveBeenCalledWith(
      expect.any(Uint8Array),
      "archive-password",
      expect.any(AbortSignal),
    );
    expectOnlyPublicCertificate(setUser.mock.calls[0][0]);
  });

  it.each(["replacement", "close"])(
    "aborts the archive worker on %s and ignores its late reply",
    async (action) => {
      enumUser.mockResolvedValue({ UserList: [alice] });
      let finish!: (bytes: Uint8Array) => void;
      extractPkcs12.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      const user = userEvent.setup();
      render(<Users hub="DEFAULT" />);
      await user.click(await screen.findByRole("button", { name: "New user" }));
      await user.type(screen.getByLabelText("User name"), "bob");
      await user.selectOptions(screen.getByLabelText("Authentication method"), "2");
      const input = screen
        .getByRole("dialog")
        .querySelector('input[type="file"]') as HTMLInputElement;
      await user.upload(input, new File(["first"], "first.p12"));
      const open = screen.getByRole("button", { name: "Open archive" });
      await waitFor(() => expect(open).toBeEnabled());
      await user.click(open);
      const signal = extractPkcs12.mock.calls[0][2];
      expect(signal.aborted).toBe(false);
      if (action === "close") {
        await user.click(screen.getByRole("button", { name: "Cancel" }));
        await user.click(await screen.findByRole("button", { name: "New user" }));
        await user.type(screen.getByLabelText("User name"), "carol");
        await user.selectOptions(screen.getByLabelText("Authentication method"), "2");
      } else {
        await user.upload(input, new File(["second"], "second.p12"));
      }
      expect(signal.aborted).toBe(true);
      await act(async () => finish(SELF_SIGNED_CERT_DER()));
      expect(screen.getByLabelText("User certificate or PKCS #12 file name")).toHaveValue(
        action === "close" ? "" : "second.p12",
      );
      expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();
      expect(createUser).not.toHaveBeenCalled();
    },
  );

  it("downloads an unchanged password-protected PKCS #12 with safe AUX filenames and sends only the certificate on Create", async () => {
    secureBrowser();
    const identity = testIdentity();
    const archive = CASCADE_PKCS12_ARCHIVE();
    identity.exportPkcs12.mockResolvedValue(archive);
    generate.mockResolvedValue(identity);
    enumUser.mockResolvedValue({ UserList: [alice] });
    createUser.mockResolvedValue({});
    const user = userEvent.setup();
    render(<Users hub="DEFAULT" />);
    await user.click(await screen.findByRole("button", { name: /new user/i }));
    await user.type(screen.getByLabelText("User name"), "AUX");
    await user.selectOptions(screen.getByLabelText("Authentication method"), "2");
    await user.click(screen.getByRole("button", { name: "Generate certificate" }));
    expect(screen.getByLabelText(/^Common name/)).toHaveValue("AUX");
    await user.click(screen.getByRole("button", { name: "Generate" }));
    expect(await screen.findByText("AB:CD:EF")).toBeVisible();
    expect(screen.getByRole("button", { name: "Use certificate" })).toBeDisabled();
    await user.type(screen.getByLabelText(/^New archive password/), PKCS12_PASSWORD);
    await user.click(screen.getByRole("button", { name: "Prepare PKCS #12" }));
    const downloadArchive = await screen.findByRole("button", { name: "Download ZIP" });
    expect(identity.exportPkcs12).toHaveBeenCalledWith(PKCS12_PASSWORD, expect.any(AbortSignal));
    expect(download).not.toHaveBeenCalled();
    expect(screen.queryByLabelText(/^New archive password/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Use certificate" })).toBeDisabled();
    await user.click(downloadArchive);
    expect(download).toHaveBeenCalledOnce();
    const [blob, name] = download.mock.calls[0];
    expect(blob.type).toBe("application/zip");
    expect(name).toBe("aux-identity.zip");
    const entries = await unzipBlob(blob);
    expect(Object.keys(entries)).toEqual(["aux-identity.p12"]);
    const p12 = entries["aux-identity.p12"];
    expect(p12).toEqual(archive);
    await expect(extractPkcs12KeyPair(p12, "wrong-password")).rejects.toThrow(/password/i);
    await expect(extractPkcs12KeyPair(p12, PKCS12_PASSWORD)).resolves.toHaveProperty("privateKey");
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Use certificate" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Use certificate" }));
    expect(await screen.findByLabelText("User certificate or PKCS #12 file name")).toHaveValue(
      "aux-certificate.pem",
    );
    expect(createUser).not.toHaveBeenCalled();
    expect(setUser).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Create" }));
    expect(createUser).toHaveBeenCalledOnce();
    expectOnlyPublicCertificate(createUser.mock.calls[0][0]);
  });

  it("stages the cascade identity after downloading only the ZIP", async () => {
    const privateDer = new Uint8Array([1, 2, 3]);
    const identity = {
      ...testIdentity(),
      exportPrivateKeyDer: vi.fn().mockResolvedValue(privateDer),
    };
    generate.mockResolvedValueOnce(identity);
    const onUse = vi.fn();
    const user = userEvent.setup();
    render(
      <ClientCertificateGenerator
        cascade
        userName="branch"
        hostingServer="vpn.example.com"
        saveAction="Create"
        onClose={vi.fn()}
        onUse={onUse}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Generate" }));
    await user.click(await screen.findByRole("button", { name: "PKCS #12" }));
    expect(screen.queryByRole("button", { name: "Download certificate" })).not.toBeInTheDocument();
    const useCertificate = screen.getByRole("button", { name: "Use certificate" });
    expect(useCertificate).toBeDisabled();
    await user.type(screen.getByLabelText(/^New archive password/), testPassword);
    await user.click(screen.getByRole("button", { name: "Prepare PKCS #12" }));
    const zip = await screen.findByRole("button", { name: "Download ZIP" });
    expect(useCertificate).toBeDisabled();
    await user.click(zip);

    expect(download).toHaveBeenCalledOnce();
    const [blob, name] = download.mock.calls[0];
    expect(name).toBe("branch-identity.zip");
    const entries = await unzipBlob(blob);
    expect(Object.keys(entries).sort()).toEqual(["branch-certificate.pem", "branch-identity.p12"]);
    expect(entries["branch-identity.p12"]).toEqual(new Uint8Array([9, 8, 7, 6]));
    expect(new TextDecoder().decode(entries["branch-certificate.pem"])).toBe(
      identity.certificatePem,
    );
    expect(identity.exportPrivateKeyDer).not.toHaveBeenCalled();
    expect(onUse).not.toHaveBeenCalled();
    expect(useCertificate).toBeEnabled();
    await user.click(useCertificate);
    await waitFor(() =>
      expect(onUse).toHaveBeenCalledExactlyOnceWith(
        identity.certificateDer,
        "branch-certificate.pem",
        privateDer,
      ),
    );
  });

  it("downloads separate PEM files and sends only the certificate on Save", async () => {
    secureBrowser();
    const identity = testIdentity();
    generate.mockResolvedValue(identity);
    enumUser.mockResolvedValue({ UserList: [alice] });
    getUser.mockResolvedValue({ HubName_str: "DEFAULT", Name_str: "alice", AuthType_u32: 2 });
    setUser.mockResolvedValue({});
    const user = userEvent.setup();
    render(<Users hub="DEFAULT" />);
    await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
    await user.click(await screen.findByText("Edit"));
    await user.click(await screen.findByRole("button", { name: "Generate certificate" }));
    await user.click(screen.getByRole("button", { name: "Generate" }));
    await user.click(await screen.findByRole("button", { name: "PEM" }));
    expect(screen.getByText(/not encrypted/)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Download certificate" }));
    expect(screen.getByRole("button", { name: "Use certificate" })).toBeDisabled();
    expect(identity.exportUnencryptedPrivateKeyPem).not.toHaveBeenCalled();
    const downloadKey = screen.getByRole("button", { name: "Download private key" });
    expect(downloadKey).toHaveAccessibleDescription("The PEM private key is not encrypted.");
    expect(screen.getByRole("button", { name: "Use certificate" })).toBeDisabled();
    await user.click(downloadKey);
    expect(identity.exportUnencryptedPrivateKeyPem).toHaveBeenCalledOnce();
    expect(download.mock.calls.map((call) => call[1])).toEqual([
      "alice-certificate.pem",
      "alice-private-key.pem",
    ]);
    expect(screen.getByRole("button", { name: "Use certificate" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Use certificate" }));
    expect(setUser).not.toHaveBeenCalled();
    await user.click(await screen.findByRole("button", { name: "Save" }));
    expect(setUser).toHaveBeenCalledOnce();
    expectOnlyPublicCertificate(setUser.mock.calls[0][0]);
  });

  it("keeps focus for an Enter retry after PEM export fails and still requires both downloads", async () => {
    secureBrowser();
    const identity = testIdentity();
    let fail!: (reason: Error) => void;
    identity.exportUnencryptedPrivateKeyPem.mockReturnValueOnce(
      new Promise<string>((_resolve, reject) => {
        fail = reject;
      }),
    );
    generate.mockResolvedValueOnce(identity);
    enumUser.mockResolvedValue({ UserList: [alice] });
    const user = userEvent.setup();
    render(<Users hub="DEFAULT" />);
    await user.click(await screen.findByRole("button", { name: "New user" }));
    await user.type(screen.getByLabelText("User name"), "bob");
    await user.selectOptions(screen.getByLabelText("Authentication method"), "2");
    await user.click(screen.getByRole("button", { name: "Generate certificate" }));
    await user.click(screen.getByRole("button", { name: "Generate" }));
    await user.click(await screen.findByRole("button", { name: "PEM" }));
    const use = screen.getByRole("button", { name: "Use certificate" });
    const key = screen.getByRole("button", { name: "Download private key" });
    key.focus();
    await user.keyboard("{Enter}");
    expect(key).not.toBeDisabled();
    expect(key).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(identity.exportUnencryptedPrivateKeyPem).toHaveBeenCalledOnce();
    await act(async () => fail(new Error("Key export failed")));
    expect(await screen.findByText("Key export failed")).toBeVisible();
    expect(download).not.toHaveBeenCalled();
    expect(use).toBeDisabled();
    expect(key).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(identity.exportUnencryptedPrivateKeyPem).toHaveBeenCalledTimes(2);
    expect(download).toHaveBeenCalledOnce();
    expect(download).toHaveBeenCalledWith(expect.any(Blob), "bob-private-key.pem");
    expect(use).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Download certificate" }));
    expect(use).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "PKCS #12" }));
    expect(use).toBeDisabled();
    expect(createUser).not.toHaveBeenCalled();
    expect(setUser).not.toHaveBeenCalled();
  });

  it.each(["dismissed", "activation expired"])(
    "handles a pending PEM export: %s",
    async (outcome) => {
      const identity = testIdentity();
      let finish!: (pem: string) => void;
      identity.exportUnencryptedPrivateKeyPem.mockReturnValueOnce(
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
      );
      generate.mockResolvedValueOnce(identity);
      const user = userEvent.setup();
      const { unmount } = render(
        <ClientCertificateGenerator userName="bob" onClose={vi.fn()} onUse={vi.fn()} />,
      );
      await user.click(screen.getByRole("button", { name: "Generate" }));
      await user.click(await screen.findByRole("button", { name: "PEM" }));
      await user.click(screen.getByRole("button", { name: "Download certificate" }));
      const key = screen.getByRole("button", { name: "Download private key" });
      const use = screen.getByRole("button", { name: "Use certificate" });
      await user.click(key);
      expect(key).toHaveAttribute("aria-disabled", "true");
      expect(use).toBeDisabled();
      if (outcome === "dismissed") unmount();
      else
        vi.stubGlobal(
          "navigator",
          Object.create(navigator, { userActivation: { value: { isActive: false } } }),
        );
      await act(async () => finish(testPrivateKey));
      expect(download).toHaveBeenCalledTimes(1); // Only the public certificate.
      if (outcome === "activation expired") {
        expect(screen.getByText(/key file ready/i)).toBeVisible();
        expect(use).toBeDisabled();
        await user.click(key);
        expect(download).toHaveBeenLastCalledWith(expect.any(Blob), "bob-private-key.pem");
        expect(identity.exportUnencryptedPrivateKeyPem).toHaveBeenCalledOnce();
        expect(use).toBeEnabled();
      }
    },
  );

  it.each(["succeeds", "fails"])(
    "saves Bob's generated certificate only to Bob after Alice's superseded GetUser %s",
    async (outcome) => {
      secureBrowser();
      const aliceRecord = { ...alice, AuthType_u32: 2 };
      const bob = { ...aliceRecord, Name_str: "bob", Realname_utf: "Bob B" };
      enumUser.mockResolvedValue({ UserList: [aliceRecord, bob] });
      let settleAlice!: () => void;
      const pendingAlice = new Promise<typeof aliceRecord>((resolve, reject) => {
        settleAlice = () => {
          if (outcome === "succeeds") resolve(aliceRecord);
          else reject(new Error("stale Alice lookup"));
        };
      });
      getUser.mockReturnValueOnce(pendingAlice).mockResolvedValueOnce(bob);
      generate.mockResolvedValueOnce(testIdentity());
      setUser.mockResolvedValue({});
      const user = userEvent.setup();
      render(<Users hub="DEFAULT" />);
      for (const name of ["alice", "bob"]) {
        const row = (await screen.findByText(name)).closest("tr")!;
        await user.click(within(row).getByRole("button", { name: /kebab toggle/i }));
        await user.click(await screen.findByText("Edit"));
      }
      expect(getUser.mock.calls.map(([request]) => request.Name_str)).toEqual(["alice", "bob"]);
      await user.click(await screen.findByRole("button", { name: "Generate certificate" }));
      await user.click(screen.getByRole("button", { name: "Generate" }));
      expect(generate).toHaveBeenCalledWith("bob");
      await user.type(await screen.findByLabelText(/^New archive password/), testPassword);
      await user.click(screen.getByRole("button", { name: "Prepare PKCS #12" }));
      await user.click(await screen.findByRole("button", { name: "Download ZIP" }));
      await act(async () => settleAlice());
      await user.click(screen.getByRole("button", { name: "Use certificate" }));
      expect(screen.queryByText(/stale Alice lookup/)).not.toBeInTheDocument();
      expect(setUser).not.toHaveBeenCalled();
      await user.click(await screen.findByRole("button", { name: "Save" }));
      expect(setUser).toHaveBeenCalledOnce();
      const sent = setUser.mock.calls[0][0];
      expect(sent).toMatchObject({ HubName_str: "DEFAULT", Name_str: "bob", AuthType_u32: 2 });
      expectOnlyPublicCertificate(sent);
      expect(createUser).not.toHaveBeenCalled();
    },
  );

  it.each(["New user", "Delete"])("does not open a late edit over %s", async (action) => {
    enumUser.mockResolvedValue({ UserList: [alice] });
    let finish!: (record: typeof alice) => void;
    getUser.mockReturnValueOnce(
      new Promise<typeof alice>((resolve) => {
        finish = resolve;
      }),
    );
    const user = userEvent.setup();
    render(<Users hub="DEFAULT" />);
    await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
    await user.click(await screen.findByText("Edit"));
    if (action === "Delete") {
      await user.click(screen.getByRole("button", { name: /kebab toggle/i }));
      await user.click(await screen.findByText("Delete"));
    } else {
      await user.click(screen.getByRole("button", { name: "New user" }));
    }
    const dialog = screen.getByRole("dialog");
    await act(async () => finish(alice));
    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(screen.queryByRole("heading", { name: "Edit alice" })).not.toBeInTheDocument();
  });

  it("aborts export on confirmed dismissal and ignores a late result", async () => {
    secureBrowser();
    const identity = testIdentity();
    let finish!: (bytes: Uint8Array) => void;
    identity.exportPkcs12.mockReturnValue(
      new Promise<Uint8Array>((resolve) => {
        finish = resolve;
      }),
    );
    generate.mockResolvedValue(identity);
    enumUser.mockResolvedValue({ UserList: [alice] });
    const confirm = vi
      .spyOn(window, "confirm")
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    try {
      const user = userEvent.setup();
      render(
        <PendingDraftsProvider>
          <Users hub="DEFAULT" />
        </PendingDraftsProvider>,
      );
      await user.click(await screen.findByRole("button", { name: /new user/i }));
      await user.type(screen.getByLabelText("User name"), "example");
      await user.selectOptions(screen.getByLabelText("Authentication method"), "2");
      await user.click(screen.getByRole("button", { name: "Generate certificate" }));
      await user.click(screen.getByRole("button", { name: "Generate" }));
      await user.type(await screen.findByLabelText(/^New archive password/), testPassword);
      await user.click(screen.getByRole("button", { name: "Prepare PKCS #12" }));
      const signal = identity.exportPkcs12.mock.calls[0][1] as AbortSignal;
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(signal.aborted).toBe(false);
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      expect(signal.aborted).toBe(true);
      await act(async () => finish(new Uint8Array([9])));
      expect(download).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();
      expect(createUser).not.toHaveBeenCalled();
      expect(setUser).not.toHaveBeenCalled();
    } finally {
      confirm.mockRestore();
    }
  });

  it("edits the security policy and sends it with the user on save", async () => {
    enumUser.mockResolvedValue({ UserList: [alice] });
    getUser.mockResolvedValue({
      Name_str: "alice",
      AuthType_u32: 1,
      UsePolicy_bool: false,
      "policy:Access_bool": true,
      "policy:NoBridge_bool": false,
    });
    setUser.mockResolvedValue({});
    const user = userEvent.setup();

    render(<Users hub="DEFAULT" />);
    await screen.findByText("alice");
    await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
    await user.click(await screen.findByText("Edit"));

    await user.click(await screen.findByRole("button", { name: "Add security policy" }));
    expect(await screen.findByText("Security policy: alice")).toBeInTheDocument();
    await user.click(await screen.findByRole("switch", { name: /apply a security policy/i }));
    await user.click(screen.getByRole("switch", { name: "Deny bridge operation" }));
    await user.click(screen.getByRole("button", { name: "Apply" }));

    await user.click(screen.getByRole("button", { name: "Save" }));

    const sent = setUser.mock.calls[0][0];
    expect(sent.UsePolicy_bool).toBe(true);
    expect(sent["policy:NoBridge_bool"]).toBe(true);
    expect(sent["policy:Access_bool"]).toBe(true);
  });

  it("deletes a user after confirmation", async () => {
    enumUser.mockResolvedValue({ UserList: [alice] });
    deleteUser.mockResolvedValue({});
    const user = userEvent.setup();

    render(<Users hub="DEFAULT" />);
    await screen.findByText("alice");
    await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
    await user.click(await screen.findByText("Delete"));

    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));

    expect(deleteUser).toHaveBeenCalledOnce();
    expect(deleteUser.mock.calls[0][0]).toMatchObject({
      HubName_str: "DEFAULT",
      Name_str: "alice",
    });
    expect(enumUser).toHaveBeenCalledTimes(2);
  });
});
