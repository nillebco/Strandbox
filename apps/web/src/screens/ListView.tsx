import { fingerprint } from "@strandbox/crypto";
import { createTask, deleteTask, listTasks, setDone, setTaskField, type Task } from "@strandbox/tasks";
import { useEffect, useReducer, useState } from "react";
import { describeError } from "../errors.js";
import type { ListSession } from "../session.js";

type Tab = "tasks" | "members" | "sync";

function useSession(s: ListSession) {
  const [, bump] = useReducer((x: number) => x + 1, 0);
  useEffect(() => s.subscribe(bump), [s]);
}

const myFingerprint = (s: ListSession) => fingerprint(s.engine.me.identity.edPub, s.engine.me.identity.ageRecipient).join(" ");

export function ListView({ session, onBack }: { session: ListSession; onBack: () => void }) {
  useSession(session);
  const [tab, setTab] = useState<Tab>("tasks");
  let name = "Strandbox list";
  try {
    name = session.engine.listName();
  } catch {
    // not admitted yet
  }
  const r = session.report;
  const issues = r?.issues.length ?? 0;
  return (
    <>
      <header className="listhead">
        <button type="button" className="link" onClick={onBack}>
          ← Lists
        </button>
        <h2 data-testid="list-name">{name}</h2>
        <span className="muted small" data-testid="sync-state" role="status">
          {session.status}
        </span>
      </header>
      {session.error && (
        <p className="error" role="alert">
          {session.error}
        </p>
      )}
      {!session.isMember ? (
        <Waiting session={session} />
      ) : (
        <>
          <nav className="tabs">
            {(["tasks", "members", "sync"] as const).map((t) => (
              <button key={t} type="button" className={tab === t ? "active" : ""} onClick={() => setTab(t)}>
                {t === "tasks"
                  ? "Tasks"
                  : t === "members"
                    ? `Members${r?.pending.length ? ` (${r.pending.length})` : ""}`
                    : `Sync${issues ? ` (${issues})` : ""}`}
              </button>
            ))}
          </nav>
          {tab === "tasks" && <Tasks session={session} />}
          {tab === "members" && <Members session={session} />}
          {tab === "sync" && <SyncStatus session={session} />}
        </>
      )}
    </>
  );
}

function Waiting({ session }: { session: ListSession }) {
  return (
    <section className="card">
      <h3>Waiting for admission</h3>
      <p>
        You joined this list, but no member has admitted you yet. Read these six words to the person who invited you (by phone, in person —
        not by copying them into the same chat as the invitation):
      </p>
      <p className="fingerprint" data-testid="my-fingerprint">
        {myFingerprint(session)}
      </p>
      <p className="muted small">This page checks for changes every few seconds.</p>
      <button type="button" className="secondary" disabled={!session.canAct} onClick={() => void session.sync().catch(() => undefined)}>
        Check now
      </button>
    </section>
  );
}

