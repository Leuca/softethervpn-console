import * as React from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import forge from "node-forge";
import { type Mock, beforeEach, describe, expect, it, vi } from "vitest";
import { EncryptionNetwork } from "./EncryptionAndNetwork";
import { api } from "@app/utils/vpnrpc_settings";
import { CASCADE_PKCS12_ARCHIVE, PKCS12_ARCHIVE, PKCS12_PASSWORD } from "@app/utils/pkcs12.fixture";

vi.mock("@app/utils/vpnrpc_settings", () => ({
  api: {
    SetServerPassword: vi.fn(),
    GetServerCert: vi.fn(),
    CallAsync: vi.fn(),
    SetServerCert: vi.fn(),
    RegenerateServerCert: vi.fn(),
    GetServerCipher: vi.fn(),
    SetServerCipher: vi.fn(),
    GetKeep: vi.fn(),
    SetKeep: vi.fn(),
    GetSysLog: vi.fn(),
    SetSysLog: vi.fn(),
    GetSpecialListener: vi.fn(),
    SetSpecialListener: vi.fn(),
  },
}));

const m = (name: keyof typeof api) => api[name] as unknown as Mock;

const card = (title: string) => screen.getByText(title).closest(".pf-v6-c-card") as HTMLElement;
const pkcs12File = (name = "server.p12", type = "application/x-pkcs12") =>
  new File([PKCS12_ARCHIVE().buffer as ArrayBuffer], name, { type });

const setup = () => {
  m("CallAsync").mockResolvedValue({ Cert_bin: "" });
  m("GetServerCipher").mockResolvedValue({ String_str: "AES256-GCM-SHA384" });
  m("GetKeep").mockResolvedValue({
    UseKeepConnect_bool: false,
    KeepConnectHost_str: "keepalive.softether.org",
    KeepConnectPort_u32: 80,
    KeepConnectProtocol_u32: 0,
    KeepConnectInterval_u32: 50,
  });
  m("GetSysLog").mockResolvedValue({ SaveType_u32: 0, Hostname_str: "", Port_u32: 514 });
  m("GetSpecialListener").mockResolvedValue({
    VpnOverIcmpListener_bool: false,
    VpnOverDnsListener_bool: false,
  });
};

