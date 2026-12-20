import type { IdentityFile, PrfCredential } from "@strandbox/crypto";
import { useEffect, useState } from "react";
import {
  type Created,
  createIdentity,
  forgetIdentity,
  loadIdentityFile,
  PasskeyMismatchError,
  PrfUnavailableError,
  passkeyCredentialIds,
  saveIdentityFile,
  type Unlocked,
  unlockWithPasskey,
  unlockWithRecovery,
} from "../identity.js";
import { REMEMBER_MAX_IDLE_DAYS } from "../remember.js";

interface Props {
  rpId: string | null;
  rpError: string | null;
  /**
   * `mismatch`: the passkey attempt that failed before a recovery unlock, offered for re-registration (memory only).
   * `remember`: keep this device unlocked across reloads (proposal 0005).
   */
  onUnlocked: (u: Unlocked, file: IdentityFile, opts: { mismatch?: PrfCredential; remember: boolean }) => void;
  /** Reads identity.enc from the Google account's app data (signs in first). */
  restoreFromDrive: () => Promise<IdentityFile | null>;
}

const PRF_MESSAGE =
  "This browser or passkey provider does not support the WebAuthn PRF extension, so a passkey cannot unlock your identity here. " +
  "You can create the identity without a passkey and unlock it with the 24-word recovery phrase, or try another browser " +
  "(recent Chrome, Edge or Safari with a platform passkey).";

function download(file: IdentityFile) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(file)], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = "strandbox-identity.enc.json";
  a.click();
  URL.revokeObjectURL(url);
}

export function Unlock({ rpId, rpError, onUnlocked, restoreFromDrive }: Props) {
  const [stored, setStored] = useState<{ file: IdentityFile; memberId: string } | null | undefined>(undefined);
  const [phrase, setPhrase] = useState("");
  const [error, setError] = useState<string | null>(rpError);
  const [prfMissing, setPrfMissing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<Created | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [mismatch, setMismatch] = useState<PrfCredential | null>(null);
  const [remember, setRemember] = useState(true);
  const rememberBox = (
    <label className="check">
      <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} /> Remember this device
      <span className="muted small">
        {" "}
        — stay unlocked after a reload (up to {REMEMBER_MAX_IDLE_DAYS} days without use); untick on a shared computer
      </span>
    </label>
  );

  useEffect(() => {
    loadIdentityFile().then(
      (s) => setStored(s ?? null),
      () => setStored(null),
    );
  }, []);

  const guard = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      if (e instanceof PrfUnavailableError) setPrfMissing(true);
      else {
        if (e instanceof PasskeyMismatchError) setMismatch(e.attempt);
        setError(e instanceof DOMException && e.name === "NotAllowedError" ? "The passkey request was cancelled." : (e as Error).message);
      }
    } finally {
      setBusy(false);
    }
  };

  if (created)
    return (
      <section className="card">
        <h2>Write down your recovery phrase</h2>
        <p>
          These 24 words are the only way to recover your identity if you lose {created.withPasskey ? "your passkey" : "this device"}. They
          are shown <strong>once</strong>. Keep them offline.
        </p>
        <ol className="phrase" data-testid="recovery-phrase">
          {created.recoveryPhrase.split(" ").map((w, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: words can repeat; the position is the identity
            <li key={i}>{w}</li>
          ))}
        </ol>
        <p>
          <button type="button" className="link" onClick={() => download(created.file)}>
            Download the encrypted identity file
          </button>{" "}
          (useless without your passkey or phrase).
        </p>
        <label className="check">
          <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /> I have written down the 24 words
        </label>
        {rememberBox}
        <button
          type="button"
          disabled={!confirmed}
          onClick={() => {
            const { recoveryPhrase: _shownOnce, ...u } = created;
            setCreated(null);
            onUnlocked(u, created.file, { remember });
          }}
        >
          Continue
        </button>
      </section>
    );

  if (stored === undefined) return <p className="muted">Loading…</p>;

  const hasPasskey = stored ? passkeyCredentialIds(stored.file).length > 0 : false;

  return (
    <section className="card">
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {prfMissing && (
        <p className="warn" role="alert" data-testid="prf-missing">
          {PRF_MESSAGE}
        </p>
      )}
      {stored ? (
        <>
          <h2>Unlock your identity</h2>
          <p className="muted">Member {stored.memberId}</p>
          {rememberBox}
          {hasPasskey && (
            <button
              type="button"
              disabled={busy || !rpId}
              onClick={() => guard(async () => onUnlocked(await unlockWithPasskey(rpId as string, stored.file), stored.file, { remember }))}
            >
              Unlock with passkey
            </button>
          )}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void guard(async () =>
                onUnlocked(await unlockWithRecovery(stored.file, phrase), stored.file, { remember, ...(mismatch ? { mismatch } : {}) }),
              );
            }}
          >
            <label>
              Or the 24-word recovery phrase
              <textarea rows={3} value={phrase} onChange={(e) => setPhrase(e.target.value)} autoComplete="off" spellCheck={false} />
            </label>
            <button type="submit" disabled={busy || !phrase.trim()} className="secondary">
              Unlock with recovery phrase
            </button>
          </form>
          <details>
            <summary>Use another identity</summary>
            <p className="muted">
              This removes the encrypted identity from this browser. You need your passkey or recovery phrase and a copy of the file to come
              back.
            </p>
            <button
              type="button"
              className="danger"
              onClick={() =>
                guard(async () => {
                  await forgetIdentity();
                  setStored(null);
                })
              }
            >
              Forget this identity here
            </button>
          </details>
        </>
      ) : (
        <>
          <h2>Welcome to Strandbox</h2>
          <p>
            Your identity is a pair of keys that never leaves your devices unencrypted. A passkey unlocks it; a 24-word recovery phrase is
            the backup.
          </p>
          <button
            type="button"
            disabled={busy || !rpId}
            onClick={() => guard(async () => setCreated(await createIdentity(rpId as string, true)))}
          >
            Create identity with a passkey
          </button>
          {prfMissing && (
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => guard(async () => setCreated(await createIdentity(rpId ?? "", false)))}
            >
              Create identity without a passkey
            </button>
          )}
          <h3>Already have one?</h3>
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() =>
              guard(async () => {
                const f = await restoreFromDrive();
                if (!f) throw new Error("No Strandbox identity was found in this Google account.");
                await saveIdentityFile(f, "(restored)");
                setStored({ file: f, memberId: "(restored)" });
              })
            }
          >
            Restore from Google Drive
          </button>
          <label className="file">
            Import an identity file
            <input
              type="file"
              accept="application/json,.json"
              onChange={(e) =>
                guard(async () => {
                  const f = e.target.files?.[0];
                  if (!f) return;
                  const file = JSON.parse(await f.text()) as IdentityFile;
                  if (file.v !== 1 || !Array.isArray(file.wraps)) throw new Error("This is not a Strandbox identity file.");
                  await saveIdentityFile(file, "(imported)");
                  setStored({ file, memberId: "(imported)" });
                })
              }
            />
          </label>
        </>
      )}
    </section>
  );
}
