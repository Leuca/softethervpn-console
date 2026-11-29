import { spawnSync } from "node:child_process";
import { createPrivateKey, createPublicKey, webcrypto, X509Certificate } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { generateClientCertificate, importPkcs12Certificate } from "./clientCertificate";
import { extractPkcs12KeyPair } from "./pkcs12";
import type { Pkcs12Request } from "./pkcs12.worker";
import { certificateBytesToDer, parseCertificate } from "./x509";

const commonName = '#Engineering "West"\\desk,OU=not-an-extra-field';
const password = " test identity only ";
const opensslAvailable = spawnSync("openssl", ["version"]).status === 0;

const terminateWorker = vi.fn();

// jsdom has no dedicated worker. Connect the real worker listener to a test message port.
let onRequest: EventListener;
const replies = vi.fn();
class WorkerMock {
  onmessage?: (event: MessageEvent) => void;
  terminate = terminateWorker;

  async postMessage(request: Pkcs12Request) {
    const port = vi.spyOn(globalThis, "postMessage").mockImplementation((data) => {
      replies(data);
      this.onmessage?.(new MessageEvent("message", { data }));
    });
    try {
      await onRequest(new MessageEvent("message", { data: request }));
    } finally {
      port.mockRestore();
    }
  }
}

function stubBrowser() {
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("Worker", WorkerMock);
}

