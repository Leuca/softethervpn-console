import "reflect-metadata";
import {
  BasicConstraintsExtension,
  ExtendedKeyUsage,
  ExtendedKeyUsageExtension,
  KeyUsageFlags,
  KeyUsagesExtension,
  Name,
  PemConverter,
  X509CertificateGenerator,
} from "@peculiar/x509";
import type { Pkcs12Request } from "./pkcs12.worker";

const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

async function runPkcs12Worker(request: Pkcs12Request, signal?: AbortSignal): Promise<Uint8Array> {
  signal?.throwIfAborted();
  // Forge's PBES2 path treats passwords as byte strings. ASCII agrees with
  // both the console importer and OpenSSL without changing the password.
  if (
    request.operation === "export" &&
    (!request.password.trim() || /[^ -~]/.test(request.password))
  ) {
    throw new Error("Use a non-blank PKCS #12 password with printable ASCII characters.");
  }

  let failure =
    request.operation === "export"
      ? "Could not export the PKCS #12 archive."
      : "Could not open the PKCS #12 archive.";
  try {
    const worker = new Worker(new URL("./pkcs12.worker.ts", import.meta.url));
    let onAbort: (() => void) | undefined;
    try {
      return await new Promise<Uint8Array>((resolve, reject) => {
        onAbort = () => reject(signal?.reason);
        signal?.addEventListener("abort", onAbort, { once: true });
        worker.onmessage = ({ data }: MessageEvent<Uint8Array | string | null>) => {
          if (data instanceof Uint8Array) resolve(data);
          else {
            if (typeof data === "string") failure = data;
            reject();
          }
        };
        worker.onerror = (event) => {
          event.preventDefault();
          reject();
        };
        worker.onmessageerror = () => reject();
        worker.postMessage(request);
      });
    } finally {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      worker.terminate();
    }
  } catch {
    signal?.throwIfAborted();
    throw new Error(failure);
  }
}

export const importPkcs12Certificate = (
  archive: Uint8Array,
  password: string,
  signal: AbortSignal,
) => runPkcs12Worker({ operation: "import", archive, password }, signal);

export async function generateClientCertificate(commonName: string) {
  const crypto = globalThis.crypto;
  if (!globalThis.isSecureContext || !crypto?.subtle) {
    throw new Error("Certificate generation requires a secure browser context.");
  }

  const name = commonName.trim();
  const characters = Array.from(name);
  if (
    !name ||
    characters.length > 64 ||
    characters.some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
  ) {
    throw new Error(
      "Enter a certificate common name of 1 to 64 characters without control characters.",
    );
  }

  const algorithm: RsaHashedKeyGenParams = {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  };
  const keys = await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"]);
  const now = Date.now();
  const certificate = await X509CertificateGenerator.createSelfSigned(
    {
      name: new Name([{ CN: [{ utf8String: name }] }]),
      keys,
      signingAlgorithm: algorithm,
      notBefore: new Date(now),
      notAfter: new Date(now + YEAR_MS),
      extensions: [
        new BasicConstraintsExtension(false, undefined, true),
        new KeyUsagesExtension(KeyUsageFlags.digitalSignature, true),
        new ExtendedKeyUsageExtension([ExtendedKeyUsage.clientAuth]),
      ],
    },
    crypto,
  );
  const certificatePem = certificate.toString("pem");
  const fingerprint = new Uint8Array(await certificate.getThumbprint("SHA-256", crypto));
  const exportPrivateKeyDer = async () =>
    new Uint8Array(await crypto.subtle.exportKey("pkcs8", keys.privateKey));
  return {
    certificateDer: new Uint8Array(certificate.rawData),
    certificatePem,
    expiresAt: certificate.notAfter,
    fingerprintSha256: Array.from(fingerprint, (byte) =>
      byte.toString(16).padStart(2, "0").toUpperCase(),
    ).join(":"),
    exportPrivateKeyDer,
    async exportUnencryptedPrivateKeyPem(): Promise<string> {
      const pkcs8 = await exportPrivateKeyDer();
      try {
        return PemConverter.encode(pkcs8, PemConverter.PrivateKeyTag);
      } finally {
        pkcs8.fill(0);
      }
    },
    exportPkcs12: (password: string, signal?: AbortSignal) =>
      runPkcs12Worker(
        { operation: "export", certificatePem, privateKey: keys.privateKey, password },
        signal,
      ),
  };
}
