import * as React from "react";
import { AnimationsProvider } from "@patternfly/react-core";
import { createPrivateKey, webcrypto, X509Certificate } from "node:crypto";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type Mock, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { downloadBlob } from "@app/utils/blob_utils";
import { Cascade } from "./Cascade";
import * as clientCertificate from "@app/utils/clientCertificate";
import * as pkcs12 from "@app/utils/pkcs12";
import { CASCADE_PKCS12_ARCHIVE, PKCS12_ARCHIVE, PKCS12_PASSWORD } from "@app/utils/pkcs12.fixture";
import { api } from "@app/utils/vpnrpc_settings";
import { hashSoftEtherPassword } from "@app/utils/sha0";
import { useTransitionRefresh } from "@app/utils/useTransitionRefresh";
import {
  SELF_SIGNED_CERT_B64,
  SELF_SIGNED_CERT_DER,
  SELF_SIGNED_CERT_PEM,
} from "@app/utils/x509.fixture";

// Fill the four always-required fields of the create form.
function fillCommonFields(dialog: HTMLElement) {
  fireEvent.change(within(dialog).getByLabelText("Setting name"), {
    target: { value: "to-hq" },
  });
  fireEvent.change(within(dialog).getByLabelText("Destination server host"), {
    target: { value: "hq.example.com" },
  });
  fireEvent.change(within(dialog).getByLabelText("Destination virtual hub"), {
    target: { value: "HQ" },
  });
}

vi.mock("@app/utils/vpnrpc_settings", () => ({
  api: {
    EnumLink: vi.fn(),
    CreateLink: vi.fn(),
    GetLink: vi.fn(),
    SetLink: vi.fn(),
    SetLinkOnline: vi.fn(),
    SetLinkOffline: vi.fn(),
    DeleteLink: vi.fn(),
    GetLinkStatus: vi.fn(),
  },
}));

vi.mock("@app/utils/useTransitionRefresh", () => ({
  useTransitionRefresh: vi.fn(),
}));
vi.mock("@app/utils/blob_utils", async (original) => ({
  ...(await original<typeof import("@app/utils/blob_utils")>()),
  downloadBlob: vi.fn(),
}));

const enumLink = api.EnumLink as unknown as Mock;
const createLink = api.CreateLink as unknown as Mock;
const getLink = api.GetLink as unknown as Mock;
const setLink = api.SetLink as unknown as Mock;
const setLinkOnline = api.SetLinkOnline as unknown as Mock;
const setLinkOffline = api.SetLinkOffline as unknown as Mock;
const deleteLink = api.DeleteLink as unknown as Mock;
const getLinkStatus = api.GetLinkStatus as unknown as Mock;
const transitionRefresh = useTransitionRefresh as unknown as Mock;

const runTransitionRefresh = async (key: string): Promise<boolean> => {
  const call = [...transitionRefresh.mock.calls]
    .reverse()
    .find(([transitionKey]) => transitionKey === key);
  expect(call).toBeDefined();

  let result = false;
  let error: unknown;
  await act(async () => {
    try {
      result = await call![1]();
    } catch (caught) {
      error = caught;
    }
  });
  if (error !== undefined) {
    throw error;
  }
  return result;
};

const connectedLink = {
  AccountName_utf: "to-branch",
  Online_bool: true,
  Connected_bool: true,
  LastError_u32: 0,
  ConnectedTime_dt: "2026-07-04T09:00:00.000Z",
  Hostname_str: "branch.example.com",
  TargetHubName_str: "BRANCH",
};

