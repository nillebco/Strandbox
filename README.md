# Strandbox

**End-to-end encrypted shared documents with no backend.** A Strandbox "list" is a folder on a storage provider the members already use (Dropbox, Google Drive, later Proton). Every member appends signed, encrypted [Yjs](https://yjs.dev) updates to their own log file — their own strand — and every client merges the strands locally. The provider only ever sees ciphertext; there is no server to run.

Strandbox is split in two layers:

- a **kernel** (the SDK): identities, members, key epochs, key wrapping with [age](https://age-encryption.org), signed hash-chained logs, a sync engine and a storage-adapter interface. It is generic over a `Y.Doc` and knows nothing about what a list contains;
- **domains** built on it. The first one is **tasks**: a shared to-do list, usable from TypeScript and from a Python agent/CLI.

> **Status: proof of concept.** Milestones J0 (format and core) and J1 (crypto) are implemented and tested end to end offline with **format v2**. **J4 (Google Drive) was moved before J2 (Dropbox)**: there is now a Google Drive storage adapter and a web app for <https://strandbox.app>, both tested against a fake Drive and in Chromium with a virtual passkey, **not yet against real Google** (see [`docs/TESTING-google-drive.md`](docs/TESTING-google-drive.md)). A Python agent can be a member of a Drive list and expose its tasks over MCP ([proposal 0007](docs/proposals/0007-python-agent.md)). No Dropbox adapter or notifier yet. The format may still change. Not audited — do not use it for real secrets.

- File format v2 (authoritative): [`docs/FORMAT.md`](docs/FORMAT.md); why v2: [`docs/proposals/0001-membership-hardening.md`](docs/proposals/0001-membership-hardening.md); frozen v1: [`docs/FORMAT-v1.md`](docs/FORMAT-v1.md)
- Google Drive storage (proposal 0003): [`docs/proposals/0003-google-drive.md`](docs/proposals/0003-google-drive.md); two-account manual test: [`docs/TESTING-google-drive.md`](docs/TESTING-google-drive.md)
- Offline-first web client (proposal 0004, no format change): [`docs/proposals/0004-offline-first.md`](docs/proposals/0004-offline-first.md)
- Persistent session — remember this device, Google refresh through the Worker (proposal 0005, no format change): [`docs/proposals/0005-persistent-session.md`](docs/proposals/0005-persistent-session.md)
- The web app on `drive.file` instead of the restricted `drive` scope (proposal 0008, no format change): [`docs/proposals/0008-drive-file-scope.md`](docs/proposals/0008-drive-file-scope.md)
- A Python agent as a member of a Drive list, exposed over MCP (proposal 0007, no format change): [`docs/proposals/0007-python-agent.md`](docs/proposals/0007-python-agent.md)
- Original design spec (historical): [`docs/SPEC.md`](docs/SPEC.md)
- What was built, deviations, open issues, next steps: [`REPORT.md`](REPORT.md)
- Rules for coding agents: [`CLAUDE.md`](CLAUDE.md)

## Layout

```
packages/
  crypto/          @strandbox/crypto — identity (age X25519 + Ed25519), device key, recovery key (BIP39),
                   KEK = HKDF(WebAuthn PRF), identity.enc, per-epoch list key wrapped with age,
                   XChaCha20-Poly1305, JCS, fingerprint, thin WebAuthn PRF browser wrapper (untested in CI)
  core/            @strandbox/core — the kernel: StorageAdapter interface (with create-only writes), list.json / members /
                   membership / log formats and validation, owner role, content-addressed epochs, membership state,
                   AppSpec, generic Y.Doc helpers, ListEngine (sync engine), local copy of signed lines;
                   src/v1/ is the frozen read-only reader for format v1
  tasks/           @strandbox/tasks — tasks domain: Y.Doc schema, create/set/done/delete, materialized view
  storage-memory/  @strandbox/storage-memory — in-memory adapter (rev, attested modifiedBy, sharing, listAccess)
  storage-gdrive/  @strandbox/storage-gdrive — Google Drive REST v3 adapter (fetch, injected token, emulated create-only,
                   duplicate-name rule, backoff, sharing and ownership transfer, changes.list polling) + a fake Drive for tests
  simulation/      multi-client simulations (incl. owner role, rotation, truncation/repair), interop tests,
                   test-vector generator, test-only "kvnotes" domain
apps/
  web/             @strandbox/web — Vite + React web app (passkey/PRF unlock, Google sign-in and Picker, lists, tasks,
                   members and admission by fingerprint, sync status); Playwright smoke tests with a virtual authenticator
  worker/          @strandbox/worker — the Cloudflare Worker script for /api/google/* (stateless OAuth code exchange,
                   refresh, revoke; proposal 0005); everything else is served as static assets
python/            uv project "strandbox": kernel package `strandbox` (pycrdt, pyrage, PyNaCl; storage adapters incl.
                   Google Drive) and domain package `strandbox_tasks` (operations API, `strandbox-tasks` CLI, the
                   headless agent: `strandbox` setup CLI and `strandbox-mcp` MCP server)
test-vectors/      frozen vectors read by both implementations (test keys only): v1/ (frozen) and v2/
scripts/browser-check/   manual check in headless Chrome (virtual authenticator PRF, age in the browser)
wrangler.jsonc     Cloudflare Worker: static assets (apps/web/dist on strandbox.app) + apps/worker for /api/* only
```

## Requirements

- Node.js ≥ 22 and pnpm 10; Python ≥ 3.12 and [uv](https://docs.astral.sh/uv/).

```bash
pnpm install
cd python && uv sync && cd ..
```

(`uv sync` is needed before `pnpm test`: one simulation shells out to `uv run --frozen strandbox-tasks`; it is skipped when `uv` is not installed.)

## Running the tests

```bash
pnpm test                        # Vitest: crypto, core, tasks, storage-memory, simulation (incl. the Python agent)
cd python && uv run pytest       # pytest + Hypothesis
```

Additional checks:

```bash
pnpm typecheck                   # strict tsc on every package
pnpm lint                        # Biome
cd python && uv run ruff check . && uv run ruff format --check .
node scripts/browser-check/run.mjs    # optional, needs Chrome (CHROME=/path/to/chrome)
pnpm --filter @strandbox/web e2e      # Playwright smoke tests (needs `npx playwright install chromium` once)
```

At the time of the last report: **201 Vitest tests**, **173 pytest tests** and **14 Playwright tests**, all green.

## The web app (`apps/web`)

```bash
cp apps/web/.env.example apps/web/.env.local   # VITE_GOOGLE_CLIENT_ID, VITE_GOOGLE_APP_ID, VITE_GOOGLE_API_KEY (optional)
pnpm --filter @strandbox/web dev               # http://localhost:5173 (passkeys need exactly "localhost")
pnpm --filter @strandbox/web build             # → apps/web/dist
```

- Identity: a passkey with the WebAuthn **PRF** extension unlocks `identity.enc` (relying party `strandbox.app` in production, `localhost` in development, refused anywhere else); a 24-word recovery phrase is shown once. The encrypted identity is backed up to the Google account's hidden app-data folder and merged with it on every unlock and passkey change. Without PRF the app says so and offers recovery-phrase-only unlock.
- Passkeys: once unlocked, the *Passkeys* section lists the identity's passkeys, adds one on this device and removes one (the recovery phrase always stays). Some passkey providers (Proton Pass, for one) give each client a different PRF secret for the same passkey, so a passkey set up on a phone may open nothing in a desktop browser: unlock with the 24 words there, then **Re-register this passkey for this device** or **Add a passkey**.
- **Remember this device** ([proposal 0005](docs/proposals/0005-persistent-session.md)), on by default at unlock: the key of `identity.enc` is kept on the device, sealed with a non-extractable WebCrypto AES-GCM key stored in IndexedDB, so a reload unlocks with no prompt (offline too). **Lock** (header), *Use another identity*, a different identity in the Google backup, and 30 days without use (`REMEMBER_MAX_IDLE_DAYS`) remove it. Untick the box on a shared computer.
- Google: with the Worker configured, Identity Services **code model** (popup; redirect to `/auth/google` in an installed iOS web app or when the popup cannot open). The Worker exchanges the code with the client secret; the refresh token is kept sealed on the device and access tokens are refreshed through `/api/google/refresh` with no popup. If Google refuses the refresh (`invalid_grant`: revoked, or the 7-day limit of OAuth Testing mode) the app shows *Reconnect Google*. Without the Worker (plain `vite dev`/`preview`), or when the Worker answers that it has no client secret (`not_configured`), the **token model** is used (a new token every hour; the refresh token is kept for the next page load, and a discreet note says so). `VITE_GOOGLE_AUTH_MODE=auto|code|token` (default `auto`).
- **Scopes** ([proposal 0008](docs/proposals/0008-drive-file-scope.md)): `drive.file` + `drive.appdata` only (non-sensitive; `VITE_GOOGLE_SCOPES` overrides). The app reaches the list folders it created and the folders the user selects in the Google Picker — which, as checked on real Drive (V6/V6b), covers every member's files inside them. **Open a shared list** therefore always goes through the Picker: *Choose a folder in Google Drive* (shared-with-me view first, search prefilled with `Strandbox`), or paste the folder link, which opens the Picker narrowed to that one folder for a one-click confirmation. A list this device knew but Drive no longer gives the app (opened by link with the old full-`drive` scope) shows **Grant access to this list**. Tokens granted full `drive` earlier keep working. While the token lacks full `drive`, a full sync also runs every 30 s, because whether `changes.list` reports other members' files to a `drive.file` token is undocumented.
- **Drive folder**: named `Strandbox · <list code>` (e.g. `Strandbox · K7QM-2XRA`, from the random list id; never the list name, [proposal 0003](docs/proposals/0003-google-drive.md) § 7). The code is shown under the list name and on the list cards. Members → **Share link** and the Sync tab show the folder link with **Copy link** and **Open in Drive**. Folders an earlier version named `Strandbox – <list name>` (or `Strandbox list`) are renamed by their owner's app at its first sync; a name you gave a folder yourself is kept.
- **Admission is automatic** when Drive attests the invitee's account and address (`lastModifyingUser`, FORMAT.md § 8.5, decision 43): the inviter's app admits at its next sync and says *Admitted automatically: <email>*. When Drive hides the address, it falls back to the six words: the invitee reads them to the inviter, who types them.
- **Offline-first** ([proposal 0004](docs/proposals/0004-offline-first.md)): a list opens at once from the local store (IndexedDB, sealed with XChaCha20-Poly1305 under a key derived from the identity) and syncs in the background; adding or editing a task never waits for Drive, works offline and is uploaded when the network and a Google token are back. The header shows *Synced*, *Syncing…*, *Offline — N changes waiting* or *Reconnect Google*. Invite, admission, removal, rotation and transfer need the network and are disabled offline. One tab per device writes (Web Lock); another tab waits and takes over when the first closes. The production build is installable (web app manifest) and its service worker precaches the app shell, so the app loads with no network after a first visit; Google API responses are never cached.
- Deployment: Cloudflare Worker with static assets and a script for `/api/*` only ([static assets](https://developers.cloudflare.com/workers/static-assets/), [script + assets](https://developers.cloudflare.com/workers/static-assets/routing/worker-script/), [`run_worker_first`](https://developers.cloudflare.com/workers/static-assets/binding/#run_worker_first)), `wrangler.jsonc` at the root (`not_found_handling: single-page-application`), strict CSP in `apps/web/public/_headers` ([headers](https://developers.cloudflare.com/workers/static-assets/headers/); not applied to the script's answers, which set their own). Build `pnpm install --frozen-lockfile && pnpm --filter @strandbox/web build`, deploy `npx wrangler deploy`.

### Google refresh tokens: one-time configuration

1. **Cloudflare** — the client secret is a Worker *secret*, never a var or a file in git ([docs](https://developers.cloudflare.com/workers/configuration/secrets/)): dashboard → *Workers & Pages* → the `strandbox` Worker → *Settings* → *Variables and Secrets* → *Add* → type **Secret**, name `GOOGLE_CLIENT_SECRET`, value = the OAuth client's secret (Google Cloud console → *APIs & Services* → *Credentials* → the web client) → *Deploy*. Or `npx wrangler secret put GOOGLE_CLIENT_SECRET`. `GOOGLE_CLIENT_ID` and `ALLOWED_ORIGINS` (`https://strandbox.app`) are plain vars in `wrangler.jsonc`; do not add a secret with those names.
2. **Google Cloud console** — *Google Auth Platform* → *Data Access* (formerly *OAuth consent screen* → *Scopes*): declare `https://www.googleapis.com/auth/drive.file` and `https://www.googleapis.com/auth/drive.appdata`, and **remove** `https://www.googleapis.com/auth/drive` ([proposal 0008](docs/proposals/0008-drive-file-scope.md); both remaining scopes are non-sensitive). *APIs & Services* → *Library*: the *Google Picker API* must be enabled, and the build needs `VITE_GOOGLE_APP_ID` (the project number, required by the Picker for `drive.file`) and preferably `VITE_GOOGLE_API_KEY`. Then the OAuth client (type *Web application*):
   - *Authorized JavaScript origins*: `https://strandbox.app` (and `http://localhost:5173`, `http://localhost:4173` for development) — already there for the token model;
   - *Authorized redirect URIs*: add `https://strandbox.app/auth/google` (redirect sign-in of the installed iOS app, and the fallback when the popup cannot open), and for development `http://localhost:5173/auth/google` and `http://localhost:4173/auth/google` (`http://localhost:8787/auth/google` if you use `wrangler dev` directly). The popup flow itself needs no redirect URI (it exchanges with `postmessage`; if Google answers `redirect_uri_mismatch` there, see proposal 0005).
3. Check: `curl -s -X POST https://strandbox.app/api/google/status -H 'Origin: https://strandbox.app' -H 'X-Requested-With: XmlHttpRequest' -H 'Content-Type: application/json' -d '{}'` answers `{"available":true}`.

Local development with the Worker: put `GOOGLE_CLIENT_SECRET=…` and `ALLOWED_ORIGINS="http://localhost:5173 http://localhost:8787"` in a `.dev.vars` file at the root (git-ignored), build, run `npx wrangler dev` (port 8787) and `STRANDBOX_API_PROXY=http://localhost:8787 pnpm --filter @strandbox/web dev`. Without it the app uses the token model.

## Using the kernel

A domain is an `AppSpec` plus functions that mutate a `Y.Doc`. The engine does the rest.

```ts
import { ListEngine } from "@strandbox/core";
import { createTask, listTasks, setDone, TASKS_APP } from "@strandbox/tasks";

const list = await ListEngine.create(adapter, me, TASKS_APP, "Groceries");
let id = "";
await list.transact((doc) => { id = createTask(doc, { title: "Milk" }); });  // one transaction = one signed, encrypted log line
await list.transact((doc) => setDone(doc, id));
await list.invite("bob@example.com");      // share the folder + signed invite entry
await list.sync();                         // validate, decrypt, merge everyone's strands
await list.admitPending();                 // checks the provider's modifiedBy attestation, wraps the keys
await list.remove(bobId);                  // owner only: unshare + signed entry (add { rotate: true } to change the key)
console.log(listTasks(list.doc));
```

Opening a list with the wrong `AppSpec` (unknown `app.id` or `app.schema` in `list.json`) throws `UnsupportedAppError` before anything is written.

How membership works since format v2 (details and limits in [`docs/FORMAT.md`](docs/FORMAT.md) § 7–10):

- **One owner.** The creator owns the list until it transfers ownership (`list.transfer(memberId)`). Any member can invite, admit and `leave()`; only the owner can `remove(memberId)`, `rotate()` and transfer. A removal or rotation signed by anyone else is ignored by every client and reported (`not signed by the owner`).
- **Removing is unsharing.** `remove` = provider unshare + a signed entry: the member is no longer listed, but **no key changes**. It keeps the key and what it had; later data is protected from it only by the provider's share permissions.
- **Rotation is explicit.** `remove(memberId, { rotate: true })` or `rotate()` starts a new epoch with a fresh key for the current members; members who are gone are cut off (`beyond rotation cutoff`). Epochs are identified by a hash and key files are write-once (`keys/<epoch-id>/<key-id>/<member-id>.age`). Two devices of the owner rotating at once give sibling epochs that any member merges deterministically.
- **Truncation is detected and repaired.** Clients keep the signed lines they accepted (pass a `store` to keep them across restarts) and write signed checkpoints. A shrunken, diverged or deleted log gives a `file truncated` / `chain diverged` / `file missing` issue, the client keeps serving its copy, and the owning device rewrites its file at its next sync (`report.repaired`).
- `list.sync()` reads (only files whose rev changed, 6 downloads at a time), then flushes own files (pending lines and repairs). `list.maintain()` — called by every write — merges sibling epochs and tops up key files. `list.epoch` is `null` while a merge is pending; `list.owner` is the owner's member id.
- **Offline-first (TypeScript):** `ListEngine.openLocal(adapter, folder, me, app, { store })` opens from the local store without a single adapter call (null if this device has no copy). With `{ deferWrites: true }`, `transact` only appends to the local copy and `flush()` uploads later — idempotently, each own file whole with the revision check, recovering when the storage already holds the lines; `pendingLines()` counts what is waiting. Python keeps synchronous writes.
- A list in format v1 is opened read-only with `v1.ListEngine` (`import { v1 } from "@strandbox/core"`).

## The `strandbox-tasks` CLI (Python)

A list lives in a local directory. Two storages exist, chosen at `init`:

- `--storage synced` (default): a folder kept in sync by a desktop client (Proton Drive, Dropbox, Google Drive). Sharing is done by hand in the provider's app, nothing attests who wrote a file, so `admit` needs the invitee's fingerprint: `admit <list> --member <id> --fingerprint "six words"`. **Step-by-step guide for a real two-person test: [docs/TESTING-synced-folder.md](docs/TESTING-synced-folder.md).**
- `--storage simulated`: the test double that mimics a provider API (list files + `.meta/` for the ACL and the simulated `modifiedBy` attestation). The example below uses it.

`--email` and `--account-id` are self-declared labels; nothing verifies them. The agent "home" holds `config.json`, `identity.enc` (encrypted, unlocked with the recovery key — no passkey on a CLI), `device.key` (dedicated device key, mode 0600) and `store/<list_id>/` (local copy of the signed lines, used to detect truncation and to repair the agent's own files).

```bash
cd python
export STRANDBOX_HOME=/tmp/agent-home

# 1. identity, device key and recovery key (24-word phrase written to a 0600 file)
uv run strandbox-tasks init --storage simulated --account-id acct-agent --email agent@example.com --recovery-out /tmp/agent-recovery.txt
export STRANDBOX_RECOVERY_FILE=/tmp/agent-recovery.txt      # or STRANDBOX_RECOVERY_PHRASE="word1 word2 …"

# 2. create a list and work on it (create / set / done / delete operations)
uv run strandbox-tasks create /tmp/home-list --name "Home"
ID=$(uv run strandbox-tasks add /tmp/home-list "Change the light bulb" --priority 2 --label diy)
uv run strandbox-tasks set /tmp/home-list "$ID" notes "E27 socket"
uv run strandbox-tasks done /tmp/home-list "$ID"
uv run strandbox-tasks list /tmp/home-list            # or --json, --all (includes deleted tasks)
uv run strandbox-tasks delete /tmp/home-list "$ID"

# 3. sync and checks: epoch, owner, issues, repaired files, pending invitees, accounts with access but no key
uv run strandbox-tasks sync /tmp/home-list            # --maintain also merges sibling epochs and tops up keys
uv run strandbox-tasks checkpoint /tmp/home-list      # sign the heads seen so far (makes truncation provable)
uv run strandbox-tasks restore /tmp/home-list log/<device-id>.jsonl   # explicit restore of someone else's truncated file
uv run strandbox-tasks state /tmp/home-list           # canonical state (JCS), used for interop

# 4. members
uv run strandbox-tasks invite /tmp/home-list bob@example.com
uv run strandbox-tasks join  /tmp/home-list           # invitee side: writes members/<id>.json
uv run strandbox-tasks admit /tmp/home-list           # checks modifiedBy + invitation + signature, wraps the key
uv run strandbox-tasks remove /tmp/home-list <member-id>            # owner only: unshare + signed entry, same key
uv run strandbox-tasks remove /tmp/home-list <member-id> --rotate   # ... and a new epoch with a new key (prints its id)
uv run strandbox-tasks rotate /tmp/home-list                        # owner only: new key, e.g. after losing a device
uv run strandbox-tasks transfer /tmp/home-list <member-id>          # owner only: hand the list over
uv run strandbox-tasks leave /tmp/home-list                         # any member but the owner
uv run strandbox-tasks whoami                         # member-id, device-id, fingerprint (6 words)
```

From Python:

```python
from strandbox.engine import ListEngine
from strandbox_tasks import TASKS_APP
from strandbox_tasks.api import TaskList

tl = TaskList(ListEngine.open(adapter, folder, me, TASKS_APP))
tid = tl.create("Buy bread", labels=["groceries"])
tl.set(tid, "priority", 2); tl.done(tid); tl.delete(tid)
```

## The agent on Google Drive and its MCP server (Python)

A headless agent (Claude Code, Claude Desktop, a scheduled job) can be **a member of its own** of a Drive list: its own identity and device key, admitted like any invitee and removable like anyone ([proposal 0007](docs/proposals/0007-python-agent.md), which also has the threat model: the agent and the assistant behind it see **whole lists**, history included, and task text written by other members is untrusted input for the assistant).

Secrets never touch the disk: they live in Proton Pass and reach the process through [fnox](https://github.com/jdx/fnox) at run time (`STRANDBOX_AGENT_KEY`, `STRANDBOX_GOOGLE_REFRESH`; optional `STRANDBOX_API`, default `https://strandbox.app`, and `STRANDBOX_HOME`, default `~/.local/state/strandbox-agent`, which holds no secret). One agent key = one device: run it on one machine at a time.

### Setup: one command

Requirements: `uv`, [`pass-cli`](https://proton.me/download/pass-cli) logged in interactively (`pass-cli login`; it must be allowed to write to the vault) and `fnox`.

```bash
cd python
uv run strandbox agent setup --pass-vault <vault>                         # the agent gets its own Google account
uv run strandbox agent setup --pass-vault <vault> --google-account own    # or: your account, chosen folders only
```

It stores the agent key and the Google refresh token in Proton Pass (titles `Strandbox agent key`, `Strandbox agent Google refresh token`; secrets go to `pass-cli` on stdin), writes `~/.config/strandbox/fnox.toml` if it does not exist (otherwise prints the lines to add), offers to register the MCP server in Claude Code, and prints what to do next. Re-running reuses what exists; `--force` starts over.

| | `--google-account dedicated` (default) | `--google-account own` |
|---|---|---|
| Sign in on the page that opens with | a Google account made for the agent (add it as a test user while the OAuth app is in Testing mode) | your own account, then pick the list folders the agent may use |
| The agent can reach | only what is shared with its account | only the folders you picked and what Strandbox created, not the rest of your Drive (scope `drive.file`) |
| Then | invite the agent's address to a list in the app and run `fnox -c ~/.config/strandbox/fnox.toml exec -- uv run strandbox agent join "<folder link>"`: it is admitted automatically | nothing to invite: setup joins the lists; the agent is admitted automatically in lists you were invited to, and with one click on **Admit my agent** (Members) in lists you created |
| Limits | | removing the agent needs **rotation** (your account cannot be unshared); whether Drive lets it read files *other people* created in a picked folder is not documented: if not, it says so clearly and you should use a dedicated account for that list ([TESTING-google-drive.md](docs/TESTING-google-drive.md) V6) |

Refresh tokens of an app in OAuth Testing mode expire after 7 days: run `strandbox agent setup` again when the agent says Google refused the token. For unattended runs, keep the items in a vault a Proton Pass personal access token can read.

Advanced, step by step: `strandbox agent init [--pass-vault V]`, `strandbox login [--google-account own] [--pass-vault V]`, `strandbox agent join <link> [--alias A]`, `strandbox agent whoami`, `strandbox agent lists`. The `fnox.toml` they expect:

```toml
[providers.protonpass]
type = "proton-pass"
vault = "<vault>"

[secrets]
STRANDBOX_AGENT_KEY = { value = "pass://<vault>/Strandbox agent key/note" }
STRANDBOX_GOOGLE_REFRESH = { value = "pass://<vault>/Strandbox agent Google refresh token/note" }
```

### Using it

```bash
cd python
sbx() { fnox -c ~/.config/strandbox/fnox.toml exec -- uv run "$@"; }   # bash and zsh
sbx strandbox agent whoami                                 # member id, fingerprint, Google account (no secret)
sbx strandbox-tasks --drive groceries list                 # alias, list id, folder link or folder id
sbx strandbox-tasks --drive groceries add "Milk" --notes "semi-skimmed" --due 2026-12-24
sbx strandbox-tasks --drive groceries done <task-id>
sbx strandbox-tasks --drive groceries edit <task-id> --title "Oat milk" --priority 2
sbx strandbox-tasks --drive groceries delete <task-id>
uv run strandbox agent lists                               # the local index (no secret needed)
```

Each run opens the list with a single Drive listing round and downloads only the files that changed since the last run: the agent home keeps, per list, `list.json`, the last downloaded encrypted/signed files and the folder's directory ids (no secret, no decrypted content). The agent also renames list folders its Google account owns that still carry an old name showing the list name (own mode).

### MCP server

`strandbox-mcp` (official [`mcp`](https://github.com/modelcontextprotocol/python-sdk) SDK, stdio) exposes `list_lists`, `list_tasks(list, include_done?, include_deleted?)`, `add_task(list, title, notes?, due?, priority?, labels?)`, `complete_task(list, task_id, done?)`, `edit_task(list, task_id, fields)` and `delete_task(list, task_id)`. Every call syncs the list first; every write is signed and uploaded at once.

Claude Code (`strandbox agent setup` offers to do this):

```bash
claude mcp add strandbox -- fnox -c $HOME/.config/strandbox/fnox.toml exec -- \
  uv run --project /path/to/Strandbox/python --frozen --quiet strandbox-mcp
```

Claude Desktop (`claude_desktop_config.json`; use absolute paths, Claude Desktop does not read your shell's `PATH`):

```json
{
  "mcpServers": {
    "strandbox": {
      "command": "/opt/homebrew/bin/fnox",
      "args": ["-c", "/Users/you/.config/strandbox/fnox.toml", "exec", "--",
               "/opt/homebrew/bin/uv", "run", "--project", "/path/to/Strandbox/python", "--frozen", "--quiet", "strandbox-mcp"]
    }
  }
}
```

To cut the agent off: remove it with rotation in the web app, revoke Strandbox in the agent's Google account (<https://myaccount.google.com/permissions>; in `own` mode that is your account, which also signs your web app out of Google until you sign in again) and delete the two Proton Pass items.

## Regenerating the test vectors

Only when the format changes (bump `v`, keep old vectors readable):

```bash
pnpm --filter @strandbox/simulation gen:vectors
cd python && uv run python scripts/gen_vectors.py
```

## License

[MIT](LICENSE) © 2026 nillebco
