import { useEffect, useState } from "react";
import { parseFolderId } from "../config.js";
import type { Vault } from "../sealed.js";
import { type KnownList, knownLists } from "../session.js";

interface Props {
  vault: Vault | null;
  online: boolean;
  signedIn: boolean;
  email: string | null;
  canPick: boolean;
  onSignIn: () => Promise<void>;
  onSignOut: () => void;
  onCreate: (name: string) => Promise<void>;
  onOpen: (folderId: string) => Promise<void>;
  onPick: () => Promise<string | null>;
}

export function Lists({ vault, online, signedIn, email, canPick, onSignIn, onSignOut, onCreate, onOpen, onPick }: Props) {
  const [lists, setLists] = useState<KnownList[]>([]);
  const [name, setName] = useState("");
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (vault) knownLists(vault).then(setLists, () => setLists([]));
  }, [vault]);
  const drive = online && signedIn;
  const needs = !online ? "You are offline: this needs Google Drive." : !signedIn ? "Sign in with Google first." : null;

  const guard = async (what: string, fn: () => Promise<void>) => {
    setBusy(what);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      {!signedIn && (
        <section className="card">
          <h2>Connect Google Drive</h2>
          <p>Lists are folders in your Google Drive. Strandbox only ever stores encrypted files there.</p>
          {!online && <p className="muted small">You are offline: lists already on this device still open.</p>}
          <button type="button" disabled={busy !== null || !online} onClick={() => guard("signin", onSignIn)}>
            Sign in with Google
          </button>
        </section>
      )}
      <section className="card">
        <div className="row spread">
          <h2>Your lists</h2>
          {signedIn && (
            <span className="muted small">
              {email}{" "}
              <button type="button" className="link" onClick={onSignOut}>
                sign out
              </button>
            </span>
          )}
        </div>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        {lists.length === 0 ? (
          <p className="muted">No list on this device yet.</p>
        ) : (
          <ul className="lists">
            {lists.map((l) => (
              <li key={l.folderId}>
                <button type="button" className="item" disabled={busy !== null} onClick={() => guard(l.folderId, () => onOpen(l.folderId))}>
                  {l.name}
                  {busy === l.folderId && <span className="muted"> opening…</span>}
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="card">
        <h3>New list</h3>
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            const n = name.trim();
            if (n) void guard("create", () => onCreate(n));
          }}
        >
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Groceries" aria-label="List name" maxLength={200} />
          <button type="submit" disabled={busy !== null || !name.trim() || !drive}>
            {busy === "create" ? "Creating…" : "Create"}
          </button>
        </form>
        {needs && <p className="muted small">{needs}</p>}
        <p className="muted small">
          {
            "Creates a folder named “Strandbox – <list name>” in your Drive. Google and the people you share it with can see that folder name; the tasks stay encrypted."
          }
        </p>
      </section>
      <section className="card">
        <h3>Open a shared list</h3>
        {canPick && (
          <button
            type="button"
            className="secondary"
            disabled={busy !== null || !drive}
            onClick={() =>
              guard("pick", async () => {
                const id = await onPick();
                if (id) await onOpen(id);
              })
            }
          >
            Choose a folder in Google Drive
          </button>
        )}
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            const id = parseFolderId(link);
            if (!id) setError("Paste a Google Drive folder link or id.");
            else void guard("link", () => onOpen(id));
          }}
        >
          <input
            value={link}
            onChange={(e) => setLink(e.target.value)}
            placeholder="https://drive.google.com/drive/folders/…"
            aria-label="Folder link"
          />
          <button type="submit" className="secondary" disabled={busy !== null || !link.trim() || !drive}>
            Open
          </button>
        </form>
        {needs && <p className="muted small">{needs}</p>}
      </section>
    </>
  );
}
