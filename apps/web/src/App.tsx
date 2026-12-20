import type { IdentityFile } from "@strandbox/crypto";
import { GDriveAdapter } from "@strandbox/storage-gdrive";
import { useEffect, useMemo, useRef, useState } from "react";
import { readConfig, rpIdFor } from "./config.js";
import { GoogleAuth, pickFolder } from "./google.js";
import { saveIdentityFile, type Unlocked } from "./identity.js";
import { Lists } from "./screens/Lists.js";
import { ListView } from "./screens/ListView.js";
import { Unlock } from "./screens/Unlock.js";
import { ListSession } from "./session.js";

const IDENTITY_BACKUP = "identity.enc";
const cfg = readConfig(import.meta.env as Record<string, string | undefined>);

function rp(): { rpId: string | null; rpError: string | null } {
  try {
    return { rpId: rpIdFor(location.hostname), rpError: null };
  } catch (e) {
    return { rpId: null, rpError: (e as Error).message };
  }
}

/** One writing tab per device: Drive has no revision check, so two tabs would overwrite each other's log. */
function useDeviceLock(deviceId: string | null): "pending" | "held" | "busy" {
  const [state, setState] = useState<"pending" | "held" | "busy">("pending");
  useEffect(() => {
    if (!deviceId) return;
    if (!navigator.locks) {
      setState("held");
      return;
    }
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    void navigator.locks.request(`strandbox-device-${deviceId}`, { ifAvailable: true }, async (lock) => {
      setState(lock ? "held" : "busy");
      if (lock) await held;
    });
    return () => release();
  }, [deviceId]);
  return state;
}

export function App() {
  const { rpId, rpError } = useMemo(rp, []);
  const auth = useMemo(() => new GoogleAuth(cfg), []);
  const adapter = useMemo(
    () =>
      new GDriveAdapter({
        getAccessToken: auth.getAccessToken,
        shareMessage:
          "A Strandbox list was shared with you. Open https://strandbox.app, sign in with this Google account and choose this folder.",
      }),
    [auth],
  );
  const [me, setMe] = useState<Unlocked | null>(null);
  const [identityFile, setIdentityFile] = useState<IdentityFile | null>(null);
  const [signedIn, setSignedIn] = useState(false);
  const [email, setEmail] = useState<string | null>(null);
  const [session, setSession] = useState<ListSession | null>(null);
  const backedUp = useRef(false);
  const lock = useDeviceLock(me?.device.deviceId ?? null);

  useEffect(() => {
    auth.onChange = setSignedIn;
  }, [auth]);

  // once signed in and unlocked: account email, and an encrypted backup of the identity in the app data folder
  useEffect(() => {
    if (!signedIn) return;
    adapter.account().then(
      (a) => {
        setEmail(a.email);
        auth.setHint(a.email);
      },
      () => undefined,
    );
    if (identityFile && !backedUp.current) {
      backedUp.current = true;
      const store = adapter.appData();
      void store
        .read(IDENTITY_BACKUP)
        .then((cur) => (cur ? undefined : store.write(IDENTITY_BACKUP, new TextEncoder().encode(JSON.stringify(identityFile)))))
        .catch(() => {
          backedUp.current = false;
        });
    }
  }, [signedIn, identityFile, adapter, auth]);

  useEffect(() => () => session?.stop(), [session]);

  const open = (s: ListSession) => {
    s.startPolling(() => auth.signedIn);
    setSession(s);
  };
  const meOrThrow = () => {
    if (!me) throw new Error("locked");
    return me;
  };

  let body: React.ReactNode;
  if (!me)
    body = (
      <Unlock
        rpId={rpId}
        rpError={rpError}
        onUnlocked={(u, file) => {
          void saveIdentityFile(file, u.identity.memberId);
          setIdentityFile(file);
          setMe(u);
        }}
        restoreFromDrive={async () => {
          await auth.signIn("select_account");
          const b = await adapter.appData().read(IDENTITY_BACKUP);
          return b ? (JSON.parse(new TextDecoder().decode(b)) as IdentityFile) : null;
        }}
      />
    );
  else if (lock === "busy")
    body = (
      <section className="card">
        <h2>Strandbox is open in another tab</h2>
        <p>
          Use that tab, or close it and reload this one. Two tabs of the same device would overwrite each other's files on Google Drive.
        </p>
      </section>
    );
  else if (session)
    body = (
      <>
        {!signedIn && (
          <p className="warn" role="status">
            Your Google session expired (Google tokens last about an hour).{" "}
            <button
              type="button"
              onClick={() =>
                void auth.signIn("").then(
                  () => session.sync(),
                  () => undefined,
                )
              }
            >
              Reconnect Google
            </button>
          </p>
        )}
        <ListView session={session} onBack={() => setSession(null)} />
      </>
    );
  else
    body = (
      <Lists
        signedIn={signedIn}
        email={email}
        canPick={Boolean(cfg.apiKey || cfg.appId)}
        onSignIn={() => auth.signIn(backedUp.current ? "" : "consent")}
        onSignOut={() => auth.signOut()}
        onCreate={async (name) => open(await ListSession.create(adapter, meOrThrow(), name))}
        onOpen={async (id) => open(await ListSession.open(adapter, meOrThrow(), id))}
        onPick={async () => pickFolder(cfg, await auth.getAccessToken())}
      />
    );

  return (
    <div className="app">
      <header className="top">
        <h1>Strandbox</h1>
        {me && (
          <button
            type="button"
            className="link"
            onClick={() => {
              session?.stop();
              setSession(null);
              setMe(null);
            }}
          >
            Lock
          </button>
        )}
      </header>
      <main>{body}</main>
      <footer className="muted small">
        End-to-end encrypted · proof of concept, not audited ·{" "}
        <a href="https://github.com/nillebco/Strandbox" target="_blank" rel="noreferrer">
          source
        </a>
      </footer>
    </div>
  );
}
