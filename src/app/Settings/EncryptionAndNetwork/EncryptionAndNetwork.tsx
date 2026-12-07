import * as React from "react";
import { consoleMode } from "@app/consoleMode";
import { AdminPasswordNotice } from "@app/components/AdminPasswordNotice";
import { fromEvent } from "file-selector";
import { useEditorDismiss } from "@app/managed/pendingDrafts";
import { usePendingDraft, useDraftState } from "@app/managed/pendingDrafts";
import {
  Alert,
  Bullseye,
  Button,
  Card,
  CardBody,
  CardTitle,
  Content,
  FileUpload,
  Form,
  FormGroup,
  FormHelperText,
  FormSelect,
  FormSelectOption,
  Gallery,
  HelperText,
  HelperTextItem,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalVariant,
  Spinner,
  Stack,
  StackItem,
  Switch,
  TextInput,
} from "@patternfly/react-core";
import * as VPN from "vpnrpc/dist/vpnrpc";
import { api } from "@app/utils/vpnrpc_settings";
import { readServerPublicCertificate } from "@app/utils/serverCertificate";
import { binToBytes } from "@app/utils/blob_utils";
import { certificateBytesToDer } from "@app/utils/x509";
import { extractPkcs12KeyPair, isPkcs12File } from "@app/utils/pkcs12";
import { AppPage } from "@app/components/AppPage";
import { CertificateModal } from "@app/CertificateViewer/CertificateViewer";

// TLS cipher suites the server can be pinned to (OpenSSL names).
const CIPHERS = [
  "RC4-MD5",
  "RC4-SHA",
  "AES128-SHA",
  "AES256-SHA",
  "DES-CBC-SHA",
  "DES-CBC3-SHA",
  "DHE-RSA-AES128-SHA",
  "DHE-RSA-AES256-SHA",
  "AES128-GCM-SHA256",
  "AES128-SHA256",
  "AES256-GCM-SHA384",
  "AES256-SHA256",
  "DHE-RSA-AES128-GCM-SHA256",
  "DHE-RSA-AES128-SHA256",
  "DHE-RSA-AES256-GCM-SHA384",
  "DHE-RSA-AES256-SHA256",
  "ECDHE-RSA-AES128-GCM-SHA256",
  "ECDHE-RSA-AES128-SHA256",
  "ECDHE-RSA-AES256-GCM-SHA384",
  "ECDHE-RSA-AES256-SHA384",
  "DHE-RSA-CHACHA20-POLY1305",
  "ECDHE-RSA-CHACHA20-POLY1305",
];

const readFileBytes = (file: File): Promise<Uint8Array> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(new Error("read failed"));
    reader.readAsArrayBuffer(file);
  });

// --- Admin password ---------------------------------------------------------

const AdminPasswordCard: React.FunctionComponent = () => {
  const [password, setPassword] = React.useState("");
  const [confirm, setConfirm] = React.useState("");
  const [status, setStatus] = React.useState<{
    variant: "success" | "danger";
    text: string;
  } | null>(null);
  usePendingDraft(() => !!(password || confirm));
  const mismatch = confirm !== "" && confirm !== password;
  const canChange = password !== "" && confirm !== "" && confirm === password;

  const change = () => {
    if (!globalThis.isSecureContext || !canChange) return;
    api
      .SetServerPassword(new VPN.VpnRpcSetPassword({ PlainTextPassword_str: password }))
      .then(() => {
        setPassword("");
        setConfirm("");
        setStatus({
          variant: "success",
          text: "The server administrator password has been changed.",
        });
      })
      .catch((e) => setStatus({ variant: "danger", text: String(e) }));
  };

  return (
    <Card isFullHeight>
      <CardTitle>Server administrator password</CardTitle>
      <CardBody>
        {status && (
          <Alert
            variant={status.variant}
            title={status.text}
            isInline
            style={{ marginBlockEnd: "var(--pf-t--global--spacer--md)" }}
          />
        )}
        {!globalThis.isSecureContext ? (
          <AdminPasswordNotice />
        ) : (
          <Form>
            <FormGroup label="New password" fieldId="admin-pw">
              <TextInput
                type="password"
                id="admin-pw"
                value={password}
                onChange={(_e, v) => setPassword(v)}
                aria-label="New password"
              />
            </FormGroup>
            <FormGroup label="Confirm password" fieldId="admin-pw2">
              <TextInput
                type="password"
                id="admin-pw2"
                value={confirm}
                onChange={(_e, v) => setConfirm(v)}
                validated={mismatch ? "error" : "default"}
                aria-label="Confirm password"
              />
              {mismatch && (
                <FormHelperText>
                  <HelperText>
                    <HelperTextItem variant="error">The passwords do not match.</HelperTextItem>
                  </HelperText>
                </FormHelperText>
              )}
            </FormGroup>
            <Button variant="primary" onClick={change} isDisabled={!canChange}>
              Change password
            </Button>
          </Form>
        )}
      </CardBody>
    </Card>
  );
};

