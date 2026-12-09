import { forgetPosition, positionPrefix, storageNamespace, validId } from "./connection";
import { getSession, ManagedSession } from "./sessionApi";

export type Connection = Extract<ManagedSession, { authenticated: true }>;
export const directoryPrefix = storageNamespace + ".connection.";

export const forgetUnindexedPositions = () => {
  try {
    for (const key of Object.keys(sessionStorage)) {
      if (!key.startsWith(positionPrefix)) continue;
      const id = key.slice(positionPrefix.length);
      if (validId.test(id) && localStorage.getItem(directoryPrefix + id) !== "1") {
        forgetPosition(id);
      }
    }
  } catch {
    // An unreadable directory is not evidence that a connection was removed.
  }
};

// One key per ID avoids lost updates between tabs. Labels and credentials stay out of storage.
export const indexConnection = (id: string, active: boolean | "recovery") => {
  if (!validId.test(id)) return;
  if (active !== true) forgetPosition(id);
  try {
    if (active) localStorage.setItem(directoryPrefix + id, active === true ? "1" : active);
    else localStorage.removeItem(directoryPrefix + id);
  } catch {
    // Direct connection URLs still work when browser storage is unavailable.
  }
};

export const knownIds = (includeRecovery = false): string[] => {
  try {
    return Object.keys(localStorage)
      .filter(
        (key) =>
          key.startsWith(directoryPrefix) && (includeRecovery || localStorage.getItem(key) === "1"),
      )
      .map((key) => key.slice(directoryPrefix.length))
      .filter((id) => validId.test(id));
  } catch {
    return [];
  }
};

export const listConnections = async (currentId?: string, onExpired?: () => void) => {
  let unavailable = false;
  const ids = new Set(knownIds(true));
  if (currentId) ids.add(currentId);
  const results = await Promise.all(
    Array.from(ids, async (id) => {
      try {
        const session = await getSession(id);
        if (session.authenticated === false) {
          if (id === currentId && onExpired) onExpired();
          else if (localStorage.getItem(directoryPrefix + id) !== null)
            indexConnection(id, session.certificateRecovery ? "recovery" : false);
        } else if (session.authenticated === true && session.connectionId === id) {
          return session;
        } else {
          unavailable = true;
        }
      } catch {
        unavailable = true;
      }
      return null;
    }),
  );
  return {
    connections: results
      .filter((s): s is Connection => s !== null)
      .sort(
        (a, b) =>
          a.host.localeCompare(b.host) ||
          a.port - b.port ||
          a.hub.localeCompare(b.hub) ||
          a.connectionId.localeCompare(b.connectionId),
      ),
    unavailable,
  };
};
