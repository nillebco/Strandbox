import { listCode } from "@strandbox/core";
import { fingerprint } from "@strandbox/crypto";
import { createTask, deleteTask, listTasks, setDone, setTaskField, type Task } from "@strandbox/tasks";
import { type ComponentProps, createContext, useContext, useEffect, useReducer, useRef, useState } from "react";
import { describeError } from "../errors.js";
import { Button, ProgressBar, useAction, useToast } from "../feedback.js";
import type { ListSession } from "../session.js";
import {
  Avatar,
  dateInputValue,
  dueLabel,
  EmptyArt,
  IconAlert,
  IconBack,
  IconCalendar,
  IconCheck,
  IconChevronDown,
  IconCloudOff,
  IconLink,
  IconPlus,
  IconSync,
  IconTasks,
  IconTrash,
  IconUsers,
  PRIORITIES,
  syncTone,
} from "../ui.js";

type Tab = "tasks" | "members" | "sync";

/** Signs in to Google again; must run from a click (it may open a popup). */
const ReconnectContext = createContext<(() => Promise<unknown>) | undefined>(undefined);

/**
 * A button for an action that needs Google Drive. It never sits disabled without saying why: offline it reads
 * "Offline" (disabled); without a Google session it becomes "Reconnect Google", which signs in from the click.
 */
function DriveButton({ session, disabled, ...props }: ComponentProps<typeof Button> & { session: ListSession }) {
  const reconnect = useContext(ReconnectContext);
  const { run, pending } = useAction();
  if (!session.online)
    return (
      <Button className={props.className} disabled title="Needs a connection to Google Drive">
        Offline
      </Button>
    );
  if (!session.signedIn)
    return (
      <Button
        className={props.className}
        disabled={!reconnect}
        pending={pending !== null}
        pendingLabel="Reconnecting…"
        onClick={() => reconnect && void run("reconnect", reconnect)}
      >
        Reconnect Google
      </Button>
    );
  return <Button {...props} disabled={disabled} />;
}

function useSession(s: ListSession) {
  const [, bump] = useReducer((x: number) => x + 1, 0);
  useEffect(() => s.subscribe(bump), [s]);
}

const folderUrl = (id: string) => `https://drive.google.com/drive/folders/${id}`;
/** The list's folder name on Drive: neutral, the same code on every device (proposal 0003 § 7). */
const folderLabel = (s: ListSession) => `Strandbox · ${listCode(s.engine.listId)}`;

/**
 * The list's Drive folder: its name (to find it in Drive), its link (selectable, for any device), Copy and Open.
 * The link is what an invitee pastes in Strandbox, or what one opens to look at the encrypted files.
 */
function FolderLink({ session, testId }: { session: ListSession; testId: string }) {
  const notify = useToast();
  const link = folderUrl(session.engine.folder.id);
  const copy = () =>
    void (navigator.clipboard?.writeText(link) ?? Promise.reject(new Error("no clipboard"))).then(
      () => notify("Link copied."),
      () => notify("Could not copy: select the link and copy it.", { ok: false }),
    );
  return (
    <div className="folder-link" data-testid={testId}>
      <div className="muted small">
        Folder on Google Drive: <strong className="folder-name">{folderLabel(session)}</strong>
      </div>
      <input
        className="folder-link-input mono small"
        readOnly
        value={link}
        aria-label="Drive folder link"
        onFocus={(ev) => ev.currentTarget.select()}
      />
      <div className="row wrap">
        <button type="button" className="secondary" onClick={copy}>
          <IconLink size={18} />
          Copy link
        </button>
        <a className="button-link" href={link} target="_blank" rel="noreferrer">
          Open in Drive
        </a>
      </div>
    </div>
  );
}

const myFingerprint = (s: ListSession) => fingerprint(s.engine.me.identity.edPub, s.engine.me.identity.ageRecipient).join(" ");

interface ListViewProps {
  session: ListSession;
  onBack: () => void;
  /** The Google token has no full `drive` scope (proposal 0008). */
  limitedScope?: boolean;
  /** Opens the Google Picker on this list's folder and syncs; false when the user did not select it. */
  onGrant?: (() => Promise<boolean>) | undefined;
  /** Signs in to Google again (from a click). */
  onReconnect?: (() => Promise<unknown>) | undefined;
}