// --- Server SSL certificate -------------------------------------------------

function useImportFile() {
  const [file, setFile] = React.useState<File | null>(null);
  const [bytes, setBytes] = React.useState<Uint8Array | null>(null);
  const revision = React.useRef(0);
  const selection = React.useRef<object>(undefined);
  React.useEffect(
    () => () => {
      revision.current++;
      selection.current = undefined;
    },
    [],
  );
  const clear = () => {
    revision.current++;
    selection.current = undefined;
    setFile(null);
    setBytes(null);
  };
  const handlers = (
    onStart: () => void,
    onError: () => void,
    onRejected: () => void,
  ): NonNullable<React.ComponentProps<typeof FileUpload>["dropzoneProps"]> => ({
    useFsAccessApi: false,
    getFilesFromEvent: (event) => {
      if ("type" in event && (event.type === "change" || event.type === "drop")) {
        clear();
        selection.current = event;
        onStart();
        return fromEvent(event).catch(() => {
          if (selection.current === event) {
            selection.current = undefined;
            onError();
          }
          return [];
        });
      }
      return fromEvent(event);
    },
    onDrop: (accepted, rejected, event) => {
      if (selection.current !== event) return;
      selection.current = undefined;
      if (!accepted[0]) {
        if (rejected.length) onRejected();
        return;
      }
      const version = revision.current;
      setFile(accepted[0]);
      readFileBytes(accepted[0]).then(
        (result) => {
          if (revision.current === version) setBytes(result);
        },
        () => {
          if (revision.current === version) onError();
        },
      );
    },
  });
  return { file, bytes, revision, clear, handlers };
}

