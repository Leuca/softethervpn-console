import * as React from "react";
import { useEditorDismiss } from "@app/managed/pendingDrafts";
import { useManagedSession } from "@app/managed/ManagedSessionGate";
import { useServer } from "@app/ServerContext";
import { ClientCertificateGenerator } from "./ClientCertificateGenerator";
import {
  Alert,
  Bullseye,
  Button,
  Checkbox,
  EmptyState,
  EmptyStateActions,
  EmptyStateBody,
  EmptyStateFooter,
  ExpandableSection,
  FileUpload,
  Flex,
  FlexItem,
  Form,
  FormGroup,
  FormHelperText,
  FormSelect,
  FormSelectOption,
  HelperText,
  HelperTextItem,
  Label,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalVariant,
  Spinner,
  TextInput,
} from "@patternfly/react-core";
import { ActionsColumn, Tbody, Td, Th, Thead, Tr } from "@patternfly/react-table";
import { ScrollableTable } from "@app/components/ScrollableTable";
import { PlusCircleIcon } from "@patternfly/react-icons";
import * as VPN from "vpnrpc/dist/vpnrpc";
import { api } from "@app/utils/vpnrpc_settings";
import { consoleMode } from "@app/consoleMode";
import { FormErrorAlert } from "@app/components/FormErrorAlert";
import { CertificateModal } from "@app/CertificateViewer/CertificateViewer";
import { SecurityPolicyModal } from "@app/Hubs/SecurityPolicyModal";
import { KeyValueTable } from "@app/components/KeyValueTable";
import { binToBytes } from "@app/utils/blob_utils";
import { recordChanged } from "@app/utils/dirty";
import { formatOptionalDate } from "@app/utils/format";
import { extractPkcs12KeyPair, isPkcs12File, validateCascadeKeyPair } from "@app/utils/pkcs12";
import { hashSoftEtherPassword } from "@app/utils/sha0";
import { useTransitionRefresh } from "@app/utils/useTransitionRefresh";
import { certificateBytesToDer } from "@app/utils/x509";
import { PemConverter } from "@peculiar/x509";
import { fromEvent } from "file-selector";

// Cascade client-auth methods. RADIUS / NT domain auth is the plain-password
// type (the server forwards the plaintext); "standard" password auth is SHA-0
// hashed client-side and only works against local hub users.
const LINK_AUTH_TYPES = [
  { value: VPN.VpnRpcClientAuthType.Anonymous, label: "Anonymous" },
  { value: VPN.VpnRpcClientAuthType.SHA0_Hashed_Password, label: "Standard password" },
  { value: VPN.VpnRpcClientAuthType.PlainPassword, label: "RADIUS / NT domain (plain password)" },
  { value: VPN.VpnRpcClientAuthType.Cert, label: "Client certificate" },
];

// Read a certificate file, validating that it parses before returning bytes.
const readCertBytes = (
  file: File,
  onBytes: (b: Uint8Array) => void,
  onError: (m: string) => void,
): FileReader => {
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const bytes = new Uint8Array(reader.result as ArrayBuffer);
      onBytes(certificateBytesToDer(bytes));
    } catch {
      onError("The file is not a valid certificate (PEM or DER).");
    }
  };
  reader.onerror = () => onError("The certificate file could not be read.");
  reader.readAsArrayBuffer(file);
  return reader;
};

// Read a private key. The RPC decodes the key with no passphrase
// (InRpcClientAuth -> BufToK(..., NULL)), so an encrypted key would fail
// silently server-side; direct those files through the PKCS #12 flow instead.
const readKeyBytes = (
  file: File,
  onBytes: (b: Uint8Array) => void,
  onError: (m: string) => void,
): FileReader => {
  const reader = new FileReader();
  reader.onload = () => {
    let bytes = new Uint8Array(reader.result as ArrayBuffer);
    // DER keys start with an ASN.1 SEQUENCE; never interpret their contents as PEM text.
    if (bytes[0] === 0x30) {
      onBytes(bytes);
      return;
    }
    const text = new TextDecoder("latin1").decode(bytes);
    if (/ENCRYPTED PRIVATE KEY|Proc-Type:\s*4,\s*ENCRYPTED|DEK-Info:/i.test(text)) {
      onError(
        "Encrypted private-key files cannot be imported separately. Use a PKCS #12 archive instead.",
      );
      return;
    }
    if (text.includes("-----BEGIN ")) {
      try {
        const blocks = PemConverter.decodeWithHeaders(text);
        if (blocks.length !== 1 || !/^(?:RSA )?PRIVATE KEY$/.test(blocks[0].type)) {
          throw new Error("Expected one private key.");
        }
        bytes = new Uint8Array(blocks[0].rawData);
      } catch {
        onError("The file does not contain a single unencrypted PEM private key.");
        return;
      }
    }
    onBytes(bytes);
  };
  reader.onerror = () => onError("The private key file could not be read.");
  reader.readAsArrayBuffer(file);
  return reader;
};

// _bin fields round-tripped from GetLink arrive as base64 strings; convert to
// real bytes before SetLink so the client does not double-encode them.
const LINK_BIN_KEYS = ["HashedPassword_bin", "ClientX_bin", "ClientK_bin", "ServerCert_bin"];
const AUTH_KEYS = [
  "AuthType_u32",
  "Username_str",
  "HashedPassword_bin",
  "PlainPassword_str",
  "ClientX_bin",
  "ClientK_bin",
];
const PROXY_KEYS = [
  "ProxyType_u32",
  "ProxyName_str",
  "ProxyPort_u32",
  "ProxyUsername_str",
  "ProxyPassword_str",
];
const ADVANCED_KEYS = [
  "MaxConnection_u32",
  "UseEncrypt_bool",
  "UseCompress_bool",
  "HalfConnection_bool",
  "DisableQoS_bool",
  "NoRoutingTracking_bool",
  "NoUdpAcceleration_bool",
  "AdditionalConnectionInterval_u32",
  "ConnectionDisconnectSpan_u32",
];

const MIN_TCP_CONNECTIONS = 1;
const MAX_TCP_CONNECTIONS = 32;
const NATIVE_CASCADE_TCP_CONNECTIONS = 8;

// Advanced tuning defaults for a new cascade (mirror the native client).
const ADVANCED_DEFAULTS: Record<string, number | boolean> = {
  MaxConnection_u32: NATIVE_CASCADE_TCP_CONNECTIONS,
  UseEncrypt_bool: true,
  UseCompress_bool: false,
  HalfConnection_bool: false,
  DisableQoS_bool: false,
  NoRoutingTracking_bool: true,
  NoUdpAcceleration_bool: false,
  AdditionalConnectionInterval_u32: 1,
  ConnectionDisconnectSpan_u32: 0,
};

// Shared advanced-settings block for the create and edit forms. `get`/`set` bind
// it either to local create state or to the working edit object.
const AdvancedFields: React.FunctionComponent<{
  idPrefix: string;
  get: (key: string) => unknown;
  set: (key: string, value: unknown) => void;
}> = ({ idPrefix, get, set }) => {
  const bool = (key: string) => Boolean(get(key));
  const checkbox = (key: string, label: string) => (
    <Checkbox
      id={`${idPrefix}-${key}`}
      label={label}
      isChecked={bool(key)}
      onChange={(_event, checked) => set(key, checked)}
    />
  );
  // Number fields hold the raw string while editing (so the field can be cleared)
  // and are coerced to integers at save time by coerceLinkNumbers.
  const numField = (key: string, label: string, fallback: number, ariaLabel: string) => (
    <FormGroup label={label} fieldId={`${idPrefix}-${key}`}>
      <TextInput
        type="number"
        id={`${idPrefix}-${key}`}
        value={String(get(key) ?? fallback)}
        onChange={(_event, value) => set(key, value)}
        aria-label={ariaLabel}
      />
    </FormGroup>
  );
  return (
    <ExpandableSection toggleText="Advanced settings">
      {numField(
        "MaxConnection_u32",
        "Number of TCP connections",
        NATIVE_CASCADE_TCP_CONNECTIONS,
        "Number of TCP connections",
      )}
      {checkbox("UseEncrypt_bool", "Encrypt the VPN communication")}
      {checkbox("UseCompress_bool", "Compress the data")}
      {checkbox("HalfConnection_bool", "Use half-duplex mode (with multiple connections)")}
      {checkbox("DisableQoS_bool", "Disable VoIP / QoS control")}
      {checkbox("NoRoutingTracking_bool", "No adjustments of routing table")}
      {checkbox("NoUdpAcceleration_bool", "Disable UDP acceleration")}
      {numField(
        "AdditionalConnectionInterval_u32",
        "Additional connection interval (seconds)",
        1,
        "Additional connection interval",
      )}
      {numField(
        "ConnectionDisconnectSpan_u32",
        "Connection life of each TCP connection (seconds, 0 = no expiry)",
        0,
        "Connection life",
      )}
    </ExpandableSection>
  );
};