function Tasks({ session }: { session: ListSession }) {
  const [title, setTitle] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const tasks: Task[] = listTasks(session.doc);
  // applied locally at once, uploaded in the background (proposal 0004)
  const act = (fn: (doc: typeof session.doc) => void) => session.write(fn).catch(() => undefined);
  return (
    <section className="card">
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          const t = title.trim();
          if (!t) return;
          setTitle("");
          void act((doc) => {
            createTask(doc, { title: t });
          });
        }}
      >
        <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Add a task" aria-label="New task" maxLength={500} />
        <button type="submit" disabled={!title.trim()}>
          Add
        </button>
      </form>
      {tasks.length === 0 && <p className="muted">Nothing to do.</p>}
      <ul className="tasks">
        {tasks.map((t) => (
          <li key={t.id} className={t.done ? "done" : ""}>
            <input
              type="checkbox"
              checked={t.done}
              aria-label={`Done: ${t.title}`}
              onChange={(e) => {
                // read the value now: the controlled checkbox is reset before the queued write runs
                const checked = e.target.checked;
                void act((doc) => setDone(doc, t.id, checked));
              }}
            />
            {editing === t.id ? (
              <form
                className="grow row"
                onSubmit={(e) => {
                  e.preventDefault();
                  const v = draft.trim();
                  setEditing(null);
                  if (v && v !== t.title) void act((doc) => setTaskField(doc, t.id, "title", v));
                }}
              >
                <input
                  className="grow"
                  value={draft}
                  aria-label={`Edit ${t.title}`}
                  ref={(el) => el?.focus()}
                  onChange={(e) => setDraft(e.target.value)}
                  onBlur={() => setEditing(null)}
                />
              </form>
            ) : (
              <button
                type="button"
                className="title grow"
                onClick={() => {
                  setEditing(t.id);
                  setDraft(t.title);
                }}
              >
                {t.title}
              </button>
            )}
            <button
              type="button"
              className="icon"
              aria-label={`Delete ${t.title}`}
              onClick={() => void act((doc) => deleteTask(doc, t.id))}
            >
              ×
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Members({ session }: { session: ListSession }) {
  const [email, setEmail] = useState("");
  const [words, setWords] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [pendingOwner, setPendingOwner] = useState(false);
  const e = session.engine;
  const r = session.report;
  const iAmOwner = r?.owner === session.myId;
  const attested = session.adapter.capabilities.attestation;
  const emailOf = (id: string) => e.emailOf(id);
  const myEmail = emailOf(session.myId);
  // invite, admission, removal, rotation, transfer and leave all need Google Drive (proposal 0004)
  const off = !session.canAct;
  const folderLink = `https://drive.google.com/drive/folders/${e.folder.id}`;
  const lower = (x?: string) => x?.toLowerCase() ?? "";
  // shared on Drive but not opened in Strandbox yet (those who opened it are under "Waiting for admission")
  const joined = new Set((r?.pending ?? []).map((p) => lower(p.email)));
  const invited = (session.access ?? []).filter((a) => a.email && !joined.has(lower(a.email)));
  // session.access lists the accounts with Drive access that are not members
  const hasAccess = (m: string) => (session.access ?? []).some((a) => lower(a.email) === lower(m));

  useEffect(() => {
    void session.sync({ access: true }).catch(() => undefined);
    if (session.canAct) session.adapter.isPendingOwner(e.folder).then(setPendingOwner, () => setPendingOwner(false));
  }, [session, e.folder]);

  useEffect(() => {
    if (!msg) return;
    const t = setTimeout(() => setMsg(null), 8000);
    return () => clearTimeout(t);
  }, [msg]);

  // the confirmation shows as soon as the action is done; the refresh that follows runs in the background
  const run = async (label: string, fn: () => Promise<unknown>, key = label) => {
    setMsg(null);
    setBusy(key);
    try {
      await fn();
      setMsg({ text: label, ok: true });
      void session.sync({ access: true }).catch(() => undefined);
    } catch (err) {
      // shown here, next to the action: the session's error line may be off-screen
      setMsg({ text: describeError(err), ok: false });
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      {off && (
        <p className="warn" data-testid="needs-network">
          {session.online
            ? "Reconnect Google to invite, admit, remove or change the owner."
            : "Offline: inviting, admitting, removing members and changing the owner or the key need a connection to Google Drive."}
        </p>
      )}
      <section className="card">
        <h3>You</h3>
        <p className="muted small">Your six words (the same in every list):</p>
        <p className="fingerprint" data-testid="my-fingerprint">
          {myFingerprint(session)}
        </p>
        {pendingOwner && (
          <p>
            You were offered the ownership of this Drive folder.{" "}
            <button
              type="button"
              disabled={off}
              onClick={() => run("You now own the Drive folder.", () => session.adapter.acceptOwnership(e.folder))}
            >
              Accept Drive ownership
            </button>
          </p>
        )}
        {!iAmOwner && (
          <button
            type="button"
            className="danger"
            disabled={off}
            onClick={() =>
              confirm("Leave this list? You will need a new identity to come back.") &&
              run("You left the list.", () => session.run((x) => x.leave()))
            }
          >
            Leave list
          </button>
        )}
      </section>

      <section className="card">
        <h3>Members</h3>
        <ul className="members">
          {(r?.active ?? []).map((id) => (
            <li key={id}>
              <div>
                <strong>{emailOf(id) || id}</strong> {id === r?.owner && <span className="badge">owner</span>}{" "}
                {id === session.myId && <span className="badge">you</span>}
                <div className="muted small">{id}</div>
              </div>
              {iAmOwner && id !== session.myId && (
                <div className="actions">
                  <button
                    type="button"
                    className="secondary"
                    disabled={off}
                    onClick={() =>
                      confirm(`Remove ${emailOf(id)}? Their Drive access is removed; the key does not change.`) &&
                      run("Removed.", () => session.run((x) => x.remove(id)))
                    }
                  >
                    Remove
                  </button>
                  <button
                    type="button"
                    className="danger"
                    disabled={off}
                    onClick={() =>
                      confirm(`Remove ${emailOf(id)} and rotate the key? They cannot decrypt anything written from now on.`) &&
                      run("Removed; key rotated.", () => session.run((x) => x.remove(id, { rotate: true })))
                    }
                  >
                    Remove + rotate
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    disabled={off}
                    onClick={() =>
                      confirm(
                        `Make ${emailOf(id)} the owner of this list? You will no longer be able to remove members or rotate the key.`,
                      ) &&
                      run("Ownership transferred. Drive ownership of the folder was offered too.", async () => {
                        await session.run((x) => x.transfer(id));
                        if (emailOf(id)) await session.adapter.offerOwnership(e.folder, emailOf(id)).catch(() => undefined);
                      })
                    }
                  >
                    Make owner
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
        {iAmOwner && (
          <button
            type="button"
            className="secondary"
            disabled={off}
            onClick={() =>
              confirm("Rotate the list key? (after losing a device, for example)") &&
              run("Key rotated.", () => session.run((x) => x.rotate()))
            }
          >
            Rotate key
          </button>
        )}
      </section>

      <section className="card">
        <h3>Invite</h3>
        <form
          className="row"
          onSubmit={(ev) => {
            ev.preventDefault();
            const m = email.trim();
            if (!m) return;
            void run(
              hasAccess(m)
                ? `${m} already has access to the folder, so Google sends no new email. Send them the folder link (below).`
                : `Shared with ${m}. They will get an email from Google Drive; then they open Strandbox and choose the folder.`,
              async () => {
                await session.run((x) => x.invite(m));
                setEmail("");
              },
              "invite",
            );
          }}
        >
          <input
            type="email"
            value={email}
            onChange={(ev) => setEmail(ev.target.value)}
            placeholder="friend@gmail.com"
            aria-label="Email to invite"
          />
          <button type="submit" disabled={off || !email.trim() || busy === "invite"}>
            {busy === "invite" ? "Inviting…" : "Invite"}
          </button>
        </form>
        {invited.length > 0 && (
          <>
            <h4>Invited, not joined yet</h4>
            <ul className="members" data-testid="invited">
              {invited.map((a) => (
                <li key={a.accountId}>{a.email}</li>
              ))}
            </ul>
          </>
        )}
        <p className="muted small">
          They open strandbox.app with that Google account and paste the folder link:{" "}
          <button
            type="button"
            className="link"
            onClick={() =>
              void navigator.clipboard?.writeText(folderLink).then(
                () => setMsg({ text: "Folder link copied.", ok: true }),
                () => undefined,
              )
            }
          >
            copy link
          </button>
        </p>
      </section>

      {session.autoAdmitted.length > 0 && (
        <section className="card" data-testid="auto-admitted">
          {session.autoAdmitted.map((a) => (
            <p key={a.memberId} className="ok small">
              Admitted automatically: {a.email || a.memberId}
            </p>
          ))}
        </section>
      )}
      {(r?.pending.length ?? 0) > 0 && (
        <section className="card">
          <h3>Waiting for admission</h3>
          {r?.pending.some((p) => p.reason === "fingerprint confirmation required") && (
            <p className="muted small">
              {attested ? "Google Drive does not show who wrote some of these. " : ""}Ask each person for the six words their Strandbox
              shows, through a channel you trust (call, in person), and type them here.
            </p>
          )}
          <ul className="members">
            {r?.pending.map((p) => {
              const needsWords = p.reason === "fingerprint confirmation required";
              // an agent running on my own Google account (proposal 0007): I vouch for it with an invitation for my address
              const myAgent = p.reason === "no valid invitation for this email" && !!myEmail && lower(p.email) === lower(myEmail);
              return (
                <li key={p.memberId}>
                  <div>
                    <strong>{p.email || p.memberId}</strong>
                    <div className="muted small">
                      {myAgent ? `uses your Google account — ${p.memberId}` : needsWords || p.reason === "ok" ? p.memberId : p.reason}
                    </div>
                  </div>
                  {myAgent ? (
                    <button
                      type="button"
                      disabled={off}
                      onClick={() =>
                        void run("Admitted.", () =>
                          session.run(async (x) => {
                            await x.invite(myEmail);
                            await x.admit(p.memberId);
                          }),
                        )
                      }
                    >
                      Admit my agent
                    </button>
                  ) : (
                    <form
                      className="row"
                      onSubmit={(ev) => {
                        ev.preventDefault();
                        void run("Admitted.", () =>
                          session.run((x) => x.admit(p.memberId, needsWords ? (words[p.memberId] ?? "") : undefined)),
                        );
                      }}
                    >
                      {needsWords && (
                        <input
                          value={words[p.memberId] ?? ""}
                          onChange={(ev) => setWords({ ...words, [p.memberId]: ev.target.value })}
                          placeholder="their six words"
                          aria-label={`Six words of ${p.email}`}
                          autoComplete="off"
                        />
                      )}
                      <button type="submit" disabled={off || (needsWords && !(words[p.memberId] ?? "").trim())}>
                        Admit
                      </button>
                    </form>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}
      {msg && (
        <p className={`toast ${msg.ok ? "ok" : "error"}`} role={msg.ok ? "status" : "alert"}>
          {msg.text}
        </p>
      )}
    </>
  );
}

function SyncStatus({ session }: { session: ListSession }) {
  const r = session.report;
  return (
    <section className="card">
      <h3>Sync</h3>
      <dl className="kv">
        <dt>Status</dt>
        <dd>{session.status}</dd>
        <dt>Last sync</dt>
        <dd>{session.lastSync?.toLocaleString() ?? "not yet in this session"}</dd>
        <dt>Epoch</dt>
        <dd className="mono">{r?.epoch ?? "merge pending"}</dd>
        <dt>Drive folder</dt>
        <dd>
          <a href={`https://drive.google.com/drive/folders/${session.engine.folder.id}`} target="_blank" rel="noreferrer">
            open in Drive
          </a>
        </dd>
      </dl>
      <button
        type="button"
        className="secondary"
        disabled={!session.canAct}
        onClick={() => void session.sync({ access: true }).catch(() => undefined)}
      >
        Sync now
      </button>
      <h4>Access without a key</h4>
      {session.access === null ? (
        <p className="muted">Access list unavailable.</p>
      ) : session.access.length === 0 ? (
        <p className="muted">Only members have access to the folder.</p>
      ) : (
        <ul>
          {session.access.map((a) => (
            <li key={a.accountId}>
              {a.email ?? a.accountId} has access to the Drive folder but is not a member (they only see ciphertext).
            </li>
          ))}
        </ul>
      )}
      <h4>Issues</h4>
      {(r?.issues.length ?? 0) === 0 ? (
        <p className="muted">None.</p>
      ) : (
        <ul className="issues">
          {r?.issues.map((i) => (
            <li key={`${i.path}:${i.line ?? 0}:${i.reason}`}>
              <span className="mono">{i.path}</span>
              {i.line ? `:${i.line}` : ""} — {i.reason}
            </li>
          ))}
        </ul>
      )}
      {(r?.repaired.length ?? 0) > 0 && <p className="ok">Repaired: {r?.repaired.join(", ")}</p>}
    </section>
  );
}
