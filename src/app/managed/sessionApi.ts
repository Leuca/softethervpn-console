import { consoleMode, loadDemo } from "@app/consoleMode";
import { connectionId, connectionPath } from "./connection";

export interface ManagedLoginPayload {
  host: string;
  port: number;
  hub: string;
  password: string;
  allowSelfSigned: boolean;
}

export type CertificateRecovery = Pick<ManagedLoginPayload, "host" | "port" | "hub">;

export type ManagedSession =
  | {
      authenticated: false;
      certificateRecovery?: CertificateRecovery;
    }
  | {
      authenticated: true;
      connectionId: string;
      host: string;
      port: number;
      hub: string;
    };

export class ManagedSessionApiError extends Error {
  public readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    Object.setPrototypeOf(this, ManagedSessionApiError.prototype);
    this.name = "ManagedSessionApiError";
    this.status = status;
  }
}

const parseResponse = async <T>(response: Response): Promise<T> => {
  const text = await response.text();
  const body = text ? JSON.parse(text) : undefined;

  if (!response.ok) {
    const message =
      body && typeof body.error === "string"
        ? body.error
        : `Managed session request failed (${response.status})`;
    throw new ManagedSessionApiError(message, response.status);
  }

  return body as T;
};

const requestJson = async <T>(path: string, init?: RequestInit): Promise<T> => {
  const response = await fetch(path, {
    credentials: "same-origin",
    ...init,
  });

  return parseResponse<T>(response);
};

const postJson = <T>(path: string, body?: unknown): Promise<T> =>
  requestJson<T>(
    path,
    body === undefined
      ? { method: "POST" }
      : {
          method: "POST",
          redirect: "error",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        },
  );

const isEndpoint = (value: unknown): value is CertificateRecovery => {
  if (!value || typeof value !== "object") return false;
  const { host, port, hub } = value as Partial<CertificateRecovery>;
  return (
    typeof host === "string" &&
    host.trim() !== "" &&
    typeof port === "number" &&
    Number.isInteger(port) &&
    port > 0 &&
    port <= 65535 &&
    typeof hub === "string"
  );
};

const isSessionStatus = (value: unknown, id: string): value is ManagedSession => {
  if (!value || typeof value !== "object" || !("authenticated" in value)) return false;
  if (value.authenticated === false) {
    return !("certificateRecovery" in value) || isEndpoint(value.certificateRecovery);
  }
  return (
    value.authenticated === true &&
    "connectionId" in value &&
    value.connectionId === id &&
    isEndpoint(value)
  );
};

export const getSession = async (id = connectionId): Promise<ManagedSession> => {
  if (!id) return { authenticated: false };
  if (consoleMode === "demo") return (await loadDemo()).getDemoSession(id);
  const status = await requestJson<unknown>(`${connectionPath(id)}/session`, { cache: "no-store" });
  if (!isSessionStatus(status, id))
    throw new Error("The gateway returned an invalid session status.");
  return status;
};

export const login = async (payload: ManagedLoginPayload): Promise<ManagedSession> => {
  if (!globalThis.isSecureContext) throw new Error("Administrator login requires HTTPS.");
  if (consoleMode === "demo") {
    if (!payload.password) throw new Error("Enter a made-up password.");
    return (await loadDemo()).startDemoSession(payload.host, Boolean(payload.hub));
  }
  return postJson<ManagedSession>("/login", payload);
};

export const logout = async (id = connectionId): Promise<void> => {
  if (!id) throw new Error("No managed connection selected.");
  if (consoleMode === "demo") return (await loadDemo()).endDemoSession(id);
  return postJson<void>(`${connectionPath(id)}/logout`);
};
