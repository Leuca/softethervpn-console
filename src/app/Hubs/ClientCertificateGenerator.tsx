import * as React from "react";
import { consoleMode } from "@app/consoleMode";
import {
  Button,
  DescriptionList,
  DescriptionListDescription,
  DescriptionListGroup,
  DescriptionListTerm,
  Flex,
  Form,
  FormGroup,
  HelperText,
  HelperTextItem,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalVariant,
  TextInput,
  ToggleGroup,
  ToggleGroupItem,
} from "@patternfly/react-core";
import { DownloadIcon } from "@patternfly/react-icons";
import { FormErrorAlert } from "@app/components/FormErrorAlert";
import { useEditorDismiss } from "@app/managed/pendingDrafts";
import { downloadBlob } from "@app/utils/blob_utils";
import { generateClientCertificate } from "@app/utils/clientCertificate";

type Format = "pkcs12" | "pem";
type Identity = Awaited<ReturnType<typeof generateClientCertificate>>;

type GeneratorProps = {
  userName: string;
  onClose: () => void;
} & (
  | {
      cascade?: false;
      onUse: (publicDer: Uint8Array, filename: string) => void;
    }
  | {
      cascade: true;
      hostingServer: string;
      saveAction: "Create" | "Save";
      onUse: (publicDer: Uint8Array, filename: string, privateDer: Uint8Array) => void;
    }
);

