import { listCode } from "@strandbox/core";
import { useEffect, useState } from "react";
import { parseFolderId } from "../config.js";
import { Button, ProgressBar, Spinner } from "../feedback.js";
import type { Vault } from "../sealed.js";
import { type KnownList, knownLists } from "../session.js";
import { Avatar, EmptyArt, IconChevron, IconFolder, IconLink, IconPlus } from "../ui.js";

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
  /** The Google Picker; with `only`, narrowed to that folder id (a pasted link) for a one-click confirmation. */
  onPick: (only?: string) => Promise<string | null>;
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
      <div className="page-progress">
        <ProgressBar active={busy !== null} label="Working" />
      </div>
      <div className="page-head">
        <h2>Your lists</h2>
        {signedIn && (
          <span className="account">
            {email && <Avatar label={email} size="sm" />}
            <span className="email">{email}</span>
            <button type="button" className="link" onClick={onSignOut}>
              sign out
            </button>
          </span>
        )}
      </div>
      {!signedIn && (
        <section className="card connect">
          <span className="tile">
            <IconFolder size={24} />
          </span>
          <div className="grow">
            <h3>Connect Google Drive</h3>
            <p className="muted">Lists are folders in your Google Drive. Strandbox only ever stores encrypted files there.</p>
            {!online && <p className="muted small">You are offline: lists already on this device still open.</p>}
            <Button
              disabled={busy !== null || !online}
              pending={busy === "signin"}
              pendingLabel="Signing in…"
              onClick={() => guard("signin", onSignIn)}
            >
              Sign in with Google
            </Button>
          </div>
        </section>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {lists.length === 0 ? (
        <div className="card empty">
          <EmptyArt />
          <strong>No lists yet</strong>
          <p>No list on this device yet. Create one below, or open a list someone shared with you.</p>
        </div>
      ) : (
        <ul className="lists">
          {lists.map((l) => (
            <li key={l.folderId}>
              <button type="button" className="item" disabled={busy !== null} onClick={() => guard(l.folderId, () => onOpen(l.folderId))}>
                <Avatar label={l.name} size="lg" />
                <span className="name">
                  {l.name}
                  <span className="meta">
                    End-to-end encrypted · Drive folder <span data-testid="list-card-code">{listCode(l.listId)}</span>
                  </span>
                </span>
                {busy === l.folderId ? (
                  <span className="opening">
                    <Spinner /> Opening…
                  </span>
                ) : (
                  <IconChevron className="ic go" />
                )}
              </button>
            </li>
          ))}
        </ul>
      )}
      <section className="card new-list">
        <h3 className="section-title">
          <IconPlus />
          New list
        </h3>
        <form
          className="field"
          onSubmit={(e) => {
            e.preventDefault();
            const n = name.trim();
            if (n) void guard("create", () => onCreate(n));
          }}
        >
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Groceries" aria-label="List name" maxLength={200} />
          <Button type="submit" disabled={busy !== null || !name.trim() || !drive} pending={busy === "create"} pendingLabel="Creating…">
            Create
          </Button>
        </form>
        {needs && <p className="hint">{needs}</p>}
        <p className="hint">
          {
            "Creates a folder named “Strandbox · <code>” in your Drive. The code is shown next to the list here, so you can find its folder in Drive; neither the list name nor the tasks are visible there."
          }
        </p>
      </section>
      <section className="card">
        <h3 className="section-title">
          <IconLink />
          Open a shared list
        </h3>
        {canPick && (
          <Button
            className="secondary block"
            disabled={busy !== null || !drive}
            pending={busy === "pick"}
            pendingLabel="Opening Google Drive…"
            onClick={() =>
              guard("pick", async () => {
                const id = await onPick();
                if (id) await onOpen(id);
              })
            }
          >
            <IconFolder size={18} />
            Choose a folder in Google Drive
          </Button>
        )}
        <form
          className="field"
          onSubmit={(e) => {
            e.preventDefault();
            const id = parseFolderId(link);
            if (!id) setError("Paste a Google Drive folder link or id.");
            else
              void guard("link", async () => {
                // under drive.file only a folder selected in Google's Picker can be opened (proposal 0008)
                if (!canPick) return onOpen(id);
                const picked = await onPick(id);
                if (picked) return onOpen(picked);
                throw new Error(
                  "Nothing opened: select the folder in Google Drive's window to open it. If it did not show there, ask the person who shared it to share it with this Google account.",
                );
              });
          }}
        >
          <input
            value={link}
            onChange={(e) => setLink(e.target.value)}
            placeholder="https://drive.google.com/drive/folders/…"
            aria-label="Folder link"
          />
          <Button
            type="submit"
            className="secondary"
            disabled={busy !== null || !link.trim() || !drive}
            pending={busy === "link"}
            pendingLabel="Opening…"
          >
            Open
          </Button>
        </form>
        {needs && <p className="hint">{needs}</p>}
        {canPick && <p className="hint">Strandbox only sees the Drive folders you select: Google asks you to confirm the folder.</p>}
      </section>
    </>
  );
}