// Coerce the advanced numeric fields (held as strings while editing) to valid
// integers before sending. MaxConnection is clamped to the native range (1..32),
// interval is at least 1, and connection-life may be 0 (no expiry).
const coerceLinkNumbers = (obj: Record<string, unknown>): void => {
  const asInt = (value: unknown, min: number, max?: number): number => {
    const n = Math.floor(Number(value));
    if (!Number.isFinite(n)) {
      return min;
    }
    return Math.min(Math.max(n, min), max ?? n);
  };
  if ("MaxConnection_u32" in obj)
    obj.MaxConnection_u32 = asInt(obj.MaxConnection_u32, MIN_TCP_CONNECTIONS, MAX_TCP_CONNECTIONS);
  if ("AdditionalConnectionInterval_u32" in obj)
    obj.AdditionalConnectionInterval_u32 = asInt(obj.AdditionalConnectionInterval_u32, 1);
  if ("ConnectionDisconnectSpan_u32" in obj)
    obj.ConnectionDisconnectSpan_u32 = asInt(obj.ConnectionDisconnectSpan_u32, 0);
  if ("ProxyPort_u32" in obj) obj.ProxyPort_u32 = asInt(obj.ProxyPort_u32, 0);
};

const advancedComplete = (get: (key: string) => unknown): boolean => {
  const maxConnection = Number(get("MaxConnection_u32") ?? NATIVE_CASCADE_TCP_CONNECTIONS);
  const interval = Number(get("AdditionalConnectionInterval_u32") ?? 1);
  const disconnectSpan = Number(get("ConnectionDisconnectSpan_u32") ?? 0);
  return (
    Number.isInteger(maxConnection) &&
    maxConnection >= MIN_TCP_CONNECTIONS &&
    maxConnection <= MAX_TCP_CONNECTIONS &&
    (!get("HalfConnection_bool") || maxConnection > MIN_TCP_CONNECTIONS) &&
    Number.isInteger(interval) &&
    interval >= 1 &&
    Number.isInteger(disconnectSpan) &&
    disconnectSpan >= 0
  );
};

// Existing cascades may come back from older/native configurations with zeroes
// for advanced fields that the web create form treats as invalid. Edit-save
// coerces those before SetLink, so do not let them block unrelated edits.
const editAdvancedComplete = (get: (key: string) => unknown): boolean => {
  const finiteNumber = (key: string): boolean => {
    const value = get(key);
    if (value === undefined || value === null) {
      return true;
    }
    return value !== "" && Number.isFinite(Number(value));
  };
  return (
    finiteNumber("MaxConnection_u32") &&
    finiteNumber("AdditionalConnectionInterval_u32") &&
    finiteNumber("ConnectionDisconnectSpan_u32")
  );
};

const PROXY_TYPES = [
  { value: VPN.VpnRpcProxyType.Direct, label: "Direct (no proxy)" },
  { value: VPN.VpnRpcProxyType.HTTP, label: "HTTP proxy" },
  { value: VPN.VpnRpcProxyType.SOCKS, label: "SOCKS proxy" },
];

// A proxy config is complete when it is Direct, or has a host and a valid port.
const proxyComplete = (get: (key: string) => unknown): boolean => {
  if ((Number(get("ProxyType_u32")) || 0) === VPN.VpnRpcProxyType.Direct) {
    return true;
  }
  const host = String(get("ProxyName_str") ?? "").trim();
  const port = Number(get("ProxyPort_u32"));
  return host.length > 0 && Number.isInteger(port) && port >= 1 && port <= 65535;
};

// Shared proxy block for the create and edit forms.
const ProxyFields: React.FunctionComponent<{
  idPrefix: string;
  get: (key: string) => unknown;
  set: (key: string, value: unknown) => void;
}> = ({ idPrefix, get, set }) => {
  const type = Number(get("ProxyType_u32")) || 0;
  return (
    <ExpandableSection toggleText="Proxy">
      <FormGroup label="Proxy type" fieldId={`${idPrefix}-proxytype`}>
        <FormSelect
          id={`${idPrefix}-proxytype`}
          value={type}
          onChange={(_event, value) => set("ProxyType_u32", Number(value))}
          aria-label="Proxy type"
        >
          {PROXY_TYPES.map((option) => (
            <FormSelectOption key={option.value} value={option.value} label={option.label} />
          ))}
        </FormSelect>
      </FormGroup>
      {type !== VPN.VpnRpcProxyType.Direct && (
        <>
          <FormGroup label="Proxy host" isRequired fieldId={`${idPrefix}-proxyhost`}>
            <TextInput
              isRequired
              id={`${idPrefix}-proxyhost`}
              value={String(get("ProxyName_str") ?? "")}
              onChange={(_event, value) => set("ProxyName_str", value)}
              aria-label="Proxy host"
            />
          </FormGroup>
          <FormGroup label="Proxy port" isRequired fieldId={`${idPrefix}-proxyport`}>
            <TextInput
              isRequired
              type="number"
              id={`${idPrefix}-proxyport`}
              value={String(get("ProxyPort_u32") ?? "")}
              onChange={(_event, value) => set("ProxyPort_u32", value)}
              aria-label="Proxy port"
            />
          </FormGroup>
          <FormGroup label="Proxy username" fieldId={`${idPrefix}-proxyuser`}>
            <TextInput
              id={`${idPrefix}-proxyuser`}
              value={String(get("ProxyUsername_str") ?? "")}
              onChange={(_event, value) => set("ProxyUsername_str", value)}
              aria-label="Proxy username"
            />
          </FormGroup>
          <FormGroup label="Proxy password" fieldId={`${idPrefix}-proxypass`}>
            <TextInput
              type="password"
              id={`${idPrefix}-proxypass`}
              value={String(get("ProxyPassword_str") ?? "")}
              onChange={(_event, value) => set("ProxyPassword_str", value)}
              aria-label="Proxy password"
            />
          </FormGroup>
        </>
      )}
    </ExpandableSection>
  );
};

const emptyServerCertificateUpload = { filename: "", reading: false, error: null };

// Keep file resolution and reading with the draft across subdialogs.
function useServerCertificateUpload() {
  const [upload, setUpload] = React.useState<{
    filename: string;
    reading: boolean;
    error: string | null;
  }>(emptyServerCertificateUpload);
  const reader = React.useRef<FileReader>(undefined);
  const pendingDrop = React.useRef<object>(undefined);
  const abort = React.useCallback(() => {
    pendingDrop.current = undefined;
    reader.current?.abort();
    reader.current = undefined;
  }, []);
  React.useLayoutEffect(() => abort, [abort]);

  const reset = () => {
    abort();
    setUpload(emptyServerCertificateUpload);
  };
  const read = (file: File, onBytes: (bytes: Uint8Array) => void) => {
    abort();
    const filename = file.name;
    setUpload({ filename, reading: true, error: null });
    const finish = (error: string | null) => {
      reader.current = undefined;
      setUpload({ filename, reading: false, error });
    };
    const pending = readCertBytes(
      file,
      (bytes) => {
        if (reader.current !== pending) return;
        onBytes(bytes);
        finish(null);
      },
      (error) => {
        if (reader.current === pending) finish(error);
      },
    );
    reader.current = pending;
  };
  const beginDrop = (event: object) => {
    abort();
    pendingDrop.current = event;
    setUpload({ ...emptyServerCertificateUpload, reading: true });
  };
  const finishDrop = (
    event: object,
    file: File | undefined,
    onBytes: (bytes: Uint8Array) => void,
  ) => {
    if (pendingDrop.current !== event) return;
    pendingDrop.current = undefined;
    if (file) read(file, onBytes);
    else {
      setUpload({
        ...emptyServerCertificateUpload,
        error: "The dropped certificate file could not be opened.",
      });
    }
  };
  return {
    upload,
    read,
    reset,
    beginDrop,
    finishDrop,
    unresolved: upload.reading || upload.error !== null,
  };
}

