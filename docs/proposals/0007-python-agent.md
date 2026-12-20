# Proposal 0007 — A Python agent as a member of a Google Drive list, exposed over MCP

Status: proposed. **No format change**: the agent is an ordinary member with one device. Nothing in a list
folder, in `identity.enc` or in the identity backup changes; no version bump, no new vector. It adds a Python
Google Drive adapter (behaviour-compatible with `@strandbox/storage-gdrive`), a small relaxation of the Worker's
`Origin` check for non-browser clients, a sign-in page for the agent's Google account, CLI commands and an MCP
server.

## Motivation

A task list is more useful when an assistant (Claude Code, Claude Desktop, a scheduled job) can read it and add
to it. The Python kernel already runs as an agent on local and synced folders; the shared lists of the web app
live on Google Drive. The goal: a headless Python process that is a **member** of a Drive list, holds no secret on
disk (secrets come from Proton Pass through fnox at run time), and exposes the list's tasks as MCP tools.

## 1. Identity: its own member

The agent is **a member of its own**, never a copy of a person's identity. A person's identity is unlocked by a
passkey or 24 words and is shared by all their lists and devices; handing it to a process would give that
process everything the person has, with no way to cut it off alone. An agent member can be removed from a list
(and the key rotated) without touching anyone else.

`strandbox agent init` generates, with the existing primitives (pyrage X25519, PyNaCl Ed25519, `os.urandom`
through `random_bytes`):

- an identity (age X25519 identity + Ed25519 seed → member id), exactly as `generate_identity`;
- a **device key** (Ed25519 seed → device id), exactly as `generate_device`.

**The agent secret** (`STRANDBOX_AGENT_KEY`) is a single string that holds all three secrets:

```
sbagent1_<base64url without padding of JCS({"v":1,"age_identity":"AGE-SECRET-KEY-1…","ed25519_seed":"<b64>","device_seed":"<b64>"})>
```

About 280 characters, one line, safe in an environment variable and in a Proton Pass note. It is a local
client serialization, not part of the format: nothing else reads it, and its `v` lets it evolve. Parsing
rejects anything else (wrong prefix, version, field set, key lengths), without echoing the input.

Why not the 24-word recovery phrase: in Strandbox the phrase does not derive the identity; it only unwraps
`identity.enc`, which holds random keys. Using it would mean keeping `identity.enc` (and `device.key`) on disk
next to the process, i.e. two secrets in two places. Why not a sealed identity plus a key: same two pieces, and
the sealed half would still live on disk. One self-contained secret is what fnox and Proton Pass handle best.

**The device key is part of the secret**, so one secret = one device = one writer of `log/<device>.jsonl` and
`membership/<device>.jsonl`. Two processes using the same secret at the same time would break the single-writer
rule that Drive cannot enforce (proposal 0003 § 3). Hence:

- on one machine, every command and the MCP server take an exclusive lock (`flock`) on
  `<home>/agent.lock` around each open-sync-write cycle;
- the same secret must not run on two machines at once. A second machine gets **a second agent** (another
  `agent init`, invited separately). This is documented, not enforced (enforcing it needs shared state).

`strandbox agent init` prints the secret **once**, with the agent's member id and six-word fingerprint, and the
command that stores it in Proton Pass. With `--pass-vault <vault>` it stores it itself by running
`pass-cli item create note --from-template -` with the secret on **stdin** (never in argv, so never in `ps`),
and then prints only the fnox entry. It never writes the secret to a file.

The agent "home" (`$STRANDBOX_HOME`, default `$XDG_STATE_HOME/strandbox-agent`, i.e.
`~/.local/state/strandbox-agent`) holds **no secret**: the local copy of signed lines per list (FORMAT.md
§ 10.2: ciphertext log lines, membership entries with email digests), the lock file and `lists.json`, a small
index of the folders the agent has joined (folder id, list id, an optional local alias). The list name is
decrypted content and is not stored there; `list_lists` reads it from the list each time.

> Amendment (2026-12-20, performance): per list, the home also keeps what the web app keeps in its local store
> (proposal 0004): `list.json` and, under `fc/`, the last downloaded storage bytes of the files the engine reads
> (member documents, log and membership files, archives, key files addressed to the agent), each with its `rev`, so
> that a run downloads only the files whose `rev` changed; plus the Drive directory ids of the list
> (`cache/gdrive-dirs.json`, ids only), so that the first listing of a run takes one round. All of it is signed or
> encrypted storage content or public metadata: still no secret and no decrypted content.

## 2. Google account and tokens

