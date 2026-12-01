import forge from "node-forge";
import { expect, it } from "vitest";
import { extractPkcs12CertificateDer, extractPkcs12KeyPair } from "./pkcs12";
import { CASCADE_PKCS12_ARCHIVE, PKCS12_ARCHIVE, PKCS12_PASSWORD } from "./pkcs12.fixture";

it.each([true, false])("rejects an unrelated key with generateLocalKeyId=%s", async (withId) => {
  const unpack = (bytes: Uint8Array) =>
    forge.pkcs12.pkcs12FromAsn1(
      forge.asn1.fromDer(String.fromCharCode(...Array.from(bytes))),
      false,
      PKCS12_PASSWORD,
    );
  const { certBag, pkcs8ShroudedKeyBag } = forge.pki.oids;
  const cert = unpack(PKCS12_ARCHIVE()).getBags({ bagType: certBag })[certBag]![0].cert!;
  const key = unpack(CASCADE_PKCS12_ARCHIVE()).getBags({ bagType: pkcs8ShroudedKeyBag })[
    pkcs8ShroudedKeyBag
  ]![0].key!;
  const archive = forge.pkcs12.toPkcs12Asn1(key, cert, PKCS12_PASSWORD, {
    generateLocalKeyId: withId,
    count: 10,
  });
  const bytes = Uint8Array.from(forge.asn1.toDer(archive).getBytes(), (c) => c.charCodeAt(0));
  for (const extract of [extractPkcs12CertificateDer, extractPkcs12KeyPair]) {
    await expect(extract(bytes, PKCS12_PASSWORD)).rejects.toThrow(/private key does not match/);
  }
});

it("rejects a private key with matching public fields that cannot sign for the certificate", async () => {
  const pfx = forge.pkcs12.pkcs12FromAsn1(
    forge.asn1.fromDer(Buffer.from(PKCS12_ARCHIVE()).toString("binary")),
    false,
    PKCS12_PASSWORD,
  );
  const { certBag, pkcs8ShroudedKeyBag } = forge.pki.oids;
  const cert = pfx.getBags({ bagType: certBag })[certBag]![0].cert!;
  const key = pfx.getBags({ bagType: pkcs8ShroudedKeyBag })[pkcs8ShroudedKeyBag]![0].key!;
  key.qInv = forge.jsbn.BigInteger.ZERO;
  const bytes = Buffer.from(
    forge.asn1
      .toDer(forge.pkcs12.toPkcs12Asn1(key, cert, PKCS12_PASSWORD, { count: 10 }))
      .getBytes(),
    "binary",
  );
  for (const extract of [extractPkcs12CertificateDer, extractPkcs12KeyPair]) {
    await expect(extract(bytes, PKCS12_PASSWORD)).rejects.toThrow(/private key does not match/);
  }
});