// SoftEther stores a verification flag and an optional pinned server certificate.
const ServerCertificateFields: React.FunctionComponent<{
  idPrefix: string;
  get: (key: string) => unknown;
  set: (key: string, value: unknown) => void;
  certificate: ReturnType<typeof useServerCertificateUpload>;
  onViewCert: (cert: Uint8Array | string) => void;
}> = ({ idPrefix, get, set, certificate, onViewCert }) => {
  const {
    upload: { filename, reading, error },
    read,
    reset,
    beginDrop,
    finishDrop,
    unresolved,
  } = certificate;
  const checkServerCert = Boolean(get("CheckServerCert_bool"));
  const showPin = checkServerCert || unresolved;
  const active = React.useRef(false);
  React.useLayoutEffect(() => {
    active.current = showPin;
    return () => {
      active.current = false;
    };
  }, [showPin]);
  const pinnedCert = binToBytes(get("ServerCert_bin"));
  const setPin = (bytes: Uint8Array) => set("ServerCert_bin", bytes);
  const removePin = () => {
    reset();
    set("ServerCert_bin", undefined);
  };
  return (
    <FormGroup label="Server certificate" fieldId={`${idPrefix}-servercert`} isStack>
      <Checkbox
        id={`${idPrefix}-checkservercert`}
        label="Always verify the destination server certificate"
        isChecked={checkServerCert}
        onChange={(_event, checked) => set("CheckServerCert_bool", checked)}
      />
      {showPin && (
        <>
          {pinnedCert && (
            <Flex gap={{ default: "gapSm" }}>
              <FlexItem>
                <Button
                  variant="link"
                  isInline
                  onClick={() => onViewCert(get("ServerCert_bin") as Uint8Array | string)}
                >
                  View pinned certificate
                </Button>
              </FlexItem>
              <FlexItem>
                <Button variant="link" isInline onClick={removePin}>
                  Remove pinned certificate
                </Button>
              </FlexItem>
            </Flex>
          )}
          <FileUpload
            id={`${idPrefix}-servercert`}
            filename={filename}
            filenamePlaceholder={
              pinnedCert
                ? "Replace pinned server certificate"
                : "Optionally pin a specific server certificate"
            }
            browseButtonText={pinnedCert ? "Replace" : "Upload"}
            hideDefaultPreview
            onFileInputChange={(event, file) => {
              if (active.current && !("type" in event && event.type === "drop")) {
                read(file, setPin);
              }
            }}
            clearButtonText={unresolved ? "Cancel replacement" : "Clear"}
            isClearButtonDisabled={!unresolved && !filename}
            onClearClick={unresolved ? reset : removePin}
            dropzoneProps={{
              accept: { "application/x-x509-ca-cert": [".cer", ".crt", ".cert", ".pem"] },
              getFilesFromEvent: (event) => {
                if ("type" in event && event.type === "drop") {
                  beginDrop(event);
                  return fromEvent(event).catch(() => []);
                }
                return fromEvent(event);
              },
              onDrop: (accepted, _rejected, event) => finishDrop(event, accepted[0], setPin),
            }}
            filenameAriaLabel="Server certificate file name"
          />
          <FormHelperText>
            <HelperText>
              <HelperTextItem variant={error ? "error" : "default"}>
                {error ??
                  (reading
                    ? "Reading destination certificate..."
                    : "If pinned, the server must present exactly this certificate.")}
              </HelperTextItem>
            </HelperText>
          </FormHelperText>
        </>
      )}
    </FormGroup>
  );
};

// GetLinkStatus returns many fields; surface the connection summary only.
const STATUS_KEYS = [
  "Connected_bool",
  "ServerName_str",
  "ServerPort_u32",
  "ServerProductName_str",
  "NumConnectionsEatablished_u32",
  "NumTcpConnections_u32",
  "StartTime_dt",
  "CurrentConnectionEstablishTime_dt",
];

type StatusLabel = { text: string; color: "green" | "grey" | "red" | "blue" };

// A cascade is offline (administratively down), connected, retrying after an
// error, or connecting. LastError_u32 is a SoftEther error code (0 = none).
const linkStatus = (l: VPN.VpnRpcEnumLinkItem): StatusLabel => {
  if (consoleMode === "demo") {
    if (l.Online_bool && !l.Connected_bool) return { text: "Hub offline", color: "grey" };
    return l.Online_bool
      ? { text: "Online (simulated)", color: "blue" }
      : { text: "Offline", color: "grey" };
  }
  if (!l.Online_bool) {
    return { text: "Offline", color: "grey" };
  }
  if (l.Connected_bool) {
    return { text: "Connected", color: "green" };
  }
  if (l.LastError_u32) {
    return { text: `Error (code ${l.LastError_u32})`, color: "red" };
  }
  return { text: "Connecting", color: "blue" };
};

const linkIsTransitioning = (link: VPN.VpnRpcEnumLinkItem): boolean =>
  link.Online_bool && !link.Connected_bool;

interface StatusState {
  name: string;
  status: Record<string, unknown> | null;
  error: string | null;
}

// True when the auth section has everything it needs to save. `password` may be
// empty in edit mode when the existing secret is kept (hasSecret).
const authComplete = (
  get: (key: string) => unknown,
  password: string,
  hasSecret: boolean,
): boolean => {
  const type = Number(get("AuthType_u32")) || 0;
  const username = String(get("Username_str") ?? "").trim();
  const { Anonymous, SHA0_Hashed_Password, PlainPassword, Cert } = VPN.VpnRpcClientAuthType;
  if (type === Anonymous) {
    return true;
  }
  if (type === SHA0_Hashed_Password || type === PlainPassword) {
    return username.length > 0 && (password.length > 0 || hasSecret);
  }
  if (type === Cert) {
    return (
      username.length > 0 &&
      binToBytes(get("ClientX_bin")) !== null &&
      binToBytes(get("ClientK_bin")) !== null
    );
  }
  return false;
};

const authTypeNeedsUsername = (type: number): boolean => {
  const { SHA0_Hashed_Password, PlainPassword, Cert } = VPN.VpnRpcClientAuthType;
  return type === SHA0_Hashed_Password || type === PlainPassword || type === Cert;
};

const authHasSecret = (get: (key: string) => unknown): boolean => {
  const { SHA0_Hashed_Password, PlainPassword, Cert } = VPN.VpnRpcClientAuthType;
  const type = Number(get("AuthType_u32")) || 0;
  if (type === SHA0_Hashed_Password) {
    return binToBytes(get("HashedPassword_bin")) !== null;
  }
  if (type === PlainPassword) {
    return String(get("PlainPassword_str") ?? "").length > 0;
  }
  if (type === Cert) {
    return binToBytes(get("ClientX_bin")) !== null && binToBytes(get("ClientK_bin")) !== null;
  }
  return true;
};

const editAuthComplete = (
  get: (key: string) => unknown,
  original: Record<string, unknown> | null,
  password: string,
  touched: Set<string>,
): boolean => {
  const type = Number(get("AuthType_u32")) || 0;
  const originalType = Number(original?.AuthType_u32 ?? type) || 0;
  const username = String(get("Username_str") ?? "").trim();
  const authTypeChanged = type !== originalType;
  const secretChanged =
    password.length > 0 ||
    ["HashedPassword_bin", "PlainPassword_str", "ClientX_bin", "ClientK_bin"].some((key) =>
      touched.has(key),
    );
  if (!authTypeChanged && !secretChanged) {
    return authTypeNeedsUsername(type) ? username.length > 0 : true;
  }
  return authComplete(get, password, authHasSecret(get));
};

// Write the chosen auth method's fields onto `target` from the auth inputs.
// A blank password leaves the secret already on `target` untouched (edit keeps
// the existing one); _bin fields are handed real bytes.
const applyAuth = (
  target: Record<string, unknown>,
  get: (key: string) => unknown,
  password: string,
): void => {
  const { SHA0_Hashed_Password, PlainPassword, Cert } = VPN.VpnRpcClientAuthType;
  const type = Number(get("AuthType_u32")) || 0;
  const username = String(get("Username_str") ?? "").trim();
  target.AuthType_u32 = type;
  target.Username_str = username;
  if (type === SHA0_Hashed_Password) {
    if (password.length > 0) {
      target.HashedPassword_bin = hashSoftEtherPassword(username, password);
    }
  } else if (type === PlainPassword) {
    if (password.length > 0) {
      target.PlainPassword_str = password;
    }
  } else if (type === Cert) {
    const x = binToBytes(get("ClientX_bin"));
    const k = binToBytes(get("ClientK_bin"));
    if (x) {
      target.ClientX_bin = x;
    }
    if (k) {
      target.ClientK_bin = k;
    }
  }
};

interface ClientCertificateUploadState {
  certFilename: string;
  certError: string | null;
  keyFilename: string;
  keyError: string | null;
  pkcs12Bytes: Uint8Array | null;
  pkcs12Password: string;
  pkcs12Error: string | null;
}

const emptyClientCertificateUpload = (): ClientCertificateUploadState => ({
  certFilename: "",
  certError: null,
  keyFilename: "",
  keyError: null,
  pkcs12Bytes: null,
  pkcs12Password: "",
  pkcs12Error: null,
});

type ClientFileKind = "certificate" | "private key";
type DropRead = {
  current: () => boolean;
  finish: () => void;
  fail: (message: string) => void;
};

// The draft owns a drop from file selection through reading and pair validation.
function useClientIdentityDrop() {
  const [pending, setPending] = React.useState<{
    event: object;
    kind: ClientFileKind;
    file?: File | null;
    error?: string;
  }>();
  const operation = React.useRef<{ event: object; started: boolean; reader?: FileReader }>(
    undefined,
  );
  const abort = React.useCallback(() => {
    const active = operation.current;
    operation.current = undefined;
    active?.reader?.abort();
  }, []);
  React.useLayoutEffect(() => abort, [abort]);
  const reset = () => {
    abort();
    setPending(undefined);
  };
  const begin = (event: object, kind: ClientFileKind) => {
    abort();
    operation.current = { event, started: false };
    setPending({ event, kind });
  };
  const finish = (event: object, kind: ClientFileKind, file: File | null) => {
    if (operation.current?.event === event) setPending({ event, kind, file });
  };
  const startRead = (
    start: (kind: ClientFileKind, file: File, drop: DropRead) => FileReader | undefined,
  ) => {
    const active = operation.current;
    if (!active || active.started || !pending?.file || pending.event !== active.event) return;
    active.started = true;
    const current = () => operation.current === active;
    active.reader = start(pending.kind, pending.file, {
      current,
      finish: () => {
        if (!current()) return;
        operation.current = undefined;
        setPending(undefined);
      },
      fail: (error) => {
        if (!current()) return;
        operation.current = undefined;
        setPending({ ...pending, file: null, error });
      },
    });
  };
  return { pending, begin, finish, startRead, reset };
}