describe("Cascade", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("lists cascades with a connected status and destination", async () => {
    enumLink.mockResolvedValue({ LinkList: [connectedLink] });

    render(<Cascade hub="DEFAULT" />);

    expect(await screen.findByText("to-branch")).toBeInTheDocument();
    expect(screen.getByText("Connected")).toBeInTheDocument();
    expect(screen.getByText("branch.example.com")).toBeInTheDocument();
    expect(screen.getByText("BRANCH")).toBeInTheDocument();
    expect(enumLink.mock.calls[0][0]).toMatchObject({ HubName_str: "DEFAULT" });
  });

  it("shows an offline status label", async () => {
    enumLink.mockResolvedValue({
      LinkList: [{ ...connectedLink, Online_bool: false, Connected_bool: false }],
    });

    render(<Cascade hub="DEFAULT" />);

    expect(await screen.findByText("Offline")).toBeInTheDocument();
  });

  it("refreshes a cascade while it is retrying after an error", async () => {
    enumLink
      .mockResolvedValueOnce({
        LinkList: [
          {
            ...connectedLink,
            Connected_bool: false,
            LastError_u32: 42,
          },
        ],
      })
      .mockResolvedValue({ LinkList: [connectedLink] });

    render(<Cascade hub="DEFAULT" />);

    expect(await screen.findByText("Error (code 42)")).toBeInTheDocument();
    expect(await runTransitionRefresh("DEFAULT:to-branch")).toBe(true);
    expect(screen.getByText("Connected")).toBeInTheDocument();
    expect(enumLink).toHaveBeenCalledTimes(2);
  });

  it("creates an anonymous cascade with the local and destination hub set correctly", async () => {
    enumLink.mockResolvedValue({ LinkList: [] });
    createLink.mockResolvedValue({});
    const user = userEvent.setup();

    render(<Cascade hub="DEFAULT" />);
    await screen.findByText("No cascade connections");
    await user.click(screen.getAllByRole("button", { name: /new cascade/i })[0]);

    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText("Setting name"), "to-hq");
    await user.type(within(dialog).getByLabelText("Destination server host"), "hq.example.com");
    await user.clear(within(dialog).getByLabelText("Port"));
    await user.type(within(dialog).getByLabelText("Port"), "992");
    await user.type(within(dialog).getByLabelText("Destination virtual hub"), "HQ");
    await user.click(within(dialog).getByRole("button", { name: "Create" }));

    expect(createLink).toHaveBeenCalledOnce();
    expect(createLink.mock.calls[0][0]).toMatchObject({
      HubName_Ex_str: "DEFAULT", // local hub
      HubName_str: "HQ", // destination hub
      AccountName_utf: "to-hq",
      Hostname_str: "hq.example.com",
      Port_u32: 992,
      Online_bool: true,
    });
  });

  it("offers all four client-auth methods including RADIUS/NT and certificate", async () => {
    enumLink.mockResolvedValue({ LinkList: [] });
    const user = userEvent.setup();

    render(<Cascade hub="DEFAULT" />);
    await screen.findByText("No cascade connections");
    await user.click(screen.getAllByRole("button", { name: /new cascade/i })[0]);

    const dialog = await screen.findByRole("dialog");
    const authSelect = within(dialog).getByLabelText("Authentication method");
    expect(within(authSelect).getByRole("option", { name: "Anonymous" })).toBeInTheDocument();
    expect(
      within(authSelect).getByRole("option", { name: "Standard password" }),
    ).toBeInTheDocument();
    expect(
      within(authSelect).getByRole("option", { name: /RADIUS \/ NT domain/ }),
    ).toBeInTheDocument();
    expect(
      within(authSelect).getByRole("option", { name: "Client certificate" }),
    ).toBeInTheDocument();
  });

  it("requires a password for password-based auth", async () => {
    enumLink.mockResolvedValue({ LinkList: [] });
    const user = userEvent.setup();

    render(<Cascade hub="DEFAULT" />);
    await screen.findByText("No cascade connections");
    await user.click(screen.getAllByRole("button", { name: /new cascade/i })[0]);

    const dialog = await screen.findByRole("dialog");
    fillCommonFields(dialog);
    await user.selectOptions(
      within(dialog).getByLabelText("Authentication method"),
      "Standard password",
    );
    await user.type(within(dialog).getByLabelText("Username"), "alice");

    // Username present but no password yet: Create stays disabled.
    const createBtn = within(dialog).getByRole("button", { name: "Create" });
    expect(createBtn).toBeDisabled();

    await user.type(within(dialog).getByLabelText("Password"), "secret");
    expect(createBtn).toBeEnabled();
  });

  it("hashes the password for standard (SHA-0) auth", async () => {
    enumLink.mockResolvedValue({ LinkList: [] });
    createLink.mockResolvedValue({});
    const user = userEvent.setup();

    render(<Cascade hub="DEFAULT" />);
    await screen.findByText("No cascade connections");
    await user.click(screen.getAllByRole("button", { name: /new cascade/i })[0]);

    const dialog = await screen.findByRole("dialog");
    fillCommonFields(dialog);
    await user.selectOptions(
      within(dialog).getByLabelText("Authentication method"),
      "Standard password",
    );
    await user.type(within(dialog).getByLabelText("Username"), "alice");
    await user.type(within(dialog).getByLabelText("Password"), "secret");
    await user.click(within(dialog).getByRole("button", { name: "Create" }));

    const sent = createLink.mock.calls[0][0];
    expect(sent.AuthType_u32).toBe(1); // SHA0_Hashed_Password
    expect(sent.Username_str).toBe("alice");
    expect(Array.from(sent.HashedPassword_bin)).toEqual(
      Array.from(hashSoftEtherPassword("alice", "secret")),
    );
  });

  it("sends a plain password for RADIUS/NT domain auth", async () => {
    enumLink.mockResolvedValue({ LinkList: [] });
    createLink.mockResolvedValue({});
    const user = userEvent.setup();

    render(<Cascade hub="DEFAULT" />);
    await screen.findByText("No cascade connections");
    await user.click(screen.getAllByRole("button", { name: /new cascade/i })[0]);

    const dialog = await screen.findByRole("dialog");
    fillCommonFields(dialog);
    await user.selectOptions(
      within(dialog).getByLabelText("Authentication method"),
      "RADIUS / NT domain (plain password)",
    );
    await user.type(within(dialog).getByLabelText("Username"), "bob");
    await user.type(within(dialog).getByLabelText("Password"), "plain-pass");
    await user.click(within(dialog).getByRole("button", { name: "Create" }));

    const sent = createLink.mock.calls[0][0];
    expect(sent.AuthType_u32).toBe(2); // PlainPassword
    expect(sent.Username_str).toBe("bob");
    expect(sent.PlainPassword_str).toBe("plain-pass");
    expect(sent.HashedPassword_bin.length).toBe(0);
  });

  it.each(["Create", "Save"])(
    "allows %s only with a matching RSA private key of a supported size",
    async (action) => {
      const pair = await pkcs12.extractPkcs12KeyPair(CASCADE_PKCS12_ARCHIVE(), PKCS12_PASSWORD);
      const cert = new X509Certificate(Buffer.from(pair.certificate));
      enumLink.mockResolvedValue({ LinkList: [connectedLink] });
      getLink.mockResolvedValue({
        ...connectedLink,
        HubName_str: "BRANCH",
        Port_u32: 443,
        AuthType_u32: 3,
        Username_str: "alice",
        ClientX_bin: cert.raw.toString("base64"),
        ClientK_bin: Buffer.from(pair.privateKey).toString("base64"),
      });
      createLink.mockResolvedValue({});
      setLink.mockResolvedValue({});
      const user = userEvent.setup();

      render(<Cascade hub="DEFAULT" />);
      await screen.findByText("to-branch");
      if (action === "Save") {
        await user.click(screen.getByRole("button", { name: /kebab toggle/i }));
        await user.click(await screen.findByRole("menuitem", { name: "Edit settings" }));
        fireEvent.change(await screen.findByLabelText("Port"), { target: { value: "444" } });
      } else {
        await user.click(screen.getByRole("button", { name: "New cascade" }));
        fillCommonFields(screen.getByRole("dialog"));
        await user.selectOptions(
          screen.getByLabelText("Authentication method"),
          "Client certificate",
        );
        await user.type(screen.getByLabelText("Username"), "alice");
      }
      const dialog = screen.getByRole("dialog");
      const certInput = dialog.querySelector<HTMLInputElement>("input[type=file]")!;
      const submit = screen.getByRole("button", { name: action });
      await user.upload(certInput, new File([new Uint8Array(PKCS12_ARCHIVE())], "weak.p12"));
      fireEvent.change(await screen.findByLabelText("PKCS #12 archive password"), {
        target: { value: PKCS12_PASSWORD },
      });
      await user.click(screen.getByRole("button", { name: "Open archive" }));
      await screen.findByText(/512-bit RSA key/i);
      expect(submit).toBeDisabled();
      await user.click(submit);
      expect(createLink).not.toHaveBeenCalled();
      expect(setLink).not.toHaveBeenCalled();
      const keyFile = new File([new Uint8Array(pair.privateKey)], "client.key");
      await user.upload(certInput, new File([SELF_SIGNED_CERT_DER()], "other.cer"));
      await screen.findByDisplayValue("other.cer");
      const keyInput = dialog.querySelectorAll<HTMLInputElement>("input[type=file]")[1];
      await user.upload(keyInput, keyFile);
      await screen.findByText(/private key does not match/i);
      expect(submit).toBeDisabled();
      await user.click(submit);
      await user.upload(keyInput, new File([SELF_SIGNED_CERT_DER()], "public.der"));
      await screen.findByText(/not an unencrypted RSA private key/i);
      expect(submit).toBeDisabled();
      await user.click(submit);
      expect(createLink).not.toHaveBeenCalled();
      expect(setLink).not.toHaveBeenCalled();
      const replace = vi.spyOn(window, "confirm").mockReturnValue(true);
      await user.upload(certInput, new File([new Uint8Array(cert.raw)], "client.cer"));
      expect(replace).toHaveBeenCalledOnce();
      await screen.findByDisplayValue("client.cer");
      await user.upload(keyInput, keyFile);
      await waitFor(() => expect(submit).toBeEnabled());
      await user.click(submit);
      const write = action === "Save" ? setLink : createLink;
      expect(write).toHaveBeenCalledOnce();
      expect(write.mock.calls[0][0]).toMatchObject({
        AuthType_u32: 3,
        Username_str: "alice",
        ClientX_bin: new Uint8Array(cert.raw),
        ClientK_bin: pair.privateKey,
      });
    },
  );

  it("keeps focus on the generated certificate when the modal focus timer fires late", async () => {
    vi.stubGlobal("crypto", webcrypto);
    vi.stubGlobal("isSecureContext", true);
    enumLink.mockResolvedValue({ LinkList: [] });
    render(<Cascade hub="LOCAL" />);
    await screen.findByText("No cascade connections");
    fireEvent.click(screen.getAllByRole("button", { name: "New cascade" })[0]);
    fireEvent.change(screen.getByLabelText("Authentication method"), { target: { value: "3" } });
    fireEvent.change(screen.getByLabelText("Username"), { target: { value: "cascade-user" } });

    vi.useFakeTimers();
    try {
      fireEvent.click(screen.getByRole("button", { name: "Generate certificate" }));
      expect(screen.getByLabelText(/^Common name/)).toHaveFocus();
      const generate = vi.spyOn(clientCertificate, "generateClientCertificate");
      fireEvent.click(screen.getByRole("button", { name: "Generate" }));
      await act(async () => {
        await generate.mock.results[0].value;
      });
      act(() => vi.advanceTimersByTime(1));
      expect(screen.getByLabelText("Generated certificate")).toHaveFocus();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])(
    "focuses the reopened cascade editor after leaving the generator (animations: %s)",
    async (hasAnimations) => {
      vi.stubGlobal("crypto", webcrypto);
      vi.stubGlobal("isSecureContext", true);
      enumLink.mockResolvedValue({ LinkList: [] });
      render(
        <AnimationsProvider config={{ hasAnimations }}>
          <Cascade hub="LOCAL" />
        </AnimationsProvider>,
      );
      await screen.findByText("No cascade connections");
      const newCascade = screen.getAllByRole("button", { name: "New cascade" })[0];
      vi.useFakeTimers();
      try {
        fireEvent.click(newCascade);
        fireEvent.change(screen.getByLabelText("Authentication method"), {
          target: { value: "3" },
        });
        fireEvent.click(screen.getByRole("button", { name: "Generate certificate" }));
        act(() => vi.runOnlyPendingTimers());
        const generator = screen.getByRole("dialog", { name: "Generate certificate" });
        fireEvent.click(within(generator).getByRole("button", { name: "Cancel" }));
        act(() => vi.runOnlyPendingTimers());
        expect(screen.getByRole("button", { name: "Generate certificate" })).toHaveFocus();

        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        fireEvent.click(newCascade);
        const reopened = screen.getByRole("dialog");
        expect(within(reopened).getByLabelText("Authentication method")).toHaveDisplayValue(
          "Anonymous",
        );
        act(() => vi.runOnlyPendingTimers());
        expect(reopened).toContainElement(document.activeElement as HTMLElement);
        expect(createLink).not.toHaveBeenCalled();
        expect(setLink).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    "Create",
    "Save",
    "Cancel",
    "dismiss pending export",
    "replace certificate",
    "replace private key",
    "keep staged identity",
    "replace staged identity",
  ])(
    "stages a generated cascade identity locally until %s",
    async (action) => {
      vi.stubGlobal("crypto", webcrypto);
      vi.stubGlobal("isSecureContext", true);
      enumLink.mockResolvedValue({ LinkList: [connectedLink] });
      getLink.mockResolvedValue({
        ...connectedLink,
        HubName_str: "BRANCH",
        Port_u32: 443,
        CheckServerCert_bool: true,
        ServerCert_bin: SELF_SIGNED_CERT_B64,
      });
      createLink.mockResolvedValue({});
      setLink.mockResolvedValue({});
      const user = userEvent.setup();
      render(<Cascade hub="LOCAL" />);
      await screen.findByText("to-branch");
      if (action === "Save") {
        await user.click(screen.getByRole("button", { name: /kebab toggle/i }));
        await user.click(await screen.findByRole("menuitem", { name: "Edit settings" }));
      } else {
        await user.click(screen.getByRole("button", { name: "New cascade" }));
        fillCommonFields(screen.getByRole("dialog"));
      }
      await user.selectOptions(
        await screen.findByLabelText("Authentication method"),
        "Client certificate",
      );
      await user.type(screen.getByLabelText("Username"), "cascade-user");
      await user.click(screen.getByRole("button", { name: "Generate certificate" }));
      expect(screen.getByLabelText(/^Common name/)).toHaveValue("cascade-user");
      expect(screen.getByText(/private key to the cascade host/)).toBeVisible();
      await user.click(screen.getByRole("button", { name: "Generate" }));
      const pub = await screen.findByRole(
        "button",
        { name: "Download certificate" },
        { timeout: 10000 },
      );
      expect(screen.getByRole("button", { name: "Use certificate" })).toBeDisabled();
      await user.click(pub);
      if (action === "dismiss pending export") {
        let finish!: (bytes: ArrayBuffer) => void;
        const pending = new Promise<ArrayBuffer>((resolve) => {
          finish = resolve;
        });
        const exportKey = vi
          .spyOn(crypto.subtle, "exportKey")
          .mockImplementationOnce(() => pending);
        try {
          await user.click(screen.getByRole("button", { name: "Use certificate" }));
          expect(exportKey).toHaveBeenCalledOnce();
          await user.click(screen.getByRole("button", { name: "Cancel" }));
          await act(async () => finish(new ArrayBuffer(4)));
          expect(screen.getByLabelText("Private key file name")).toHaveValue("");
          expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();
          expect(createLink).not.toHaveBeenCalled();
          expect(setLink).not.toHaveBeenCalled();
        } finally {
          exportKey.mockRestore();
        }
        return;
      }
      await user.click(screen.getByRole("button", { name: "Use certificate" }));
      expect(await screen.findByLabelText("Client certificate or PKCS #12 file name")).toHaveValue(
        "cascade-user-certificate.pem",
      );
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Generate certificate" })).toHaveFocus(),
      );
      if (action === "Create" || action === "Save") {
        const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
        const method = screen.getByLabelText("Authentication method");
        await user.selectOptions(method, "Anonymous");
        expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/discard.*private key/i));
        expect(method).toHaveDisplayValue("Client certificate");
      }
      expect(createLink).not.toHaveBeenCalled();
      expect(setLink).not.toHaveBeenCalled();
      if (action === "replace certificate" || action === "replace private key") {
        const replacingKey = action === "replace private key";
        const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
        const input = screen
          .getByRole("dialog")
          .querySelectorAll<HTMLInputElement>("input[type=file]")[replacingKey ? 1 : 0];
        const replacement = new File(["invalid"], replacingKey ? "wrong.key" : "wrong.crt");
        await user.upload(input, replacement);
        expect(confirm).toHaveBeenCalledOnce();
        expect(screen.getByLabelText("Client certificate or PKCS #12 file name")).toHaveValue(
          "cascade-user-certificate.pem",
        );
        expect(screen.getByLabelText("Private key file name")).toHaveValue("Generated private key");
        const create = screen.getByRole("button", { name: "Create" });
        expect(create).toBeEnabled();

        confirm.mockReturnValue(true);
        // Pick the same file again after declining the replacement.
        await user.upload(input, replacement);
        expect(confirm).toHaveBeenCalledTimes(2);
        await screen.findByText(
          replacingKey ? /not an unencrypted RSA private key/ : /not a valid certificate/,
        );
        expect(create).toBeDisabled();
        expect(createLink).not.toHaveBeenCalled();
        expect(setLink).not.toHaveBeenCalled();
        return;
      }
      const regenerating =
        action === "keep staged identity" || action === "replace staged identity";
      if (regenerating) {
        const replace = action === "replace staged identity";
        const confirm = vi.spyOn(window, "confirm").mockReturnValue(replace);
        await user.click(screen.getByRole("button", { name: "Generate certificate" }));
        fireEvent.change(screen.getByLabelText(/^Common name/), {
          target: { value: "regenerated" },
        });
        await user.click(screen.getByRole("button", { name: "Generate" }));
        await user.click(
          await screen.findByRole("button", { name: "Download certificate" }, { timeout: 10000 }),
        );
        await user.click(screen.getByRole("button", { name: "Use certificate" }));
        await waitFor(() =>
          expect(confirm).toHaveBeenCalledExactlyOnceWith(
            expect.stringMatching(/discard.*private key/i),
          ),
        );
        if (!replace) {
          expect(screen.getByRole("button", { name: "Use certificate" })).toBeVisible();
          await user.click(screen.getByRole("button", { name: "Cancel" }));
        }
        expect(
          await screen.findByLabelText("Client certificate or PKCS #12 file name"),
        ).toHaveValue(replace ? "regenerated-certificate.pem" : "cascade-user-certificate.pem");
        expect(createLink).not.toHaveBeenCalled();
        expect(setLink).not.toHaveBeenCalled();
      }
      const editor = screen.getByRole("dialog");
      await user.click(
        within(editor).getByRole("button", { name: regenerating ? "Create" : action }),
      );
      if (action === "Cancel") {
        await waitFor(() => expect(editor).not.toBeInTheDocument());
        await user.click(screen.getByRole("button", { name: "New cascade" }));
        await user.selectOptions(
          await screen.findByLabelText("Authentication method"),
          "Client certificate",
        );
        expect(screen.getByLabelText("Private key file name")).toHaveValue("");
        expect(createLink).not.toHaveBeenCalled();
        expect(setLink).not.toHaveBeenCalled();
        return;
      }
      const write = action === "Save" ? setLink : createLink;
      expect(write).toHaveBeenCalledOnce();
      const sent = write.mock.calls[0][0];
      expect(sent).toMatchObject({
        HubName_Ex_str: "LOCAL",
        HubName_str: action === "Save" ? "BRANCH" : "HQ",
        AuthType_u32: 3,
        Username_str: "cascade-user",
        AccountName_utf: action === "Save" ? "to-branch" : "to-hq",
      });
      if (action === "Save") {
        expect(sent.CheckServerCert_bool).toBe(true);
        expect(sent.ServerCert_bin).toEqual(SELF_SIGNED_CERT_DER());
      }
      expect(downloadBlob).toHaveBeenCalledTimes(regenerating ? 2 : 1);
      const [blob] =
        vi.mocked(downloadBlob).mock.calls[action === "replace staged identity" ? 1 : 0];
      const pem = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsText(blob);
      });
      expect(pem).not.toContain("PRIVATE KEY");
      const certificate = new X509Certificate(pem);
      expect(Buffer.from(sent.ClientX_bin)).toEqual(certificate.raw);
      expect(
        certificate.checkPrivateKey(
          createPrivateKey({ key: Buffer.from(sent.ClientK_bin), format: "der", type: "pkcs8" }),
        ),
      ).toBe(true);
    },
    15000,
  );

  it.each(["save new pin", "discard draft", "reject invalid pin"])(
    "keeps the in-flight destination pin with the cascade draft: %s",
    async (action) => {
      vi.stubGlobal("crypto", webcrypto);
      vi.stubGlobal("isSecureContext", true);
      const pair = await pkcs12.extractPkcs12KeyPair(CASCADE_PKCS12_ARCHIVE(), PKCS12_PASSWORD);
      const newPin = new Uint8Array(new X509Certificate(Buffer.from(pair.certificate)).raw);
      const file = new File([action === "reject invalid pin" ? "invalid" : newPin], "new-pin.cer");
      enumLink.mockResolvedValue({ LinkList: [connectedLink] });
      getLink.mockResolvedValue({
        ...connectedLink,
        HubName_str: "BRANCH",
        Port_u32: 443,
        AuthType_u32: 3,
        Username_str: "cascade-user",
        CheckServerCert_bool: true,
        ServerCert_bin: SELF_SIGNED_CERT_B64,
      });
      setLink.mockResolvedValue({});
      const user = userEvent.setup();
      render(<Cascade hub="LOCAL" />);
      await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
      await user.click(await screen.findByRole("menuitem", { name: "Edit settings" }));
      fireEvent.change(await screen.findByLabelText("Port"), { target: { value: "444" } });
      const originalRead = FileReader.prototype.readAsArrayBuffer;
      const read = vi.spyOn(FileReader.prototype, "readAsArrayBuffer").mockImplementation(function (
        this: FileReader,
        blob: Blob,
      ) {
        if (blob !== file) originalRead.call(this, blob);
      });
      const abort = vi.spyOn(FileReader.prototype, "abort");
      const input = screen
        .getByRole("dialog")
        .querySelectorAll<HTMLInputElement>("input[type=file]")[2];
      await user.upload(input, file);
      await screen.findByDisplayValue(file.name);
      const reader = read.mock.contexts
        .filter((_, index) => read.mock.calls[index][0] === file)
        .pop();
      expect(reader).toBeInstanceOf(FileReader);
      await user.click(screen.getByRole("button", { name: "Generate certificate" }));
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      const save = await screen.findByRole("button", { name: "Save" });
      expect(screen.getByLabelText("Server certificate file name")).toHaveValue(file.name);
      expect(abort.mock.contexts).not.toContain(reader);
      expect(save).toBeDisabled();
      await user.click(save);
      expect(setLink).not.toHaveBeenCalled();

      if (action === "discard draft") {
        await user.click(screen.getByRole("button", { name: "Cancel" }));
        expect(abort.mock.contexts).toContain(reader);
        return;
      }
      originalRead.call(reader as FileReader, file);
      if (action === "reject invalid pin") {
        await screen.findByText(/not a valid certificate/i);
        expect(save).toBeDisabled();
        expect(setLink).not.toHaveBeenCalled();
        await user.click(screen.getByRole("button", { name: "Cancel replacement" }));
        await user.click(save);
        expect(setLink).toHaveBeenCalledOnce();
        expect(setLink.mock.calls[0][0].ServerCert_bin).toEqual(SELF_SIGNED_CERT_DER());
        return;
      }
      await waitFor(() => expect(save).toBeEnabled());
      await user.click(save);
      expect(setLink).toHaveBeenCalledOnce();
      expect(setLink.mock.calls[0][0].ServerCert_bin).toEqual(newPin);
    },
  );

  it.each(["resolve", "reject", "cancel"])(
    "blocks Save while a dropped destination pin is being resolved: %s",
    async (outcome) => {
      vi.stubGlobal("isSecureContext", true);
      vi.stubGlobal("crypto", webcrypto);
      const { certificate } = await pkcs12.extractPkcs12KeyPair(
        CASCADE_PKCS12_ARCHIVE(),
        PKCS12_PASSWORD,
      );
      const newPin = new Uint8Array(new X509Certificate(Buffer.from(certificate)).raw);
      const file = new File([new Uint8Array(certificate)], "new-pin.cer", {
        type: "application/x-x509-ca-cert",
      });
      enumLink.mockResolvedValue({ LinkList: [connectedLink] });
      getLink.mockResolvedValue({
        ...connectedLink,
        HubName_str: "BRANCH",
        Port_u32: 443,
        AuthType_u32: 3,
        Username_str: "cascade-user",
        CheckServerCert_bool: true,
        ServerCert_bin: SELF_SIGNED_CERT_B64,
      });
      setLink.mockResolvedValue({});
      const user = userEvent.setup();
      render(<Cascade hub="LOCAL" />);
      await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
      await user.click(await screen.findByRole("menuitem", { name: "Edit settings" }));
      fireEvent.change(await screen.findByLabelText("Port"), { target: { value: "444" } });
      const input = screen.getByRole("dialog").querySelectorAll("input[type=file]")[2];
      let finish!: () => void;
      const getFile = vi.fn(
        () =>
          new Promise<File>((resolve, reject) => {
            finish = () => {
              if (outcome === "reject") reject(new Error("File is no longer available"));
              else resolve(file);
            };
          }),
      );
      expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
      fireEvent.drop(input.parentElement!, {
        dataTransfer: {
          types: ["Files"],
          items: [
            { kind: "file", type: file.type, getAsFileSystemHandle: async () => ({ getFile }) },
          ],
        },
      });
      expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
      await waitFor(() => expect(getFile).toHaveBeenCalledOnce());
      await user.click(screen.getByRole("button", { name: "Generate certificate" }));
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      const save = await screen.findByRole("button", { name: "Save" });
      expect(save).toBeDisabled();
      expect(setLink).not.toHaveBeenCalled();

      if (outcome === "cancel") {
        await user.click(screen.getByRole("button", { name: "Cancel replacement" }));
      }
      await act(async () => finish());
      if (outcome === "reject") {
        await screen.findByText("The dropped certificate file could not be opened.");
        expect(save).toBeDisabled();
        await user.click(screen.getByRole("button", { name: "Cancel replacement" }));
      }
      await waitFor(() => expect(save).toBeEnabled());
      await user.click(save);
      expect(setLink).toHaveBeenCalledOnce();
      expect(setLink.mock.calls[0][0].ServerCert_bin).toEqual(
        outcome === "resolve" ? newPin : SELF_SIGNED_CERT_DER(),
      );
    },
  );

  it.each(["Create", "Save"])("omits a confirmed discarded identity from %s", async (action) => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    enumLink.mockResolvedValue({ LinkList: [connectedLink] });
    getLink.mockResolvedValue({ ...connectedLink, HubName_str: "BRANCH", Port_u32: 443 });
    const write = action === "Create" ? createLink : setLink;
    write.mockResolvedValue({});
    const user = userEvent.setup();
    render(<Cascade hub="LOCAL" />);
    if (action === "Create") {
      await user.click(await screen.findByRole("button", { name: "New cascade" }));
      fillCommonFields(screen.getByRole("dialog"));
    } else {
      await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
      await user.click(await screen.findByRole("menuitem", { name: "Edit settings" }));
    }
    const method = await screen.findByLabelText("Authentication method");
    await user.selectOptions(method, "Client certificate");
    await user.type(screen.getByLabelText("Username"), "alice");
    await user.upload(
      screen.getByRole("dialog").querySelector<HTMLInputElement>("input[type=file]")!,
      new File([new Uint8Array(CASCADE_PKCS12_ARCHIVE())], "client.p12"),
    );
    fireEvent.change(await screen.findByLabelText("PKCS #12 archive password"), {
      target: { value: PKCS12_PASSWORD },
    });
    await user.click(screen.getByRole("button", { name: "Open archive" }));
    await screen.findByText("Certificate and private key are ready.");
    await user.selectOptions(method, "Anonymous");
    expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/discard.*private key/i));
    expect(method).toHaveDisplayValue("Anonymous");
    await user.selectOptions(method, "Client certificate");
    expect(screen.getByRole("button", { name: action })).toBeDisabled();
    await user.selectOptions(method, "Anonymous");
    expect(confirm).toHaveBeenCalledOnce();
    expect(createLink).not.toHaveBeenCalled();
    expect(setLink).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: action }));
    expect(write).toHaveBeenCalledOnce();
    const [sent] = write.mock.calls[0];
    expect(sent.AuthType_u32).toBe(0);
    expect(sent).not.toHaveProperty("ClientX_bin");
    expect(sent).not.toHaveProperty("ClientK_bin");
  });

  it.each(["client certificate", "private key", "pinned certificate"])(
    "ignores a delayed %s drop from a cancelled editor",
    async (kind) => {
      vi.stubGlobal("isSecureContext", true);
      enumLink.mockResolvedValue({ LinkList: [] });
      const user = userEvent.setup();
      const pair = await pkcs12.extractPkcs12KeyPair(CASCADE_PKCS12_ARCHIVE(), PKCS12_PASSWORD);
      const cert = new File([new Uint8Array(pair.certificate)], "client.crt");
      const field = kind === "private key" ? 1 : kind === "pinned certificate" ? 2 : 0;
      const label = [
        "Client certificate or PKCS #12 file name",
        "Private key file name",
        "Server certificate file name",
      ][field];
      render(<Cascade hub="LOCAL" />);
      const open = async () => {
        await user.click((await screen.findAllByRole("button", { name: "New cascade" }))[0]);
        await user.selectOptions(
          screen.getByLabelText("Authentication method"),
          "Client certificate",
        );
        if (field === 2) {
          await user.click(
            screen.getByLabelText("Always verify the destination server certificate"),
          );
        }
        const inputs = screen
          .getByRole("dialog")
          .querySelectorAll<HTMLInputElement>("input[type=file]");
        if (field === 1) {
          await user.upload(inputs[0], cert);
          await screen.findByDisplayValue(cert.name);
        }
        return inputs[field];
      };
      const old = await open();
      const file =
        field === 1
          ? new File([new Uint8Array(pair.privateKey)], "old.key", {
              type: "application/octet-stream",
            })
          : new File([new Uint8Array(pair.certificate)], "old.crt", {
              type: "application/x-x509-ca-cert",
            });
      let release!: () => void;
      const getFile = vi.fn(
        () =>
          new Promise<File>((resolve) => {
            release = () => resolve(file);
          }),
      );
      fireEvent.drop(old.parentElement!, {
        dataTransfer: {
          types: ["Files"],
          items: [
            { kind: "file", type: file.type, getAsFileSystemHandle: async () => ({ getFile }) },
          ],
        },
      });
      await waitFor(() => expect(getFile).toHaveBeenCalledOnce());
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      await open();
      const read = vi.spyOn(FileReader.prototype, "readAsArrayBuffer");
      await act(async () => release());
      expect(read).not.toHaveBeenCalledWith(file);
      expect(screen.getByLabelText(label)).toHaveValue("");
      expect(createLink).not.toHaveBeenCalled();
      expect(setLink).not.toHaveBeenCalled();
    },
  );

  it("restores the generator's PEM downloads as a matching DER certificate and key", async () => {
    vi.stubGlobal("isSecureContext", true);
    vi.stubGlobal("crypto", webcrypto);
    enumLink.mockResolvedValue({ LinkList: [] });
    createLink.mockResolvedValue({});
    const user = userEvent.setup();
    render(<Cascade hub="LOCAL" />);
    await user.click(await screen.findByRole("button", { name: "New cascade" }));
    fillCommonFields(screen.getByRole("dialog"));
    await user.selectOptions(screen.getByLabelText("Authentication method"), "Client certificate");
    await user.type(screen.getByLabelText("Username"), "backup");
    await user.click(screen.getByRole("button", { name: "Generate certificate" }));
    await user.click(screen.getByRole("button", { name: "Generate" }));
    await user.click(
      await screen.findByRole("button", { name: "Download certificate" }, { timeout: 10000 }),
    );
    await user.click(screen.getByRole("button", { name: "Download private key" }));
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledTimes(2));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    const create = screen.getByRole("button", { name: "Create" });
    expect(create).toBeDisabled();
    const [certFile, keyFile] = vi.mocked(downloadBlob).mock.calls.map(([blob, name]) => {
      if (!name) throw new Error("Missing PEM download filename");
      return new File([blob], name, { type: blob.type });
    });
    const [certInput, keyInput] = Array.from(
      screen.getByRole("dialog").querySelectorAll<HTMLInputElement>("input[type=file]"),
    );
    await user.upload(certInput, certFile);
    await screen.findByRole("button", { name: "View certificate" });
    await user.upload(keyInput, certFile);
    await screen.findByText(/does not contain a single unencrypted PEM private key/);
    expect(create).toBeDisabled();
    await user.upload(keyInput, keyFile);
    await waitFor(() => expect(create).toBeEnabled());
    expect(createLink).not.toHaveBeenCalled();
    await user.click(create);
    const { ClientX_bin, ClientK_bin } = createLink.mock.calls[0][0];
    const certificate = new X509Certificate(Buffer.from(ClientX_bin));
    expect(certificate.subject).toBe("CN=backup");
    expect(
      certificate.checkPrivateKey(
        createPrivateKey({ key: Buffer.from(ClientK_bin), format: "der", type: "pkcs8" }),
      ),
    ).toBe(true);
  }, 15000);

  it("ignores a superseded link lookup after another cascade opens", async () => {
    const other = { ...connectedLink, AccountName_utf: "other-link" };
    enumLink.mockResolvedValue({ LinkList: [connectedLink, other] });
    let finish!: (record: typeof connectedLink) => void;
    getLink
      .mockReturnValueOnce(
        new Promise<typeof connectedLink>((resolve) => {
          finish = resolve;
        }),
      )
      .mockResolvedValueOnce(other);
    const user = userEvent.setup();
    render(<Cascade hub="LOCAL" />);
    for (const link of [connectedLink, other]) {
      const row = (await screen.findByText(link.AccountName_utf)).closest("tr")!;
      await user.click(within(row).getByRole("button", { name: /kebab toggle/i }));
      await user.click(await screen.findByRole("menuitem", { name: "Edit settings" }));
    }
    await screen.findByText("Cascade settings: other-link");
    await act(async () => finish(connectedLink));
    expect(screen.getByText("Cascade settings: other-link")).toBeVisible();
  });

  it.each([
    ["certificate", "file lookup"],
    ["private key", "file lookup"],
    ["certificate", "file read"],
    ["private key", "file read"],
    ["private key", "validation"],
    ["private key", "cancel validation"],
    ["private key", "reject validation"],
  ])("keeps a dropped client %s pending through the generator: %s", async (kind, phase) => {
    vi.stubGlobal("isSecureContext", true);
    vi.stubGlobal("crypto", webcrypto);
    const { certificate, privateKey } = await pkcs12.extractPkcs12KeyPair(
      CASCADE_PKCS12_ARCHIVE(),
      PKCS12_PASSWORD,
    );
    const replacingCert = kind === "certificate";
    const certDer = new X509Certificate(Buffer.from(certificate)).raw;
    const pkcs8 = createPrivateKey({
      key: Buffer.from(privateKey),
      format: "der",
      type: "pkcs1",
    }).export({ format: "der", type: "pkcs8" });
    enumLink.mockResolvedValue({ LinkList: [connectedLink] });
    getLink.mockResolvedValue({
      ...connectedLink,
      HubName_str: "BRANCH",
      Port_u32: 443,
      AuthType_u32: 3,
      Username_str: "alice",
      ClientX_bin: replacingCert ? SELF_SIGNED_CERT_B64 : certDer.toString("base64"),
      ClientK_bin: pkcs8.toString("base64"),
    });
    setLink.mockResolvedValue({});
    const user = userEvent.setup();
    render(
      <React.StrictMode>
        <Cascade hub="LOCAL" />
      </React.StrictMode>,
    );
    await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
    await user.click(await screen.findByRole("menuitem", { name: "Edit settings" }));
    fireEvent.change(await screen.findByLabelText("Port"), { target: { value: "444" } });
    const input = screen.getByRole("dialog").querySelectorAll<HTMLInputElement>("input[type=file]")[
      replacingCert ? 0 : 1
    ];
    const file = replacingCert
      ? new File([new Uint8Array(certificate)], "replacement.crt", {
          type: "application/x-x509-ca-cert",
        })
      : new File([new Uint8Array(privateKey)], "replacement.key", {
          type: "application/octet-stream",
        });
    let release!: () => void;
    const getFile = vi.fn(
      () =>
        new Promise<File>((resolve) => {
          release = () => resolve(file);
        }),
    );
    const save = () => screen.getByRole("button", { name: "Save" });
    let finishProcessing: (() => void) | undefined;
    if (phase === "file read") {
      const read = FileReader.prototype.readAsArrayBuffer;
      vi.spyOn(FileReader.prototype, "readAsArrayBuffer").mockImplementation(function (
        this: FileReader,
        blob: Blob,
      ) {
        if (blob !== file) return read.call(this, blob);
        finishProcessing = () => read.call(this, file);
      });
    } else if (phase.includes("validation")) {
      const validate = pkcs12.validateCascadeKeyPair;
      vi.spyOn(pkcs12, "validateCascadeKeyPair").mockImplementationOnce(async (...args) => {
        await new Promise<void>((resolve) => {
          finishProcessing = resolve;
        });
        if (phase === "reject validation") throw new Error("Rejected replacement key");
        await validate(...args);
      });
    }
    expect(save()).toBeEnabled();
    fireEvent.drop(input.parentElement!, {
      dataTransfer: {
        types: ["Files"],
        items: [
          { kind: "file", type: file.type, getAsFileSystemHandle: async () => ({ getFile }) },
        ],
      },
    });
    expect(save()).toBeDisabled();
    await waitFor(() => expect(getFile).toHaveBeenCalledOnce());
    if (phase !== "file lookup") {
      await act(async () => release());
      await waitFor(() => expect(finishProcessing).toBeDefined());
      expect(save()).toBeDisabled();
    }
    await user.click(screen.getByRole("button", { name: "Generate certificate" }));
    const generator = await screen.findByRole("dialog", { name: "Generate certificate" });
    await waitFor(() => expect(input).not.toBeInTheDocument());
    if (phase === "file lookup" && replacingCert) await act(async () => release());
    await user.click(within(generator).getByRole("button", { name: "Cancel" }));
    if (phase !== "file lookup") {
      expect(save()).toBeDisabled();
      if (phase === "cancel validation") {
        await user.click(screen.getByRole("button", { name: "Cancel replacement" }));
      }
      await act(async () => finishProcessing!());
      if (phase === "reject validation") {
        await screen.findByText("Rejected replacement key");
        expect(save()).toBeDisabled();
        await user.click(screen.getByRole("button", { name: "Cancel replacement" }));
      }
    } else if (!replacingCert) {
      expect(save()).toBeDisabled();
      await act(async () => release());
    }
    const keepSavedKey = phase === "cancel validation" || phase === "reject validation";
    if (!keepSavedKey) await screen.findByDisplayValue(file.name);
    expect(setLink).not.toHaveBeenCalled();
    if (replacingCert) {
      expect(save()).toBeDisabled();
      const keyInput = screen
        .getByRole("dialog")
        .querySelectorAll<HTMLInputElement>("input[type=file]")[1];
      await user.upload(keyInput, new File([new Uint8Array(privateKey)], "replacement.key"));
    }
    await waitFor(() => expect(save()).toBeEnabled());
    await user.click(save());
    expect(setLink).toHaveBeenCalledOnce();
    expect(setLink.mock.calls[0][0].ClientX_bin).toEqual(new Uint8Array(certDer));
    expect(setLink.mock.calls[0][0].ClientK_bin).toEqual(
      keepSavedKey ? new Uint8Array(pkcs8) : privateKey,
    );
  });

  it("ignores drops on the disabled key field until a certificate is selected", async () => {
    vi.stubGlobal("isSecureContext", true);
    enumLink.mockResolvedValue({ LinkList: [] });
    const user = userEvent.setup();
    render(<Cascade hub="LOCAL" />);
    await user.click(await screen.findByRole("button", { name: "New cascade" }));
    await user.selectOptions(
      await screen.findByLabelText("Authentication method"),
      "Client certificate",
    );
    const inputs = screen
      .getByRole("dialog")
      .querySelectorAll<HTMLInputElement>("input[type=file]");
    const handle = vi.fn(async () => ({ getFile: async () => new File(["invalid"], "notes.txt") }));
    fireEvent.drop(inputs[1].parentElement!, {
      dataTransfer: {
        types: ["Files"],
        items: [{ kind: "file", type: "text/plain", getAsFileSystemHandle: handle }],
      },
    });
    expect(handle).not.toHaveBeenCalled();
    expect(screen.getAllByRole("button", { name: "Upload" })[0]).toBeEnabled();
    expect(screen.getAllByRole("button", { name: "Upload" })[1]).toBeDisabled();
    await user.upload(inputs[0], new File([SELF_SIGNED_CERT_PEM()], "client.crt"));
    await screen.findByDisplayValue("client.crt");
    expect(screen.getAllByRole("button", { name: "Upload" })[1]).toBeEnabled();
  });

  it.each(["return to certificate", "keep anonymous", "discard staged key"])(
    "preserves only the saved identity when changing authentication: %s",
    async (action) => {
      const { certificate, privateKey } = await pkcs12.extractPkcs12KeyPair(
        CASCADE_PKCS12_ARCHIVE(),
        PKCS12_PASSWORD,
      );
      const savedCert = new X509Certificate(Buffer.from(certificate)).raw;
      const savedKey = createPrivateKey({
        key: Buffer.from(privateKey),
        format: "der",
        type: "pkcs1",
      }).export({ format: "der", type: "pkcs8" });
      enumLink.mockResolvedValue({ LinkList: [connectedLink] });
      getLink.mockResolvedValue({
        ...connectedLink,
        HubName_str: "BRANCH",
        Port_u32: 443,
        AuthType_u32: 3,
        Username_str: "alice",
        ClientX_bin: savedCert.toString("base64"),
        ClientK_bin: savedKey.toString("base64"),
      });
      setLink.mockResolvedValue({});
      const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
      const user = userEvent.setup();
      render(<Cascade hub="LOCAL" />);
      await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
      await user.click(await screen.findByRole("menuitem", { name: "Edit settings" }));
      fireEvent.change(await screen.findByLabelText("Port"), { target: { value: "444" } });
      if (action === "discard staged key") {
        const input = screen
          .getByRole("dialog")
          .querySelectorAll<HTMLInputElement>("input[type=file]")[1];
        await user.upload(input, new File([new Uint8Array(privateKey)], "staged.key"));
        await screen.findByDisplayValue("staged.key");
      }
      const method = screen.getByLabelText("Authentication method");
      await user.selectOptions(method, "Anonymous");
      if (action !== "keep anonymous") {
        await user.selectOptions(method, "Client certificate");
        expect(screen.getByRole("button", { name: "View certificate" })).toBeVisible();
        expect(screen.getByLabelText("Private key file name")).toHaveValue("");
      }
      expect(confirm).toHaveBeenCalledTimes(action === "discard staged key" ? 1 : 0);
      await user.click(screen.getByRole("button", { name: "Save" }));
      expect(setLink).toHaveBeenCalledOnce();
      const [sent] = setLink.mock.calls[0];
      expect(sent.Port_u32).toBe(444);
      if (action === "keep anonymous") {
        expect(sent).not.toHaveProperty("ClientX_bin");
        expect(sent).not.toHaveProperty("ClientK_bin");
      } else {
        expect(sent.ClientX_bin).toEqual(new Uint8Array(savedCert));
        expect(sent.ClientK_bin).toEqual(new Uint8Array(savedKey));
      }
    },
  );

  async function openReplacementKeyEditor() {
    vi.stubGlobal("isSecureContext", true);
    vi.stubGlobal("crypto", webcrypto);
    const pair = await pkcs12.extractPkcs12KeyPair(CASCADE_PKCS12_ARCHIVE(), PKCS12_PASSWORD);
    enumLink.mockResolvedValue({ LinkList: [connectedLink] });
    getLink.mockResolvedValue({
      ...connectedLink,
      HubName_str: "BRANCH",
      Port_u32: 443,
      AuthType_u32: 3,
      Username_str: "alice",
      ClientX_bin: new X509Certificate(Buffer.from(pair.certificate)).raw.toString("base64"),
      ClientK_bin: "AQID",
    });
    setLink.mockResolvedValue({});
    const user = userEvent.setup();
    render(<Cascade hub="LOCAL" />);
    await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
    await user.click(await screen.findByRole("menuitem", { name: "Edit settings" }));
    fireEvent.change(await screen.findByLabelText("Port"), { target: { value: "444" } });
    const save = () => screen.getByRole("button", { name: "Save" });
    const keyInput = () =>
      screen.getByRole("dialog").querySelectorAll<HTMLInputElement>("input[type=file]")[1];
    const openAndCancelGenerator = async () => {
      const oldInput = keyInput();
      await user.click(screen.getByRole("button", { name: "Generate certificate" }));
      const generator = await screen.findByRole("dialog", { name: "Generate certificate" });
      await waitFor(() => expect(oldInput).not.toBeInTheDocument());
      await user.click(within(generator).getByRole("button", { name: "Cancel" }));
    };
    expect(save()).toBeEnabled();

    const file = new File([new Uint8Array(pair.privateKey)], "replacement.key", {
      type: "application/octet-stream",
    });
    const uploadKey = () => user.upload(keyInput(), file);
    const expectRetrySavesKey = async () => {
      expect(screen.getByLabelText("Private key file name")).toHaveValue("");
      expect(save()).toBeDisabled();
      expect(setLink).not.toHaveBeenCalled();
      await uploadKey();
      await waitFor(() => expect(save()).toBeEnabled());
      expect(screen.getByLabelText("Private key file name")).toHaveValue(file.name);
      await user.click(save());
      expect(setLink).toHaveBeenCalledOnce();
      expect(setLink.mock.calls[0][0].ClientK_bin).toEqual(pair.privateKey);
    };
    return { file, uploadKey, save, openAndCancelGenerator, expectRetrySavesKey };
  }

  it("blocks Save after an interrupted replacement key read and sends only the retried key", async () => {
    const { file, uploadKey, save, openAndCancelGenerator, expectRetrySavesKey } =
      await openReplacementKeyEditor();
    const read = vi.spyOn(FileReader.prototype, "readAsArrayBuffer").mockImplementation(() => {});
    await uploadKey();
    expect(read).toHaveBeenCalledWith(file);
    expect(save()).toBeDisabled();
    await openAndCancelGenerator();
    read.mockRestore();
    await expectRetrySavesKey();
  });

  it("ignores interrupted replacement key validation and sends only the retried key", async () => {
    const { uploadKey, save, openAndCancelGenerator, expectRetrySavesKey } =
      await openReplacementKeyEditor();
    let finish!: () => void;
    const validation = vi.spyOn(pkcs12, "validateCascadeKeyPair").mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    await uploadKey();
    await waitFor(() => expect(validation).toHaveBeenCalled());
    expect(save()).toBeDisabled();
    await openAndCancelGenerator();
    await act(async () => finish());
    validation.mockRestore();
    await expectRetrySavesKey();
  });

  it("rejects a PKCS #12 archive whose bag IDs agree but whose RSA keys do not", async () => {
    const forge = (await import("node-forge")).default;
    const pair = await pkcs12.extractPkcs12KeyPair(CASCADE_PKCS12_ARCHIVE(), PKCS12_PASSWORD);
    const key = forge.pki.privateKeyFromAsn1(
      forge.asn1.fromDer(Buffer.from(pair.privateKey).toString("binary")),
    );
    const archive = forge.pkcs12.toPkcs12Asn1(
      key,
      forge.pki.certificateFromPem(SELF_SIGNED_CERT_PEM()),
      PKCS12_PASSWORD,
    );
    enumLink.mockResolvedValue({ LinkList: [] });
    const user = userEvent.setup();
    render(<Cascade hub="LOCAL" />);
    await user.click(await screen.findByRole("button", { name: "New cascade" }));
    const dialog = screen.getByRole("dialog");
    fillCommonFields(dialog);
    await user.selectOptions(screen.getByLabelText("Authentication method"), "Client certificate");
    await user.type(screen.getByLabelText("Username"), "alice");
    await user.upload(
      dialog.querySelector<HTMLInputElement>("input[type=file]")!,
      new File(
        [new Uint8Array(Buffer.from(forge.asn1.toDer(archive).getBytes(), "binary"))],
        "mismatched.p12",
      ),
    );
    fireEvent.change(await screen.findByLabelText("PKCS #12 archive password"), {
      target: { value: PKCS12_PASSWORD },
    });
    await user.click(screen.getByRole("button", { name: "Open archive" }));
    await screen.findByText(/private key does not match/i);
    expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();
    expect(createLink).not.toHaveBeenCalled();
  });

  it("re-enables generation when switching authentication cancels an archive import", async () => {
    vi.stubGlobal("isSecureContext", true);
    vi.stubGlobal("crypto", webcrypto);
    enumLink.mockResolvedValue({ LinkList: [] });
    let finish!: (pair: pkcs12.Pkcs12KeyPair) => void;
    const opening = vi.spyOn(pkcs12, "extractPkcs12KeyPair").mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const user = userEvent.setup();
    render(<Cascade hub="LOCAL" />);
    await user.click(await screen.findByRole("button", { name: "New cascade" }));
    const dialog = screen.getByRole("dialog");
    fillCommonFields(dialog);
    const method = within(dialog).getByLabelText("Authentication method");
    await user.selectOptions(method, "Client certificate");
    await user.type(screen.getByLabelText("Username"), "alice");
    await user.upload(
      dialog.querySelector<HTMLInputElement>("input[type=file]")!,
      new File(["archive"], "client.p12", { type: "application/x-pkcs12" }),
    );
    const open = await screen.findByRole("button", { name: "Open archive" });
    await waitFor(() => expect(open).toBeEnabled());
    await user.click(open);
    expect(opening).toHaveBeenCalledOnce();
    const generate = () => screen.getByRole("button", { name: "Generate certificate" });
    expect(generate()).toBeDisabled();
    await user.selectOptions(method, "Anonymous");
    await user.selectOptions(method, "Client certificate");
    expect(generate()).toBeEnabled();
    await act(async () =>
      finish({ certificate: SELF_SIGNED_CERT_DER(), privateKey: new Uint8Array([1, 2, 3]) }),
    );
    expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();
    expect(createLink).not.toHaveBeenCalled();
    await user.click(generate());
    expect(screen.getByLabelText(/^Common name/)).toHaveValue("alice");
  });

  it("clears an interrupted archive selection and preserves the completed retry across subdialogs", async () => {
    vi.stubGlobal("crypto", webcrypto);
    vi.stubGlobal("isSecureContext", true);
    enumLink.mockResolvedValue({ LinkList: [] });
    const user = userEvent.setup();

    render(<Cascade hub="DEFAULT" />);
    await screen.findByText("No cascade connections");
    await user.click(screen.getAllByRole("button", { name: /new cascade/i })[0]);

    let dialog = await screen.findByRole("dialog");
    await user.selectOptions(
      within(dialog).getByLabelText("Authentication method"),
      "Client certificate",
    );
    const archive = new File([CASCADE_PKCS12_ARCHIVE().buffer as ArrayBuffer], "client.p12", {
      type: "application/x-pkcs12",
    });
    const read = vi.spyOn(FileReader.prototype, "readAsArrayBuffer").mockImplementation(() => {});
    await user.upload(dialog.querySelector<HTMLInputElement>('input[type="file"]')!, archive);
    expect(read).toHaveBeenCalledWith(archive);
    await user.click(within(dialog).getByRole("button", { name: "Generate certificate" }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByLabelText("Client certificate or PKCS #12 file name")).toHaveValue(
      "",
    );
    expect(within(dialog).queryByRole("button", { name: "Open archive" })).toBeNull();
    expect(createLink).not.toHaveBeenCalled();
    read.mockRestore();
    await user.upload(dialog.querySelector<HTMLInputElement>('input[type="file"]')!, archive);
    fireEvent.change(await within(dialog).findByLabelText("PKCS #12 archive password"), {
      target: { value: PKCS12_PASSWORD },
    });
    await user.click(within(dialog).getByRole("button", { name: "Edit security policy" }));
    await screen.findByText("Cascade security policy");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByLabelText("Client certificate or PKCS #12 file name")).toHaveValue(
      "client.p12",
    );
    expect(within(dialog).getByLabelText("PKCS #12 archive password")).toHaveValue(PKCS12_PASSWORD);
    const openArchiveBtn = within(dialog).getByRole("button", { name: "Open archive" });
    await waitFor(() => expect(openArchiveBtn).toBeEnabled());
    await user.click(openArchiveBtn);
    await within(dialog).findByText("Certificate and private key are ready.");
  }, 10_000);

  it("rejects an encrypted private key with a clear error", async () => {
    enumLink.mockResolvedValue({ LinkList: [] });
    const user = userEvent.setup();

    render(<Cascade hub="DEFAULT" />);
    await screen.findByText("No cascade connections");
    await user.click(screen.getAllByRole("button", { name: /new cascade/i })[0]);

    const dialog = await screen.findByRole("dialog");
    fillCommonFields(dialog);
    await user.selectOptions(
      within(dialog).getByLabelText("Authentication method"),
      "Client certificate",
    );
    await user.type(within(dialog).getByLabelText("Username"), "carol");

    const fileInputs = dialog.querySelectorAll('input[type="file"]');
    await user.upload(
      fileInputs[0] as HTMLInputElement,
      new File([SELF_SIGNED_CERT_DER()], "client.cer", { type: "application/x-x509-ca-cert" }),
    );
    const encryptedKey =
      "-----BEGIN ENCRYPTED PRIVATE KEY-----\nMIIF...\n-----END ENCRYPTED PRIVATE KEY-----\n";
    await user.upload(
      fileInputs[1] as HTMLInputElement,
      new File([encryptedKey], "client.key", { type: "application/octet-stream" }),
    );

    expect(
      await within(dialog).findByText(/Encrypted private-key files cannot be imported separately/i),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Create" })).toBeDisabled();
  });

  it("creates a cascade that verifies and pins the server certificate", async () => {
    enumLink.mockResolvedValue({ LinkList: [] });
    createLink.mockResolvedValue({});
    const user = userEvent.setup();

    render(<Cascade hub="DEFAULT" />);
    await screen.findByText("No cascade connections");
    await user.click(screen.getAllByRole("button", { name: /new cascade/i })[0]);

    const dialog = await screen.findByRole("dialog");
    fillCommonFields(dialog);
    // Anonymous auth (default) -> the only file input is the pinned server cert.
    await user.click(
      within(dialog).getByLabelText("Always verify the destination server certificate"),
    );
    const fileInput = dialog.querySelector('input[type="file"]') as HTMLInputElement;
    await user.upload(
      fileInput,
      new File([SELF_SIGNED_CERT_PEM()], "server.pem", { type: "application/x-pem-file" }),
    );
    await within(dialog).findByRole("button", { name: "View pinned certificate" });
    await user.click(within(dialog).getByRole("button", { name: "Create" }));

    const sent = createLink.mock.calls[0][0];
    expect(sent.CheckServerCert_bool).toBe(true);
    expect(sent.ServerCert_bin).toBeInstanceOf(Uint8Array);
    expect(Array.from(sent.ServerCert_bin)).toEqual(Array.from(SELF_SIGNED_CERT_DER()));
  });

  it("changes a cascade auth method when editing", async () => {
    enumLink.mockResolvedValue({ LinkList: [connectedLink] });
    getLink.mockResolvedValue({
      HubName_Ex_str: "DEFAULT",
      AccountName_utf: "to-branch",
      Hostname_str: "branch.example.com",
      Port_u32: 443,
      HubName_str: "BRANCH",
      AuthType_u32: 0, // anonymous
      Username_str: "",
    });
    setLink.mockResolvedValue({});
    const user = userEvent.setup();

    render(<Cascade hub="DEFAULT" />);
    await screen.findByText("to-branch");
    await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
    await user.click(await screen.findByRole("menuitem", { name: "Edit settings" }));

    const dialog = await screen.findByRole("dialog");
    await user.selectOptions(
      within(dialog).getByLabelText("Authentication method"),
      "RADIUS / NT domain (plain password)",
    );
    await user.type(within(dialog).getByLabelText("Username"), "newuser");
    await user.type(within(dialog).getByLabelText("Password"), "newpass");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    const sent = setLink.mock.calls[0][0];
    expect(sent.AuthType_u32).toBe(2);
    expect(sent.Username_str).toBe("newuser");
    expect(sent.PlainPassword_str).toBe("newpass");
  });

  it("rehashes the password when editing standard-password auth", async () => {
    enumLink.mockResolvedValue({ LinkList: [connectedLink] });
    getLink.mockResolvedValue({
      HubName_Ex_str: "DEFAULT",
      AccountName_utf: "to-branch",
      Hostname_str: "branch.example.com",
      Port_u32: 443,
      HubName_str: "BRANCH",
      AuthType_u32: 1, // SHA0 standard password
      Username_str: "alice",
      HashedPassword_bin: "MTIzNDU2Nzg5MDEyMzQ1Njc4OTA=", // 20 bytes, an existing secret
    });
    setLink.mockResolvedValue({});
    const user = userEvent.setup();

    render(<Cascade hub="DEFAULT" />);
    await screen.findByText("to-branch");
    await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
    await user.click(await screen.findByRole("menuitem", { name: "Edit settings" }));

    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText("Password"), "newsecret");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    const sent = setLink.mock.calls[0][0];
    expect(Array.from(sent.HashedPassword_bin)).toEqual(
      Array.from(hashSoftEtherPassword("alice", "newsecret")),
    );
  });

  it("keeps the existing password when the edit password is left blank", async () => {
    enumLink.mockResolvedValue({ LinkList: [connectedLink] });
    getLink.mockResolvedValue({
      HubName_Ex_str: "DEFAULT",
      AccountName_utf: "to-branch",
      Hostname_str: "branch.example.com",
      Port_u32: 443,
      HubName_str: "BRANCH",
      AuthType_u32: 2, // plain password
      Username_str: "bob",
      PlainPassword_str: "keepme",
    });
    setLink.mockResolvedValue({});
    const user = userEvent.setup();

    render(<Cascade hub="DEFAULT" />);
    await screen.findByText("to-branch");
    await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
    await user.click(await screen.findByRole("menuitem", { name: "Edit settings" }));

    const dialog = await screen.findByRole("dialog");
    // Change only the destination host; leave the password blank.
    const hostField = within(dialog).getByLabelText("Destination server host");
    await user.clear(hostField);
    await user.type(hostField, "new.example.com");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    const sent = setLink.mock.calls[0][0];
    expect(sent.PlainPassword_str).toBe("keepme");
    expect(sent.Hostname_str).toBe("new.example.com");
  });

  it("edits server-certificate verification and pinned certificate", async () => {
    enumLink.mockResolvedValue({ LinkList: [connectedLink] });
    getLink.mockResolvedValue({
      HubName_Ex_str: "DEFAULT",
      AccountName_utf: "to-branch",
      Hostname_str: "branch.example.com",
      Port_u32: 443,
      HubName_str: "BRANCH",
      AuthType_u32: 0,
      Username_str: "",
      CheckServerCert_bool: false,
      ServerCert_bin: "",
      MaxConnection_u32: 0,
      AdditionalConnectionInterval_u32: 0,
      ConnectionDisconnectSpan_u32: 0,
      ProxyType_u32: 1,
      ProxyName_str: "",
      ProxyPort_u32: 0,
    });
    setLink.mockResolvedValue({});
    const user = userEvent.setup();

    render(<Cascade hub="DEFAULT" />);
    await screen.findByText("to-branch");
    await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
    await user.click(await screen.findByRole("menuitem", { name: "Edit settings" }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("button", { name: "Save" })).toBeDisabled();
    await user.click(
      within(dialog).getByLabelText("Always verify the destination server certificate"),
    );
    const fileInput = dialog.querySelector('input[type="file"]') as HTMLInputElement;
    await user.upload(
      fileInput,
      new File([SELF_SIGNED_CERT_DER()], "server.cer", { type: "application/x-x509-ca-cert" }),
    );
    await within(dialog).findByRole("button", { name: "View pinned certificate" });
    const save = within(dialog).getByRole("button", { name: "Save" });
    expect(save).toBeEnabled();
    await user.click(save);

    const sent = setLink.mock.calls[0][0];
    expect(sent.CheckServerCert_bool).toBe(true);
    expect(sent.ServerCert_bin).toBeInstanceOf(Uint8Array);
  });

  it("removes an existing pinned server certificate when editing", async () => {
    enumLink.mockResolvedValue({ LinkList: [connectedLink] });
    getLink.mockResolvedValue({
      HubName_Ex_str: "DEFAULT",
      AccountName_utf: "to-branch",
      Hostname_str: "branch.example.com",
      Port_u32: 443,
      HubName_str: "BRANCH",
      AuthType_u32: 0,
      Username_str: "",
      CheckServerCert_bool: true,
      ServerCert_bin: SELF_SIGNED_CERT_B64,
      MaxConnection_u32: 0,
      AdditionalConnectionInterval_u32: 0,
      ConnectionDisconnectSpan_u32: 0,
      ProxyType_u32: 1,
      ProxyName_str: "",
      ProxyPort_u32: 0,
    });
    setLink.mockResolvedValue({});
    const user = userEvent.setup();

    render(<Cascade hub="DEFAULT" />);
    await screen.findByText("to-branch");
    await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
    await user.click(await screen.findByRole("menuitem", { name: "Edit settings" }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("button", { name: "Save" })).toBeDisabled();
    await user.click(within(dialog).getByRole("button", { name: "Remove pinned certificate" }));
    const save = within(dialog).getByRole("button", { name: "Save" });
    expect(save).toBeEnabled();
    await user.click(save);

    const sent = setLink.mock.calls[0][0];
    expect(sent.ServerCert_bin).toBeInstanceOf(Uint8Array);
    expect(sent.ServerCert_bin).toHaveLength(0);
  });

  it("enables save after changing an existing cascade username", async () => {
    enumLink.mockResolvedValue({ LinkList: [connectedLink] });
    getLink.mockResolvedValue({
      HubName_Ex_str: "DEFAULT",
      AccountName_utf: "to-branch",
      Hostname_str: "branch.example.com",
      Port_u32: 443,
      HubName_str: "BRANCH",
      AuthType_u32: 2,
      Username_str: "bob",
      PlainPassword_str: "secret",
      CheckServerCert_bool: false,
      ServerCert_bin: "",
    });
    setLink.mockResolvedValue({});
    const user = userEvent.setup();

    render(<Cascade hub="DEFAULT" />);
    await screen.findByText("to-branch");
    await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
    await user.click(await screen.findByRole("menuitem", { name: "Edit settings" }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("button", { name: "Save" })).toBeDisabled();
    const username = within(dialog).getByLabelText("Username");
    await user.clear(username);
    await user.type(username, "alice");
    const save = within(dialog).getByRole("button", { name: "Save" });
    expect(save).toBeEnabled();
    await user.click(save);

    const sent = setLink.mock.calls[0][0];
    expect(sent.Username_str).toBe("alice");
    expect(sent.PlainPassword_str).toBe("secret");
  });

  it("does not decode standard-password hashes when they have already been returned as bytes", async () => {
    enumLink.mockResolvedValue({ LinkList: [connectedLink] });
    getLink.mockResolvedValue({
      HubName_Ex_str: "DEFAULT",
      AccountName_utf: "to-branch",
      Hostname_str: "branch.example.com",
      Port_u32: 443,
      HubName_str: "BRANCH",
      AuthType_u32: 1,
      Username_str: "bob",
      HashedPassword_bin: "MTIzNDU2Nzg5MDEyMzQ1Njc4OTA=",
      PlainPassword_str: "",
      CheckServerCert_bool: false,
      ServerCert_bin: "",
    });
    setLink.mockResolvedValue({});
    const user = userEvent.setup();

    render(<Cascade hub="DEFAULT" />);
    await screen.findByText("to-branch");
    await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
    await user.click(await screen.findByRole("menuitem", { name: "Edit settings" }));

    const dialog = await screen.findByRole("dialog");
    const save = within(dialog).getByRole("button", { name: "Save" });
    const username = within(dialog).getByLabelText("Username");

    expect(save).toBeDisabled();
    await user.clear(username);
    await user.type(username, "alice");
    expect(save).toBeEnabled();
    await user.clear(username);
    await user.type(username, "bob");
    expect(save).toBeDisabled();
    await user.clear(username);
    await user.type(username, "alice");
    expect(save).toBeEnabled();
    await user.click(save);

    const sent = setLink.mock.calls[0][0];
    expect(sent.Username_str).toBe("alice");
    expect(Array.from(sent.HashedPassword_bin)).toEqual(
      Array.from(new TextEncoder().encode("12345678901234567890")),
    );
  });

  it("does not decode certificate payloads when they are already returned as bytes", async () => {
    enumLink.mockResolvedValue({ LinkList: [connectedLink] });
    getLink.mockResolvedValue({
      HubName_Ex_str: "DEFAULT",
      AccountName_utf: "to-branch",
      Hostname_str: "branch.example.com",
      Port_u32: 443,
      HubName_str: "BRANCH",
      AuthType_u32: 3,
      Username_str: "bob",
      ClientX_bin: SELF_SIGNED_CERT_B64,
      ClientK_bin: "AQIDBA==",
      PlainPassword_str: "",
      HashedPassword_bin: "",
      CheckServerCert_bool: false,
      ServerCert_bin: "",
    });
    setLink.mockResolvedValue({});
    const user = userEvent.setup();

    render(<Cascade hub="DEFAULT" />);
    await screen.findByText("to-branch");
    await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
    await user.click(await screen.findByRole("menuitem", { name: "Edit settings" }));

    const dialog = await screen.findByRole("dialog");
    const save = within(dialog).getByRole("button", { name: "Save" });
    const username = within(dialog).getByLabelText("Username");

    expect(save).toBeDisabled();
    await user.clear(username);
    await user.type(username, "alice");
    expect(save).toBeEnabled();
    await user.click(save);

    const sent = setLink.mock.calls[0][0];
    expect(sent.Username_str).toBe("alice");
    expect(Array.from(sent.ClientX_bin)).toEqual(Array.from(SELF_SIGNED_CERT_DER()));
    expect(Array.from(sent.ClientK_bin)).toEqual([1, 2, 3, 4]);
  });

  it("applies advanced tuning options on create", async () => {
    enumLink.mockResolvedValue({ LinkList: [] });
    createLink.mockResolvedValue({});
    const user = userEvent.setup();

    render(<Cascade hub="DEFAULT" />);
    await screen.findByText("No cascade connections");
    await user.click(screen.getAllByRole("button", { name: /new cascade/i })[0]);

    const dialog = await screen.findByRole("dialog");
    fillCommonFields(dialog);
    await user.click(within(dialog).getByRole("button", { name: /advanced settings/i }));

    const maxConn = within(dialog).getByLabelText("Number of TCP connections");
    expect(maxConn).toHaveValue(8);
    expect(within(dialog).getByLabelText("No adjustments of routing table")).toBeChecked();
    await user.clear(maxConn);
    await user.type(maxConn, "4");
    await user.click(within(dialog).getByLabelText("Compress the data"));
    await user.click(within(dialog).getByLabelText("Encrypt the VPN communication")); // default on -> off
    await user.click(within(dialog).getByLabelText("No adjustments of routing table"));
    await user.click(within(dialog).getByRole("button", { name: "Create" }));

    const sent = createLink.mock.calls[0][0];
    expect(sent.MaxConnection_u32).toBe(4);
    expect(sent.UseCompress_bool).toBe(true);
    expect(sent.UseEncrypt_bool).toBe(false);
    expect(sent.NoRoutingTracking_bool).toBe(false);
  });

  it("blocks half-duplex when only one TCP connection is selected", async () => {
    enumLink.mockResolvedValue({ LinkList: [] });
    const user = userEvent.setup();

    render(<Cascade hub="DEFAULT" />);
    await screen.findByText("No cascade connections");
    await user.click(screen.getAllByRole("button", { name: /new cascade/i })[0]);

    const dialog = await screen.findByRole("dialog");
    fillCommonFields(dialog);
    await user.click(within(dialog).getByRole("button", { name: /advanced settings/i }));

    const maxConn = within(dialog).getByLabelText("Number of TCP connections");
    await user.clear(maxConn);
    await user.type(maxConn, "1");
    await user.click(
      within(dialog).getByLabelText("Use half-duplex mode (with multiple connections)"),
    );

    expect(within(dialog).getByRole("button", { name: "Create" })).toBeDisabled();
  });

  it("edits advanced tuning options", async () => {
    enumLink.mockResolvedValue({ LinkList: [connectedLink] });
    getLink.mockResolvedValue({
      HubName_Ex_str: "DEFAULT",
      AccountName_utf: "to-branch",
      Hostname_str: "branch.example.com",
      Port_u32: 443,
      HubName_str: "BRANCH",
      AuthType_u32: 0,
      MaxConnection_u32: 1,
      UseEncrypt_bool: true,
      UseCompress_bool: false,
      NoRoutingTracking_bool: true,
    });
    setLink.mockResolvedValue({});
    const user = userEvent.setup();

    render(<Cascade hub="DEFAULT" />);
    await screen.findByText("to-branch");
    await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
    await user.click(await screen.findByRole("menuitem", { name: "Edit settings" }));

    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: /advanced settings/i }));
    const maxConn = within(dialog).getByLabelText("Number of TCP connections");
    await user.clear(maxConn);
    await user.type(maxConn, "8");
    await user.click(within(dialog).getByLabelText("No adjustments of routing table"));
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    expect(setLink.mock.calls[0][0].MaxConnection_u32).toBe(8);
    expect(setLink.mock.calls[0][0].NoRoutingTracking_bool).toBe(false);
  });

  it("creates a cascade through an HTTP proxy", async () => {
    enumLink.mockResolvedValue({ LinkList: [] });
    createLink.mockResolvedValue({});
    const user = userEvent.setup();

    render(<Cascade hub="DEFAULT" />);
    await screen.findByText("No cascade connections");
    await user.click(screen.getAllByRole("button", { name: /new cascade/i })[0]);

    const dialog = await screen.findByRole("dialog");
    fillCommonFields(dialog);
    await user.click(within(dialog).getByRole("button", { name: /^proxy$/i }));
    await user.selectOptions(within(dialog).getByLabelText("Proxy type"), "HTTP proxy");
    await user.type(within(dialog).getByLabelText("Proxy host"), "proxy.example.com");
    await user.type(within(dialog).getByLabelText("Proxy port"), "8080");
    await user.click(within(dialog).getByRole("button", { name: "Create" }));

    const sent = createLink.mock.calls[0][0];
    expect(sent.ProxyType_u32).toBe(1); // HTTP
    expect(sent.ProxyName_str).toBe("proxy.example.com");
    expect(sent.ProxyPort_u32).toBe(8080);
  });

  it("blocks create when a proxy is selected without a host", async () => {
    enumLink.mockResolvedValue({ LinkList: [] });
    const user = userEvent.setup();

    render(<Cascade hub="DEFAULT" />);
    await screen.findByText("No cascade connections");
    await user.click(screen.getAllByRole("button", { name: /new cascade/i })[0]);

    const dialog = await screen.findByRole("dialog");
    fillCommonFields(dialog);
    await user.click(within(dialog).getByRole("button", { name: /^proxy$/i }));
    await user.selectOptions(within(dialog).getByLabelText("Proxy type"), "SOCKS proxy");

    // Host/port missing: Create disabled.
    expect(within(dialog).getByRole("button", { name: "Create" })).toBeDisabled();
  });

  it("edits proxy settings", async () => {
    enumLink.mockResolvedValue({ LinkList: [connectedLink] });
    getLink.mockResolvedValue({
      HubName_Ex_str: "DEFAULT",
      AccountName_utf: "to-branch",
      Hostname_str: "branch.example.com",
      Port_u32: 443,
      HubName_str: "BRANCH",
      AuthType_u32: 0,
      ProxyType_u32: 0,
    });
    setLink.mockResolvedValue({});
    const user = userEvent.setup();

    render(<Cascade hub="DEFAULT" />);
    await screen.findByText("to-branch");
    await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
    await user.click(await screen.findByRole("menuitem", { name: "Edit settings" }));

    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: /^proxy$/i }));
    await user.selectOptions(within(dialog).getByLabelText("Proxy type"), "HTTP proxy");
    await user.type(within(dialog).getByLabelText("Proxy host"), "p.example.com");
    await user.type(within(dialog).getByLabelText("Proxy port"), "3128");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    const sent = setLink.mock.calls[0][0];
    expect(sent.ProxyType_u32).toBe(1);
    expect(sent.ProxyName_str).toBe("p.example.com");
    expect(sent.ProxyPort_u32).toBe(3128);
  });

  it("edits the security policy of a cascade", async () => {
    enumLink.mockResolvedValue({ LinkList: [connectedLink] });
    getLink.mockResolvedValue({
      HubName_Ex_str: "DEFAULT",
      AccountName_utf: "to-branch",
      Hostname_str: "branch.example.com",
      Port_u32: 443,
      HubName_str: "BRANCH",
      AuthType_u32: 0,
      "policy:Access_bool": true,
      "policy:NoBridge_bool": false,
      "policy:Ver3_bool": true,
    });
    setLink.mockResolvedValue({});
    const user = userEvent.setup();

    render(<Cascade hub="DEFAULT" />);
    await screen.findByText("to-branch");
    await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
    await user.click(await screen.findByRole("menuitem", { name: "Edit settings" }));

    await user.click(await screen.findByRole("button", { name: "Edit security policy" }));
    expect(await screen.findByText("Cascade security policy")).toBeInTheDocument();
    expect(
      screen.queryByRole("switch", { name: /apply a security policy/i }),
    ).not.toBeInTheDocument();
    await user.click(await screen.findByRole("switch", { name: "Deny bridge operation" }));
    await user.click(screen.getByRole("button", { name: "Apply" }));

    // Back on the edit modal, save.
    await user.click(await screen.findByRole("button", { name: "Save" }));

    const sent = setLink.mock.calls[0][0];
    expect(sent["policy:Access_bool"]).toBe(true);
    expect(sent["policy:NoBridge_bool"]).toBe(true);
    expect(sent["policy:Ver3_bool"]).toBe(true);
  });

  it("sets an online cascade offline", async () => {
    enumLink.mockResolvedValue({ LinkList: [connectedLink] });
    setLinkOffline.mockResolvedValue({});
    const user = userEvent.setup();

    render(<Cascade hub="DEFAULT" />);
    await screen.findByText("to-branch");
    await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
    await user.click(await screen.findByRole("menuitem", { name: "Set offline" }));

    expect(setLinkOffline).toHaveBeenCalledOnce();
    expect(setLinkOffline.mock.calls[0][0]).toMatchObject({
      HubName_str: "DEFAULT",
      AccountName_utf: "to-branch",
    });
  });

  it("preserves operation errors during background refreshes", async () => {
    enumLink.mockResolvedValue({
      LinkList: [{ ...connectedLink, Connected_bool: false, LastError_u32: 0 }],
    });
    setLinkOffline.mockRejectedValue(new Error("offline failed"));
    const user = userEvent.setup();

    render(<Cascade hub="DEFAULT" />);
    await screen.findByText("Connecting");
    await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
    await user.click(await screen.findByRole("menuitem", { name: "Set offline" }));

    expect(await screen.findByText("Error: offline failed")).toBeInTheDocument();
    expect(await runTransitionRefresh("DEFAULT:to-branch")).toBe(false);
    expect(screen.getByText("Error: offline failed")).toBeInTheDocument();
  });

  it("sets an offline cascade online", async () => {
    enumLink.mockResolvedValue({
      LinkList: [{ ...connectedLink, Online_bool: false, Connected_bool: false }],
    });
    setLinkOnline.mockResolvedValue({});
    const user = userEvent.setup();

    render(<Cascade hub="DEFAULT" />);
    await screen.findByText("to-branch");
    await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
    await user.click(await screen.findByRole("menuitem", { name: "Set online" }));

    expect(setLinkOnline).toHaveBeenCalledOnce();
    expect(setLinkOnline.mock.calls[0][0]).toMatchObject({
      HubName_str: "DEFAULT",
      AccountName_utf: "to-branch",
    });
  });

  it("inspects and edits an existing cascade, preserving auth on save", async () => {
    enumLink.mockResolvedValue({ LinkList: [connectedLink] });
    getLink.mockResolvedValue({
      HubName_Ex_str: "DEFAULT",
      AccountName_utf: "to-branch",
      Hostname_str: "branch.example.com",
      Port_u32: 443,
      HubName_str: "BRANCH",
      AuthType_u32: 2, // PlainPassword (RADIUS/NT)
      Username_str: "bob",
      PlainPassword_str: "secret",
      CheckServerCert_bool: false,
      ProxyType_u32: 0,
      MaxConnection_u32: 1,
      UseEncrypt_bool: true,
      UseCompress_bool: false,
      HashedPassword_bin: "",
      ClientX_bin: "",
      ClientK_bin: "",
      ServerCert_bin: "",
    });
    setLink.mockResolvedValue({});
    const user = userEvent.setup();

    render(<Cascade hub="DEFAULT" />);
    await screen.findByText("to-branch");
    await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
    await user.click(await screen.findByRole("menuitem", { name: "Edit settings" }));

    const dialog = await screen.findByRole("dialog");
    // Auth is now editable and prefilled from GetLink.
    expect(within(dialog).getByLabelText("Authentication method")).toHaveValue("2"); // PlainPassword
    expect(within(dialog).getByLabelText("Username")).toHaveValue("bob");

    const hostField = within(dialog).getByLabelText("Destination server host");
    await user.clear(hostField);
    await user.type(hostField, "new.example.com");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    expect(getLink.mock.calls[0][0]).toMatchObject({
      HubName_Ex_str: "DEFAULT",
      AccountName_utf: "to-branch",
    });
    const sent = setLink.mock.calls[0][0];
    expect(sent.Hostname_str).toBe("new.example.com");
    expect(sent.HubName_Ex_str).toBe("DEFAULT");
    // Auth preserved by round-tripping the full object.
    expect(sent.AuthType_u32).toBe(2);
    expect(sent.Username_str).toBe("bob");
    expect(sent.PlainPassword_str).toBe("secret");
  });

  it("opens the connection status modal", async () => {
    enumLink.mockResolvedValue({ LinkList: [connectedLink] });
    getLinkStatus.mockResolvedValue({
      Connected_bool: true,
      ServerName_str: "branch.example.com",
      ServerPort_u32: 443,
    });
    const user = userEvent.setup();

    render(<Cascade hub="DEFAULT" />);
    await screen.findByText("to-branch");
    await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
    await user.click(await screen.findByRole("menuitem", { name: "Connection status" }));

    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("branch.example.com")).toBeInTheDocument();
    expect(getLinkStatus.mock.calls[0][0]).toMatchObject({
      HubName_Ex_str: "DEFAULT",
      AccountName_utf: "to-branch",
    });
  });

  it("refreshes an open connection status while it is connecting", async () => {
    enumLink.mockResolvedValue({ LinkList: [connectedLink] });
    getLinkStatus
      .mockResolvedValueOnce({
        Connected_bool: false,
        ServerName_str: "connecting.example.com",
      })
      .mockRejectedValueOnce(new Error("temporary status failure"))
      .mockResolvedValue({
        Connected_bool: true,
        ServerName_str: "connected.example.com",
      });
    const user = userEvent.setup();

    render(<Cascade hub="DEFAULT" />);
    await screen.findByText("to-branch");
    await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
    await user.click(await screen.findByRole("menuitem", { name: "Connection status" }));

    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("connecting.example.com")).toBeInTheDocument();
    await expect(runTransitionRefresh("DEFAULT:to-branch")).rejects.toThrow(
      "temporary status failure",
    );
    expect(within(dialog).getByText("Error: temporary status failure")).toBeInTheDocument();
    expect(await runTransitionRefresh("DEFAULT:to-branch")).toBe(true);
    expect(within(dialog).getByText("connected.example.com")).toBeInTheDocument();
    expect(getLinkStatus).toHaveBeenCalledTimes(3);
  });

  it("deletes a cascade after confirmation", async () => {
    enumLink.mockResolvedValue({ LinkList: [connectedLink] });
    deleteLink.mockResolvedValue({});
    const user = userEvent.setup();

    render(<Cascade hub="DEFAULT" />);
    await screen.findByText("to-branch");
    await user.click(await screen.findByRole("button", { name: /kebab toggle/i }));
    await user.click(await screen.findByRole("menuitem", { name: "Delete" }));

    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));

    expect(deleteLink).toHaveBeenCalledOnce();
    expect(deleteLink.mock.calls[0][0]).toMatchObject({
      HubName_str: "DEFAULT",
      AccountName_utf: "to-branch",
    });
  });
});
