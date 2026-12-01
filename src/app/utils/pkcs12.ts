import type { asn1 as ForgeAsn1, pki } from "node-forge";

const bytesToBinary = (bytes: Uint8Array): string => {
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    let chunk = "";
    for (let index = offset; index < Math.min(offset + 8192, bytes.length); index += 1) {
      chunk += String.fromCharCode(bytes[index]);
    }
    chunks.push(chunk);
  }
  return chunks.join("");
};

const pemToBytes = (pem: string): Uint8Array => {
  const bytes = new Uint8Array(pem.length);
  for (let index = 0; index < pem.length; index += 1) {
    bytes[index] = pem.charCodeAt(index);
  }
  return bytes;
};

const binaryToBytes = (binary: string): Uint8Array => {
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
};

export interface Pkcs12KeyPair {
  certificate: Uint8Array;
  privateKey: Uint8Array;
}

// SoftEther's native client checks these exact RSA sizes during certificate authentication.
const CASCADE_RSA_BITS = [1024, 1536, 2048, 3072, 4096];

export async function validateCascadeKeyPair(
  certificateDer: Uint8Array,
  privateKeyDer: Uint8Array,
) {
  const forge = (await import("node-forge")).default;
  const parse = (der: Uint8Array) => forge.asn1.fromDer(bytesToBinary(der));
  let key: pki.rsa.PrivateKey;
  try {
    key = forge.pki.privateKeyFromAsn1(parse(privateKeyDer));
  } catch {
    throw new Error("The file is not an unencrypted RSA private key.");
  }
  let publicKey: pki.PublicKey;
  try {
    publicKey = forge.pki.certificateFromAsn1(parse(certificateDer)).publicKey;
  } catch {
    throw new Error("The certificate must contain an RSA public key.");
  }
  if (!("n" in publicKey) || !key.n.equals(publicKey.n) || !key.e.equals(publicKey.e)) {
    throw new Error("The private key does not match the selected certificate.");
  }
  const bits = key.n.bitLength();
  if (!CASCADE_RSA_BITS.includes(bits)) {
    throw new Error(
      `SoftEther cannot use a ${bits}-bit RSA key for cascades. Supported sizes: ${CASCADE_RSA_BITS.join(", ")} bits.`,
    );
  }
}

export const isPkcs12File = (file: File): boolean => {
  const name = file.name.toLowerCase();
  return (
    name.endsWith(".p12") ||
    name.endsWith(".pfx") ||
    file.type === "application/x-pkcs12" ||
    file.type === "application/pkcs12"
  );
};

export class Pkcs12ImportError extends Error {
  constructor(message: string) {
    super(message);
    Object.setPrototypeOf(this, Pkcs12ImportError.prototype);
  }
}

const readIdentity = async (bytes: Uint8Array, password: string) => {
  const forge = (await import("node-forge")).default;
  let pfx: ReturnType<typeof forge.pkcs12.pkcs12FromAsn1>;

  try {
    const asn1 = forge.asn1.fromDer(bytesToBinary(bytes));
    pfx = forge.pkcs12.pkcs12FromAsn1(asn1, false, password);
  } catch {
    throw new Pkcs12ImportError(
      "Could not open the PKCS #12 archive. Check the file and password.",
    );
  }

  const bags = (bagType: string) => pfx.getBags({ bagType })[bagType] ?? [];
  const keyBags = [
    ...bags(forge.pki.oids.pkcs8ShroudedKeyBag),
    ...bags(forge.pki.oids.keyBag),
  ].filter((bag) => bag.key !== undefined);

  if (keyBags.length !== 1) {
    throw new Pkcs12ImportError("The PKCS #12 archive must contain exactly one private key.");
  }

  const keyBag = keyBags[0];
  const localKeyId = keyBag.attributes?.localKeyId?.[0] as string | undefined;
  const certBags = bags(forge.pki.oids.certBag).filter((bag) => bag.cert !== undefined);
  const candidates = localKeyId
    ? certBags.filter((bag) => bag.attributes?.localKeyId?.includes(localKeyId))
    : certBags;
  const key = keyBag.key!;
  const matches = candidates.filter(({ cert }) => {
    const pub = cert?.publicKey;
    return pub && "n" in pub && pub.n.equals(key.n) && pub.e.equals(key.e);
  });
  const certBag = matches.length === 1 ? matches[0] : undefined;

  if (!certBag?.cert) {
    if (matches.length > 1)
      throw new Pkcs12ImportError("The PKCS #12 archive contains multiple matching certificates.");
    if (candidates.length)
      throw new Pkcs12ImportError("The private key does not match the selected certificate.");
    throw new Pkcs12ImportError(
      "The PKCS #12 archive does not contain a certificate matching its private key.",
    );
  }

  const pub = certBag.cert.publicKey;
  const mismatch = new Pkcs12ImportError(
    "The private key does not match the selected certificate.",
  );
  const { p, q, d, dP, dQ } = key;
  const one = forge.jsbn.BigInteger.ONE;
  // Forge signs with the CRT exponents, not d. Reject inconsistent components
  // and avoid its repeated-addition CRT path for severely unbalanced factors.
  if (
    !("verify" in pub) ||
    p.compareTo(one) <= 0 ||
    q.compareTo(one) <= 0 ||
    q.bitLength() > p.bitLength() + 8 ||
    !p.multiply(q).equals(key.n) ||
    !d.mod(p.subtract(one)).equals(dP) ||
    !d.mod(q.subtract(one)).equals(dQ)
  )
    throw mismatch;
  try {
    const challenge = forge.md.sha256.create().update(forge.random.getBytesSync(32));
    if (!pub.verify(challenge.digest().getBytes(), key.sign(challenge))) throw mismatch;
  } catch {
    throw mismatch;
  }
  return { forge, cert: certBag.cert, key };
};

