import { encodeProtectedPkcs12, extractPkcs12CertificateDer, Pkcs12ImportError } from "./pkcs12";

export type Pkcs12Request =
  | { operation: "export"; certificatePem: string; privateKey: CryptoKey; password: string }
  | { operation: "import"; archive: Uint8Array; password: string };

globalThis.addEventListener(
  "message",
  async ({ data }: MessageEvent<Pkcs12Request>) => {
    try {
      const bytes =
        data.operation === "import"
          ? await extractPkcs12CertificateDer(data.archive, data.password)
          : await encodeProtectedPkcs12(data.certificatePem, data.privateKey, data.password);
      globalThis.postMessage(bytes);
    } catch (error) {
      globalThis.postMessage(error instanceof Pkcs12ImportError ? error.message : null);
    }
  },
  { once: true },
);
globalThis.addEventListener("messageerror", () => globalThis.postMessage(null), { once: true });
