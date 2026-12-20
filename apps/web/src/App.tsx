import type { IdentityFile } from "@strandbox/crypto";
import { GDriveAdapter } from "@strandbox/storage-gdrive";
import { useEffect, useMemo, useRef, useState } from "react";
import { readConfig, rpIdFor } from "./config.js";
import { GoogleAuth, pickFolder } from "./google.js";
import { kv } from "./idb.js";
import { saveIdentityFile, type Unlocked } from "./identity.js";
import { Lists } from "./screens/Lists.js";
import { ListView } from "./screens/ListView.js";
import { Unlock } from "./screens/Unlock.js";
import { Vault } from "./sealed.js";
import { ListSession, type SessionEnv } from "./session.js";

const IDENTITY_BACKUP = "identity.enc";
// visible to Google and to collaborators, so people can tell their lists apart in Drive (proposal 0003 § amendment)
const driveFolderName = (listName: string) => `Strandbox – ${listName.trim().slice(0, 100) || "list"}`;
const cfg = readConfig(import.meta.env as Record<string, string | undefined>);

function rp(): { rpId: string | null; rpError: string | null } {
  try {
    return { rpId: rpIdFor(location.hostname), rpError: null };
  } catch (e) {
    return { rpId: null, rpError: (e as Error).message };
  }
}

/**
 * One writing tab per device (proposal 0004): Drive has no revision check, so two tabs would overwrite each other's
 * log. The tab holding the Web Lock is the only one that opens lists; another tab waits in the lock's queue and takes
 * over by itself when the first one closes.
 */
function useDeviceLock(deviceId: string | null): "pending" | "held" | "busy" {
  const [state, setState] = useState<"pending" | "held" | "busy">("pending");
  useEffect(() => {
    if (!deviceId) return;
    if (!navigator.locks) {
      setState("held");
      return;
    }
    const name = `strandbox-device-${deviceId}`;
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    const ctl = new AbortController();
    const hold = async () => {
      setState("held");
      await held;
    };
    void navigator.locks
      .request(name, { ifAvailable: true }, async (lock) => {
        if (lock) return hold();
        setState("busy");
        // queue for the lock: granted when the other tab closes or locks the app
        void navigator.locks.request(name, { signal: ctl.signal }, hold).catch(() => undefined);
      })
      .catch(() => undefined);
    return () => {
      ctl.abort();
      release();
    };
  }, [deviceId]);
  return state;
}

/** navigator.onLine, kept up to date. */
function useOnline(): boolean {
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    window.addEventListener("online", up);
    window.addEventListener("offline", down);
    return () => {
      window.removeEventListener("online", up);
      window.removeEventListener("offline", down);
    };
  }, []);
  return online;
}

export function App() {
  const { rpId, rpError } = useMemo(rp, []);
  const auth = useMemo(() => new GoogleAuth(cfg), []);
  const adapter = useMemo(
    () =>
      new GDriveAdapter({
        getAccessToken: auth.getAccessToken,
        isOffline: () => !navigator.onLine,
        folderName: driveFolderName,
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
  const online = useOnline();
  const vault = useMemo(() => (me ? new Vault(me.identity, kv) : null), [me]);
  const env: SessionEnv = useMemo(() => ({ canSync: () => auth.signedIn, online: () => navigator.onLine }), [auth]);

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
    s.startPolling();
    setSession(s);
  };
  const unlocked = () => {
    if (!me || !vault) throw new Error("locked");
    return { me, vault };
  };
  const needsDrive = (what: string) => {
    if (!navigator.onLine) throw new Error(`${what} needs a connection to Google Drive: you are offline.`);
    if (!auth.signedIn) throw new Error(`${what} needs Google Drive: sign in with Google first.`);
  };
  /** From the local store when this device has a copy (instant, works offline), otherwise from Drive. */
  const openList = async (folderId: string) => {
    const { me, vault } = unlocked();
    const local = await ListSession.openLocal(adapter, me, vault, env, folderId);
    if (local) return open(local);
    needsDrive("Opening a list for the first time on this device");
    open(await ListSession.open(adapter, me, vault, env, folderId));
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
        {!signedIn && online && (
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
        vault={vault}
        online={online}
        signedIn={signedIn}
        email={email}
        canPick={Boolean(cfg.apiKey || cfg.appId)}
        onSignIn={() => auth.signIn(backedUp.current ? "" : "consent")}
        onSignOut={() => auth.signOut()}
        onCreate={async (name) => {
          needsDrive("Creating a list");
          const { me, vault } = unlocked();
          const s = await ListSession.create(adapter, me, vault, env, name);
          open(s);
        }}
        onOpen={openList}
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