**One command.** `strandbox agent setup --pass-vault <vault> [--google-account dedicated|own] [--force]` does,
in order: creates the agent key and stores it in Proton Pass (stdin to `pass-cli`); opens the sign-in page and
stores the refresh token in Proton Pass; writes `~/.config/strandbox/fnox.toml` if absent (otherwise prints the
lines to add); offers to register the MCP server in Claude Code (`claude mcp add …`, asked y/N, only when `claude`
is on the `PATH`); in `own` mode joins the lists the token can see; and ends with exactly what to do next. It is
idempotent: an existing key or a working refresh token of the right kind is read back from Proton Pass (into the
process only) and reused, unless `--force` (which trashes and recreates both items). The individual commands
(`agent init`, `login`, `agent join`) stay for advanced use.

**Two Google account modes, both supported long term:**

| | `dedicated` (default) | `own` |
|---|---|---|
| Account | a Google account of the agent's own (e.g. a new Gmail address) | the user's own account |
| Scope | `drive` | **`drive.file` only**: the files this app created for the user, plus the folders the user picks in the Google Picker on the sign-in page (picking grants access; `setAppId` is required for `drive.file`, <https://developers.google.com/workspace/drive/picker/reference/picker.pickerbuilder.setappid>) |
| Sees | only what is shared with the agent's account | only the chosen folders and what Strandbox created; never the rest of the user's Drive |
| Admission | invite the agent's address; automatic (§ 7) | nothing to invite: automatic where the user was invited; in lists the user created, one click on **Admit my agent** (§ 3) |
| Removal | unshare + entry (+ rotation) | entry + **rotation**: the account cannot be unshared, it is the user's (FORMAT.md § 8.3, "Shared provider account") |

Whether picking a folder under `drive.file` gives access to files **other accounts** created in it is undocumented
(proposal 0003 item 2; the Picker documentation only says picking grants access to the picked items). It is
implemented and checked by TESTING-google-drive.md V6. If Drive does not extend the pick, the agent stops with a
clear error naming the cause ("Google Drive does not give this agent the files other members wrote in this list …
use a dedicated Google account"), detected when list.json or an active member's document is invisible to the
token; `setup` also lists chosen folders that show no readable list.

**Tokens go through the existing Worker** (proposal 0005), which holds the OAuth client secret:

1. **Sign-in, in a browser.** `setup` (or `login`) opens `https://strandbox.app/agent-login.html`
   (`?mode=own` for own mode). The page runs the Identity Services code model (popup UX) with the scope of the
   mode, exchanges the code through `POST /api/google/token` exactly like the web app (no Worker change for the
   exchange), in own mode opens the Picker (multi-select folders), shows the connected Google account and
   **displays the refresh token once**. It stores nothing (no `localStorage`, IndexedDB or cookie). It is a second
   entry of the web build (it reuses the app's Picker code and build-time public config: client id, app id, API
   key), excluded from the service worker like `prf-test.html`, under the unchanged strict CSP.
2. The user pastes the token at the CLI's hidden prompt; the CLI checks it (and that its scope matches the mode)
   and stores it through `pass-cli` on stdin. It is never written to disk by Strandbox and never printed back.
   *A localhost loopback handoff was rejected*: the page would have to `fetch` `http://127.0.0.1:<port>`, which
   the site-wide CSP (`connect-src 'self' …`) forbids, so it would need a looser CSP for that page; the CSP-free
   alternative, navigating to `http://127.0.0.1:<port>/#<token>`, leaves the token in the browser history. One
   paste is the safer trade.
3. **Each run**, the agent calls `POST https://strandbox.app/api/google/refresh` with `{refresh_token}` from
   `STRANDBOX_GOOGLE_REFRESH` and keeps the access token in memory until a minute before it expires; it records
   the granted scope (own mode is recognised by `drive.file` without `drive`). A 401 from Drive refreshes once.
   `invalid_grant` stops with "Google refused the refresh token … run `strandbox login` again". `STRANDBOX_API`
   overrides the Worker's base URL (default `https://strandbox.app`).

**Worker change: non-browser clients on `status`, `refresh` and `revoke`.** Today every route requires an
allowed `Origin`. A Python client can send any header, so it could simply claim `Origin: https://strandbox.app`;
that would work but would make the check look like something it is not. Instead the Worker accepts a request
**without an `Origin` header** when it carries `X-Strandbox-Client: agent` (and still `X-Requested-With`,
JSON, the size limit and, for refresh, the refresh token), on `status`, `refresh` and `revoke` only. The code
exchange (`token`) stays browser-only. Why this is no weaker:

- the `Origin` + `X-Requested-With` checks defend **browsers** against cross-site request forgery. Browsers
  always send `Origin` on a `POST`, possibly as `null` (Fetch standard, "append a request `Origin` header":
  every request whose method is neither `GET` nor `HEAD` gets one, <https://fetch.spec.whatwg.org/#origin-header>), and a custom header forces a CORS preflight that the Worker
  never answers, so no web page can produce a request without `Origin` or with these headers from another site;
- for a non-browser client the check was never a barrier: it can set `Origin` to anything. What protects
  `refresh` is the refresh token itself (the credential), and Google's checks on it with the client secret;
- `token` keeps its browser-only check: exchanging a code needs a code minted for this client in a browser
  anyway, and the agent has no reason to call it.

Alternative rejected: a separate OAuth client of type *Desktop app* with the loopback redirect and PKCE
(<https://developers.google.com/identity/protocols/oauth2/native-app>). It needs no Worker, but it is a second
client with its own consent configuration and test-user list, its tokens are not those of the client the web app
and the Picker use, and it would add a second, differently-shaped Google sign-in to maintain.

Limit (OAuth Testing mode): refresh tokens of a *Testing* app expire after 7 days (proposal 0005). Until the app
leaves Testing mode the agent needs `strandbox login` once a week; the error message says so.

## 3. Admission

The agent is admitted like any invitee (FORMAT.md § 8.5), and since § 7 automatically when Drive attests it:

- **dedicated**: a member invites the agent's address in the web app; `strandbox agent join <link>` writes the
  agent's member document (its account id = the agent account's `permissionId`, the digest of its address). The
  next client of any member that syncs (web app, or another agent) admits it automatically: invitation for that
  digest + Drive's `lastModifyingUser` giving that account and address. If Drive hides the address, the fingerprint
  path applies (six words).
- **own**: the member document declares the **user's** account and address. Invitations are not consumed by an
  admission, so in a list the user was invited to, the user's own invitation already covers the agent, and it is
  admitted automatically. The **creator** of a list was never invited: its web app shows the pending agent as
  "uses your Google account" with a button **Admit my agent**, which writes an invitation for the user's own
  address (an ordinary v3 `invite` entry, no format change; sharing with oneself is a no-op) and admits. Nothing is
  auto-written here on purpose: an automatic self-invitation would let anyone holding the user's Google session
  join every list the user created with keys, turning a Google account compromise into a loss of end-to-end
  encryption.

Everything else (removal, rotation, transfer) works as for any member; the agent is rarely the owner. The agent
also admits attested invitees itself when it opens a list (`STRANDBOX_DRIVE_ATTESTATION=0` turns attestation off
for it).

## 4. Python Drive adapter

`strandbox.storage_gdrive.GDriveAdapter` is a port of `@strandbox/storage-gdrive` with the same behaviour
(proposal 0003): `provider = "gdrive"`; capabilities `attestation` (option, default on since § 7), `access_list` true,
`create_only` false; real sub-folders; duplicate directories merged; canonical duplicate file = earliest
`createdTime`, then smallest id, others reported by `conflict_copies` as `<path> (duplicate <id>)`; Workspace
documents ignored; create-only emulated with `files.generateIds` + multipart create + read-after-write;
`rev` = `md5Checksum` checked before each `PATCH`; directory id cache and a breadth-first scan that lists every
known directory in the first round (the folder check and that round run at once; a known directory that is gone or
moved out of the list is dropped with what it holds); `remove` deletes own files and takes others' files out of the folder
(`removeParents`, proposal 0006); `share` / `unshare` / `list_access` through `permissions`; retries on 429,
403 `rateLimitExceeded`/`userRateLimitExceeded`, 5xx and network errors with `min(2^n s + jitter ≤ 1000 ms, 32 s)`
(jitter from `secrets`), 5 retries; one token refresh on 401; 404 → `StorageNotFoundError`, other 403 →
`StorageAccessError`. HTTP is the standard library (`urllib.request`) behind an injectable transport, so the
tests run against a Python port of the TypeScript fake Drive. The token never appears in a URL, an error or a
log. Endpoints are those already verified for proposals 0003 and 0006 (Drive REST v3 reference,
<https://developers.google.com/workspace/drive/api/reference/rest/v3>).

The two fakes share a JSON dump format, so a cross-language test runs the TypeScript owner and the Python agent
on the same fake Drive state.

The Python engine syncs like the TypeScript one: the listing, then every changed file at once (a bounded thread pool,
6 downloads in flight), then the local reconciliation. `open` reads `list.json` in that same batch (once; it is
cached afterwards), and an invitee that writes its member document applies the listing it already has instead of
listing the folder again. The access token is kept in memory for the process (one Worker call per run and hour).
Request budget on a realistic list (owner + member + agent, ~30 tasks, a v2 → v3 archive; `python/tests/drive_bench.py`,
150 ms simulated latency per request): `agent join` 18 sequential requests (3.0 s) → 15 in 8 rounds (1.6 s); a later
`strandbox-tasks --drive … list` or MCP `list_tasks` in a new process 14 (2.4 s) → 2 in one round (0.4 s, plus the
Worker refresh); a second MCP call in the same process 10 → 2. `python/tests/test_drive_budget.py` keeps them there.

## 5. MCP server

`strandbox-mcp` (official `mcp` Python SDK, `MCPServer`, stdio transport) exposes:

| Tool | Does |
|---|---|
| `list_lists()` | the lists in the local index, with their name read from each list, the agent's status (member / pending) and the folder link |
| `list_tasks(list, include_done?)` | sync, then the tasks |
| `add_task(list, title, notes?, due?)` | sync, create, flush; returns the task id |
| `complete_task(list, task_id)` | sync, done, flush |
| `edit_task(list, task_id, fields)` | sync, set the given fields (`title`, `notes`, `due`, `priority`, `labels`, `done`), flush |
| `delete_task(list, task_id)` | sync, soft delete, flush |

`list` is a folder id, a folder link, a list id or a local alias. Every call opens the list (sync) under the
local lock; every write is a signed line written at once (Python writes are synchronous, so "flush" is the
write itself). Errors are returned as tool errors with a one-line message; no secret, token or task content is
logged (the server logs at `WARNING` to stderr, nothing on stdout but the protocol).

## 6. Threat model

| Who | Gets |
|---|---|
| The agent process (and the LLM behind the MCP client) | **Every list it is a member of, whole**: all tasks, history included (deviation 7 of REPORT § 5: an admitted member receives every epoch's key), the member roster (ids, fingerprints, email digests) and the emails of the Drive access list. Its writes are signed as the agent member, so other members see who wrote what. |
| Other members of a list | Can put text in tasks that the LLM reads. **Task content is untrusted input** for the assistant (prompt injection); the MCP tools only touch that list's tasks, but the assistant may have other tools. The README says so. |
| Someone with `STRANDBOX_AGENT_KEY` only | Can decrypt any copy of the list folders it obtains and sign as the agent; cannot reach Drive without a Google token. |
| Someone with `STRANDBOX_GOOGLE_REFRESH` only | Can mint Drive tokens through the Worker (or with the client secret) for the agent's Google account: read and write ciphertext of the shared folders, delete the agent's own files, unshare. No plaintext. With a dedicated account, nothing of a person's Drive. |
| The user's Google session (own mode) | Can mint a `drive.file` token for the agent's client and write member documents in the user's lists; one is admitted automatically **only** where an invitation for the user's address exists (lists the user was invited to, or where "Admit my agent" was used). Invitations are reusable by design (FORMAT.md § 8.2); this was already true for any invited person's account. |
| Both | A full member until removed. Response: remove the agent with rotation in the web app (`remove` + rotate: the key changes, the agent is cut off from new data), revoke Strandbox's access in the agent's Google account (<https://myaccount.google.com/permissions>), delete the Proton Pass items. |
| The machine running the agent | Secrets are in the process environment while it runs (fnox puts them there), not on disk. The agent home holds ciphertext and digests only. |
| The Worker operator | As in proposal 0005: sees refresh and access tokens in transit, never list content or keys. |

What does not change: the provider sees ciphertext only; the agent is admitted, removed and rotated out by the
same signed entries as anyone; the membership function is untouched.

## 7. Automatic admission and Drive attestation (approved by the project owner)

- Both Drive adapters declare `attestation: true` by default (FORMAT.md decision 43). `modifiedBy` carries the
  email only when Drive returns `lastModifyingUser.emailAddress`.
- The admission rule (both languages, FORMAT.md § 8.5) admits without a human **only** when `modifiedBy` gives both
  the account id and the email, matching the declared account and digest. A missing `modifiedBy`, or one without
  the email, falls back to "fingerprint confirmation required" instead of failing: the account id alone cannot be
  tied to the invited address (an invitee with write access could otherwise declare someone else's address next to
  its own account id). A contradicting account id is still a refusal.
- Every client admits admissible pending members automatically at sync: the web app (shown as *Admitted
  automatically: <email>* in the members screen) and the Python agent when it opens a list. Concurrent automatic
  admissions by several clients write duplicate `admit` entries and identical key files, which the membership
  function and the write-once key paths already absorb.
- CLAUDE.md asks that "to verify" items be verified before implementation; proposal 0003 item 1 (visibility of
  `lastModifyingUser` to other users) is not measured yet. The owner approved enabling attestation now because
  the per-file fallback makes the outcome of item 1 a matter of convenience, not of correctness.

## 8. Open questions

- Should the web app show that a member is an agent (e.g. a flag in the member document)? That would be a format
  change (a new field in a version 2 document); not proposed now. Members recognise the agent by its Google
  account in the access list.
- Should `agent join` find folders shared with the agent's account by itself (`sharedWithMe` query) instead of
  taking a link? Convenient, but it would open whatever is shared with the account; taking an explicit link is
  the conservative choice.
- A per-list read-only agent (no writes) would need a role in the membership function: out of scope.
