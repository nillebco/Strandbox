import type { IdentityFile, PrfCredential } from "@strandbox/crypto";
import { GDriveAdapter } from "@strandbox/storage-gdrive";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DifferentIdentityError, IDENTITY_BACKUP, syncIdentityBackup } from "./backup.js";
import { readConfig, rpIdFor } from "./config.js";
import { describeError, isNetworkError } from "./errors.js";
import { Button, useAction } from "./feedback.js";
import { GoogleAuth, pickFolder, pickFolders, REDIRECT_PATH, type SavedToken } from "./google.js";
import { kv } from "./idb.js";
import { addPasskey, remembered, removePasskey, reRegisterPasskey, saveIdentityFile, type Unlocked, unlockRemembered } from "./identity.js";
import { Lists } from "./screens/Lists.js";
import { ListView } from "./screens/ListView.js";
import { PasskeyOffer, Passkeys } from "./screens/Passkeys.js";
import { Unlock } from "./screens/Unlock.js";
import { Vault } from "./sealed.js";
import { isFolderUnreachable, ListSession, type SessionEnv } from "./session.js";
import { IconAlert, IconLock, Logo } from "./ui.js";

// visible to Google and to collaborators, so people can tell their lists apart in Drive (proposal 0003 § amendment)
const GOOGLE_TOKEN = "google/token";
const driveFolderName = (listName: string) => `Strandbox – ${listName.trim().slice(0, 100) || "list"}`;
const cfg = readConfig(import.meta.env as Record<string, string | undefined>);
/** The Google Picker is configured: under drive.file it is the only way to reach a folder the app did not create. */
const canPick = Boolean(cfg.apiKey || cfg.appId);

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
  /** True until the silent unlock of a remembered device (proposal 0005) has been tried. */
  const [booting, setBooting] = useState(true);
  const [identityFile, setIdentityFile] = useState<IdentityFile | null>(null);
  const [signedIn, setSignedIn] = useState(false);
  const [email, setEmail] = useState<string | null>(null);
  const [session, setSession] = useState<ListSession | null>(null);
  const backedUp = useRef(false);
  /** The passkey that opened nothing before a recovery unlock: offered for re-registration, in memory only. */
  const [mismatch, setMismatch] = useState<PrfCredential | null>(null);
  const [backupError, setBackupError] = useState<string | null>(null);
  /** Passkeys removed during this unlock: the merge with the remote backup must not bring them back. */
  const removed = useRef(new Set<string>());
  const syncChain = useRef<Promise<void>>(Promise.resolve());
  const lock = useDeviceLock(me?.device.deviceId ?? null);
  const online = useOnline();
  const vault = useMemo(() => (me ? new Vault(me.identity, kv) : null), [me]);
  const env: SessionEnv = useMemo(
    () => ({ canSync: () => auth.signedIn, online: () => navigator.onLine, fullDrive: () => auth.fullDrive }),
    [auth],
  );

  /** A Google sign-in that failed, shown until dismissed (a sign-in never fails silently). */
  const [authError, setAuthError] = useState<string | null>(null);

  /** Google's token service (the Worker) is unavailable: the token model, one-hour tokens (proposal 0008). */
  const [degraded, setDegraded] = useState(false);
  useEffect(() => {
    auth.onChange = (s) => {
      setSignedIn(s);
      setDegraded(auth.degraded);
    };
  }, [auth]);

  // back from Google in redirect UX (installed iOS web app, or a popup that could not open): take the code out of the
  // address bar at once, exchange it, and continue where the user was
  useEffect(() => {
    if (location.pathname !== REDIRECT_PATH) return;
    const params = new URLSearchParams(location.search);
    history.replaceState(null, "", "/");
    auth.completeRedirect(params).then(
      (back) => {
        setAuthError(null);
        if (back !== "/") history.replaceState(null, "", back);
      },
      (e) => setAuthError(describeError(e)),
    );
  }, [auth]);

  // Google access kept sealed in the vault: the access token for the rest of its hour, the refresh token (code mode,
  // proposal 0005) and the account to preselect. On a remembered device the vault opens at load, so Drive works with
  // no prompt at all; otherwise right after the passkey unlock.
  useEffect(() => {
    if (!vault) {
      auth.onToken = () => {};
      return;
    }
    let live = true;
    void vault.get<SavedToken>(GOOGLE_TOKEN).then((t) => {
      if (!live) return;
      // a redirect sign-in may have completed before the unlock: keep what it brought
      const now = auth.signedIn ? auth.snapshot() : null;
      if (now) void vault.put(GOOGLE_TOKEN, now);
      else if (t) auth.restore(t);
    });
    auth.onToken = (t) => {
      if (t) void vault.put(GOOGLE_TOKEN, t);
      else void vault.del(GOOGLE_TOKEN);
    };
    return () => {
      live = false;
    };
  }, [vault, auth]);

  useEffect(() => {
    if (!signedIn) return;
    adapter.account().then(
      (a) => {
        setEmail(a.email);
        auth.setHint(a.email);
      },
      () => undefined,
    );
  }, [signedIn, adapter, auth]);

  // once signed in and unlocked, and after every passkey change: merge identity.enc with its encrypted backup in the
  // app data folder (backup.ts), write back what differs, keep the merged copy locally. One sync at a time.
  useEffect(() => {
    if (!signedIn || !identityFile || !me) return;
    const file = identityFile;
    syncChain.current = syncChain.current.then(async () => {
      try {
        const merged = await syncIdentityBackup(adapter.appData(), file, me.dek, removed.current);
        backedUp.current = true;
        setBackupError(null);
        if (merged !== file) {
          await saveIdentityFile(merged, me.identity.memberId);
          setIdentityFile((cur) => (cur === file ? merged : cur));
        }
      } catch (e) {
        // offline or Drive unreachable: retried at the next unlock, sign-in or passkey change
        if (e instanceof DifferentIdentityError) {
          setBackupError(e.message);
          // never keep silently unlocking an identity that disagrees with its Google account (proposal 0005)
          void remembered.clear().catch(() => undefined);
        } else if (!isNetworkError(e)) setBackupError(`The identity backup on Google Drive could not be updated: ${(e as Error).message}`);
      }
    });
  }, [signedIn, identityFile, me, adapter]);

  const changeIdentityFile = useCallback((file: IdentityFile) => setIdentityFile(file), []);

  const unlockedWith = useCallback((u: Unlocked, file: IdentityFile, failed?: PrfCredential) => {
    void saveIdentityFile(file, u.identity.memberId);
    removed.current = new Set();
    setBackupError(null);
    setMismatch(failed && file.wraps.some((w) => w.kind === "prf" && w.credential_id === failed.credentialId) ? failed : null);
    setIdentityFile(file);
    setMe(u);
  }, []);

  // a remembered device unlocks silently at load, with no network (proposal 0005)
  useEffect(() => {
    let live = true;
    unlockRemembered().then(
      (r) => {
        if (!live) return;
        if (r) unlockedWith(r.unlocked, r.file);
        setBooting(false);
      },
      () => live && setBooting(false),
    );
    return () => {
      live = false;
    };
  }, [unlockedWith]);

  // the idle limit counts from the last use: record a use when the page comes back to the foreground
  useEffect(() => {
    if (!me) return;
    const seen = () => {
      if (document.visibilityState === "visible") void remembered.touch().catch(() => undefined);
    };
    document.addEventListener("visibilitychange", seen);
    return () => document.removeEventListener("visibilitychange", seen);
  }, [me]);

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
  /**
   * The Google Picker narrowed to one folder (proposal 0008): picking it grants this app access under drive.file.
   * True when the user picked that folder.
   */
  const grantAccess = async (folderId: string): Promise<boolean> =>
    (await pickFolders(cfg, await auth.getAccessToken(), { fileIds: [folderId], title: "Select this list's folder" })).includes(folderId);
  /** From the local store when this device has a copy (instant, works offline), otherwise from Drive. */
  const openList = async (folderId: string) => {
    const { me, vault } = unlocked();
    const local = await ListSession.openLocal(adapter, me, vault, env, folderId);
    if (local) return open(local);
    needsDrive("Opening a list for the first time on this device");
    try {
      open(await ListSession.open(adapter, me, vault, env, folderId));
    } catch (e) {
      if (!canPick || !isFolderUnreachable(e, folderId)) throw e;
      // a list known on this device that Drive does not give this app (drive.file): ask once through the Picker
      if (!(await grantAccess(folderId)))
        throw new Error("Strandbox has no access to this list's folder. Select it in Google Drive's window to grant access.");
      open(await ListSession.open(adapter, me, vault, env, folderId));
    }
  };

  /** Signs in to Google again from a click (banner, or a Drive action's button), then syncs the open list. */
  const reconnect = () =>
    auth.signIn("").then(
      () => {
        setAuthError(null);
        return session?.sync();
      },
      (e) => setAuthError(describeError(e)),
    );

  let body: React.ReactNode;
  if (!me && booting)
    body = (
      <p className="muted loading" role="status">
        <Logo size={48} />
        Loading…
      </p>
    );
  else if (!me)
    body = (
      <Unlock
        rpId={rpId}
        rpError={rpError}
        onUnlocked={(u, file, { mismatch: failed, remember }) => {
          // remembered or not, the previous record goes: a new one is sealed under a fresh device key
          void (remember ? remembered.save(u.identity.memberId, u.dek) : remembered.clear()).catch(() => undefined);
          unlockedWith(u, file, failed);
        }}
        restoreFromDrive={async () => {
          // after a redirect sign-in (installed web app) Google access is already there: do not go round again
          if (!auth.signedIn) await auth.signIn("select_account");
          const b = await adapter.appData().read(IDENTITY_BACKUP);
          return b ? (JSON.parse(new TextDecoder().decode(b)) as IdentityFile) : null;
        }}
      />
    );
  else if (lock === "busy")
    body = (
      <section className="card busy-tab">
        <h2 className="section-title">
          <IconAlert />
          Strandbox is open in another tab
        </h2>
        <p>
          Use that tab, or close it and reload this one. Two tabs of the same device would overwrite each other's files on Google Drive.
        </p>
      </section>
    );
  else if (session)
    body = (
      <>
        {!signedIn && online && <ReconnectBanner onReconnect={reconnect} />}
        <ListView
          session={session}
          onBack={() => setSession(null)}
          onReconnect={reconnect}
          limitedScope={!auth.fullDrive}
          onGrant={
            canPick
              ? async () => {
                  if (!(await grantAccess(session.engine.folder.id))) return false;
                  await session.sync({ access: true });
                  return true;
                }
              : undefined
          }
        />
      </>
    );
  else
    body = (
      <>
        {mismatch && identityFile && (
          <PasskeyOffer
            credentialId={mismatch.credentialId}
            canCreate={Boolean(rpId)}
            onReRegister={async () => {
              changeIdentityFile(await reRegisterPasskey(identityFile, unlocked().me, mismatch));
              setMismatch(null);
            }}
            onAdd={async () => {
              changeIdentityFile((await addPasskey(rpId as string, identityFile, unlocked().me)).file);
              setMismatch(null);
            }}
            onDismiss={() => setMismatch(null)}
          />
        )}
        <Lists
          vault={vault}
          online={online}
          signedIn={signedIn}
          email={email}
          canPick={canPick}
          onSignIn={() => auth.signIn(backedUp.current ? "" : "consent")}
          onSignOut={() => auth.signOut()}
          onCreate={async (name) => {
            needsDrive("Creating a list");
            const { me, vault } = unlocked();
            const s = await ListSession.create(adapter, me, vault, env, name);
            open(s);
          }}
          onOpen={openList}
          onPick={async (only) => (only ? ((await grantAccess(only)) ? only : null) : pickFolder(cfg, await auth.getAccessToken()))}
        />
        {identityFile && (
          <Passkeys
            file={identityFile}
            canCreate={Boolean(rpId)}
            backupError={backupError}
            onAdd={async () => {
              const { file, credentialId } = await addPasskey(rpId as string, identityFile, unlocked().me);
              removed.current.delete(credentialId);
              changeIdentityFile(file);
            }}
            onRemove={async (credentialId) => {
              removed.current.add(credentialId);
              changeIdentityFile(await removePasskey(identityFile, unlocked().me, credentialId));
            }}
          />
        )}
      </>
    );

  return (
    <div className={`app${!me ? " locked" : session && lock !== "busy" ? " in-list" : ""}`}>
      <header className="top">
        <h1 className="brand">
          <Logo size={28} small />
          Strandbox
        </h1>
        {me && (
          <button
            type="button"
            className="lock"
            onClick={() => {
              session?.stop();
              setSession(null);
              setMismatch(null);
              // the next load asks for the passkey again (proposal 0005)
              void remembered
                .clear()
                .catch(() => undefined)
                .finally(() => setMe(null));
            }}
          >
            <IconLock size={18} />
            <span className="label">Lock</span>
          </button>
        )}
      </header>
      <main>
        {authError && (
          <p className="error" role="alert" data-testid="auth-error">
            <IconAlert size={18} />
            <span className="grow">{authError}</span>
            <button type="button" className="link" onClick={() => setAuthError(null)}>
              dismiss
            </button>
          </p>
        )}
        {degraded && me && (
          <p className="muted small" role="status" data-testid="token-service-note">
            Google's token service is unavailable: Google may ask you to sign in again every hour.
          </p>
        )}
        {body}
      </main>
      <footer className="muted small">
        End-to-end encrypted · proof of concept, not audited ·{" "}
        <a href="https://github.com/nillebco/Strandbox" target="_blank" rel="noreferrer">
          source
        </a>{" "}
        · <a href="/privacy.html">privacy</a> · <a href="/terms.html">terms</a>
      </footer>
    </div>
  );
}

/** The Google session ended while a list is open: one tap reconnects, and the button says so while it runs. */
function ReconnectBanner({ onReconnect }: { onReconnect: () => Promise<unknown> }) {
  const { run, pending } = useAction();
  return (
    <p className="warn" role="status">
      <IconAlert size={18} />
      <span className="grow">Your Google session ended.</span>
      <Button pending={pending !== null} pendingLabel="Reconnecting…" onClick={() => void run("reconnect", onReconnect)}>
        Reconnect Google
      </Button>
    </p>
  );
}