export const extractPkcs12CertificateDer = async (bytes: Uint8Array, password: string) => {
  const { forge, cert } = await readIdentity(bytes, password);
  return binaryToBytes(forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes());
};

export const extractPkcs12KeyPair = async (
  bytes: Uint8Array,
  password: string,
): Promise<Pkcs12KeyPair> => {
  const { forge, cert, key } = await readIdentity(bytes, password);
  return {
    certificate: pemToBytes(forge.pki.certificateToPem(cert)),
    privateKey: binaryToBytes(forge.asn1.toDer(forge.pki.privateKeyToAsn1(key)).getBytes()),
  };
};

const EXPORT_ITERATIONS = 100_000;
const EXPORT_SALT_BYTES = 16;

export async function encodeProtectedPkcs12(
  certificatePem: string,
  privateKey: CryptoKey,
  password: string,
): Promise<Uint8Array> {
  const forge = (await import("node-forge")).default;
  const { asn1, pki, pkcs12 } = forge;
  const pkcs8 = new Uint8Array(await globalThis.crypto.subtle.exportKey("pkcs8", privateKey));
  let key: ReturnType<typeof pki.privateKeyFromAsn1>;
  try {
    key = pki.privateKeyFromAsn1(asn1.fromDer(bytesToBinary(pkcs8)));
  } finally {
    pkcs8.fill(0);
  }

  const encryption = {
    algorithm: "aes256",
    prfAlgorithm: "sha256",
    count: EXPORT_ITERATIONS,
    saltSize: EXPORT_SALT_BYTES,
    useMac: false,
  } as const;
  const pfx = pkcs12.toPkcs12Asn1(
    key,
    pki.certificateFromPem(certificatePem),
    password,
    encryption,
  );
  if (!Array.isArray(pfx.value) || pfx.value.length !== 2) {
    throw new Error("Could not encode the PKCS #12 archive.");
  }
  const contentInfo = pfx.value[1]?.value;
  const content = Array.isArray(contentInfo) ? contentInfo[1]?.value : undefined;
  const safe = Array.isArray(content) ? content[0] : undefined;
  if (safe?.type !== asn1.Type.OCTETSTRING || typeof safe.value !== "string") {
    throw new Error("Could not encode the PKCS #12 authenticated safe.");
  }

  // Forge's built-in writer hardcodes SHA-1 for MacData. Use its KDF and
  // HMAC on the AuthenticatedSafe octets with SHA-256 instead (RFC 7292).
  const salt = bytesToBinary(globalThis.crypto.getRandomValues(new Uint8Array(EXPORT_SALT_BYTES)));
  const digest = forge.md.sha256.create();
  const macKey = pkcs12.generateKey(
    password,
    forge.util.createBuffer(salt),
    3,
    EXPORT_ITERATIONS,
    digest.digestLength,
    digest,
  );
  const mac = forge.hmac.create();
  mac.start("sha256", macKey);
  mac.update(safe.value);
  const primitive = (type: ForgeAsn1.Type, value: string) =>
    asn1.create(asn1.Class.UNIVERSAL, type, false, value);
  const sequence = (...items: ForgeAsn1.Asn1[]) =>
    asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, items);
  pfx.value.push(
    sequence(
      sequence(
        sequence(primitive(asn1.Type.OID, asn1.oidToDer(pki.oids.sha256).getBytes())),
        primitive(asn1.Type.OCTETSTRING, mac.digest().getBytes()),
      ),
      primitive(asn1.Type.OCTETSTRING, salt),
      primitive(asn1.Type.INTEGER, asn1.integerToDer(EXPORT_ITERATIONS).getBytes()),
    ),
  );
  return binaryToBytes(asn1.toDer(pfx).getBytes());
}
