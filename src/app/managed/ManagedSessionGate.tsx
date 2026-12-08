import * as React from "react";
import {
  Alert,
  AlertActionCloseButton,
  AlertGroup,
  Bullseye,
  Button,
  Content,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalVariant,
  Spinner,
  Stack,
  StackItem,
} from "@patternfly/react-core";
import { ManagedLoginForm } from "./ManagedLoginForm";
import { connectionId, forgetPosition, openConnection, validId } from "./connection";
import {
  directoryPrefix,
  forgetUnindexedPositions,
  indexConnection,
  knownIds,
} from "./connectionDirectory";
import { ConnectionSwitcher } from "./ConnectionSwitcher";
import { ManagedSession, getSession, logout } from "./sessionApi";
import logo from "@app/bgimages/icons8-softether-vpn.svg";
import { AppearanceMenu } from "@app/components/AppearanceMenu";
import { consoleMode } from "@app/consoleMode";
import "./ManagedSessionGate.css";

type AuthenticatedManagedSession = Extract<ManagedSession, { authenticated: true }>;

interface ManagedSessionGateProps {
  children: React.ReactNode;
}

interface ManagedSessionControls {
  current: AuthenticatedManagedSession;
  expired: () => void;
  isLoggingOut: boolean;
  logout: () => void;
  confirmLogoutAll: () => void;
}

const ManagedSessionContext = React.createContext<ManagedSessionControls | null>(null);

export const useManagedSession = (): ManagedSessionControls | null =>
  React.useContext(ManagedSessionContext);