describe("EncryptionNetwork", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setup();
  });

  it("keeps replacement available without requesting a key pair on older servers", async () => {
    m("CallAsync")
      .mockRejectedValueOnce(new Error("Not supported"))
      .mockRejectedValueOnce(new Error("Viewer refresh unavailable"));
    m("RegenerateServerCert")
      .mockRejectedValueOnce(new Error("Permission denied"))
      .mockResolvedValue({});
    const user = userEvent.setup();
    render(<EncryptionNetwork />);
    expect(await screen.findByText(/Public certificate unavailable/)).toBeVisible();
    expect(screen.getByRole("button", { name: "View current certificate" })).toBeDisabled();
    const replace = async () => {
      await user.click(screen.getByRole("button", { name: "Regenerate self-signed certificate" }));
      await user.type(screen.getByLabelText("Common name"), "vpn.example.com");
      await user.click(screen.getByRole("button", { name: "Continue" }));
      await user.click(screen.getByRole("button", { name: "Replace certificate" }));
    };
    await replace();
    expect(await screen.findByText(/Permission denied/)).toBeVisible();
    expect(screen.getByText(/Public certificate unavailable/)).toBeVisible();
    await replace();
    expect(await screen.findByText(/Viewer refresh unavailable/)).toBeVisible();
    expect(screen.getByText(/Public certificate unavailable/)).toBeVisible();
    expect(screen.queryByText(/Certificate operation failed/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Permission denied/)).not.toBeInTheDocument();
    expect(api.RegenerateServerCert).toHaveBeenCalledTimes(2);
    expect(api.CallAsync).toHaveBeenCalledWith("GetServerPublicCert", {});
    expect(api.GetServerCert).not.toHaveBeenCalled();
  });

  it("changes the administrator password once the confirmation matches", async () => {
    m("SetServerPassword").mockResolvedValue({});
    const user = userEvent.setup();
    render(<EncryptionNetwork />);

    const pw = card("Server administrator password");
    const changePassword = within(pw).getByRole("button", { name: "Change password" });
    expect(changePassword).toBeDisabled();

    await user.type(within(pw).getByLabelText("New password"), "s3cret");
    expect(changePassword).toBeDisabled();

    await user.type(within(pw).getByLabelText("Confirm password"), "nope");
    expect(within(pw).getByText("The passwords do not match.")).toBeInTheDocument();
    expect(changePassword).toBeDisabled();

    await user.clear(within(pw).getByLabelText("Confirm password"));
    await user.type(within(pw).getByLabelText("Confirm password"), "s3cret");
    expect(changePassword).toBeEnabled();
    await user.click(changePassword);

    await waitFor(() => expect(m("SetServerPassword")).toHaveBeenCalledTimes(1));
    expect(m("SetServerPassword").mock.calls[0][0].PlainTextPassword_str).toBe("s3cret");
  });

  it("saves the selected cipher", async () => {
    m("SetServerCipher").mockResolvedValue({});
    const user = userEvent.setup();
    render(<EncryptionNetwork />);

    const c = card("Encryption algorithm");
    expect(await within(c).findByLabelText("Cipher")).toHaveValue("AES256-GCM-SHA384");
    await user.selectOptions(within(c).getByLabelText("Cipher"), "ECDHE-RSA-CHACHA20-POLY1305");
    await user.click(within(c).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(m("SetServerCipher")).toHaveBeenCalledTimes(1));
    expect(m("SetServerCipher").mock.calls[0][0].String_str).toBe("ECDHE-RSA-CHACHA20-POLY1305");
  });

  it("enables and saves keep-alive", async () => {
    m("SetKeep").mockResolvedValue({});
    const user = userEvent.setup();
    render(<EncryptionNetwork />);

    const c = card("Keep alive internet connection");
    await within(c).findByRole("switch");
    // host disabled until enabled
    expect(within(c).getByLabelText("Keep-alive host name")).toBeDisabled();
    await user.click(within(c).getByRole("switch"));
    expect(within(c).getByLabelText("Keep-alive host name")).toBeEnabled();
    await user.click(within(c).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(m("SetKeep")).toHaveBeenCalledTimes(1));
    expect(m("SetKeep").mock.calls[0][0].UseKeepConnect_bool).toBe(true);
  });

  it("saves the syslog save type", async () => {
    m("SetSysLog").mockResolvedValue({});
    const user = userEvent.setup();
    render(<EncryptionNetwork />);

    const c = card("Syslog");
    await within(c).findByLabelText("Syslog save type");
    await user.selectOptions(within(c).getByLabelText("Syslog save type"), "2");
    await user.type(within(c).getByLabelText("Syslog host name"), "logs.example.com");
    await user.click(within(c).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(m("SetSysLog")).toHaveBeenCalledTimes(1));
    expect(m("SetSysLog").mock.calls[0][0].SaveType_u32).toBe(2);
  });

  it("blocks saving syslog with an empty host and defaults the port to 514", async () => {
    // server returns an enabled save type with no host and port 0
    m("GetSysLog").mockResolvedValue({ SaveType_u32: 1, Hostname_str: "", Port_u32: 0 });
    m("SetSysLog").mockResolvedValue({});
    const user = userEvent.setup();
    render(<EncryptionNetwork />);

    const c = card("Syslog");
    // port 0 was seeded to the standard 514
    expect(await within(c).findByLabelText("Syslog port")).toHaveValue(514);
    // empty host: error shown and Save disabled
    expect(within(c).getByText("Enter the syslog server host name.")).toBeInTheDocument();
    expect(within(c).getByRole("button", { name: "Save" })).toBeDisabled();

    await user.type(within(c).getByLabelText("Syslog host name"), "logs.example.com");
    expect(within(c).getByRole("button", { name: "Save" })).toBeEnabled();
    await user.click(within(c).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(m("SetSysLog")).toHaveBeenCalledTimes(1));
    const sent = m("SetSysLog").mock.calls[0][0];
    expect(sent.Hostname_str).toBe("logs.example.com");
    expect(sent.Port_u32).toBe(514);
  });

  it("toggles and saves VPN over ICMP/DNS", async () => {
    m("SetSpecialListener").mockResolvedValue({});
    const user = userEvent.setup();
    render(<EncryptionNetwork />);

    const c = card("VPN over ICMP / DNS");
    await user.click(await within(c).findByRole("switch", { name: /VPN over ICMP/i }));
    await user.click(within(c).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(m("SetSpecialListener")).toHaveBeenCalledTimes(1));
    expect(m("SetSpecialListener").mock.calls[0][0].VpnOverIcmpListener_bool).toBe(true);
  });

  it("replaces the server certificate only after explicit confirmation", async () => {
    m("RegenerateServerCert").mockResolvedValue({});
    const user = userEvent.setup();
    render(<EncryptionNetwork />);

    const c = card("Server SSL certificate");
    await user.click(await within(c).findByRole("button", { name: /Regenerate self-signed/i }));
    const commonName = await screen.findByLabelText("Common name");
    const continueButton = () => screen.getByRole("button", { name: "Continue" });
    expect(continueButton()).toBeDisabled();
    await user.type(commonName, " vpn.example.com ");
    await user.dblClick(continueButton());
    expect(screen.getByRole("dialog", { name: /replace certificate/i })).toBeVisible();
    expect(screen.getByText(/clients that pin or trust/i)).toBeVisible();
    expect(screen.getByText("vpn.example.com")).toBeVisible();
    expect(m("RegenerateServerCert")).not.toHaveBeenCalled();

    expect(screen.getByRole("button", { name: "Back" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(screen.getByLabelText("Common name")).toHaveValue(" vpn.example.com ");
    expect(m("RegenerateServerCert")).not.toHaveBeenCalled();

    await user.click(continueButton());
    await user.click(screen.getByRole("button", { name: "Replace certificate" }));

    await waitFor(() => expect(m("RegenerateServerCert")).toHaveBeenCalledTimes(1));
    expect(m("RegenerateServerCert").mock.calls[0][0].StrValue_str).toBe("vpn.example.com");
  });

  it("rejects a 65-character CN and opens confirmation on Enter at 64", async () => {
    const user = userEvent.setup();
    render(<EncryptionNetwork />);

    await user.click(await screen.findByRole("button", { name: /regenerate self-signed/i }));
    const commonName = screen.getByLabelText("Common name");
    const cn64 = "a".repeat(52) + ".example.com";
    await user.type(commonName, cn64 + "m");
    expect(commonName).toHaveAccessibleDescription(/use 64 characters or fewer/i);
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("button", { name: "Replace certificate" })).not.toBeInTheDocument();

    await user.keyboard("{Backspace}");
    expect(commonName).toHaveValue(cn64);
    expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("dialog", { name: /replace certificate/i })).toBeVisible();
    expect(screen.getByText(cn64)).toBeVisible();
    expect(m("RegenerateServerCert")).not.toHaveBeenCalled();
  });

  it("sends only current file reads, including after a key replacement fails", async () => {
    const reads = new Map<string, FileReader>();
    const spy = vi.spyOn(FileReader.prototype, "readAsArrayBuffer").mockImplementation(function (
      this: FileReader,
      file: Blob,
    ) {
      reads.set((file as File).name, this);
    });
    const finish = async (name: string, value?: number) => {
      const reader = reads.get(name)!;
      await act(async () => {
        if (value !== undefined)
          Object.defineProperty(reader, "result", { value: Uint8Array.of(value).buffer });
        reader.dispatchEvent(new Event(value === undefined ? "error" : "load"));
      });
    };
    try {
      m("SetServerCert").mockResolvedValue({});
      const user = userEvent.setup();
      render(<EncryptionNetwork />);
      const c = card("Server SSL certificate");
      await within(c).findByLabelText("Certificate or PKCS #12 file name");
      const [cert, key] = Array.from(c.querySelectorAll<HTMLInputElement>('input[type="file"]'));
      const submit = within(c).getByRole("button", { name: "Import certificate" });
      const upload = (input: HTMLInputElement, name: string) =>
        user.upload(input, new File(["test"], name));
      await upload(cert, "old.pem");
      await upload(cert, "current.pem");
      await finish("current.pem", 1);
      await finish("old.pem", 2);
      await upload(key, "first.key");
      await finish("first.key", 3);
      expect(submit).toBeEnabled();
      await upload(key, "broken.key");
      expect(submit).toBeDisabled();
      await finish("broken.key");
      expect(submit).toBeDisabled();
      await upload(key, "slow.key");
      await upload(key, "current.key");
      await finish("current.key", 4);
      await finish("slow.key", 5);
      expect(m("SetServerCert")).not.toHaveBeenCalled();
      await user.click(submit);
      expect(m("SetServerCert")).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          Cert_bin: Uint8Array.of(1),
          Key_bin: Uint8Array.of(4),
        }),
      );
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    ["server.der", "application/octet-stream"],
    ["certificate", "application/pkix-cert"],
  ])("reports rejected files and accepts DER by extension or MIME: %s", async (name, type) => {
    const pfx = forge.pkcs12.pkcs12FromAsn1(
      forge.asn1.fromDer(Buffer.from(CASCADE_PKCS12_ARCHIVE()).toString("binary")),
      false,
      PKCS12_PASSWORD,
    );
    const { certBag, pkcs8ShroudedKeyBag } = forge.pki.oids;
    const cert = pfx.getBags({ bagType: certBag })[certBag]![0].cert!;
    const key = pfx.getBags({ bagType: pkcs8ShroudedKeyBag })[pkcs8ShroudedKeyBag]![0].key!;
    const der = Uint8Array.from(
      forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes(),
      (c) => c.charCodeAt(0),
    );
    const keyPem = forge.pki.privateKeyToPem(key);
    const user = userEvent.setup({ applyAccept: false });
    m("SetServerCert").mockResolvedValue({});
    render(<EncryptionNetwork />);
    const c = card("Server SSL certificate");
    await within(c).findByLabelText("Certificate or PKCS #12 file name");
    const [certInput, keyInput] = Array.from(
      c.querySelectorAll<HTMLInputElement>('input[type="file"]'),
    );
    await user.upload(
      certInput,
      new File(["not a certificate"], "wrong.txt", { type: "text/plain" }),
    );
    expect(await within(c).findByText(/Select one PEM or DER certificate/)).toBeVisible();
    const submit = within(c).getByRole("button", { name: "Import certificate" });
    expect(submit).toBeDisabled();
    expect(m("SetServerCert")).not.toHaveBeenCalled();
    await user.upload(certInput, new File([der], name, { type }));
    await user.upload(keyInput, new File([keyPem], "server.key"));
    await waitFor(() => expect(submit).toBeEnabled());
    await user.click(submit);
    expect(m("SetServerCert")).toHaveBeenCalledTimes(1);
    const sent = m("SetServerCert").mock.calls[0][0];
    expect(Array.from(sent.Cert_bin)).toEqual(Array.from(der));
    expect(new TextDecoder().decode(sent.Key_bin)).toBe(keyPem);
  });

  it.each([false, true])(
    "handles a failed file handle read (superseded: %s)",
    async (superseded) => {
      vi.stubGlobal("isSecureContext", true);
      try {
        m("SetServerCert").mockResolvedValue({});
        const user = userEvent.setup();
        render(<EncryptionNetwork />);
        const c = card("Server SSL certificate");
        await within(c).findByLabelText("Certificate or PKCS #12 file name");
        const input = c.querySelector<HTMLInputElement>('input[type="file"]')!;
        const submit = within(c).getByRole("button", { name: "Import certificate" });
        let fail!: () => void;
        const getFile = vi.fn(
          () =>
            new Promise<File>((_resolve, reject) => {
              fail = () => reject(new Error("File is no longer available"));
            }),
        );
        fireEvent.drop(input.parentElement!, {
          dataTransfer: {
            types: ["Files"],
            items: [
              {
                kind: "file",
                type: "application/pkcs12",
                getAsFileSystemHandle: async () => ({ getFile }),
              },
            ],
          },
        });
        await waitFor(() => expect(getFile).toHaveBeenCalledOnce());
        if (superseded) {
          await user.upload(input, pkcs12File());
          await user.type(
            await within(c).findByLabelText("PKCS #12 archive password"),
            PKCS12_PASSWORD,
          );
          await waitFor(() => expect(submit).toBeEnabled());
        }
        await act(async () => fail());
        if (superseded) {
          expect(
            within(c).queryByText("Could not read the certificate or PKCS #12 file."),
          ).not.toBeInTheDocument();
          await user.click(submit);
          await waitFor(() => expect(m("SetServerCert")).toHaveBeenCalledOnce());
        } else {
          expect(
            within(c).getByText("Could not read the certificate or PKCS #12 file."),
          ).toBeVisible();
          expect(submit).toBeDisabled();
          expect(m("SetServerCert")).not.toHaveBeenCalled();
        }
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it.each([
    ["server.p12", "application/x-pkcs12"],
    ["identity", "application/pkcs12"],
  ])("decrypts and imports %s as a PKCS #12 archive", async (name, type) => {
    m("SetServerCert").mockResolvedValue({});
    m("CallAsync")
      .mockResolvedValueOnce({ Cert_bin: "" })
      .mockRejectedValueOnce(new Error("Not supported"));
    const user = userEvent.setup();
    render(<EncryptionNetwork />);

    const c = card("Server SSL certificate");
    await within(c).findByLabelText("Certificate or PKCS #12 file name");
    const fileInput = c.querySelector('input[type="file"]') as HTMLInputElement;
    await user.upload(fileInput, pkcs12File(name, type));
    await user.type(within(c).getByLabelText("PKCS #12 archive password"), PKCS12_PASSWORD);

    const importButton = within(c).getByRole("button", { name: "Import certificate" });
    await waitFor(() => expect(importButton).toBeEnabled());
    await user.click(importButton);

    await waitFor(() => expect(m("SetServerCert")).toHaveBeenCalledTimes(1));
    const sent = m("SetServerCert").mock.calls[0][0];
    expect(new TextDecoder().decode(sent.Cert_bin)).toContain("BEGIN CERTIFICATE");
    expect(sent.Key_bin[0]).toBe(0x30);
    expect(() =>
      forge.pki.privateKeyFromAsn1(forge.asn1.fromDer(String.fromCharCode(...sent.Key_bin))),
    ).not.toThrow();
    expect(JSON.stringify(sent)).not.toContain(PKCS12_PASSWORD);
    expect(within(c).queryByLabelText("PKCS #12 archive password")).not.toBeInTheDocument();
    expect(await within(c).findByText(/Public certificate unavailable/)).toBeVisible();
    expect(within(c).queryByText(/Certificate operation failed/)).not.toBeInTheDocument();
  });
});