const hasStagedClientKey = (upload: ClientCertificateUploadState, key: unknown) =>
  Boolean((upload.keyFilename || upload.pkcs12Bytes) && key);

const confirmDiscardStagedIdentity = (
  upload: ClientCertificateUploadState,
  certificate: unknown,
  key: unknown,
  action: string,
) => {
  const staged = hasStagedClientKey(upload, key)
    ? "certificate and private key"
    : upload.certFilename && certificate
      ? "certificate"
      : null;
  return !staged || window.confirm(`Discard the staged ${staged} to ${action}?`);
};

// Shared authentication editor for the create and edit forms. Reads/writes
// AuthType_u32, Username_str and the certificate ClientX_bin/ClientK_bin on the
// parent object via get/set; the plaintext password is a separate controlled
// value (in edit mode, blank keeps the existing secret). Certificate-upload
// state is owned by the parent so it survives step-aside modals.
const AuthFields: React.FunctionComponent<{
  idPrefix: string;
  get: (key: string) => unknown;
  set: (key: string, value: unknown) => void;
  setCertificatePair: (
    certificate: Uint8Array | undefined,
    privateKey: Uint8Array | undefined,
  ) => void;
  certificateUpload: ClientCertificateUploadState;
  setCertificateUpload: React.Dispatch<React.SetStateAction<ClientCertificateUploadState>>;
  clientDrop: ReturnType<typeof useClientIdentityDrop>;
  deferClientDrop: boolean;
  password: string;
  setPassword: (value: string) => void;
  passwordPlaceholder?: string;
  onGenerate: () => void;
  generatorRef: React.RefCallback<HTMLButtonElement>;
  submitting: boolean;
  onViewCert: (cert: Uint8Array | string) => void;
}> = ({
  idPrefix,
  get,
  set,
  setCertificatePair,
  certificateUpload,
  setCertificateUpload,
  clientDrop,
  deferClientDrop,
  password,
  setPassword,
  passwordPlaceholder,
  onGenerate,
  generatorRef,
  submitting,
  onViewCert,
}) => {
  const { Anonymous, SHA0_Hashed_Password, PlainPassword, Cert } = VPN.VpnRpcClientAuthType;
  const authType = Number(get("AuthType_u32")) || Anonymous;
  const hasClientCertificate = !!binToBytes(get("ClientX_bin"));
  const needsUsername =
    authType === SHA0_Hashed_Password || authType === PlainPassword || authType === Cert;
  const {
    certFilename,
    certError,
    keyFilename,
    keyError,
    pkcs12Bytes,
    pkcs12Password,
    pkcs12Error,
  } = certificateUpload;
  const updateCertificateUpload = (update: Partial<ClientCertificateUploadState>) =>
    setCertificateUpload((current) => ({ ...current, ...update }));
  const setKeyFilename = (value: string) => updateCertificateUpload({ keyFilename: value });
  const setKeyError = (value: string | null) => updateCertificateUpload({ keyError: value });
  const setPkcs12Password = (value: string) => updateCertificateUpload({ pkcs12Password: value });
  const setPkcs12Error = (value: string | null) => updateCertificateUpload({ pkcs12Error: value });
  const [openingPkcs12, setOpeningPkcs12] = React.useState(false);

  const clearClientIdentity = () => {
    setCertificatePair(undefined, undefined);
  };
  const pickerRead = React.useRef<FileReader>(undefined);
  const importEpoch = React.useRef(0);
  const activeUpload = React.useRef<ClientCertificateUploadState>(undefined);
  const uploadEvents = React.useRef(new WeakSet<object>());
  React.useLayoutEffect(() => {
    activeUpload.current = authType === Cert ? certificateUpload : undefined;
    return () => {
      activeUpload.current = undefined;
    };
  }, [authType, Cert, certificateUpload]);
  const cancelReads = React.useCallback(() => {
    pickerRead.current?.abort();
    pickerRead.current = undefined;
    ++importEpoch.current;
  }, []);
  React.useLayoutEffect(() => cancelReads, [cancelReads]);

  const acceptUpload = (event: object) => {
    if ("type" in event && event.type === "drop") return false;
    if (activeUpload.current !== certificateUpload || uploadEvents.current.has(event)) return false;
    // PatternFly delivers a picker selection through both its input and dropzone handlers.
    uploadEvents.current.add(event);
    if ("target" in event && event.target instanceof HTMLInputElement) event.target.value = "";
    return true;
  };
  const confirmDiscardIdentity = (action: string) =>
    confirmDiscardStagedIdentity(certificateUpload, get("ClientX_bin"), get("ClientK_bin"), action);
  const confirmDiscardKey = (action: string) =>
    !hasStagedClientKey(certificateUpload, get("ClientK_bin")) ||
    window.confirm(`Discard the staged private key to ${action}?`);

  const clearCertificateUpload = () => {
    cancelReads();
    setOpeningPkcs12(false);
    clearClientIdentity();
    setCertificateUpload(emptyClientCertificateUpload());
  };

  const openPkcs12 = async () => {
    if (!pkcs12Bytes) {
      return;
    }
    setOpeningPkcs12(true);
    const epoch = ++importEpoch.current;
    setPkcs12Error(null);
    try {
      const pair = await extractPkcs12KeyPair(pkcs12Bytes, pkcs12Password);
      if (epoch !== importEpoch.current) return;
      const certificate = certificateBytesToDer(pair.certificate);
      await validateCascadeKeyPair(certificate, pair.privateKey);
      if (epoch !== importEpoch.current) return;
      setCertificatePair(certificate, pair.privateKey);
      updateCertificateUpload({ pkcs12Password: "" });
    } catch (error) {
      if (epoch !== importEpoch.current) return;
      clearClientIdentity();
      setPkcs12Error(error instanceof Error ? error.message : String(error));
    } finally {
      if (epoch === importEpoch.current) setOpeningPkcs12(false);
    }
  };

  const startUpload = (kind: ClientFileKind, file: File, drop?: DropRead) => {
    const certificate = binToBytes(get("ClientX_bin"));
    const isKey = kind === "private key";
    if (
      isKey
        ? !certificate || !confirmDiscardKey("replace the private key")
        : !confirmDiscardIdentity("replace the certificate")
    ) {
      drop?.finish();
      return undefined;
    }
    cancelReads();
    setOpeningPkcs12(false);
    const epoch = importEpoch.current;
    const current = drop?.current ?? (() => importEpoch.current === epoch);
    // A pending drop blocks submission; keep the prior identity until it succeeds or is cancelled.
    if (!drop) {
      if (isKey) {
        set("ClientK_bin", undefined);
        updateCertificateUpload({ keyFilename: "", keyError: null });
      } else {
        clearClientIdentity();
        setCertificateUpload(emptyClientCertificateUpload());
      }
    }
    const fail = (message: string) => {
      if (!current()) return;
      if (drop) drop.fail(message);
      else if (isKey) updateCertificateUpload({ keyFilename: file.name, keyError: message });
      else updateCertificateUpload({ certFilename: file.name, certError: message });
    };
    let reader: FileReader;
    if (isKey && certificate) {
      reader = readKeyBytes(
        file,
        (bytes) => {
          void validateCascadeKeyPair(certificate, bytes)
            .then(() => {
              if (!current()) return;
              setCertificatePair(certificate, bytes);
              updateCertificateUpload({ keyFilename: file.name, keyError: null });
              drop?.finish();
            })
            .catch((error) =>
              fail(error instanceof Error ? error.message : "Could not validate the private key."),
            );
        },
        fail,
      );
    } else {
      const archive = isPkcs12File(file);
      const accept = (bytes: Uint8Array) => {
        if (!current()) return;
        setCertificatePair(archive ? undefined : bytes, undefined);
        setCertificateUpload({
          ...emptyClientCertificateUpload(),
          certFilename: file.name,
          pkcs12Bytes: archive ? bytes : null,
        });
        drop?.finish();
      };
      if (archive) {
        reader = new FileReader();
        reader.onload = () => accept(new Uint8Array(reader.result as ArrayBuffer));
        reader.onerror = () => fail("The PKCS #12 archive could not be read.");
        reader.readAsArrayBuffer(file);
      } else {
        reader = readCertBytes(file, accept, fail);
      }
    }
    if (!drop) pickerRead.current = reader;
    return reader;
  };

  const { pending } = clientDrop;
  React.useEffect(() => {
    if (deferClientDrop || authType !== Cert || !pending?.file) return undefined;
    let active = true;
    queueMicrotask(() => {
      if (active) clientDrop.startRead(startUpload);
    });
    return () => {
      active = false;
    };
  });

  const dropHandlers = (
    kind: ClientFileKind,
  ): NonNullable<React.ComponentProps<typeof FileUpload>["dropzoneProps"]> => ({
    noDrag: Boolean(pending && pending.kind !== kind),
    getFilesFromEvent: (event) => {
      if ("type" in event && event.type === "drop") {
        clientDrop.begin(event, kind);
        return fromEvent(event).catch(() => []);
      }
      return fromEvent(event);
    },
    onDrop: (accepted, _rejected, event) => clientDrop.finish(event, kind, accepted[0] ?? null),
  });
  const dropStatus = (kind: ClientFileKind) =>
    pending?.kind === kind && (
      <FormHelperText>
        <HelperText>
          <HelperTextItem variant={pending.file === null ? "error" : "default"} aria-live="polite">
            {pending.file === null
              ? (pending.error ?? `The dropped ${kind} file could not be opened.`)
              : `Opening dropped ${kind} file...`}
          </HelperTextItem>
        </HelperText>
      </FormHelperText>
    );

  return (
    <>
      <FormGroup label="Authentication" fieldId={`${idPrefix}-auth`}>
        <FormSelect
          id={`${idPrefix}-auth`}
          value={authType}
          onChange={(_event, value) => {
            if (authType === Cert) {
              if (!confirmDiscardIdentity("change authentication methods")) return;
              clientDrop.reset();
              clearCertificateUpload();
            }
            set("AuthType_u32", Number(value));
          }}
          aria-label="Authentication method"
        >
          {LINK_AUTH_TYPES.map((option) => (
            <FormSelectOption key={option.value} value={option.value} label={option.label} />
          ))}
        </FormSelect>
      </FormGroup>
      {needsUsername && (
        <FormGroup label="Username" isRequired fieldId={`${idPrefix}-username`}>
          <TextInput
            isRequired
            id={`${idPrefix}-username`}
            value={String(get("Username_str") ?? "")}
            onChange={(_event, value) => set("Username_str", value)}
            aria-label="Username"
          />
        </FormGroup>
      )}
      {(authType === SHA0_Hashed_Password || authType === PlainPassword) && (
        <FormGroup
          label="Password"
          isRequired={!passwordPlaceholder}
          fieldId={`${idPrefix}-password`}
        >
          <TextInput
            isRequired={!passwordPlaceholder}
            type="password"
            id={`${idPrefix}-password`}
            value={password}
            onChange={(_event, value) => setPassword(value)}
            placeholder={passwordPlaceholder}
            aria-label="Password"
          />
        </FormGroup>
      )}
      {authType === Cert && (
        <>
          <FormGroup
            label="Client certificate or PKCS #12 archive"
            isRequired
            isStack
            fieldId={`${idPrefix}-cert`}
          >
            <FileUpload
              id={`${idPrefix}-cert`}
              filename={certFilename}
              filenamePlaceholder="Drag and drop or upload a certificate, .p12, or .pfx file"
              browseButtonText="Upload"
              hideDefaultPreview
              isBrowseButtonDisabled={!!pending}
              onFileInputChange={(event, file) => {
                if (!pending && acceptUpload(event)) startUpload("certificate", file);
              }}
              clearButtonText={pending?.kind === "certificate" ? "Cancel replacement" : "Clear"}
              isClearButtonDisabled={pending ? pending.kind !== "certificate" : !certFilename}
              onClearClick={() => {
                if (pending) clientDrop.reset();
                else if (confirmDiscardIdentity("clear the certificate")) clearCertificateUpload();
              }}
              dropzoneProps={{
                ...dropHandlers("certificate"),
                accept: {
                  "application/x-x509-ca-cert": [".cer", ".crt", ".cert", ".pem"],
                  "application/x-pkcs12": [".p12", ".pfx"],
                },
              }}
              filenameAriaLabel="Client certificate or PKCS #12 file name"
            />
            {dropStatus("certificate")}
            {certError && (
              <FormHelperText>
                <HelperText>
                  <HelperTextItem variant="error">{certError}</HelperTextItem>
                </HelperText>
              </FormHelperText>
            )}
            {globalThis.isSecureContext && globalThis.crypto?.subtle ? (
              <Flex>
                <Button
                  variant="secondary"
                  icon={<PlusCircleIcon />}
                  ref={generatorRef}
                  isDisabled={submitting || openingPkcs12}
                  onClick={onGenerate}
                >
                  Generate certificate
                </Button>
              </Flex>
            ) : (
              <HelperText>
                <HelperTextItem>
                  Certificate generation requires a secure browser context.
                </HelperTextItem>
              </HelperText>
            )}
          </FormGroup>
          {!pkcs12Bytes ? (
            <>
              <FormGroup label="Private key" isRequired fieldId={`${idPrefix}-key`}>
                <FileUpload
                  id={`${idPrefix}-key`}
                  isDisabled={!hasClientCertificate}
                  filename={keyFilename}
                  filenamePlaceholder="Drag and drop or upload the private key"
                  browseButtonText="Upload"
                  hideDefaultPreview
                  isBrowseButtonDisabled={!!pending}
                  onFileInputChange={(event, file) => {
                    if (!pending && acceptUpload(event)) startUpload("private key", file);
                  }}
                  clearButtonText={pending?.kind === "private key" ? "Cancel replacement" : "Clear"}
                  isClearButtonDisabled={pending ? pending.kind !== "private key" : !keyFilename}
                  onClearClick={() => {
                    if (pending) return clientDrop.reset();
                    if (!confirmDiscardKey("clear the private key")) return;
                    cancelReads();
                    setKeyFilename("");
                    setKeyError(null);
                    set("ClientK_bin", undefined);
                  }}
                  dropzoneProps={{
                    ...dropHandlers("private key"),
                    disabled: !hasClientCertificate,
                    accept: { "application/octet-stream": [".key", ".pem", ".der"] },
                  }}
                  filenameAriaLabel="Private key file name"
                />
                {dropStatus("private key")}
                {keyError && (
                  <FormHelperText>
                    <HelperText>
                      <HelperTextItem variant="error">{keyError}</HelperTextItem>
                    </HelperText>
                  </FormHelperText>
                )}
              </FormGroup>
            </>
          ) : (
            <>
              <FormGroup label="Archive password" fieldId={`${idPrefix}-pkcs12-password`}>
                <TextInput
                  type="password"
                  id={`${idPrefix}-pkcs12-password`}
                  value={pkcs12Password}
                  isDisabled={openingPkcs12 || !!pending}
                  onChange={(_event, value) => {
                    setPkcs12Password(value);
                    clearClientIdentity();
                  }}
                  autoComplete="off"
                  aria-label="PKCS #12 archive password"
                />
                <HelperText>
                  <HelperTextItem>
                    The password is used only in this browser to open the archive and is never sent
                    to the server.
                  </HelperTextItem>
                </HelperText>
              </FormGroup>
              <Button
                variant="secondary"
                onClick={openPkcs12}
                isDisabled={openingPkcs12 || !!pending}
                isLoading={openingPkcs12}
              >
                Open archive
              </Button>
              {pkcs12Error && (
                <HelperText>
                  <HelperTextItem variant="error">{pkcs12Error}</HelperTextItem>
                </HelperText>
              )}
              {hasClientCertificate && binToBytes(get("ClientK_bin")) && !pkcs12Error && (
                <HelperText>
                  <HelperTextItem variant="success">
                    Certificate and private key are ready.
                  </HelperTextItem>
                </HelperText>
              )}
            </>
          )}
          {hasClientCertificate && !certError && !pkcs12Error && (
            <Button
              variant="link"
              isInline
              onClick={() => onViewCert(get("ClientX_bin") as Uint8Array | string)}
            >
              View certificate
            </Button>
          )}
        </>
      )}
    </>
  );
};