const ServerCertCard: React.FunctionComponent<{ readOnly?: boolean }> = ({ readOnly }) => {
  const [cert, setCert] = React.useState<string | null>(null);
  const [viewerError, setViewerError] = React.useState<string | null>(null);
  const [publicReadUnsupported, setPublicReadUnsupported] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [loaded, setLoaded] = React.useState(false);
  const [viewedCert, setViewedCert] = React.useState<Uint8Array | string | null>(null);
  const publicRequest = React.useRef<object>(undefined);
  const viewerTrigger = React.useRef<HTMLButtonElement>(null);
  const [legacyRead, setLegacyRead] = React.useState<"confirm" | "loading" | "failed" | null>(null);
  const legacyRequest = React.useRef<object>(undefined);
  const readingLegacy = legacyRead === "loading";
  const legacyTitle = React.useId();
  const legacyDescription = React.useId();

  const [regenStep, setRegenStep] = React.useState<"edit" | "confirm" | null>(null);
  const [regenerating, setRegenerating] = React.useState(false);
  const [cn, setCn] = React.useState("");
  const commonName = cn.trim();
  const commonNameTooLong = Array.from(commonName).length > 64;
  const validCommonName = commonName !== "" && !commonNameTooLong;
  const confirmingRegen = regenStep === "confirm";
  const regenBack = React.useRef<HTMLButtonElement>(null);
  React.useLayoutEffect(() => {
    if (confirmingRegen) regenBack.current?.focus();
  }, [confirmingRegen]);

  const certInput = useImportFile();
  const keyInput = useImportFile();
  const certificateIsPkcs12 = !!certInput.file && isPkcs12File(certInput.file);
  const [pkcs12Password, setPkcs12Password] = React.useState("");
  const [importing, setImporting] = React.useState(false);

  const load = React.useCallback(async () => {
    const request = {};
    publicRequest.current = request;
    setCert(null);
    setPublicReadUnsupported(false);
    setViewerError(null);
    try {
      const certificate = await readServerPublicCertificate();
      if (publicRequest.current !== request) return;
      setCert(certificate);
    } catch (e: unknown) {
      if (publicRequest.current !== request) return;
      const code = (e as Partial<VPN.JsonRpcException> | null)?.Error?.code;
      const unsupported = !readOnly && (code === 33 || String(code) === "33");
      setViewerError(unsupported ? null : String(e));
      setPublicReadUnsupported(unsupported);
    }
    setLoaded(true);
  }, [readOnly]);

  React.useEffect(() => {
    load();
    return () => {
      publicRequest.current = undefined;
      legacyRequest.current = undefined;
    };
  }, [load]);

  const dismissLegacyRead = () => {
    legacyRequest.current = undefined;
    setLegacyRead(null);
  };

  const readLegacyCertificate = async () => {
    if (
      !globalThis.isSecureContext ||
      !publicReadUnsupported ||
      !legacyRead ||
      legacyRequest.current
    )
      return;
    const request = {};
    legacyRequest.current = request;
    setLegacyRead("loading");
    try {
      // The response can include Key_bin. Only the certificate reaches the viewer.
      const { Cert_bin } = await api.GetServerCert();
      if (legacyRequest.current !== request) return;
      const bytes = binToBytes(Cert_bin);
      if (!bytes) throw new Error("Missing certificate");
      setViewedCert(certificateBytesToDer(bytes));
      setLegacyRead(null);
    } catch {
      if (legacyRequest.current === request) setLegacyRead("failed");
    } finally {
      if (legacyRequest.current === request) legacyRequest.current = undefined;
    }
  };

  const regenerate = () => {
    if (!confirmingRegen || regenerating || !validCommonName) return;
    setRegenerating(true);
    setError(null);
    api
      .RegenerateServerCert(new VPN.VpnRpcTest({ StrValue_str: commonName }))
      .then(() => {
        setRegenStep(null);
        load();
      })
      .catch((e) => {
        setRegenStep(null);
        setError(String(e));
      })
      .finally(() => setRegenerating(false));
  };

  usePendingDraft(() => !!(certInput.file || keyInput.file || pkcs12Password));

  const clearImport = () => {
    certInput.clear();
    keyInput.clear();
    setPkcs12Password("");
  };

  const importCert = async () => {
    const { bytes: certificate } = certInput;
    const { bytes: privateKey } = keyInput;
    if (importing || !certificate || (!certificateIsPkcs12 && !privateKey)) return;
    const version = certInput.revision.current;
    setImporting(true);
    setError(null);
    try {
      const keyPair = certificateIsPkcs12
        ? await extractPkcs12KeyPair(certificate, pkcs12Password)
        : { certificate, privateKey: privateKey! };
      if (certInput.revision.current !== version) return;
      await api.SetServerCert(
        new VPN.VpnRpcKeyPair({
          Cert_bin: keyPair.certificate,
          Key_bin: keyPair.privateKey,
        }),
      );
      clearImport();
      load();
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      setImporting(false);
    }
  };

  const dismissRegen = useEditorDismiss(regenStep !== null, cn, () => setRegenStep(null));
  const backFromRegen = () => setRegenStep("edit");

  return (
    <Card isFullHeight>
      <CardTitle>Server SSL certificate</CardTitle>
      <CardBody>
        {(publicReadUnsupported || viewerError !== null || error) && (
          <div
            style={{
              display: "grid",
              gap: "var(--pf-t--global--spacer--md)",
              marginBlockEnd: "var(--pf-t--global--spacer--md)",
            }}
          >
            {publicReadUnsupported && (
              <Alert variant="info" title="Legacy certificate access" isInline>
                {globalThis.isSecureContext
                  ? "This server can send the private key along with the certificate."
                  : "Open the console over HTTPS to retrieve this certificate. The server may also send its private key."}
              </Alert>
            )}
            {viewerError !== null && (
              <Alert variant="warning" title="Public certificate unavailable" isInline>
                {viewerError}
              </Alert>
            )}
            {error && (
              <Alert variant="danger" title="Certificate operation failed" isInline>
                {error}
              </Alert>
            )}
          </div>
        )}
        {!loaded ? (
          <Bullseye>
            <Spinner size="lg" aria-label="Loading server certificate" />
          </Bullseye>
        ) : (
          <Stack hasGutter style={{ height: "auto" }}>
            <StackItem>
              <span
                style={{
                  display: "inline-flex",
                  flexWrap: "wrap",
                  gap: "var(--pf-t--global--spacer--sm)",
                }}
              >
                <Button
                  variant="secondary"
                  ref={viewerTrigger}
                  onClick={() =>
                    publicReadUnsupported ? setLegacyRead("confirm") : setViewedCert(cert)
                  }
                  isDisabled={
                    importing ||
                    regenerating ||
                    (publicReadUnsupported ? !globalThis.isSecureContext : cert === null)
                  }
                >
                  {publicReadUnsupported
                    ? "View or download certificate"
                    : "View current certificate"}
                </Button>
                {!readOnly && (
                  <Button
                    variant="secondary"
                    style={{ whiteSpace: "normal" }}
                    onClick={() => {
                      setCn("");
                      setRegenStep("edit");
                    }}
                  >
                    Regenerate self-signed certificate
                  </Button>
                )}
              </span>
            </StackItem>
            {!readOnly && (
              <StackItem>
                <Content component="h3">Import a certificate</Content>
                <Form>
                  <FormGroup label="Certificate or PKCS #12 archive" fieldId="cert-file">
                    <FileUpload
                      id="cert-file"
                      filename={certInput.file?.name ?? ""}
                      filenamePlaceholder="Upload a certificate, .p12, or .pfx file"
                      browseButtonText="Upload"
                      hideDefaultPreview
                      onClearClick={clearImport}
                      isClearButtonDisabled={importing}
                      dropzoneProps={{
                        ...certInput.handlers(
                          () => {
                            keyInput.clear();
                            setPkcs12Password("");
                            setError(null);
                          },
                          () => setError("Could not read the certificate or PKCS #12 file."),
                          () =>
                            setError("Select one PEM or DER certificate, or a PKCS #12 archive."),
                        ),
                        disabled: importing,
                        accept: {
                          "application/x-x509-ca-cert": [".cer", ".crt", ".cert", ".pem"],
                          "application/pkix-cert": [".der"],
                          "application/pkcs12": [],
                          "application/x-pkcs12": [".p12", ".pfx"],
                        },
                      }}
                      filenameAriaLabel="Certificate or PKCS #12 file name"
                    />
                  </FormGroup>
                  {!certificateIsPkcs12 ? (
                    <>
                      <FormGroup label="Private key" fieldId="key-file">
                        <FileUpload
                          id="key-file"
                          filename={keyInput.file?.name ?? ""}
                          filenamePlaceholder="Upload the matching private key"
                          browseButtonText="Upload"
                          hideDefaultPreview
                          onClearClick={keyInput.clear}
                          isClearButtonDisabled={importing}
                          dropzoneProps={{
                            ...keyInput.handlers(
                              () => setError(null),
                              () => setError("Could not read the private key file."),
                              () => setError("Select one private key file."),
                            ),
                            disabled: importing,
                          }}
                          filenameAriaLabel="Private key file name"
                        />
                      </FormGroup>
                    </>
                  ) : (
                    <>
                      <FormGroup label="Archive password" fieldId="pkcs12-password">
                        <TextInput
                          type="password"
                          id="pkcs12-password"
                          value={pkcs12Password}
                          onChange={(_e, value) => setPkcs12Password(value)}
                          placeholder="Leave empty if the archive is not encrypted"
                          autoComplete="off"
                          aria-label="PKCS #12 archive password"
                        />
                        <FormHelperText>
                          <HelperText>
                            <HelperTextItem>
                              The password is used only in this browser to decrypt the archive.
                            </HelperTextItem>
                          </HelperText>
                        </FormHelperText>
                      </FormGroup>
                    </>
                  )}
                  <Button
                    variant="primary"
                    onClick={importCert}
                    isDisabled={
                      importing || !certInput.bytes || (!certificateIsPkcs12 && !keyInput.bytes)
                    }
                    isLoading={importing}
                  >
                    Import certificate
                  </Button>
                </Form>
              </StackItem>
            )}
          </Stack>
        )}
      </CardBody>

      <Modal
        variant={ModalVariant.small}
        isOpen={legacyRead !== null}
        onClose={dismissLegacyRead}
        aria-labelledby={legacyTitle}
        aria-describedby={legacyDescription}
      >
        <ModalHeader labelId={legacyTitle} title="Get certificate?" titleIconVariant="warning" />
        <ModalBody>
          <Stack hasGutter>
            <StackItem>
              <Content id={legacyDescription} component="p">
                This server can send its TLS private key to your browser along with the certificate.
                Only the public certificate can be downloaded here. Continue only in a trusted
                browser.
              </Content>
            </StackItem>
            {legacyRead === "failed" && (
              <StackItem>
                <Alert
                  variant="danger"
                  title="Could not retrieve the certificate"
                  isInline
                  isLiveRegion
                >
                  Try again or close this dialog.
                </Alert>
              </StackItem>
            )}
          </Stack>
        </ModalBody>
        <ModalFooter>
          <Button
            variant="primary"
            isAriaDisabled={readingLegacy}
            isLoading={readingLegacy}
            onClick={(event) => {
              if (event.detail <= 1) void readLegacyCertificate();
            }}
          >
            Retrieve certificate
          </Button>
          <Button variant="link" autoFocus onClick={dismissLegacyRead}>
            Cancel
          </Button>
        </ModalFooter>
      </Modal>

      <CertificateModal
        certBin={viewedCert}
        isOpen={viewedCert !== null}
        onClose={() => {
          setViewedCert(null);
          requestAnimationFrame(() => viewerTrigger.current?.focus());
        }}
      />

      <Modal
        variant={ModalVariant.small}
        isOpen={regenStep !== null}
        onClose={() => !regenerating && (confirmingRegen ? backFromRegen() : dismissRegen())}
        elementToFocus="#regen-cn"
        aria-labelledby="regen-title"
        aria-describedby={confirmingRegen ? "regen-warning" : undefined}
      >
        <ModalHeader
          labelId="regen-title"
          title={confirmingRegen ? "Replace certificate?" : "New self-signed certificate"}
          titleIconVariant={confirmingRegen ? "warning" : undefined}
        />
        <ModalBody>
          {confirmingRegen ? (
            <Content id="regen-warning" component="p" style={{ overflowWrap: "anywhere" }}>
              This immediately replaces the server certificate and private key with a new
              self-signed certificate and key for <strong>{commonName}</strong>. Clients that pin or
              trust the current certificate may be unable to reconnect until their trust settings
              are updated.
            </Content>
          ) : (
            <>
              <Content component="p">
                Use the hostname clients use to reach this server, especially for SSTP.
              </Content>
              <Form
                id="regen-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (validCommonName) setRegenStep("confirm");
                }}
              >
                <FormGroup label="Common name (CN)" fieldId="regen-cn">
                  <TextInput
                    id="regen-cn"
                    value={cn}
                    onChange={(_e, v) => setCn(v)}
                    aria-label="Common name"
                    validated={commonNameTooLong ? "error" : "default"}
                    aria-describedby={commonNameTooLong ? "regen-cn-error" : undefined}
                  />
                  {commonNameTooLong && (
                    <FormHelperText>
                      <HelperText>
                        <HelperTextItem id="regen-cn-error" variant="error">
                          Use 64 characters or fewer.
                        </HelperTextItem>
                      </HelperText>
                    </FormHelperText>
                  )}
                </FormGroup>
              </Form>
            </>
          )}
        </ModalBody>
        <ModalFooter>
          {confirmingRegen ? (
            <Button
              variant="danger"
              onClick={(event) => {
                // A double-click on Continue is not confirmation.
                if (event.detail <= 1) regenerate();
                else regenBack.current?.focus();
              }}
              isDisabled={regenerating}
              isLoading={regenerating}
            >
              Replace certificate
            </Button>
          ) : (
            <Button variant="primary" type="submit" form="regen-form" isDisabled={!validCommonName}>
              Continue
            </Button>
          )}
          <Button
            ref={regenBack}
            variant="link"
            onClick={confirmingRegen ? backFromRegen : dismissRegen}
            isDisabled={regenerating}
          >
            {confirmingRegen ? "Back" : "Cancel"}
          </Button>
        </ModalFooter>
      </Modal>
    </Card>
  );
};