const ManagedSessionGate: React.FunctionComponent<ManagedSessionGateProps> = ({ children }) => {
  const isDemo = consoleMode === "demo";
  const [session, setSession] = React.useState<ManagedSession | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [isLoggingOut, setIsLoggingOut] = React.useState(false);
  const [isLoggingIn, setIsLoggingIn] = React.useState(false);
  const [logoutError, setLogoutError] = React.useState<string | null>(null);
  const [confirmingLogoutAll, setConfirmingLogoutAll] = React.useState(false);
  const logoutAllTitle = React.useId();

  React.useEffect(() => {
    let active = true;

    getSession()
      .then((nextSession) => {
        if (active) {
          if (nextSession.authenticated) indexConnection(nextSession.connectionId, true);
          else if (connectionId) indexConnection(connectionId, false);
          setSession(nextSession);
          setError(null);
        }
      })
      .catch((e) => {
        if (active) {
          setSession({ authenticated: false });
          setError(e instanceof Error ? e.message : String(e));
        }
      });

    return () => {
      active = false;
    };
  }, []);

  const handleLogin = (nextSession: AuthenticatedManagedSession) => {
    indexConnection(nextSession.connectionId, true);
    openConnection(nextSession.connectionId);
  };

  const expired = React.useCallback(() => setSession({ authenticated: false }), []);

  const disconnect = async (ids: string[]) => {
    if (isLoggingOut || !ids.length) return;
    setIsLoggingOut(true);
    setLogoutError(null);
    const results = await Promise.allSettled(
      ids.map(async (id) => {
        await logout(id);
        indexConnection(id, false);
        setSession((current) =>
          current?.authenticated && current.connectionId === id
            ? { authenticated: false }
            : current,
        );
      }),
    );
    const failures = results.filter((result) => result.status === "rejected");
    if (failures.length) {
      const { reason } = failures[0];
      setLogoutError(
        ids.length === 1
          ? reason instanceof Error
            ? reason.message
            : String(reason)
          : `Could not disconnect ${failures.length} of ${ids.length} connections. Try again.`,
      );
    }
    setIsLoggingOut(false);
  };

  const handleLogout = () => {
    if (session?.authenticated) void disconnect([session.connectionId]);
  };

  const confirmLogoutAll = () => setConfirmingLogoutAll(true);
  const cancelLogoutAll = () => setConfirmingLogoutAll(false);
  const handleLogoutAll = () => {
    cancelLogoutAll();
    const ids = new Set(knownIds());
    if (session?.authenticated) ids.add(session.connectionId);
    void disconnect(Array.from(ids));
  };

  React.useEffect(() => {
    let live = true;
    const removed = (event: StorageEvent) => {
      if (event.newValue !== null || !event.key?.startsWith(directoryPrefix)) return;
      if (event.storageArea !== window.localStorage) return;
      const id = event.key.slice(directoryPrefix.length);
      if (!validId.test(id)) return;
      // Each tab has its own resume history, regardless of the connection it is showing.
      forgetPosition(id);
      if (!session?.authenticated || session.connectionId !== id) return;
      void getSession()
        .then((next) => {
          if (live && !next.authenticated) {
            // Navigation may have saved a newer location while the session check was pending.
            forgetPosition(id);
            setSession(next);
          }
        })
        .catch(() => {
          /* A storage notification is not proof of logout. */
        });
    };
    window.addEventListener("storage", removed);
    window.addEventListener("pageshow", forgetUnindexedPositions);
    forgetUnindexedPositions();
    return () => {
      live = false;
      window.removeEventListener("storage", removed);
      window.removeEventListener("pageshow", forgetUnindexedPositions);
    };
  }, [session]);

  if (session === null) {
    return (
      <Bullseye>
        <Spinner size="xl" aria-label="Loading managed session" />
      </Bullseye>
    );
  }

  const logoutFeedback = (
    <>
      {logoutError && (
        <AlertGroup isToast isLiveRegion>
          <Alert
            variant="danger"
            title="Could not log out"
            actionClose={
              <AlertActionCloseButton
                aria-label="Dismiss logout error"
                onClose={() => setLogoutError(null)}
              />
            }
          >
            {logoutError}
          </Alert>
        </AlertGroup>
      )}
      <Modal
        isOpen={confirmingLogoutAll}
        variant={ModalVariant.small}
        aria-labelledby={logoutAllTitle}
        aria-describedby={logoutAllTitle + "-body"}
        elementToFocus="[data-cancel-logout-all]"
        onClose={cancelLogoutAll}
      >
        <ModalHeader title="Disconnect all?" titleIconVariant="warning" labelId={logoutAllTitle} />
        <ModalBody id={logoutAllTitle + "-body"}>
          This signs out the connections known to this browser. Unsaved changes in tabs using these
          connections will be lost.
        </ModalBody>
        <ModalFooter>
          <Button variant="danger" onClick={handleLogoutAll}>
            Disconnect all
          </Button>
          <Button variant="link" data-cancel-logout-all onClick={cancelLogoutAll}>
            Cancel
          </Button>
        </ModalFooter>
      </Modal>
    </>
  );

  if (!session.authenticated) {
    return (
      <div className="se-managed-login">
        <header className="se-managed-login__bar">
          <div className="se-managed-login__brand">
            <img src={logo} className="se-managed-login__logo" alt="" />
            <span className="se-managed-login__brand-text">
              <strong>SoftEther</strong>
              <span>VPN Console</span>
            </span>
          </div>
          <p className="se-managed-login__intro">Server and Virtual Hub administration</p>
          <AppearanceMenu className="se-managed-login__appearance" />
        </header>
        <main className="se-managed-login__panel">
          <div className="se-managed-login__heading">
            <Content component="h1">
              {isDemo ? "Connect to demo server" : "Connect to server"}
            </Content>
            <ConnectionSwitcher busy={isLoggingIn || isLoggingOut} onLogoutAll={confirmLogoutAll} />
          </div>
          <Stack hasGutter>
            {isDemo && (
              <StackItem>
                <Alert variant="info" title="Browser-only demo" isInline>
                  Use a made-up password. No VPN server is contacted.
                </Alert>
              </StackItem>
            )}
            {error && (
              <StackItem>
                <Alert variant="danger" title="Could not load managed session" isInline>
                  {error}
                </Alert>
              </StackItem>
            )}
            <StackItem>
              <ManagedLoginForm
                onLogin={handleLogin}
                submitting={isLoggingIn}
                setSubmitting={setIsLoggingIn}
                loginDisabled={isLoggingOut}
              />
            </StackItem>
          </Stack>
        </main>
        {logoutFeedback}
      </div>
    );
  }

  return (
    <ManagedSessionContext.Provider
      value={{ current: session, expired, isLoggingOut, logout: handleLogout, confirmLogoutAll }}
    >
      {logoutFeedback}
      {children}
    </ManagedSessionContext.Provider>
  );
};

export { ManagedSessionGate };