const Cascade: React.FunctionComponent<{ hub: string }> = ({ hub }) => {
  const session = useManagedSession()?.current;
  const { info } = useServer();
  const hostingServer = session
    ? `${session.host}:${session.port}`
    : String(info.ServerHostName_str || window.location.host);
  const [generatorFor, setGeneratorFor] = React.useState<"create" | "edit" | null>(null);
  const restoreGeneratorFocus = React.useRef(false);
  const closeGenerator = () => {
    restoreGeneratorFocus.current = true;
    setGeneratorFor(null);
  };
  const generatorRef = React.useCallback((button: HTMLButtonElement | null) => {
    if (button && restoreGeneratorFocus.current) {
      restoreGeneratorFocus.current = false;
      button.focus();
    }
  }, []);
  const editRequestId = React.useRef(0);
  const [links, setLinks] = React.useState<VPN.VpnRpcEnumLinkItem[] | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [submitting, setSubmitting] = React.useState(false);

  const [createOpen, setCreateOpen] = React.useState(false);
  const [name, setName] = React.useState("");
  const [host, setHost] = React.useState("");
  const [port, setPort] = React.useState("443");
  const [destHub, setDestHub] = React.useState("");
  // Auth for a new cascade: AuthType_u32, Username_str and cert ClientX/K_bin
  // live in this object (bound to AuthFields); password is the plaintext secret.
  const [auth, setAuth] = React.useState<Record<string, unknown>>({
    AuthType_u32: VPN.VpnRpcClientAuthType.Anonymous,
  });
  const [password, setPassword] = React.useState("");
  const [createCertificateUpload, setCreateCertificateUpload] = React.useState(
    emptyClientCertificateUpload,
  );
  // Plaintext password entered while editing (blank keeps the existing secret).
  const [editPassword, setEditPassword] = React.useState("");
  // Server-certificate verification for a new cascade: CheckServerCert and
  // optional pinned ServerCert live in this object.
  const [serverCert, setServerCert] = React.useState<Record<string, unknown>>({
    CheckServerCert_bool: false,
  });
  const createPin = useServerCertificateUpload();
  const editPin = useServerCertificateUpload();
  const createClientDrop = useClientIdentityDrop();
  const editClientDrop = useClientIdentityDrop();
  // Certificate to show in the shared viewer (staged-create or loaded-edit bytes).
  const [viewCert, setViewCert] = React.useState<Uint8Array | string | null>(null);
  // Advanced tuning for a new cascade.
  const [advanced, setAdvanced] = React.useState<Record<string, number | boolean>>({
    ...ADVANCED_DEFAULTS,
  });
  // Proxy config for a new cascade.
  const [proxy, setProxy] = React.useState<Record<string, unknown>>({
    ProxyType_u32: VPN.VpnRpcProxyType.Direct,
  });
  // Security policy for a new cascade (policy:* fields + UsePolicy_bool).
  const [createPolicy, setCreatePolicy] = React.useState<Record<string, unknown>>({});
  // Which form the shared SecurityPolicyModal is editing, if any.
  const [policyFor, setPolicyFor] = React.useState<"create" | "edit" | null>(null);

  const [pendingDelete, setPendingDelete] = React.useState<string | null>(null);
  const [status, setStatus] = React.useState<StatusState | null>(null);
  // Working copy of the cascade being edited (the full GetLink response).
  const [edit, setEdit] = React.useState<Record<string, unknown> | null>(null);
  const [editOriginal, setEditOriginal] = React.useState<Record<string, unknown> | null>(null);
  const [editTouched, setEditTouched] = React.useState<Set<string>>(() => new Set());
  const [editCertificateUpload, setEditCertificateUpload] = React.useState(
    emptyClientCertificateUpload,
  );

  const refreshLinks = React.useCallback(
    () =>
      api.EnumLink(new VPN.VpnRpcEnumLink({ HubName_str: hub })).then((response) => {
        const next = response.LinkList ?? [];
        setLinks(next);
        return next;
      }),
    [hub],
  );

  const load = React.useCallback(() => {
    setError(null);
    return refreshLinks().catch((e) => {
      setError(String(e));
      return null;
    });
  }, [refreshLinks]);

  React.useEffect(() => {
    load();
  }, [load]);

  const linkTransitionKey =
    consoleMode === "demo" || links === null
      ? null
      : links
          .filter(linkIsTransitioning)
          .map((link) => link.AccountName_utf)
          .sort()
          .join(",") || null;
  const refreshLinkTransitions = React.useCallback(
    () => refreshLinks().then((next) => !next.some((link) => linkIsTransitioning(link))),
    [refreshLinks],
  );
  useTransitionRefresh(
    linkTransitionKey === null ? null : `${hub}:${linkTransitionKey}`,
    refreshLinkTransitions,
  );

  const openCreate = () => {
    ++editRequestId.current;
    setError(null);
    setName("");
    setHost("");
    setPort("443");
    setDestHub("");
    setAuth({ AuthType_u32: VPN.VpnRpcClientAuthType.Anonymous });
    setPassword("");
    setCreateCertificateUpload(emptyClientCertificateUpload());
    setServerCert({ CheckServerCert_bool: false });
    createPin.reset();
    createClientDrop.reset();
    setAdvanced({ ...ADVANCED_DEFAULTS });
    setProxy({ ProxyType_u32: VPN.VpnRpcProxyType.Direct });
    setCreatePolicy({});
    setCreateOpen(true);
  };

  const closeCreate = () => {
    setCreateOpen(false);
    createPin.reset();
    createClientDrop.reset();
    setAuth({ AuthType_u32: VPN.VpnRpcClientAuthType.Anonymous });
    setCreateCertificateUpload(emptyClientCertificateUpload());
  };
  const closeEdit = () => {
    setEdit(null);
    editPin.reset();
    editClientDrop.reset();
    setEditOriginal(null);
    setEditCertificateUpload(emptyClientCertificateUpload());
  };

  const portNum = Number(port);
  const canCreate =
    !createPin.unresolved &&
    !createClientDrop.pending &&
    name.trim().length > 0 &&
    host.trim().length > 0 &&
    destHub.trim().length > 0 &&
    Number.isInteger(portNum) &&
    portNum >= 1 &&
    portNum <= 65535 &&
    authComplete((key) => auth[key], password, false) &&
    advancedComplete((key) => advanced[key]) &&
    proxyComplete((key) => proxy[key]);

  const create = () => {
    const link = new VPN.VpnRpcCreateLink({
      // HubName_Ex_str is the LOCAL hub hosting the cascade; HubName_str is the
      // destination hub on the remote server (the API is asymmetric).
      HubName_Ex_str: hub,
      Online_bool: true,
      AccountName_utf: name.trim(),
      Hostname_str: host.trim(),
      Port_u32: portNum,
      HubName_str: destHub.trim(),
      ...serverCert,
      ...advanced,
      ...proxy,
      ...createPolicy,
    });
    const fields = link as unknown as Record<string, unknown>;
    coerceLinkNumbers(fields);
    const serverCertBytes = binToBytes(serverCert.ServerCert_bin);
    if (serverCertBytes) {
      link.ServerCert_bin = serverCertBytes;
    } else {
      delete fields.ServerCert_bin;
    }
    // Omit the RPC constructor's empty defaults; applyAuth adds the pair for certificate auth.
    delete fields.ClientX_bin;
    delete fields.ClientK_bin;
    applyAuth(fields, (key) => auth[key], password);
    setSubmitting(true);
    setError(null);
    api
      .CreateLink(link)
      .then(() => {
        setSubmitting(false);
        closeCreate();
        load();
      })
      .catch((e) => {
        setError(String(e));
        setSubmitting(false);
      });
  };

  const setOnline = (accountName: string, online: boolean) => {
    const param = new VPN.VpnRpcLink({ HubName_str: hub, AccountName_utf: accountName });
    (online ? api.SetLinkOnline(param) : api.SetLinkOffline(param))
      .then(() => load())
      .catch((e) => setError(String(e)));
  };

  const loadStatus = React.useCallback(
    (accountName: string) =>
      api
        .GetLinkStatus(
          new VPN.VpnRpcLinkStatus({ HubName_Ex_str: hub, AccountName_utf: accountName }),
        )
        .then((response) => {
          const raw = response as unknown as Record<string, unknown>;
          const subset: Record<string, unknown> = {};
          for (const key of STATUS_KEYS) {
            if (key in raw) {
              subset[key] = raw[key];
            }
          }
          setStatus((current) =>
            current?.name === accountName
              ? { name: accountName, status: subset, error: null }
              : current,
          );
          return raw.Connected_bool !== false;
        })
        .catch((e) => {
          setStatus((current) =>
            current?.name === accountName ? { ...current, error: String(e) } : current,
          );
          throw e;
        }),
    [hub],
  );

  const openStatus = (accountName: string) => {
    ++editRequestId.current;
    setStatus({ name: accountName, status: null, error: null });
    loadStatus(accountName).catch(() => undefined);
  };

  const statusName = status?.name ?? null;
  const statusTransitionKey =
    consoleMode !== "demo" && status?.status?.Connected_bool === false
      ? `${hub}:${status.name}`
      : null;
  const refreshStatusTransition = React.useCallback(
    () => (statusName === null ? Promise.resolve(true) : loadStatus(statusName)),
    [loadStatus, statusName],
  );
  useTransitionRefresh(statusTransitionKey, refreshStatusTransition);

  // Load the full cascade config for inspection / editing. GetLink is keyed by
  // the local hub (HubName_Ex_str) and the account name.
  const openEdit = (accountName: string) => {
    const request = ++editRequestId.current;
    setError(null);
    setEditPassword("");
    setEditTouched(new Set());
    setEditCertificateUpload(emptyClientCertificateUpload());
    editPin.reset();
    editClientDrop.reset();
    api
      .GetLink(new VPN.VpnRpcCreateLink({ HubName_Ex_str: hub, AccountName_utf: accountName }))
      .then((response) => {
        if (request !== editRequestId.current) return;
        const record = response as unknown as Record<string, unknown>;
        setEdit(record);
        setEditOriginal(record);
      })
      .catch((e) => {
        if (request === editRequestId.current) setError(String(e));
      });
  };

  const setEditField = (key: string, value: unknown) => {
    const restoreIdentity =
      key === "AuthType_u32" &&
      value === VPN.VpnRpcClientAuthType.Cert &&
      Number(editOriginal?.AuthType_u32) === value;
    setEditTouched((prev) => {
      const touched = new Set(prev).add(key);
      if (restoreIdentity) {
        touched.delete("ClientX_bin");
        touched.delete("ClientK_bin");
      }
      return touched;
    });
    setEdit(
      (prev) =>
        prev && {
          ...prev,
          [key]: value,
          ...(restoreIdentity && {
            ClientX_bin: editOriginal?.ClientX_bin,
            ClientK_bin: editOriginal?.ClientK_bin,
          }),
        },
    );
  };

  const setCreatePair = (ClientX_bin?: Uint8Array, ClientK_bin?: Uint8Array) =>
    setAuth((prev) => ({ ...prev, ClientX_bin, ClientK_bin }));
  const setEditPair = (ClientX_bin?: Uint8Array, ClientK_bin?: Uint8Array) => {
    setEdit((prev) => prev && { ...prev, ClientX_bin, ClientK_bin });
    setEditTouched((prev) => new Set(prev).add("ClientX_bin").add("ClientK_bin"));
  };

  const saveEdit = () => {
    if (!edit) {
      return;
    }
    // Round-trip the full object so auth secrets, proxy, advanced options and
    // policy survive; only the destination fields are edited here. Normalize the
    // _bin fields (base64 on read) back to bytes so they are not double-encoded.
    const obj = new VPN.VpnRpcCreateLink(edit as Partial<VPN.VpnRpcCreateLink>);
    obj.HubName_Ex_str = hub;
    coerceLinkNumbers(obj as unknown as Record<string, unknown>);
    for (const key of LINK_BIN_KEYS) {
      const bytes = binToBytes(edit[key]);
      if (bytes) {
        (obj as unknown as Record<string, unknown>)[key] = bytes;
      } else if (key === "ServerCert_bin") {
        obj.ServerCert_bin = new Uint8Array();
      } else {
        delete (obj as unknown as Record<string, unknown>)[key];
      }
    }
    // Recompute auth only when the auth section changed. Otherwise preserve
    // the GetLink payload even if an unrelated section is being edited.
    if (AUTH_KEYS.some((key) => editTouched.has(key)) || editPassword.length > 0) {
      applyAuth(obj as unknown as Record<string, unknown>, (key) => edit[key], editPassword);
    }
    setSubmitting(true);
    setError(null);
    api
      .SetLink(obj)
      .then(() => {
        setSubmitting(false);
        closeEdit();
        load();
      })
      .catch((e) => {
        setError(String(e));
        setSubmitting(false);
      });
  };

  const confirmDelete = () => {
    if (pendingDelete === null) {
      return;
    }
    const accountName = pendingDelete;
    setSubmitting(true);
    api
      .DeleteLink(new VPN.VpnRpcLink({ HubName_str: hub, AccountName_utf: accountName }))
      .then(() => {
        setPendingDelete(null);
        load();
      })
      .catch((e) => {
        setPendingDelete(null);
        setError(String(e));
      })
      .finally(() => setSubmitting(false));
  };

  const isLoading = links === null && error === null;
  // A sub-modal (cert viewer or policy editor) is open; the create/edit modal
  // steps aside so only one modal is active at a time (screen-reader a11y).
  const subModalOpen = viewCert !== null || policyFor !== null || generatorFor !== null;
  const authTouched = AUTH_KEYS.some((key) => editTouched.has(key)) || editPassword.length > 0;
  const proxyTouched = PROXY_KEYS.some((key) => editTouched.has(key));
  const advancedTouched = ADVANCED_KEYS.some((key) => editTouched.has(key));
  const editDirty = recordChanged(editOriginal, edit, editPassword.length > 0);

  const dismissCreate = useEditorDismiss(
    createOpen,
    [
      name,
      host,
      port,
      destHub,
      auth,
      password,
      createCertificateUpload,
      createClientDrop.pending?.kind,
      serverCert,
      createPin.upload,
      advanced,
      proxy,
      createPolicy,
    ],
    closeCreate,
  );

  const dismissEdit = useEditorDismiss(
    edit !== null,
    [edit, editPassword, editCertificateUpload, editClientDrop.pending?.kind, editPin.upload],
    closeEdit,
  );

  const generatingForCreate = generatorFor === "create";
  const generatorAuth = generatingForCreate ? auth : edit;
  const generatorUpload = generatingForCreate ? createCertificateUpload : editCertificateUpload;
  const generatorDrop = generatingForCreate ? createClientDrop : editClientDrop;

  return (
    <Flex
      direction={{ default: "column" }}
      gap={{ default: "gapMd" }}
      style={{ paddingBlockStart: "var(--pf-t--global--spacer--md)" }}
    >
      <Flex justifyContent={{ default: "justifyContentFlexEnd" }} gap={{ default: "gapSm" }}>
        <FlexItem>
          <Button
            variant="primary"
            icon={<PlusCircleIcon />}
            onClick={openCreate}
            isDisabled={isLoading}
          >
            New cascade
          </Button>
        </FlexItem>
      </Flex>

      {error && !createOpen && edit === null && (
        <Alert variant="danger" title="Cascade operation failed" isInline>
          {error}
        </Alert>
      )}

      {isLoading ? (
        <Bullseye>
          <Spinner size="xl" aria-label="Loading cascade connections" />
        </Bullseye>
      ) : links !== null && links.length === 0 ? (
        <EmptyState titleText="No cascade connections" headingLevel="h2">
          <EmptyStateBody>
            A cascade connection links this hub to a Virtual Hub on another VPN server, joining the
            two Layer 2 segments.
          </EmptyStateBody>
          <EmptyStateFooter>
            <EmptyStateActions>
              <Button variant="primary" icon={<PlusCircleIcon />} onClick={openCreate}>
                New cascade
              </Button>
            </EmptyStateActions>
          </EmptyStateFooter>
        </EmptyState>
      ) : links !== null ? (
        <ScrollableTable aria-label="Cascade connections" variant="compact">
          <Thead>
            <Tr>
              <Th>Setting name</Th>
              <Th>Status</Th>
              {consoleMode !== "demo" && <Th>Established</Th>}
              <Th>Destination server</Th>
              <Th>Destination hub</Th>
              <Th screenReaderText="Actions" />
            </Tr>
          </Thead>
          <Tbody>
            {links.map((l) => {
              const st = linkStatus(l);
              return (
                <Tr key={l.AccountName_utf}>
                  <Td dataLabel="Setting name">{l.AccountName_utf}</Td>
                  <Td dataLabel="Status">
                    <Label color={st.color} isCompact>
                      {st.text}
                    </Label>
                  </Td>
                  {consoleMode !== "demo" && (
                    <Td dataLabel="Established">
                      {l.Connected_bool ? formatOptionalDate(l.ConnectedTime_dt, "-") : "-"}
                    </Td>
                  )}
                  <Td dataLabel="Destination server">{l.Hostname_str}</Td>
                  <Td dataLabel="Destination hub">{l.TargetHubName_str}</Td>
                  <Td isActionCell>
                    <ActionsColumn
                      items={[
                        { title: "Edit settings", onClick: () => openEdit(l.AccountName_utf) },
                        {
                          title: "Connection status",
                          onClick: () => openStatus(l.AccountName_utf),
                        },
                        l.Online_bool
                          ? {
                              title: "Set offline",
                              onClick: () => setOnline(l.AccountName_utf, false),
                            }
                          : {
                              title: "Set online",
                              onClick: () => setOnline(l.AccountName_utf, true),
                            },
                        { isSeparator: true },
                        {
                          title: "Delete",
                          onClick: () => {
                            ++editRequestId.current;
                            setPendingDelete(l.AccountName_utf);
                          },
                        },
                      ]}
                    />
                  </Td>
                </Tr>
              );
            })}
          </Tbody>
        </ScrollableTable>
      ) : null}

      {/* Create cascade (step aside while a sub-modal is open) */}
      <Modal
        variant={ModalVariant.small}
        isOpen={createOpen && !subModalOpen}
        onClose={() => !submitting && dismissCreate()}
      >
        <ModalHeader title="New cascade connection" />
        <ModalBody>
          <FormErrorAlert error={error} title="Cascade operation failed" />
          <Form>
            <FormGroup label="Setting name" isRequired fieldId="link-name">
              <TextInput
                isRequired
                id="link-name"
                value={name}
                onChange={(_event, value) => setName(value)}
                aria-label="Setting name"
              />
            </FormGroup>
            <FormGroup label="Destination server host" isRequired fieldId="link-host">
              <TextInput
                isRequired
                id="link-host"
                value={host}
                onChange={(_event, value) => setHost(value)}
                aria-label="Destination server host"
              />
            </FormGroup>
            <FormGroup label="Port" isRequired fieldId="link-port">
              <TextInput
                isRequired
                type="number"
                id="link-port"
                value={port}
                onChange={(_event, value) => setPort(value)}
                aria-label="Port"
              />
            </FormGroup>
            <FormGroup label="Destination virtual hub" isRequired fieldId="link-desthub">
              <TextInput
                isRequired
                id="link-desthub"
                value={destHub}
                onChange={(_event, value) => setDestHub(value)}
                aria-label="Destination virtual hub"
              />
            </FormGroup>
            <AuthFields
              idPrefix="link"
              onGenerate={() => setGeneratorFor("create")}
              generatorRef={generatorRef}
              submitting={submitting}
              get={(key) => auth[key]}
              set={(key, value) => setAuth((prev) => ({ ...prev, [key]: value }))}
              setCertificatePair={setCreatePair}
              certificateUpload={createCertificateUpload}
              setCertificateUpload={setCreateCertificateUpload}
              clientDrop={createClientDrop}
              deferClientDrop={subModalOpen}
              password={password}
              setPassword={setPassword}
              onViewCert={setViewCert}
            />
            <ServerCertificateFields
              idPrefix="link"
              get={(key) => serverCert[key]}
              set={(key, value) => setServerCert((prev) => ({ ...prev, [key]: value }))}
              certificate={createPin}
              onViewCert={setViewCert}
            />
            <ProxyFields
              idPrefix="link"
              get={(key) => proxy[key]}
              set={(key, value) => setProxy((prev) => ({ ...prev, [key]: value }))}
            />
            <AdvancedFields
              idPrefix="link"
              get={(key) => advanced[key]}
              set={(key, value) =>
                setAdvanced((prev) => ({ ...prev, [key]: value as number | boolean }))
              }
            />
            <FormGroup label="Security policy" fieldId="link-policy">
              <Button variant="secondary" onClick={() => setPolicyFor("create")}>
                Edit security policy
              </Button>
            </FormGroup>
          </Form>
        </ModalBody>
        <ModalFooter>
          <Button
            variant="primary"
            onClick={create}
            isDisabled={!canCreate || submitting}
            isLoading={submitting}
          >
            Create
          </Button>
          <Button variant="link" onClick={dismissCreate} isDisabled={submitting}>
            Cancel
          </Button>
        </ModalFooter>
      </Modal>

      {/* Edit / inspect cascade (step aside while a sub-modal is open) */}
      <Modal
        variant={ModalVariant.medium}
        isOpen={edit !== null && !subModalOpen}
        onClose={() => !submitting && dismissEdit()}
      >
        <ModalHeader
          title={edit ? `Cascade settings: ${String(edit.AccountName_utf ?? "")}` : ""}
        />
        <ModalBody>
          <FormErrorAlert error={error} title="Cascade operation failed" />
          {edit && (
            <Form>
              <FormGroup label="Destination server host" isRequired fieldId="edit-host">
                <TextInput
                  isRequired
                  id="edit-host"
                  value={String(edit.Hostname_str ?? "")}
                  onChange={(_event, value) => setEditField("Hostname_str", value)}
                  aria-label="Destination server host"
                />
              </FormGroup>
              <FormGroup label="Port" isRequired fieldId="edit-port">
                <TextInput
                  isRequired
                  type="number"
                  id="edit-port"
                  value={String(edit.Port_u32 ?? "")}
                  onChange={(_event, value) => setEditField("Port_u32", Number(value) || 0)}
                  aria-label="Port"
                />
              </FormGroup>
              <FormGroup label="Destination virtual hub" isRequired fieldId="edit-desthub">
                <TextInput
                  isRequired
                  id="edit-desthub"
                  value={String(edit.HubName_str ?? "")}
                  onChange={(_event, value) => setEditField("HubName_str", value)}
                  aria-label="Destination virtual hub"
                />
              </FormGroup>
              <AuthFields
                idPrefix="edit"
                onGenerate={() => setGeneratorFor("edit")}
                generatorRef={generatorRef}
                submitting={submitting}
                get={(key) => edit[key]}
                set={setEditField}
                setCertificatePair={setEditPair}
                certificateUpload={editCertificateUpload}
                setCertificateUpload={setEditCertificateUpload}
                clientDrop={editClientDrop}
                deferClientDrop={subModalOpen}
                password={editPassword}
                setPassword={(value) => {
                  setEditTouched((prev) => new Set(prev).add("PlainPassword_str"));
                  setEditPassword(value);
                }}
                passwordPlaceholder="Leave blank to keep the current password"
                onViewCert={setViewCert}
              />
              <ServerCertificateFields
                idPrefix="edit"
                get={(key) => edit[key]}
                set={setEditField}
                certificate={editPin}
                onViewCert={setViewCert}
              />
              <ProxyFields idPrefix="edit" get={(key) => edit[key]} set={setEditField} />
              <AdvancedFields idPrefix="edit" get={(key) => edit[key]} set={setEditField} />
              <FormGroup label="Security policy" fieldId="edit-policy">
                <Button variant="secondary" onClick={() => setPolicyFor("edit")}>
                  Edit security policy
                </Button>
              </FormGroup>
            </Form>
          )}
        </ModalBody>
        <ModalFooter>
          <Button
            variant="primary"
            onClick={saveEdit}
            isDisabled={
              !edit ||
              !editDirty ||
              submitting ||
              editPin.unresolved ||
              !!editClientDrop.pending ||
              String(edit.Hostname_str ?? "").trim().length === 0 ||
              String(edit.HubName_str ?? "").trim().length === 0 ||
              !(Number(edit.Port_u32) >= 1 && Number(edit.Port_u32) <= 65535) ||
              (advancedTouched && !advancedComplete((key) => edit[key])) ||
              (!advancedTouched && !editAdvancedComplete((key) => edit[key])) ||
              (proxyTouched && !proxyComplete((key) => edit[key])) ||
              (authTouched &&
                !editAuthComplete((key) => edit[key], editOriginal, editPassword, editTouched))
            }
            isLoading={submitting}
          >
            Save
          </Button>
          <Button variant="link" onClick={dismissEdit} isDisabled={submitting}>
            Cancel
          </Button>
        </ModalFooter>
      </Modal>

      {generatorFor && generatorAuth && (!generatingForCreate || createOpen) && (
        <ClientCertificateGenerator
          cascade
          userName={String(generatorAuth.Username_str ?? "")}
          hostingServer={hostingServer}
          saveAction={generatingForCreate ? "Create" : "Save"}
          onClose={closeGenerator}
          onUse={(certificate, filename, privateKey) => {
            const confirmed = generatorDrop.pending
              ? window.confirm(
                  "Discard the pending replacement and any staged client identity to use the generated certificate?",
                )
              : confirmDiscardStagedIdentity(
                  generatorUpload,
                  generatorAuth.ClientX_bin,
                  generatorAuth.ClientK_bin,
                  "use the generated certificate",
                );
            if (!confirmed) {
              privateKey.fill(0);
              return;
            }
            generatorDrop.reset();
            const upload = {
              ...emptyClientCertificateUpload(),
              certFilename: filename,
              keyFilename: "Generated private key",
            };
            if (generatingForCreate) {
              setCreatePair(certificate, privateKey);
              setCreateCertificateUpload(upload);
            } else {
              setEditPair(certificate, privateKey);
              setEditCertificateUpload(upload);
            }
            closeGenerator();
          }}
        />
      )}
      {/* Connection status */}
      <Modal variant={ModalVariant.medium} isOpen={status !== null} onClose={() => setStatus(null)}>
        <ModalHeader title={status ? `Cascade status: ${status.name}` : ""} />
        <ModalBody>
          {status?.error ? (
            <Alert variant="danger" title="Could not load cascade status" isInline>
              {status.error}
            </Alert>
          ) : status?.status ? (
            <KeyValueTable data={status.status} ariaLabel={`Status for ${status.name}`} />
          ) : (
            <Bullseye>
              <Spinner size="lg" aria-label="Loading cascade status" />
            </Bullseye>
          )}
        </ModalBody>
        <ModalFooter>
          <Button variant="link" onClick={() => setStatus(null)}>
            Close
          </Button>
        </ModalFooter>
      </Modal>

      {/* Delete confirmation */}
      <Modal
        variant={ModalVariant.small}
        isOpen={pendingDelete !== null}
        onClose={() => !submitting && setPendingDelete(null)}
      >
        <ModalHeader title="Delete cascade connection" titleIconVariant="warning" />
        <ModalBody>
          Delete the cascade connection <strong>{pendingDelete}</strong>? If it is online it will be
          disconnected first.
        </ModalBody>
        <ModalFooter>
          <Button
            variant="danger"
            onClick={confirmDelete}
            isLoading={submitting}
            isDisabled={submitting}
          >
            Delete
          </Button>
          <Button variant="link" onClick={() => setPendingDelete(null)} isDisabled={submitting}>
            Cancel
          </Button>
        </ModalFooter>
      </Modal>

      <CertificateModal
        certBin={viewCert}
        isOpen={viewCert !== null}
        onClose={() => setViewCert(null)}
      />

      <SecurityPolicyModal
        title="Cascade security policy"
        subject={policyFor === "create" ? createPolicy : policyFor === "edit" ? edit : null}
        isOpen={policyFor !== null}
        onClose={() => setPolicyFor(null)}
        onSave={(updated) => {
          if (policyFor === "create") {
            setCreatePolicy(updated);
          } else {
            setEditTouched((prev) => new Set(prev).add("policy:Ver3_bool"));
            setEdit(updated);
          }
          setPolicyFor(null);
        }}
        hasUsePolicySwitch={false}
      />
    </Flex>
  );
};

export { Cascade };