describe("browser client certificate generation", () => {
  let identity: Awaited<ReturnType<typeof generateClientCertificate>>;
  let privateKeyPem: string;
  let archive: Uint8Array;

  beforeEach(() => {
    terminateWorker.mockClear();
    replies.mockClear();
    stubBrowser();
  });

  afterEach(() => vi.unstubAllGlobals());

  beforeAll(async () => {
    const register = vi.spyOn(globalThis, "addEventListener").mockImplementation(() => {});
    try {
      await import("./pkcs12.worker");
      onRequest = register.mock.calls.find(([type]) => type === "message")![1] as typeof onRequest;
    } finally {
      register.mockRestore();
    }
    stubBrowser();
    try {
      identity = await generateClientCertificate(commonName);
      privateKeyPem = await identity.exportUnencryptedPrivateKeyPem();
      archive = await identity.exportPkcs12(password);
    } finally {
      vi.unstubAllGlobals();
    }
  }, 15_000);

  it("round-trips the PEM certificate and PKCS #8 key", () => {
    const pemBytes = new TextEncoder().encode(identity.certificatePem);
    const parsed = parseCertificate(pemBytes);
    const cert = new X509Certificate(identity.certificatePem);
    const key = createPrivateKey(privateKeyPem);

    expect(certificateBytesToDer(pemBytes)).toEqual(identity.certificateDer);
    expect(parsed.subject.commonName).toBe(commonName);
    expect(parsed.issuer.commonName).toBe(commonName);
    expect(parsed.subject.organizationalUnit).toBe("");
    expect(parsed.isSelfIssued).toBe(true);
    expect(parsed.signatureAlgorithm).toBe("SHA-256");
    expect(parsed.notAfter).toEqual(identity.expiresAt);
    expect(parsed.notAfter.getTime() - parsed.notBefore.getTime()).toBe(365 * 24 * 60 * 60 * 1000);
    expect(cert.verify(cert.publicKey)).toBe(true);
    expect(cert.ca).toBe(false);
    expect(cert.keyUsage).toEqual(["1.3.6.1.5.5.7.3.2"]);
    expect(identity.fingerprintSha256).toBe(cert.fingerprint256);
    expect(key.asymmetricKeyDetails?.modulusLength).toBe(2048);
    expect(cert.checkPrivateKey(key)).toBe(true);
    expect(privateKeyPem.startsWith("-----BEGIN PRIVATE KEY-----")).toBe(true);
  });

  it("round-trips the protected archive through the console importer", async () => {
    const pair = await extractPkcs12KeyPair(archive, password);
    expect(certificateBytesToDer(pair.certificate)).toEqual(identity.certificateDer);
    const key = createPrivateKey({
      key: Buffer.from(pair.privateKey),
      format: "der",
      type: "pkcs1",
    });
    const cert = new X509Certificate(identity.certificatePem);
    expect(cert.checkPrivateKey(key)).toBe(true);
    await expect(extractPkcs12KeyPair(archive, "wrong password")).rejects.toThrow(/password/);
  }, 15_000);

  it("posts only public DER on import and a fixed error for an incorrect password", async () => {
    const signal = new AbortController().signal;
    await expect(importPkcs12Certificate(archive, password, signal)).resolves.toEqual(
      identity.certificateDer,
    );
    await expect(importPkcs12Certificate(archive, "incorrect", signal)).rejects.toThrow(/password/);
    expect(replies.mock.calls).toEqual([
      [identity.certificateDer],
      ["Could not open the PKCS #12 archive. Check the file and password."],
    ]);
    expect(terminateWorker).toHaveBeenCalledTimes(2);
  }, 15_000);

  it.skipIf(!opensslAvailable)("opens in OpenSSL without legacy algorithms", () => {
    const read = (passphrase: string) =>
      spawnSync("openssl", ["pkcs12", "-info", "-noenc", "-passin", "env:TEST_P12_PASSWORD"], {
        input: archive,
        encoding: "utf8",
        env: { PATH: process.env.PATH, TEST_P12_PASSWORD: passphrase },
        timeout: 10_000,
      });
    const result = read(password);
    expect(result.stderr).toMatch(/MAC: sha256, Iteration 100000/);
    expect(result.stderr).toMatch(
      /Shrouded Keybag: PBES2, PBKDF2, AES-256-CBC, Iteration 100000, PRF hmacWithSHA256/,
    );
    expect(result.status).toBe(0);
    const cert = new X509Certificate(result.stdout);
    const key = createPrivateKey(result.stdout);
    expect(cert.fingerprint256).toBe(identity.fingerprintSha256);
    expect(cert.checkPrivateKey(key)).toBe(true);
    expect(createPublicKey(key).equals(createPublicKey(createPrivateKey(privateKeyPem)))).toBe(
      true,
    );
    expect(read("wrong password").status).not.toBe(0);
  });

  it("generates a fresh serial on each call and accepts structured Unicode names", async () => {
    const another = await generateClientCertificate("Cl\u00e9ment");
    expect(parseCertificate(another.certificateDer).subject.commonName).toBe("Cl\u00e9ment");
    const archiveWithUnicodeName = await another.exportPkcs12(password);
    expect(terminateWorker).toHaveBeenCalledOnce();
    const pair = await extractPkcs12KeyPair(archiveWithUnicodeName, password);
    expect(certificateBytesToDer(pair.certificate)).toEqual(another.certificateDer);
    expect(parseCertificate(another.certificateDer).serialNumber).not.toBe(
      parseCertificate(identity.certificateDer).serialNumber,
    );
  }, 15_000);

  it("terminates the worker when the archive could not be built or the key cannot be posted", async () => {
    const post = vi.spyOn(WorkerMock.prototype, "postMessage");
    try {
      post.mockImplementationOnce(function (this: WorkerMock) {
        this.onmessage?.(new MessageEvent("message", { data: null }));
        return Promise.resolve();
      });
      await expect(identity.exportPkcs12(password)).rejects.toThrow(/Could not export/);
      post.mockImplementationOnce(() => {
        throw new DOMException("The key could not be cloned.", "DataCloneError");
      });
      await expect(identity.exportPkcs12(password)).rejects.toThrow(/Could not export/);
      expect(terminateWorker).toHaveBeenCalledTimes(2);
    } finally {
      post.mockRestore();
    }
  });

  it.each(["import", "export"])(
    "terminates an abandoned %s and preserves the abort error",
    async (operation) => {
      const post = vi.spyOn(WorkerMock.prototype, "postMessage").mockResolvedValueOnce(undefined);
      try {
        const controller = new AbortController();
        const request = () =>
          operation === "import"
            ? importPkcs12Certificate(archive, password, controller.signal)
            : identity.exportPkcs12(password, controller.signal);
        const pending = request();
        controller.abort();
        await expect(pending).rejects.toMatchObject({ name: "AbortError" });
        await expect(request()).rejects.toMatchObject({
          name: "AbortError",
        });
        expect(post).toHaveBeenCalledOnce();
        expect(terminateWorker).toHaveBeenCalledOnce();
      } finally {
        post.mockRestore();
      }
    },
  );

  it("rejects insecure contexts, invalid names and unsupported export passwords", async () => {
    await expect(generateClientCertificate(" ")).rejects.toThrow(/common name/);
    await expect(generateClientCertificate("A".repeat(65))).rejects.toThrow(/common name/);
    await expect(generateClientCertificate("A\nB")).rejects.toThrow(/common name/);
    await expect(identity.exportPkcs12(" ")).rejects.toThrow(/password/);
    await expect(identity.exportPkcs12("\u00e9")).rejects.toThrow(/password/);
    vi.stubGlobal("isSecureContext", false);
    await expect(generateClientCertificate("VPN user")).rejects.toThrow(/secure browser context/);
  });
});