export function ClientCertificateGenerator(props: GeneratorProps) {
  const { userName, onClose } = props;
  const id = React.useId();
  const initialName = Array.from(userName.trim()).slice(0, 64).join("");
  const [commonName, setCommonName] = React.useState(initialName);
  const [identity, setIdentity] = React.useState<Identity | null>(null);
  const [format, setFormat] = React.useState<Format>(props.cascade ? "pem" : "pkcs12");
  const [password, setPassword] = React.useState("");
  const [prepared, setPrepared] = React.useState<Blob | null>(null);
  const [downloadedCertificate, setDownloadedCertificate] = React.useState(false);
  const [downloadedKey, setDownloadedKey] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const operation = React.useRef<AbortController>(undefined);
  const result = React.useRef<HTMLDivElement>(null);
  const preparedDownload = React.useRef<HTMLButtonElement>(null);
  const dismiss = useEditorDismiss(
    true,
    busy || identity !== null || commonName !== initialName,
    onClose,
  );
  React.useLayoutEffect(() => () => operation.current?.abort(), []);
  React.useLayoutEffect(() => {
    if (identity) result.current?.focus();
  }, [identity]);
  React.useLayoutEffect(() => {
    if (prepared) preparedDownload.current?.focus();
  }, [prepared]);

  const run = async <T,>(task: (signal: AbortSignal) => Promise<T>, done: (value: T) => void) => {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    setError(null);
    try {
      const value = await task(controller.signal);
      if (!controller.signal.aborted) done(value);
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(cause instanceof Error ? cause.message : "Try again.");
    } finally {
      operation.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  const selectFormat = (next: Format) => {
    if (next === format) return;
    setFormat(next);
    if (!props.cascade) setDownloadedCertificate(false);
    setDownloadedKey(false);
    setPassword("");
    setPrepared(null);
    setError(null);
  };
  const basename =
    commonName
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^[-_]+|[-_]+$/g, "") || "vpn-user";
  const certificateName = `${basename}-certificate.pem`;
  const archiveBasename = `${basename}-identity`;
  const downloadsStarted =
    downloadedCertificate && ((props.cascade && format === "pem") || downloadedKey);
  const prepareArchive = () => {
    if (!identity) return;
    void run(
      async (signal) => {
        const { zipSync } = await import("fflate");
        const archive = await identity.exportPkcs12(password, signal);
        signal.throwIfAborted();
        const files = { [`${archiveBasename}.p12`]: archive };
        if (props.cascade) {
          files[certificateName] = new Uint8Array(
            new TextEncoder().encode(identity.certificatePem),
          );
        }
        const zip = zipSync(files, { level: 0 });
        return new Blob([new Uint8Array(zip)], { type: "application/zip" });
      },
      (blob) => {
        setPrepared(blob);
        setPassword("");
      },
    );
  };
  const downloadPrivateKey = () => {
    if (!identity) return;
    const download = (blob: Blob) => {
      downloadBlob(blob, `${basename}-private-key.pem`);
      setDownloadedKey(true);
      setPrepared(null);
    };
    if (prepared) return download(prepared);
    void run(
      async () =>
        new Blob([await identity.exportUnencryptedPrivateKeyPem()], {
          type: "application/x-pem-file",
        }),
      (blob) => {
        // A slow export can outlive Safari's transient user activation.
        if (navigator.userActivation?.isActive === false) setPrepared(blob);
        else download(blob);
      },
    );
  };

  return (
    <Modal isOpen variant={ModalVariant.small} onClose={dismiss} aria-labelledby={id}>
      <ModalHeader title="Generate certificate" labelId={id} />
      <ModalBody>
        <FormErrorAlert title="Certificate operation failed" error={error} />
        {props.cascade && (
          <HelperText>
            <HelperTextItem>
              {consoleMode === "demo" ? (
                "The saved demo cascade keeps only the public certificate. No server is contacted."
              ) : (
                <>
                  Register only the public certificate{format === "pkcs12" ? " from the ZIP" : ""}{" "}
                  on the destination. {props.saveAction} sends the private key to the cascade host{" "}
                  <strong style={{ overflowWrap: "anywhere" }}>{props.hostingServer}</strong>.
                </>
              )}
            </HelperTextItem>
          </HelperText>
        )}
        <Form
          id={`${id}-form`}
          onSubmit={(event) => {
            event.preventDefault();
            if (!identity && commonName.trim())
              void run(() => generateClientCertificate(commonName), setIdentity);
            else if (!prepared && format === "pkcs12" && password.trim()) prepareArchive();
          }}
        >
          {identity ? (
            <>
              <div ref={result} tabIndex={-1} aria-label="Generated certificate">
                <DescriptionList isCompact orientation={{ md: "horizontal" }}>
                  <DescriptionListGroup>
                    <DescriptionListTerm>Common name</DescriptionListTerm>
                    <DescriptionListDescription style={{ overflowWrap: "anywhere" }}>
                      {commonName.trim()}
                    </DescriptionListDescription>
                  </DescriptionListGroup>
                  <DescriptionListGroup>
                    <DescriptionListTerm>Expires</DescriptionListTerm>
                    <DescriptionListDescription>
                      {identity.expiresAt.toLocaleDateString()}
                    </DescriptionListDescription>
                  </DescriptionListGroup>
                  <DescriptionListGroup>
                    <DescriptionListTerm>SHA-256 fingerprint</DescriptionListTerm>
                    <DescriptionListDescription style={{ overflowWrap: "anywhere" }}>
                      {identity.fingerprintSha256.match(/[^:]+:?/g)?.map((chunk, index) => (
                        <React.Fragment key={index}>
                          {chunk}
                          <wbr />
                        </React.Fragment>
                      ))}
                    </DescriptionListDescription>
                  </DescriptionListGroup>
                </DescriptionList>
              </div>
              <ToggleGroup aria-label="Download format">
                <ToggleGroupItem
                  text="PKCS #12"
                  isSelected={format === "pkcs12"}
                  isDisabled={busy}
                  onChange={() => selectFormat("pkcs12")}
                />
                <ToggleGroupItem
                  text="PEM"
                  isSelected={format === "pem"}
                  isDisabled={busy}
                  onChange={() => selectFormat("pem")}
                />
              </ToggleGroup>
              {format === "pkcs12" && !prepared && (
                <FormGroup label="New archive password" fieldId={`${id}-password`} isRequired>
                  <TextInput
                    id={`${id}-password`}
                    type="password"
                    autoComplete="new-password"
                    aria-describedby={`${id}-password-hint`}
                    value={password}
                    isDisabled={busy}
                    isRequired
                    onChange={(_event, value) => setPassword(value)}
                  />
                  <HelperText id={`${id}-password-hint`}>
                    <HelperTextItem>Printable ASCII characters only.</HelperTextItem>
                  </HelperText>
                </FormGroup>
              )}
              {format === "pem" && (
                <HelperText id={`${id}-pem-warning`}>
                  <HelperTextItem>The PEM private key is not encrypted.</HelperTextItem>
                </HelperText>
              )}
              <Flex gap={{ default: "gapSm" }}>
                {format === "pem" && (
                  <Button
                    variant="secondary"
                    icon={<DownloadIcon />}
                    onClick={() => {
                      downloadBlob(
                        new Blob([identity.certificatePem], { type: "application/x-pem-file" }),
                        certificateName,
                      );
                      setDownloadedCertificate(true);
                    }}
                  >
                    Download certificate
                  </Button>
                )}
                {format === "pem" ? (
                  <Button
                    ref={preparedDownload}
                    aria-describedby={`${id}-pem-warning`}
                    variant="secondary"
                    icon={<DownloadIcon />}
                    isLoading={busy}
                    isAriaDisabled={busy}
                    onClick={downloadPrivateKey}
                  >
                    Download private key
                  </Button>
                ) : prepared ? (
                  <Button
                    ref={preparedDownload}
                    variant="secondary"
                    icon={<DownloadIcon />}
                    onClick={() => {
                      downloadBlob(prepared, `${archiveBasename}.zip`);
                      setDownloadedCertificate(true);
                      setDownloadedKey(true);
                    }}
                  >
                    Download ZIP
                  </Button>
                ) : (
                  <Button
                    variant="secondary"
                    onClick={prepareArchive}
                    isLoading={busy}
                    isDisabled={busy || !password.trim()}
                  >
                    Prepare PKCS #12
                  </Button>
                )}
              </Flex>
              {format === "pem" && prepared ? (
                <HelperText aria-live="polite">
                  <HelperTextItem>
                    Key file ready. Select Download private key again.
                  </HelperTextItem>
                </HelperText>
              ) : (
                !downloadsStarted && (
                  <HelperText>
                    <HelperTextItem>
                      {format === "pkcs12"
                        ? "Download the ZIP to use this certificate."
                        : props.cascade
                          ? "Download the public certificate to use this identity."
                          : "Download both PEM files to use this certificate."}
                    </HelperTextItem>
                  </HelperText>
                )
              )}
            </>
          ) : (
            <FormGroup label="Common name" fieldId={`${id}-name`} isRequired>
              <TextInput
                id={`${id}-name`}
                autoFocus
                value={commonName}
                isDisabled={busy}
                isRequired
                onChange={(_event, value) => setCommonName(value)}
              />
            </FormGroup>
          )}
        </Form>
      </ModalBody>
      <ModalFooter>
        {identity ? (
          <Button
            isDisabled={!downloadsStarted}
            isAriaDisabled={downloadsStarted && busy}
            onClick={() => {
              if (props.cascade) {
                void run(identity.exportPrivateKeyDer, (key) =>
                  props.onUse(identity.certificateDer, certificateName, key),
                );
              } else {
                props.onUse(identity.certificateDer, certificateName);
              }
            }}
          >
            Use certificate
          </Button>
        ) : (
          <Button
            type="submit"
            form={`${id}-form`}
            isLoading={busy}
            isDisabled={!commonName.trim() || busy}
          >
            Generate
          </Button>
        )}
        <Button variant="link" onClick={dismiss}>
          Cancel
        </Button>
      </ModalFooter>
    </Modal>
  );
}