// --- Encryption algorithm ---------------------------------------------------

const CipherCard: React.FunctionComponent = () => {
  const [cipher, setCipher, resetCipher, markCipherSaved] = useDraftState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);

  const load = React.useCallback(() => {
    setError(null);
    api
      .GetServerCipher()
      .then((r) => resetCipher(r.String_str))
      .catch((e) => setError(String(e)));
  }, [resetCipher]);

  React.useEffect(() => {
    load();
  }, [load]);

  const save = () => {
    if (cipher === null) return;
    setSaving(true);
    api
      .SetServerCipher(new VPN.VpnRpcStr({ String_str: cipher }))
      .then(() => {
        markCipherSaved(cipher);
        setSaving(false);
      })
      .catch((e) => {
        setError(String(e));
        setSaving(false);
      });
  };

  return (
    <Card isFullHeight>
      <CardTitle>Encryption algorithm</CardTitle>
      <CardBody>
        {error && (
          <Alert
            variant="danger"
            title="Could not load or save the cipher"
            isInline
            style={{ marginBlockEnd: "var(--pf-t--global--spacer--md)" }}
          >
            {error}
          </Alert>
        )}
        {cipher === null ? (
          <Bullseye>
            <Spinner size="lg" aria-label="Loading cipher" />
          </Bullseye>
        ) : (
          <Form>
            <FormGroup label="Cipher for SSL connections" fieldId="cipher">
              <FormSelect
                id="cipher"
                value={cipher}
                onChange={(_e, v) => setCipher(v)}
                aria-label="Cipher"
              >
                {(CIPHERS.includes(cipher) ? CIPHERS : [cipher, ...CIPHERS]).map((c) => (
                  <FormSelectOption key={c} value={c} label={c} />
                ))}
              </FormSelect>
            </FormGroup>
            <Button variant="primary" onClick={save} isDisabled={saving} isLoading={saving}>
              Save
            </Button>
          </Form>
        )}
      </CardBody>
    </Card>
  );
};