export function ListView({ session, onBack, limitedScope = false, onGrant, onReconnect }: ListViewProps) {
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
  const tone = syncTone(session.status);
  const toneIcon = { ok: <IconCheck />, busy: <IconSync />, offline: <IconCloudOff />, attention: <IconAlert /> }[tone];
  return (
    <ReconnectContext.Provider value={onReconnect}>
      <header className="listhead">
        <div className="bar">
          <button type="button" className="link back" onClick={onBack}>
            <IconBack />
            Lists
          </button>
          <span className={`pill ${tone}`} data-testid="sync-state" role="status">
            {toneIcon}
            {session.status}
          </span>
        </div>
        <h2 data-testid="list-name">{name}</h2>
        <p className="list-code muted small" data-testid="list-code" title="The name of this list's folder on Google Drive">
          {folderLabel(session)}
        </p>
        <ProgressBar active={tone === "busy"} label="Syncing" />
      </header>
      {session.error && (
        <p className="error" role="alert">
          {session.error}
        </p>
      )}
      {session.noAccess && <GrantAccess session={session} onGrant={onGrant} />}
      {!session.isMember ? (
        <Waiting session={session} />
      ) : (
        <>
          <nav className="tabs" aria-label="List sections">
            {(["tasks", "members", "sync"] as const).map((t) => {
              const count = t === "members" ? (r?.pending.length ?? 0) : t === "sync" ? issues : 0;
              return (
                <button
                  key={t}
                  type="button"
                  className={tab === t ? "active" : ""}
                  aria-current={tab === t ? "page" : undefined}
                  onClick={() => setTab(t)}
                >
                  <span className="tab-ic">{t === "tasks" ? <IconTasks /> : t === "members" ? <IconUsers /> : <IconSync />}</span>
                  {t === "tasks" ? "Tasks" : t === "members" ? "Members" : "Sync"}
                  {count > 0 && <span className="count">{count}</span>}
                </button>
              );
            })}
          </nav>
          {tab === "tasks" && <Tasks session={session} />}
          {tab === "members" && <Members session={session} />}
          {tab === "sync" && <SyncStatus session={session} onGrant={limitedScope ? onGrant : undefined} />}
        </>
      )}
    </ReconnectContext.Provider>
  );
}