// --- Keep alive -------------------------------------------------------------

const KeepAliveCard: React.FunctionComponent = () => {
  const [keep, setKeep, resetKeep, markKeepSaved] = useDraftState<Record<string, unknown> | null>(
    null,
  );
  const [error, setError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);

  const load = React.useCallback(() => {
    setError(null);
    api
      .GetKeep(new VPN.VpnRpcKeep())
      .then((r) => resetKeep(r as unknown as Record<string, unknown>))
      .catch((e) => setError(String(e)));
  }, [resetKeep]);
  React.useEffect(() => {
    load();
  }, [load]);

  const setField = (k: string, v: unknown) =>
    setKeep((prev) => (prev ? { ...prev, [k]: v } : prev));
  const save = () => {
    if (!keep) return;
    setSaving(true);
    api
      .SetKeep(new VPN.VpnRpcKeep(keep as Partial<VPN.VpnRpcKeep>))
      .then(() => {
        markKeepSaved(keep);
        setSaving(false);
        load();
      })
      .catch((e) => {
        setError(String(e));
        setSaving(false);
      });
  };

  const enabled = keep?.UseKeepConnect_bool === true;

  return (
    <Card isFullHeight>
      <CardTitle>Keep alive internet connection</CardTitle>
      <CardBody>
        {error && (
          <Alert
            variant="danger"
            title="Could not load or save keep-alive"
            isInline
            style={{ marginBlockEnd: "var(--pf-t--global--spacer--md)" }}
          >
            {error}
          </Alert>
        )}
        {keep === null ? (
          <Bullseye>
            <Spinner size="lg" aria-label="Loading keep-alive" />
          </Bullseye>
        ) : (
          <Form>
            <Switch
              id="keep"
              label="Send keep-alive packets to keep the internet connection alive"
              isChecked={enabled}
              onChange={(_e, c) => setField("UseKeepConnect_bool", c)}
            />
            <FormGroup label="Host name" fieldId="keep-host">
              <TextInput
                id="keep-host"
                value={String(keep.KeepConnectHost_str ?? "")}
                onChange={(_e, v) => setField("KeepConnectHost_str", v)}
                isDisabled={!enabled}
                aria-label="Keep-alive host name"
              />
            </FormGroup>
            <FormGroup label="Port" fieldId="keep-port">
              <TextInput
                type="number"
                id="keep-port"
                min={1}
                max={65535}
                value={String(keep.KeepConnectPort_u32 ?? 0)}
                onChange={(_e, v) => setField("KeepConnectPort_u32", Number(v) || 0)}
                isDisabled={!enabled}
                aria-label="Keep-alive port"
              />
            </FormGroup>
            <FormGroup label="Protocol" fieldId="keep-proto">
              <FormSelect
                id="keep-proto"
                value={String(keep.KeepConnectProtocol_u32 ?? 0)}
                onChange={(_e, v) => setField("KeepConnectProtocol_u32", Number(v))}
                isDisabled={!enabled}
                aria-label="Keep-alive protocol"
              >
                <FormSelectOption value="0" label="TCP" />
                <FormSelectOption value="1" label="UDP" />
              </FormSelect>
            </FormGroup>
            <FormGroup label="Interval (seconds)" fieldId="keep-interval">
              <TextInput
                type="number"
                id="keep-interval"
                min={1}
                value={String(keep.KeepConnectInterval_u32 ?? 0)}
                onChange={(_e, v) => setField("KeepConnectInterval_u32", Number(v) || 0)}
                isDisabled={!enabled}
                aria-label="Keep-alive interval"
              />
            </FormGroup>
            <Button variant="primary" onClick={save} isDisabled={saving} isLoading={saving}>
              Save
            </Button>
          </Form>
        )}
      </CardBody>
    </Card>
  );
};