/** Drive refuses the list folder (proposal 0008): under drive.file, one selection in the Picker gives access back. */
function GrantAccess({ session, onGrant }: { session: ListSession; onGrant: (() => Promise<boolean>) | undefined }) {
  const { run, pending, error } = useAction();
  const [declined, setDeclined] = useState(false);
  return (
    <section className="card attention" data-testid="grant-access">
      <h3 className="section-title">
        <IconAlert />
        Google Drive does not give Strandbox this list
      </h3>
      <p className="muted">
        Strandbox only sees the Drive folders it created or that you selected. Select this list's folder once to give it access. If you were
        removed from the list, or its folder was deleted, this cannot help.
      </p>
      {onGrant ? (
        <DriveButton
          session={session}
          pending={pending !== null}
          pendingLabel="Waiting for Google Drive…"
          onClick={() =>
            void run("grant", async () => {
              setDeclined(!(await onGrant()));
            })
          }
        >
          Grant access to this list
        </DriveButton>
      ) : (
        <p className="muted small">The Google Picker is not configured in this build.</p>
      )}
      {declined && <p className="hint">The folder was not selected: nothing changed.</p>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

function Waiting({ session }: { session: ListSession }) {
  const { run, pending } = useAction();
  return (
    <section className="card waiting">
      <span className="hero-tile">
        <IconUsers size={28} />
      </span>
      <h3>Waiting for admission</h3>
      <p className="muted">
        You joined this list, but no member has admitted you yet. Read these six words to the person who invited you (by phone, in person —
        not by copying them into the same chat as the invitation):
      </p>
      <p className="fingerprint" data-testid="my-fingerprint">
        {myFingerprint(session)}
      </p>
      <p className="hint">This page checks for changes every few seconds.</p>
      <DriveButton
        session={session}
        className="secondary"
        pending={pending !== null}
        pendingLabel="Checking…"
        onClick={() => void run("check", () => session.sync())}
      >
        Check now
      </DriveButton>
    </section>
  );
}

type Act = (fn: (doc: ListSession["doc"]) => void) => Promise<void>;

function Tasks({ session }: { session: ListSession }) {
  const [title, setTitle] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  // completed tasks are hidden unless this device chose to show them for this list
  const [showDone, setShowDone] = useState(false);
  useEffect(() => {
    let live = true;
    void session.showCompleted().then((v) => live && setShowDone(v));
    return () => {
      live = false;
    };
  }, [session]);
  const toggleDone = () => {
    const v = !showDone;
    setShowDone(v);
    void session.setShowCompleted(v);
  };
  const tasks: Task[] = listTasks(session.doc);
  // applied locally at once, uploaded in the background (proposal 0004)
  const act: Act = (fn) => session.write(fn).catch(() => undefined);
  const todo = tasks.filter((t) => !t.done);
  const done = tasks.filter((t) => t.done);
  const loading = tasks.length === 0 && !session.lastSync && session.status === "Syncing…";

  const row = (t: Task) => {
    const due = t.due ? dueLabel(t.due) : null;
    const isOpen = open === t.id;
    const firstNote = t.notes.split("\n")[0]?.trim();
    return (
      <li key={t.id} className={`${t.done ? "done" : ""}${isOpen ? " open" : ""}`}>
        <div className="task-row">
          <span className="tick">
            <input
              type="checkbox"
              className={t.priority ? `p${t.priority}` : undefined}
              checked={t.done}
              aria-label={`Done: ${t.title}`}
              onChange={(e) => {
                // read the value now: the controlled checkbox is reset before the queued write runs
                const checked = e.target.checked;
                void act((doc) => setDone(doc, t.id, checked));
              }}
            />
            <IconCheck />
          </span>
          <div className="task-main">
            <button type="button" className="title" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : t.id)}>
              {t.title}
            </button>
            {(due || t.priority > 0 || firstNote) && (
              <div className="task-meta">
                {due && (
                  <span className={`chip${due.late && !t.done ? " late" : due.soon ? " soon" : ""}`}>
                    <IconCalendar />
                    {due.text}
                  </span>
                )}
                {t.priority > 0 && <span className={`prio p${t.priority}`}>{PRIORITIES[t.priority]}</span>}
                {firstNote && <span className="note-hint">{firstNote}</span>}
              </div>
            )}
          </div>
        </div>
        {isOpen && <TaskEditor task={t} act={act} onClose={() => setOpen(null)} />}
      </li>
    );
  };

  return (
    <section className="card tasks-card">
      <form
        className="field add-task"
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
        <button type="submit" aria-label="Add" disabled={!title.trim()}>
          <IconPlus />
        </button>
      </form>
      {loading ? (
        <ul className="skeleton" aria-label="Loading tasks">
          <li />
          <li />
          <li />
        </ul>
      ) : tasks.length === 0 ? (
        <div className="empty empty-tasks" data-testid="empty-tasks">
          <EmptyArt />
          <strong>Nothing to do.</strong>
          <p>Add a task above. Everyone in this list sees it; nobody else can read it.</p>
        </div>
      ) : (
        <>
          {todo.length === 0 && <p className="all-done">All done. Nice work.</p>}
          <ul className="tasks">{todo.map(row)}</ul>
          {done.length > 0 && (
            <div className="completed">
              <button type="button" className="completed-toggle" aria-expanded={showDone} onClick={toggleDone}>
                <IconChevronDown size={18} />
                {showDone ? "Hide completed" : `Show completed (${done.length})`}
              </button>
              {showDone && <ul className="tasks">{done.map(row)}</ul>}
            </div>
          )}
        </>
      )}
    </section>
  );
}

/** Title, notes, due date and priority of one task; every change is written at once (local first). */
function TaskEditor({ task: t, act, onClose }: { task: Task; act: Act; onClose: () => void }) {
  const [title, setTitle] = useState(t.title);
  const [notes, setNotes] = useState(t.notes);
  const titleRef = useRef<HTMLInputElement>(null);
  useEffect(() => titleRef.current?.focus(), []);
  const saveTitle = () => {
    const v = title.trim();
    if (!v) setTitle(t.title);
    else if (v !== t.title) void act((doc) => setTaskField(doc, t.id, "title", v));
  };
  const saveNotes = () => {
    if (notes !== t.notes) void act((doc) => setTaskField(doc, t.id, "notes", notes));
  };
  return (
    <div className="task-edit">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          saveTitle();
          onClose();
        }}
      >
        <label>
          Title
          <input
            ref={titleRef}
            className="title-input"
            value={title}
            aria-label={`Edit ${t.title}`}
            maxLength={500}
            onChange={(e) => setTitle(e.target.value)}
            onBlur={saveTitle}
          />
        </label>
      </form>
      <label>
        Notes
        <textarea rows={2} value={notes} placeholder="Add details" onChange={(e) => setNotes(e.target.value)} onBlur={saveNotes} />
      </label>
      <div className="fields">
        <label>
          Due date
          <input
            type="date"
            value={dateInputValue(t.due)}
            onChange={(e) => {
              const v = e.target.value || null;
              void act((doc) => setTaskField(doc, t.id, "due", v));
            }}
          />
        </label>
        <label>
          Priority
          <select
            value={t.priority}
            onChange={(e) => {
              const v = Number(e.target.value);
              void act((doc) => setTaskField(doc, t.id, "priority", v));
            }}
          >
            {PRIORITIES.map((p, i) => (
              <option key={p} value={i}>
                {p}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="actions">
        <button type="button" className="danger" aria-label={`Delete ${t.title}`} onClick={() => void act((doc) => deleteTask(doc, t.id))}>
          <IconTrash size={18} />
          Delete
        </button>
        <button type="button" className="secondary" onClick={onClose}>
          Close
        </button>
      </div>
    </div>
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
            : "Offline: inviting, admitting, removing members and changing the owner or the key need a connection to Google Drive."}{" "}
          {session.online && <DriveButton session={session} className="secondary" />}
        </p>
      )}
      <section className="card" data-testid="share-link">
        <h3 className="section-title">
          <IconLink />
          Share link
        </h3>
        <FolderLink session={session} testId="members-folder-link" />
        <p className="muted small">Invite people below first: the link only opens the list for Google accounts it is shared with.</p>
      </section>

      <section className="card">
        <h3 className="section-title">You</h3>
        <p className="muted small">Your six words (the same in every list):</p>
        <p className="fingerprint" data-testid="my-fingerprint">
          {myFingerprint(session)}
        </p>
        {pendingOwner && (
          <p>
            You were offered the ownership of this Drive folder.{" "}
            <Button
              disabled={off || busy !== null}
              pending={busy === "You now own the Drive folder."}
              pendingLabel="Accepting…"
              onClick={() => run("You now own the Drive folder.", () => session.adapter.acceptOwnership(e.folder))}
            >
              Accept Drive ownership
            </Button>
          </p>
        )}
        {!iAmOwner && (
          <Button
            className="danger"
            disabled={off || busy !== null}
            pending={busy === "You left the list."}
            pendingLabel="Leaving…"
            onClick={() =>
              confirm("Leave this list? You will need a new identity to come back.") &&
              run("You left the list.", () => session.run((x) => x.leave()))
            }
          >
            Leave list
          </Button>
        )}
      </section>

      <section className="card">
        <h3>Members</h3>
        <ul className="members">
          {(r?.active ?? []).map((id) => (
            <li key={id}>
              <div className="person">
                <Avatar label={emailOf(id) || id} />
                <div>
                  <strong>{emailOf(id) || id}</strong> {id === r?.owner && <span className="badge owner">owner</span>}{" "}
                  {id === session.myId && <span className="badge">you</span>}
                  <div className="muted small">{id}</div>
                </div>
              </div>
              {iAmOwner && id !== session.myId && (
                <div className="actions">
                  <Button
                    className="secondary"
                    disabled={off || busy !== null}
                    pending={busy === `remove:${id}`}
                    pendingLabel="Removing…"
                    onClick={() =>
                      confirm(`Remove ${emailOf(id)}? Their Drive access is removed; the key does not change.`) &&
                      run("Removed.", () => session.run((x) => x.remove(id)), `remove:${id}`)
                    }
                  >
                    Remove
                  </Button>
                  <Button
                    className="danger"
                    disabled={off || busy !== null}
                    pending={busy === `rotate:${id}`}
                    pendingLabel="Removing…"
                    onClick={() =>
                      confirm(`Remove ${emailOf(id)} and rotate the key? They cannot decrypt anything written from now on.`) &&
                      run("Removed; key rotated.", () => session.run((x) => x.remove(id, { rotate: true })), `rotate:${id}`)
                    }
                  >
                    Remove + rotate
                  </Button>
                  <Button
                    className="secondary"
                    disabled={off || busy !== null}
                    pending={busy === `transfer:${id}`}
                    pendingLabel="Transferring…"
                    onClick={() =>
                      confirm(
                        `Make ${emailOf(id)} the owner of this list? You will no longer be able to remove members or rotate the key.`,
                      ) &&
                      run(
                        "Ownership transferred. Drive ownership of the folder was offered too.",
                        async () => {
                          await session.run((x) => x.transfer(id));
                          if (emailOf(id)) await session.adapter.offerOwnership(e.folder, emailOf(id)).catch(() => undefined);
                        },
                        `transfer:${id}`,
                      )
                    }
                  >
                    Make owner
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ul>
        {iAmOwner && (
          <Button
            className="secondary"
            disabled={off || busy !== null}
            pending={busy === "Key rotated."}
            pendingLabel="Rotating…"
            onClick={() =>
              confirm("Rotate the list key? (after losing a device, for example)") &&
              run("Key rotated.", () => session.run((x) => x.rotate()))
            }
          >
            Rotate key
          </Button>
        )}
      </section>

      <section className="card">
        <h3>Invite</h3>
        <form
          className="field"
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
          <Button type="submit" disabled={off || !email.trim() || busy !== null} pending={busy === "invite"} pendingLabel="Inviting…">
            Invite
          </Button>
        </form>
        {invited.length > 0 && (
          <>
            <h4>Invited, not joined yet</h4>
            <ul className="members" data-testid="invited">
              {invited.map((a) => (
                <li key={a.accountId}>
                  {a.email && <Avatar label={a.email} size="sm" />}
                  {a.email}
                </li>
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
        <section className="card attention">
          <h3 className="section-title">
            <IconAlert />
            Waiting for admission
          </h3>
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
                  <div className="person">
                    <Avatar label={p.email || p.memberId} />
                    <div>
                      <strong>{p.email || p.memberId}</strong>
                      <div className="muted small">
                        {myAgent ? `uses your Google account — ${p.memberId}` : needsWords || p.reason === "ok" ? p.memberId : p.reason}
                      </div>
                    </div>
                  </div>
                  {myAgent ? (
                    <Button
                      type="button"
                      disabled={off || busy !== null}
                      pending={busy === `admit:${p.memberId}`}
                      pendingLabel="Admitting…"
                      onClick={() =>
                        void run(
                          "Admitted.",
                          () =>
                            session.run(async (x) => {
                              await x.invite(myEmail);
                              await x.admit(p.memberId);
                            }),
                          `admit:${p.memberId}`,
                        )
                      }
                    >
                      Admit my agent
                    </Button>
                  ) : (
                    <form
                      className="row"
                      onSubmit={(ev) => {
                        ev.preventDefault();
                        void run(
                          "Admitted.",
                          () => session.run((x) => x.admit(p.memberId, needsWords ? (words[p.memberId] ?? "") : undefined)),
                          `admit:${p.memberId}`,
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
                      <Button
                        type="submit"
                        disabled={off || busy !== null || (needsWords && !(words[p.memberId] ?? "").trim())}
                        pending={busy === `admit:${p.memberId}`}
                        pendingLabel="Admitting…"
                      >
                        Admit
                      </Button>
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

function SyncStatus({ session, onGrant }: { session: ListSession; onGrant: (() => Promise<boolean>) | undefined }) {
  const r = session.report;
  const { run, pending } = useAction();
  const notify = useToast();
  const syncNow = () =>
    void run("sync", async () => {
      try {
        await session.sync({ access: true });
        notify("Sync finished.");
      } catch (e) {
        notify(describeError(e), { ok: false, retry: syncNow });
      }
    });
  return (
    <section className="card">
      <h3 className="section-title">
        <IconSync />
        Sync
      </h3>
      <dl className="kv">
        <dt>Status</dt>
        <dd>{session.status}</dd>
        <dt>Last sync</dt>
        <dd>{session.lastSync?.toLocaleString() ?? "not yet in this session"}</dd>
        <dt>Epoch</dt>
        <dd className="mono">{r?.epoch ?? "merge pending"}</dd>
      </dl>
      <FolderLink session={session} testId="sync-folder-link" />
      <DriveButton session={session} className="secondary" pending={pending !== null} pendingLabel="Syncing…" onClick={syncNow}>
        Sync now
      </DriveButton>
      {onGrant && (
        <p className="muted small">
          Missing a member's changes? Strandbox only sees the Drive folders you selected or it created.{" "}
          <button
            type="button"
            className="link"
            disabled={!session.canAct || pending !== null}
            onClick={() => void run("grant", () => onGrant().then(() => notify("Access checked.")))}
          >
            Grant access to this list
          </button>
        </p>
      )}
      <h4>Access without a key</h4>
      {session.access === null ? (
        <p className="muted">Access list unavailable.</p>
      ) : session.access.length === 0 ? (
        <p className="muted">Only members have access to the folder.</p>
      ) : (
        <ul className="issues">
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