// --- Syslog -----------------------------------------------------------------

const SyslogCard: React.FunctionComponent = () => {
  const [syslog, setSyslog, resetSyslog, markSyslogSaved] = useDraftState<Record<
    string,
    unknown
  > | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);

  const load = React.useCallback(() => {
    setError(null);
    api
      .GetSysLog(new VPN.VpnSyslogSetting())
      .then((r) => {
        const s = r as unknown as Record<string, unknown>;
        // Default to the standard syslog port so an enabled config is never
        // saved with port 0 (which the server rejects, reverting to Disabled).
        if (!s.Port_u32) {
          s.Port_u32 = 514;
        }
        resetSyslog(s);
      })
      .catch((e) => setError(String(e)));
  }, [resetSyslog]);
  React.useEffect(() => {
    load();
  }, [load]);

  const setField = (k: string, v: unknown) =>
    setSyslog((prev) => (prev ? { ...prev, [k]: v } : prev));

  const enabled = Number(syslog?.SaveType_u32 ?? 0) !== 0;
  const host = String(syslog?.Hostname_str ?? "");
  const port = Number(syslog?.Port_u32 ?? 0);
  const hostValid = !enabled || host.trim() !== "";
  const portValid = !enabled || (port >= 1 && port <= 65535);
  const valid = hostValid && portValid;

  const save = () => {
    if (!syslog || !valid) return;
    setSaving(true);
    api
      .SetSysLog(new VPN.VpnSyslogSetting(syslog as Partial<VPN.VpnSyslogSetting>))
      .then(() => {
        markSyslogSaved(syslog);
        setSaving(false);
        load();
      })
      .catch((e) => {
        setError(String(e));
        setSaving(false);
      });
  };

  return (
    <Card isFullHeight>
      <CardTitle>Syslog</CardTitle>
      <CardBody>
        {error && (
          <Alert
            variant="danger"
            title="Could not load or save syslog settings"
            isInline
            style={{ marginBlockEnd: "var(--pf-t--global--spacer--md)" }}
          >
            {error}
          </Alert>
        )}
        {syslog === null ? (
          <Bullseye>
            <Spinner size="lg" aria-label="Loading syslog" />
          </Bullseye>
        ) : (
          <Form>
            <FormGroup label="Send to a syslog server" fieldId="syslog-type">
              <FormSelect
                id="syslog-type"
                value={String(syslog.SaveType_u32 ?? 0)}
                onChange={(_e, v) => setField("SaveType_u32", Number(v))}
                aria-label="Syslog save type"
              >
                <FormSelectOption value="0" label="Disabled" />
                <FormSelectOption value="1" label="Server logs" />
                <FormSelectOption value="2" label="Server and Virtual Hub security logs" />
                <FormSelectOption value="3" label="Server and Virtual Hub all logs" />
              </FormSelect>
            </FormGroup>
            <FormGroup label="Syslog host name" fieldId="syslog-host">
              <TextInput
                id="syslog-host"
                value={host}
                onChange={(_e, v) => setField("Hostname_str", v)}
                isDisabled={!enabled}
                validated={hostValid ? "default" : "error"}
                aria-label="Syslog host name"
              />
              {!hostValid && (
                <FormHelperText>
                  <HelperText>
                    <HelperTextItem variant="error">
                      Enter the syslog server host name.
                    </HelperTextItem>
                  </HelperText>
                </FormHelperText>
              )}
            </FormGroup>
            <FormGroup label="Port" fieldId="syslog-port">
              <TextInput
                type="number"
                id="syslog-port"
                min={1}
                max={65535}
                value={String(syslog.Port_u32 ?? 514)}
                onChange={(_e, v) => setField("Port_u32", Number(v) || 0)}
                isDisabled={!enabled}
                validated={portValid ? "default" : "error"}
                aria-label="Syslog port"
              />
              {!portValid && (
                <FormHelperText>
                  <HelperText>
                    <HelperTextItem variant="error">
                      Enter a port between 1 and 65535.
                    </HelperTextItem>
                  </HelperText>
                </FormHelperText>
              )}
            </FormGroup>
            <Button
              variant="primary"
              onClick={save}
              isDisabled={saving || !valid}
              isLoading={saving}
            >
              Save
            </Button>
          </Form>
        )}
      </CardBody>
    </Card>
  );
};

// --- VPN over ICMP / DNS ----------------------------------------------------

const SpecialListenerCard: React.FunctionComponent = () => {
  const [listener, setListener, resetListener, markListenerSaved] = useDraftState<Record<
    string,
    unknown
  > | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);

  const load = React.useCallback(() => {
    setError(null);
    api
      .GetSpecialListener()
      .then((r) => resetListener(r as unknown as Record<string, unknown>))
      .catch((e) => setError(String(e)));
  }, [resetListener]);
  React.useEffect(() => {
    load();
  }, [load]);

  const setField = (k: string, v: unknown) =>
    setListener((prev) => (prev ? { ...prev, [k]: v } : prev));
  const save = () => {
    if (!listener) return;
    setSaving(true);
    api
      .SetSpecialListener(
        new VPN.VpnRpcSpecialListener(listener as Partial<VPN.VpnRpcSpecialListener>),
      )
      .then(() => {
        markListenerSaved(listener);
        setSaving(false);
        load();
      })
      .catch((e) => {
        setError(String(e));
        setSaving(false);
      });
  };

  return (
    <Card isFullHeight>
      <CardTitle>VPN over ICMP / DNS</CardTitle>
      <CardBody>
        {error && (
          <Alert
            variant="danger"
            title="Could not load or save VPN over ICMP/DNS"
            isInline
            style={{ marginBlockEnd: "var(--pf-t--global--spacer--md)" }}
          >
            {error}
          </Alert>
        )}
        {listener === null ? (
          <Bullseye>
            <Spinner size="lg" aria-label="Loading VPN over ICMP/DNS" />
          </Bullseye>
        ) : (
          <Form>
            <Switch
              id="vpn-icmp"
              label="Enable VPN over ICMP"
              isChecked={listener.VpnOverIcmpListener_bool === true}
              onChange={(_e, c) => setField("VpnOverIcmpListener_bool", c)}
            />
            <Switch
              id="vpn-dns"
              label="Enable VPN over DNS (UDP port 53)"
              isChecked={listener.VpnOverDnsListener_bool === true}
              onChange={(_e, c) => setField("VpnOverDnsListener_bool", c)}
            />
            <Button variant="primary" onClick={save} isDisabled={saving} isLoading={saving}>
              Save
            </Button>
          </Form>
        )}
      </CardBody>
    </Card>
  );
};

const EncryptionNetwork: React.FunctionComponent = () =>
  consoleMode === "demo" ? (
    <AppPage title="Server Certificate" description="Public certificate for this sample server.">
      <ServerCertCard readOnly />
    </AppPage>
  ) : (
    <AppPage
      title="Encryption And Network"
      description="Server administrator password, SSL certificate and cipher, and the network options that reach clients behind restrictive firewalls."
    >
      <Gallery hasGutter minWidths={{ default: "100%", sm: "320px" }}>
        <AdminPasswordCard />
        <ServerCertCard />
        <CipherCard />
        <KeepAliveCard />
        <SyslogCard />
        <SpecialListenerCard />
      </Gallery>
    </AppPage>
  );

export { EncryptionNetwork };
