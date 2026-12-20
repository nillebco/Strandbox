# Strandbox POC report — milestones J0, J1 and J4 (Google Drive, first web app)

Last updated: 2026-12-20 (neutral Drive folder names with a list code, folder link, faster agent runs, § 3j; web app on `drive.file` + `drive.appdata`, proposal 0008; Python agent on Google Drive with an MCP server, proposal 0007; format v3, no email address in clear, proposal 0006; persistent session, proposal 0005). Scope: J0 and J1 offline; J4 (Google Drive) and a first web app, tested against a fake Drive only. **Milestone order changed: J4 (Google Drive) now comes before J2 (Dropbox)**, because the first real two-person test uses two Google accounts on <https://strandbox.app>. Dropbox and ntfy are still out of scope; the MCP server exists for the Python agent on Drive (§ 3h).

## Summary

| | Result |
|---|---|
| `pnpm test` | **220 Vitest tests green** (worker 12, crypto 15, core 31, tasks 5, storage-memory 1, simulation 82, storage-gdrive 30, web 44) |
| `cd apps/web && npx playwright test` | **23 Playwright tests green** (Chromium, virtual WebAuthn authenticator with and without PRF, Google mocked: GIS stub + fake Drive; one test reloads the app with no network; the two-account test checks that no file on Drive holds an email) |
| `cd python && uv run pytest` | **180 tests green** (including Hypothesis, the shared-vector tests v1, v2 and v3, the Drive adapter on a fake Drive, the agent and the MCP tools) |
| `pnpm typecheck`, `pnpm lint` (Biome), `ruff check`, `ruff format --check` | green (Biome: 5 style warnings in web files, no error) |
| Real Google | **partly run**: checks V6 and V6b (`drive.file` + a folder picked in the Picker reaches every member's files, from the owner's and from an invitee's side) passed on real Drive (§ 3i); the rest of [docs/TESTING-google-drive.md](docs/TESTING-google-drive.md) is still to run |
| TS ↔ Python interoperability | primitives and signed documents are **identical byte for byte**; lists written by one side are read by the other with an identical state, for two different domains; both sides reject tampered lines the same way |
| File format | **v3** since 2026-12-20: no email address in clear in a list folder (§ 3f); v2 lists stay readable and writable and are upgraded in place by their owner; v1 lists stay readable through a frozen read-only reader |
| Upstream defect found | **pycrdt 0.14.13 (yrs)** loses updates received out of order when several are waiting for their dependencies. Hypothesis found it; it is worked around and covered by a regression test (§ 6) |

## 1. What was built, per milestone

> This section describes the milestones as first delivered, with format v1. What format v2 changed in the kernel is in § 3.

### J0 — Format and core

- `docs/FORMAT.md`: the complete v1 format, derived from the spec, with the choices the spec left open (encodings, identifiers, signatures with domain separation, AAD, chain genesis, membership state computation, generic state view), the vectors and the list of divergences.
- `packages/core` (the kernel):
  - `log.ts` / `jsonl.ts`: building and validating logs (exact JCS, exact fields, device signature, strictly increasing `seq`, chained `prev`, non-decreasing epoch). At the first failure, the line and the whole rest of the file are ignored and the issue is reported. A cursor allows incremental reads.
  - `ydoc.ts`: `AppSpec`, generic Y.Doc helpers (capturing a transaction as one update, the reserved `settings` root, the generic JSON state view).
  - `members.ts`, `membership.ts`: `list.json`, `members/`, `membership/`, and the deterministic membership computation (transitive admissions from the creator, removals, current epoch).
  - `engine.ts`: `ListEngine` (the spec's sync engine): create, open, sync, invite, admitPending, remove, transact, checkAccess.
- `packages/tasks` (the tasks domain): Y.Doc schema, operations (`createTask`, `setTaskField`, `setDone`, `deleteTask`), materialized view (`listTasks`). An empty transaction produces no line; deletion is a soft delete.
- Convergence tests: fast-check, 150 random operation sequences on 3 clients, updates applied in shuffled orders. Same thing in Python with Hypothesis.

J0 acceptance criteria:

- [x] `docs/FORMAT.md` written from the spec, with test vectors.
- [x] `core`: parsing, validation (signature, seq, prev), applying Yjs updates.
- [x] Convergence tests green, first vectors in `test-vectors/`.

### J1 — Crypto

- `packages/crypto` (only @noble/ciphers, @noble/curves, @noble/hashes, age-encryption, plus @scure/base and @scure/bip39 for encodings):
  - X25519 (age) + Ed25519 identity;
  - device key, verifiable `member-id` and `device-id`;
  - 32-byte recovery key ↔ 24-word BIP39 phrase;
  - KEK = HKDF-SHA256(PRF output), tested with fixed fake PRF outputs;
  - `identity.enc`: DEK wrapped per passkey and per recovery key;
  - per-epoch list key, wrapped with age inside a signed envelope;
  - XChaCha20-Poly1305;
  - 6-word fingerprint;
  - `webauthn.ts`: thin browser wrapper (`getPrfOutput`, `PrfUnavailableError`), not tested in CI.
- `packages/storage-memory`: `MemoryCloud` + `MemoryAdapter`, implementing `StorageAdapter`: `rev` and `ifRev`, exclusive create, `modifiedBy` attested by the "provider", share/unshare by email, `listAccess`, `watch`, per-account `appData`, plus a tampering and export/import API for tests.
- Simulations:
  - `three-members.test.ts` (3 TS clients + an attacker) runs through:
    1. invitation;
    2. impersonation attempts: a document from a non-invited account, and a document declaring Carol's email but written from Mallory's account, refused through `modifiedBy`;
    3. admission by Alice, then by Bob ("any member");
    4. detection of access without a key (`listAccess`);
    5. concurrent writes and convergence;
    6. removal (epoch 2, new ntfy topic, unshare, no wrap for the removed member);
    7. a line altered by the attacker at the storage level and Alice's log rewritten by Bob, both rejected and reported by a new device.
  - `with-python-agent.test.ts`: **3 members including the Python agent** (`strandbox-tasks`). The agent joins the list, is admitted by Alice, and admits Bob itself (`modifiedBy` check on the Python side). Then concurrent TS/TS/Python writes with an identical state, then **Bob's removal by the agent** (epoch 2), and finally a tampered agent line, rejected by both TS and Python. The folder moves from one side to the other by export/import in `LocalDirAdapter` format, `modifiedBy` included.

J1 acceptance criteria:

- [x] Identity, device key, recovery key, age wrapping, epochs.
- [x] KEK from PRF in the browser; clean refusal if PRF is absent. The derivation is tested with fake PRF outputs. The browser wrapper is written but **has no automated test**. By hand, in headless Chrome (`scripts/browser-check/run.mjs`), the virtual authenticator returns a deterministic 32-byte PRF output for the format's salt; without PRF, `prf.enabled = false` and no result, the case where `getPrfOutput` throws `PrfUnavailableError`. Since § 3c, the web app's Playwright tests create a PRF passkey and unlock through `getPrfOutput` with Chromium's virtual authenticator (`hasPrf: true`), and check the refusal with `hasPrf: false`.
- [x] 3-member simulation on `storage-memory`: invitation, admission, removal, tampered line rejected — TS-only and with the Python agent.

### Python (`python/`) and interoperability

- uv project `strandbox` (Python ≥ 3.12, pycrdt, pyrage, PyNaCl, rfc8785, mnemonic, typer), Ruff and pytest, with two import packages:
  - `strandbox` — the kernel, mirroring the TS modules (`log`, `members`, `membership`, `keys`, `ydoc`, `engine`) plus `LocalDirAdapter` (local directory + `.meta/` for the ACL and `modifiedBy`);
  - `strandbox_tasks` — the tasks domain: operations, `api.TaskList` (create/set/done/delete, one Yjs transaction per call) and the `strandbox-tasks` CLI (init, whoami, create, join, sync, list, state, add, set, done, delete, invite, admit, remove).
- `test-vectors/`: see FORMAT.md § 12. `primitives.json` is produced by TS and re-checked by Python byte for byte; `ts-written/` and `py-written/` lists are each read by the other language (two readers) with a state identical to `expected-state.json`; `tampered/` yields the same issues and the same state on both sides; `kv-*-written/` do the same for the second domain.

## 2. Strandbox refactor (2026-12-20)

- **Name.** The project is now Strandbox: npm scope `@strandbox/*`, Python distribution `strandbox`, CLI `strandbox-tasks`, environment variables `STRANDBOX_*`. `list.json` says `"format": "strandbox"` and every signature domain, AAD and the PRF salt string use `strandbox/v1/...`. No backward compatibility with the earlier `tasks-e2e` strings (nothing was deployed). **All frozen vectors were regenerated.**
- **Kernel / domain split.** The kernel no longer references tasks. `ListEngine` takes an `AppSpec` (`id`, `schema`, `roots`) and exposes the `Y.Doc` plus a generic state view. The task schema and operations moved to `@strandbox/tasks` and `strandbox_tasks`. The kernel keeps one reserved root, `settings` (list name, ntfy server/topic, epoch).
- **`app` in `list.json`.** `"app": {"id": "tasks", "schema": 1}`, covered by the creator's signature. Opening a list with another app id or schema version fails with `UnsupportedAppError` before any write (tested on both sides, including that nothing is written to the folder).
- **Second domain.** `kvnotes` (a key/value map plus a journal array) exists only in tests. It runs on the same kernel in TS and Python, with frozen lists written by each side and read by the other.
- **Layout.** `agent/` became `python/`, because it now holds the Python kernel and not only the agent. One uv project, two import packages.
- **Language and license.** Docs, code comments, test names, error messages and CLI help are in English. MIT license (`LICENSE`, `"license": "MIT"` in every `package.json`, `license = "MIT"` in `pyproject.toml`).
- **Not done:** snapshot hooks. Snapshots are still a v2 item; the kernel has no extension point for them yet.

## 3. Format v2 — membership hardening (2026-12-20, reworked around an owner role)

Proposal: `docs/proposals/0001-membership-hardening.md`. Normative text: `docs/FORMAT.md` (v2). The list stays **one shared folder**. Format v2 was reworked once before release: the first draft let any member remove and settled conflicts by seniority; the final design has an owner.

**Rules.**

- **Owner.** One owner per list: the creator, then by `transfer`. Any member invites, admits and may `leave`. Only the owner removes others, rotates and transfers; such an entry signed by anyone else is ignored by every client and reported as `not signed by the owner`. The owner cannot leave without transferring (`the owner cannot leave`).
- **Default removal = unshare.** `remove` is the provider unshare plus a signed entry. No key changes, no cutoff on the removed member's log lines. Later confidentiality against that member rests on the provider's share permissions (stated in FORMAT.md § 8.3 and covered by a test).
- **Rotation is an explicit owner action** (`rotate`, or `remove` with rotation). It creates a content-addressed epoch, publishes a write-once key to the current members, and carries the cutoff for every member that is gone: their lines beyond it are rejected whatever epoch they claim (`beyond rotation cutoff`).
- **Concurrent rotations** can only come from two devices of the owner. They give sibling epochs; any member that sees several heads declares the merge epoch (`hash(sorted parents)`, so concurrent merges coincide) and publishes a candidate key; writers use the lowest key id. Convergence argument: FORMAT.md § 8.4. "Lowest epoch id wins" was rejected because it can discard the rotation that excluded someone.
- **Lines.** A chain-valid line is accepted unless it is beyond a rotation cutoff. Old-epoch lines of current members are accepted; writers use the newest epoch they know.
- **Membership entries of a gone member** stop counting at what the owner (or the leaver) declared in `seen`. This is the one limit that default removal keeps: without it a removed member's late `admit` would let a puppet receive the next rotated key.
- **Checkpoints** now have a single purpose: proving truncation or divergence to clients that never saw the missing lines.
- **Truncation / deletion**: unchanged from the first draft — local copies, `file truncated` / `chain diverged` / `file missing`, automatic repair by the owning device, explicit prefix-extending restore by others.

**Removed with the rework:** removal by ordinary members, the seniority order and the void-resolution algorithm, per-epoch member sets (membership is now one global set), the `seen`-based acceptance of old-epoch lines (`stale epoch`), the mandatory checkpoint on membership change, the cutoff on every removal. **Kept:** hash epoch ids, create-only key files with several candidates per epoch, the merge epoch, the rotation cutoff, local copies, checkpoints, owner repair and explicit restore, the frozen v1 reader, the `app` field. **Added:** `leave`, `rotate`, `transfer` entries, the `gen` field, the two reported issues. Net size is about the same: the kernel grew by roughly 60 lines per language (four new operations) and FORMAT.md § 8–9 by about 7 %.

**Tests.** Unit and property tests of the membership function in both languages (state independent of reading order with random admits, removals, rotations, transfers, leaves, merges and forged owner entries; the owner is always a member; merging leaves one head). Engine scenarios in TS and in Python: removal without rotation (not listed, unshared, cannot read or write, no key written); the known limit (a removed member who regains access decrypts later lines and its lines are accepted; after remove-and-rotate it holds no key and its lines are cut); non-owner `remove`/`rotate` refused by the client and ignored and reported when forged; transfer then removal by the new owner, the old owner's later entries ignored; leave; two devices of the owner rotating concurrently converging to one epoch and key; old-epoch lines accepted. TS + Python simulation: owner-only removal, transfer to the Python agent, remove-and-rotate and rotate from the CLI, cutoff, leave, truncation repaired by the agent.

**v1 readability.** Kept as a frozen read-only copy (`packages/core/src/v1/`, `python/src/strandbox/v1/`, about 900 lines per language, writes disabled). The v1 vectors are in `test-vectors/v1/`, byte-identical, and still read by both languages. The v2 vectors were regenerated for the final design.

**Not done / limits.**

- Provider-side ownership transfer is not mapped (to verify per provider); `leave` does not remove the leaver's own provider access.
- A list whose owner is gone without transferring can no longer remove or rotate.
- A gone member cannot be re-admitted under the same identity.
- Snapshots are still not implemented; new members still receive every key of every epoch.
- Member documents (`members/<id>.json`) are not covered by the local copy or by checkpoints.
- Every sync recomputes membership and acceptance from all entries; the Python engine re-applies all accepted updates because of the pycrdt defect (§ 6).
- Create-only is enforced by the test adapters; the mapping to real providers is to verify in J2.

## 3b. Synced-folder storage (2026-12-20)

Goal: a first real test with the Python CLI on a folder kept in sync by a desktop client. Design: [proposal 0002](docs/proposals/0002-synced-folder-storage.md), FORMAT.md § 8.5, § 9.2, § 10.4, § 10.5, decisions 29–32. Human guide: [docs/TESTING-synced-folder.md](docs/TESTING-synced-folder.md).

- **Storage capabilities** (`attestation`, `access_list`, `create_only`) are declared by the adapter, in both languages; the kernel picks its rules from them. The test doubles declare all three and behave as before.
- **`SyncedDirAdapter` (Python only)**: no `.meta`, lists only format paths, atomic writes (temporary file + rename; hard link for create-only), `share`/`unshare` do nothing and the CLI tells the user what to do in the provider's app, no access list (the report says `access list unavailable for this storage`).
- **Admission without attestation**: an invite for the declared email is still required, and the admitting member must supply the invitee's six-word fingerprint, checked against the keys in the member document (`fingerprint confirmation required` / `fingerprint mismatch`). Never automatic.
- **Trailing partial line**: not read and not an issue; the cursor stays before it. Real truncation is still caught by the local copy (§ 10.2).
- **Conflict copies**: a non-format file in a format directory named `<stem><anything><extension>` of a format file is reported as issue `conflict copy` and never read; every other foreign name is ignored.
- **Bug found and fixed**: `age_recipient` validation rejected about one valid X25519 recipient in 1024 (those starting with `age1pq`), which showed up as an intermittent test failure. Now an exact pattern (decision 32). The frozen v1 reader keeps the old rule.
- **Tests**: unit tests for name filtering, partial line, conflict copies, admission by fingerprint; a three-machine simulation through the CLI (separate homes and separate copies of the list directory, a helper that copies like a sync client with a half-synced file and a conflict copy).
- **Not done**: no TypeScript `SyncedDirAdapter` (the TS side has no file-system adapter or CLI yet; the kernel rules and capabilities are in TS and tested with the in-memory cloud). Nothing was run against a real sync client: see "Not verified offline" in the guide.

## 3c. Google Drive adapter and web app (2026-12-20)

Design: [proposal 0003](docs/proposals/0003-google-drive.md), FORMAT.md § 3, § 8.1, § 10.4 and decisions 33–36. **No format change** (no version bump, no new vectors). Human test: [docs/TESTING-google-drive.md](docs/TESTING-google-drive.md).

- **Verified in Google's documentation** (URLs in the proposal): names are not unique in a folder; no create-only write and no `If-Match` on `files.update`; `files.generateIds` ids can be used in creates; `lastModifyingUser` exists but no "created by"; `User.emailAddress` may be hidden; ownership transfer is `pendingOwner` then `transferOwnership`; `changes.watch` needs a webhook; quotas (325,000 units/min/user, list = 100 units) and the backoff formula.
- **`@strandbox/storage-gdrive`**: `GDriveAdapter` over Drive REST v3 with `fetch` and an injected `getAccessToken()`. Capabilities `attestation: false` (configurable), `accessList: true`, `createOnly: false`. Format paths are real sub-folders. Duplicate directories are merged; duplicate files resolve to the earliest-created, then smallest id, and the others are reported as `conflict copy`. Create-only is emulated (check, create with a pre-generated id, list again and withdraw if not canonical); the revision check compares the content MD5 just before the `PATCH` (a write in between is lost, cannot be prevented on Drive; single-writer files make it acceptable). Backoff on 429, 403 rate limits and 5xx; one token refresh on 401; errors never contain the token. Share / unshare / listAccess via permissions, Drive ownership offer and acceptance, `changes.list` polling, app-data folder.
- **Fake Drive** (`@strandbox/storage-gdrive/fake`): the subset of endpoints used, as a `fetch` function: query language (`in parents`, `name`, `mimeType`, `trashed`, `and`/`or`/parentheses), multipart upload, creator-owned files, inherited access, hidden emails, permissions, ownership transfer, changes, app data, and hooks to inject rate limits and concurrent writers. Tests: duplicate directories and files, a create that loses a race (withdraws, fails like create-only), a create that wins (late duplicate reported), concurrent sub-directory creation, backoff timings, no token in errors, sharing and ownership, change polling, and the kernel end to end with two accounts (invite, fingerprint admission, tasks both ways, nothing in clear on Drive, duplicate log reported, removal by unshare, owner repair after an in-place truncation).
- **`apps/web`** (`@strandbox/web`, Vite 8 + React 19): unlock (create an identity with a PRF passkey and a once-shown recovery phrase; unlock by passkey or phrase; clear message and recovery-only identity without PRF; restore from the Google app-data backup or an exported file), lists (create on Drive, open with the Picker or a folder link), tasks (add, edit, done, delete), members (invite by email = Drive share + signed invite; pending admissions with a typed six-word fingerprint, never displayed next to the pending member; owner remove, remove + rotate, rotate, make owner + Drive ownership offer; accept Drive ownership; leave), sync status (epoch, issues, access without a key, repaired files). Polling `changes.list` every 5 s while visible and only with a valid token; a banner offers to reconnect when the Google token expired. IndexedDB holds the encrypted identity, the device key (encrypted under a key derived from the identity), the known lists and the local copy of signed lines (§ 10.2). A Web Lock allows one writing tab per device. rpId: `strandbox.app` in production, `localhost` in development, refused elsewhere. Cloudflare: `wrangler.jsonc` (assets-only Worker, SPA fallback) and `public/_headers` (CSP limited to self, accounts.google.com, apis.google.com, www.googleapis.com, content.googleapis.com, docs.google.com; inline styles allowed for the Picker dialog).
- **Playwright**: (1) passkey identity → sign-in → create list → task → done, nothing in clear on the fake Drive, identity backed up, lock/unlock by passkey and by phrase, wrong phrase refused; (2) without PRF: message and recovery-only identity; (3) two browser contexts, two accounts: invite, open by link, wrong six words refused, admission, tasks both ways through polling.
- **Bugs found by the tests and fixed**: the adapter called `fetch` unbound (browsers throw "Illegal invocation"; Node does not), a checkbox handler read the event after an async queue, a newly created list had no sync report.

**Not done / limits.**

- Nothing ran against real Google (Drive API, GIS popup, Picker, CSP in production): the manual test is the next step.
- Attestation stays off until V1 of the testing guide is answered; then `attestation: true` removes the six-word step. If attestation is on and `lastModifyingUser` is missing for a member document, admission fails with `modifiedBy ≠ declared account` (a per-file fallback to the fingerprint would be a kernel change in both languages — open question).
- ~~`drive.file` is untested~~ — verified (V6/V6b) and adopted by the web app (§ 3i, proposal 0008).
- ~~No 500 ms write debounce, no offline queue, no PWA/service worker~~ — see § 3d (writes are local and flushed in the background; consecutive writes made during a flush go up in the next one). Still no Yjs state cache: the document is rebuilt from the cached lines at each open.
- Two devices of one member updating `members/<id>.json` at once can lose one device until its next open (proposal 0002/0003).
- The Picker origins in the CSP are taken from Google's scripts' documented hosts, not observed in production (V5).
- The Python CLI has no Drive API adapter; it can still use a Drive folder through Google Drive for desktop (`--storage synced`).

## 3d. Offline-first web client (2026-12-20)

Design: [proposal 0004](docs/proposals/0004-offline-first.md). **No format change** (no version bump, no new vectors): only client-local state and the moment uploads happen change; the uploaded bytes are what an online v2 client writes. Python is unchanged.

- **Kernel (TypeScript only, engine options).** `ListEngine.openLocal` opens from the local store without any adapter call (cached `list.json`, last listing, member documents, log/membership files and own key files tagged by rev, plus the local copy; null when incomplete). `deferWrites: true` makes `transact` append to the local copy and apply to the document only; `flush()` (also run at the end of `sync()`) uploads each own file whole with the revision check; on a conflict it re-reads the file and uploads nothing if the storage already holds the local copy (a lost response), re-uploads on a strict prefix, and repairs a divergence (§ 10.3). An `acked/<path>` length per own file separates pending lines from real truncation (absent = old rule). Membership entries are still uploaded at once, but stay queued if that fails. Offline writes are refused while a merge is pending (§ 8.4). `sync()` downloads only files whose rev changed, 6 at a time, and re-uses the cache across reloads; `create` writes its three first files in parallel and builds its listing locally. The local critical sections run under an internal lock, so a write never waits for a sync's network phase.
- **Drive adapter.** `isOffline()` option: requests fail at once with `DriveOfflineError` instead of 5 retries with backoff (≈ 31 s) while the browser is offline.
- **Web app.** The engine's store is sealed (XChaCha20-Poly1305, HKDF of the identity seed, AAD = member id + key name; tested: nothing readable at rest, a moved or tampered value or another identity reads as absent); the list index (it holds list names) moved into it; clear-text local copies of earlier versions are imported once. Lists open from the store and sync in the background; the header shows *Synced*, *Syncing…*, *Offline — N changes waiting* or *Reconnect Google*; flushes happen after each write, on `online`, on visibility and at each poll tick. Network actions are disabled offline with an explanation; known lists show and open without Google sign-in. The device Web Lock now queues a second tab, which takes over when the first closes (chosen over a BroadcastChannel follower: no read-only engine mode needed). A bug found by the e2e test and fixed: the change feed's start token was taken after the first sync, so a change in between was missed.
- **Installable.** `manifest.json` and a hand-written service worker generated at build time (cache-first app shell, same-origin GET only, never Google traffic; old caches deleted on activation). CSP: `worker-src 'self'; manifest-src 'self'`; `/sw.js` gets `Cache-Control: no-cache` in `_headers` (Cloudflare applies `_headers` rules cumulatively and documents an existing file as served as-is under the SPA fallback).
- **Tests.** Simulation: open from cache with an adapter that throws on every call (tasks and kvnotes), offline transact then flush, a flush failing before the upload and retried, a flush whose upload landed but whose response was lost, the storage already holding the lines, pending vs real truncation, offline writes surviving a restart, two members converging after one was offline, the merge rule, synchronous mode unchanged, bounded parallel downloads (> 1 and ≤ 6), a failed sync leaving the engine usable. Drive: call budget of the offline-first flow, fail-fast offline. Playwright: load once, go offline, reload (served by the service worker), unlock, see the tasks, add one (*Offline — 1 change waiting*), members actions disabled, back online, *Reconnect Google*, *Synced*, the task reaches the fake Drive (only ciphertext) and Bob; the cache holds only same-origin URLs.

**Measured on the fake Drive** (`packages/storage-gdrive/scripts/measure.ts`, 100 ms artificial latency per call; "before" = the engine of `main`, measured before any change):

| Flow | Before | After (web app, offline-first) |
|---|---|---|
| Create a list, until usable | 25 calls, 2.09 s | 18 calls, 1.04 s (+ 2 calls in the background) |
| Add a task | 2 calls, 0.21 s | 0 calls, 4 ms (flushed in the background: 2 calls for any number of pending tasks) |
| Open after a reload | 12 calls, 1.07 s | **0 calls, 27 ms** from the store (+ 5 calls, 0.41 s background sync) |
| Open after a reload, online path (`open`) | 12 calls, 1.07 s | 5 calls, 0.41 s |

**Not done / limits.**

- The document is rebuilt by decrypting every cached line at each open (no encrypted snapshot yet); fine at the sizes measured, linear in history.
- `navigator.onLine` is trusted to say "offline"; a network that is up but cannot reach Google shows *Syncing…* until a request fails, then *Offline*. When no Google token is held nothing is attempted, so such a network shows *Reconnect Google*.
- Playwright's offline emulation leaves `navigator.onLine` true in a reloaded document; the test toggles the network once after the reload (the page itself was loaded with no network).
- The manifest has only an SVG icon (`sizes: any`); some platforms want PNG icons for installation — to check on strandbox.app (TESTING-google-drive.md § 4b).
- A new service worker activates at once but the open page keeps its version until the next reload; there is no "new version" prompt.
- The two-tab takeover and the sealed-store migration of earlier clear-text data have no automated test.
- The Content-Type Cloudflare gives `manifest.json` and `sw.js`, and the headers in production, are to verify with `curl` (§ 4b step 8).

## 3e. Passkeys on more than one device (2026-12-20)

Problem: a passkey kept in Proton Pass sealed the identity on iOS; on a desktop browser the Proton Pass extension returns another PRF output for the same credential, so the passkey's wrap does not open ("invalid tag"). **No format change**: `identity.enc` (FORMAT-v1 decision 14, unchanged in v2) already holds any number of `prf` wraps of one DEK; nothing new is written on disk, no version bump, no new vectors.

- **Crypto (TS and Python).** `unsealIdentityWithPrf` / `unsealIdentityWithRecovery` (`unseal_identity_with_*`) return the bundle and the DEK; `openIdentityWithDek`; `addPrfWrap(file, dek, {credentialId, prfOutput})` adds a wrap without touching the bundle or the other wraps and **replaces in place** the wrap of the same credential; `removeWrap(file, credentialId)` never removes the recovery wrap. Tested: add, replace, remove, other wraps and recovery still open, wrong DEK refused, and the frozen v1 `identity.enc` vector with a passkey added later (both languages).
- **Web app.** The DEK stays in memory while unlocked (never persisted). A *Passkeys* section lists the passkeys (short credential id; the format records no creation date), adds one on this device (create with PRF, get right after when the authenticator gives no PRF at creation) and removes one. After a recovery unlock that followed a passkey which opened nothing, the app offers **Re-register this passkey for this device** (the failed attempt's PRF output is kept in memory only, on a non-enumerable error property) or **Add a passkey**.
- **Backup.** `identity.enc` in the app-data folder used to be written only when absent. It is now merged on unlock and after every passkey change (`apps/web/src/backup.ts`): the remote bundle must open with the DEK (otherwise it is another identity and is **never overwritten**; an error is shown); union of passkey wraps by credential id; **for a credential on both sides this device's wrap wins**; passkeys removed during this unlock are not brought back; written back only when different; the local copy is updated.
- **Tests.** Unit (crypto TS + Python, merge rule and sync in the web app). Playwright: a second browser context restores the identity, unlocks with the phrase, adds passkey B, locks, unlocks with B; the first device still unlocks with A, learns B from the backup and removes it (backup updated). The "same credential, different PRF" case: the credential is copied into the second device's virtual authenticator; Chromium gives no PRF output for an imported credential, so a test-only wrapper of `navigator.credentials.get` supplies that device's own PRF output; the passkey fails, the phrase unlocks, re-registration replaces the wrap, the passkey then unlocks on that device, and still on the first one.

**Limits.**

- One wrap per credential: re-registering a passkey replaces the entry of the device that set it up. Devices that already hold the identity keep their own entry (this device's wrap wins the merge), so both keep working, but the remote backup carries the wrap of the device that synced last, and a device restoring later gets that one. Adding a **new** passkey on the second device avoids this; with a provider that varies the PRF per client, each client needs its own passkey. Opening any of several wraps of one credential would lift this without a format change on disk, but changes what a reader must do: to decide.
- Removing a passkey sticks only for the device and session that removed it: another device holding an older copy with that wrap brings it back at its next merge (no tombstones or timestamps in the format).
- The real Proton Pass behaviour (iOS app vs browser extension) is reported, not reproduced here; TESTING-google-drive.md step 23 checks it by hand.

## 3f. Persistent session (2026-12-20)

Design: [proposal 0005](docs/proposals/0005-persistent-session.md). **No format change.** Goal: after a reload, even days later, land in the lists with Google Drive access.

- **Remember this device** (`apps/web/src/remember.ts`): after an unlock the DEK of `identity.enc` is sealed with a **non-extractable** WebCrypto AES-GCM key generated on the device and stored in IndexedDB as the `CryptoKey` object (never exported); AAD binds the member id; fresh 12-byte IV per write. At load the stored `identity.enc` is opened with it (`openIdentityWithDek`) and the identity and device key are derived as after a passkey unlock — no network needed. Default on (checkbox at unlock and creation); removed by **Lock**, *Use another identity*, a `DifferentIdentityError` from the backup sync, and after 30 days without use (`REMEMBER_MAX_IDLE_DAYS`; a use = a silent unlock or the page coming back to the foreground, at most once a day). CLAUDE.md now allows WebCrypto non-extractable keys for local device-binding only (approved exception).
- **Worker** (`apps/worker`, `wrangler.jsonc`: `main`, `assets.binding`, `run_worker_first: ["/api/*"]`): `POST /api/google/{status,token,refresh,revoke}`; POST + JSON + `X-Requested-With` + allowed `Origin` + 4 KiB body limit; client secret from the Worker secret `GOOGLE_CLIENT_SECRET`; only Google's error code is passed back; no storage, no logging, its own security headers (`_headers` does not apply to script answers).
- **Web, Google**: code model (popup; redirect UX to `/auth/google` with a random `state` in `sessionStorage` for an installed iOS web app — the popup does nothing there, reported on a real device — and whenever the popup fails to open). The refresh token is sealed in the vault (readable at load on a remembered device). `getAccessToken` refreshes through the Worker, one request at a time, never a popup; offline it attempts nothing; a network or 5xx failure keeps the refresh token; `invalid_grant` drops it and shows *Reconnect Google*. Token model kept as the fallback (`VITE_GOOGLE_AUTH_MODE=auto` probes `/api/google/status`). Sign-in failures are always shown (a dismissable alert), including on the redirect return. The service worker never handles `/api/*`.
- **Tests.** Worker (11, Google mocked): exchange/refresh/revoke form fields, PKCE pass-through, redirect-URI allowlist, strictness (method, origin, header, content type, size, JSON), error-code pass-through, unreachable/garbled Google, no console output. Web unit: the device-bound store (seal/open, key non-extractable, nothing readable at rest, expiry and touch, cleared, tampered/moved/half records), `GoogleAuth` (silent refresh, single flight, offline no request, network failure ≠ `invalid_grant`, `invalid_grant` drops, redirect state check, exchange, revoke). Playwright: reload lands in the lists without passkey (default on) and with Google; Lock → reload asks again; unticked → asks again; code popup → `/api/google/token`; expired tokens refreshed silently with no GIS call; `invalid_grant` → *Reconnect Google* → reconnect; offline reload with a remembered device: silent unlock, list from the store, *Offline — 1 change waiting*, no `/api` or Google request, back online → refresh → *Synced*, no `/api` URL in the cache; standalone redirect round trip (state checked, URL cleaned, forged state and cancelled consent shown); popup that cannot open → redirect, with an identity not remembered (exchange before the unlock, sealed after).

**Not done / to verify.**

- Nothing ran against real Google or Cloudflare. To verify (TESTING-google-drive.md § 2b): the popup exchange `redirect_uri` (`postmessage`, observed in Google's client script, vs "the origin" in the guide; configurable with `VITE_GOOGLE_CODE_REDIRECT_URI`); the iOS standalone redirect round trip (does Google come back inside the installed app?); `wrangler deploy` with `main` + assets (dry run OK).
- PKCE is not used: undocumented for GIS and for web-server clients (proposal 0005).
- GIS's code client always sends `prompt=consent`: the consent screen shows at every Google sign-in (rare now).
- The redirect return continues at the saved path, but the app has no URL routes: an open list is not reopened.
- "Use another identity" leaves the old identity's vault (incl. its refresh token) sealed in IndexedDB, as before for other vault data.
- The `DifferentIdentityError` clearing, the 30-day limit in a real browser and the two-tab case have no end-to-end test (unit-tested store).

## 3g. Format v3 — no email address in clear (2026-12-20)

Problem: `members/<id>.json` (`accounts[].email`) and `invite` entries (`email`) held email addresses in clear, readable by anyone with access to the folder. Design and alternatives: [proposal 0006](docs/proposals/0006-no-plaintext-emails.md); normative text: FORMAT.md § 1, § 5, § 6, § 8.1, § 8.5, § 8.7, decisions 37–42.

- **Digests.** `email-digest(list_id, email) = b64(HKDF-SHA256(ikm = normalize(email), salt = list_id, info = "strandbox/v3/email-digest"))` (existing HKDF in both languages, no new primitive). Member documents version 2 carry `email_h`; v3 `invite` entries carry `email_h`. Admission compares digests (also `modifiedBy.email` when attested). Emails shown in the app come from Drive's access list by account id (`ListEngine.emailOf`), nothing is stored.
- **New lists are v3.** v2 lists are read and written with v2 forms until their owner upgrades them, so v2 clients keep working until then.
- **Transparent in-place upgrade.** The owner's client (option `autoUpgrade`, on in the web app and the CLI; `upgrade()` for an explicit action) appends a signed `upgrade` entry, then moves every plaintext-bearing file (version 1 member documents, membership files with v2 lines) into an **encrypted archive** `archive/<epoch-id>/<key-id>/<archive-id>.json` holding their verbatim bytes, and removes them from the folder (conditional on the revision). A membership file is read as archived prefix ‖ folder content, so every hash, epoch id, `seen` head and checkpoint is unchanged and the membership function is the same pure function (plus the `upgrade` op, owner-only). Members replace their own version 1 document (remove, then create — never an in-place overwrite, to leave no plaintext revision on Drive). Invitees read nothing before admission (tentative keys open the archive once they are admitted). The cleanup runs at every owner sync, so late v2 entries (offline member, stale v2 client) are archived again. No new folder, no re-invite, no re-admission, no lost task.
- **v2 clients** stop at their next sync (`list.json: creator's member document not found`: the creator's v1 document is archived or replaced) before they can upload or repair anything.
- **Storage.** New `StorageAdapter.remove`: memory, local and synced directories delete; Google Drive deletes the user's own files (`files.delete`) and takes other users' files out of the folder (`files.update removeParents`), because only a file's owner can delete it in My Drive (URLs in the proposal).
- **Tests.** Unit (digests, archive, version 2 documents, `upgrade` op, order-independence property tests extended with `upgrade` and v2/v3 invites, both languages); simulations in both languages: a v3 list and an upgraded v2 list (two members, a pending invitee) end with **no address in any file**, identical tasks, owner, members and epoch, the pending invitee is admitted on its archived invitation, late v2 entries are re-archived; the same upgrade on the fake Drive (own files deleted, Bob's files taken out of the folder) and on a synced folder; v3 vectors (`ts-written`, `py-written`, `tampered`, `kv-*`, `upgraded-ts`, `upgraded-py`) read identically by both languages with no address in any file; Playwright two-account test asserts no address on the fake Drive.

**Limits.**

- The digest is pseudonymisation: anyone with folder access and a candidate address can confirm it (one HKDF). On Drive every collaborator can read the folder's sharing list anyway.
- `account_id` (Drive `permissionId`) stays in clear: opaque and already shown by the provider; the member id links a person across lists anyway.
- On Drive, other members' old files are taken out of the folder, not destroyed: they stay in their author's own Drive. **To verify on real Drive**: that a folder owner may `removeParents` another user's file and that collaborators then lose access to it.
- Until the owner syncs with an updated client a v2 list keeps its plaintext. A list whose owner never comes back is never upgraded.
- A stale v2 client that performs a membership action before its next sync can upload a plaintext file once; it is archived again at the owner's next sync.
- Local stores on members' devices keep the v2 lines (outside the folder). The archive is never compacted.
- No Playwright test of the upgrade itself: the web app's identity comes from a passkey created in the browser, so a v2 list owned by it cannot be prepared from Node without test-only hooks; the engine paths it uses are covered by the simulations.

## 3h. The Python agent on Google Drive, over MCP (2026-12-20)

Design and threat model: [proposal 0007](docs/proposals/0007-python-agent.md). **No format change** (the agent is an ordinary member with one device).

- **Identity.** `strandbox agent init` creates a member of its own (identity + device key) and serializes it as one string, `STRANDBOX_AGENT_KEY = sbagent1_<base64url(JCS{v, age_identity, ed25519_seed, device_seed})>` (`strandbox/agent_secret.py`; a local client format, not the file format). Printed once, or handed to `pass-cli item create note --from-template -` on stdin (never argv). The recovery phrase was rejected: it only unwraps `identity.enc`, it does not derive the identity, so it would need a second, on-disk piece.
- **Google tokens through the Worker.** `/agent-login.html` (static page, external script, strict CSP unchanged, excluded from the service worker like `prf-test.html`, stores nothing) runs the GIS code model with the `drive` scope, exchanges the code through `/api/google/token` exactly like the web app and shows the refresh token once plus the connected account. `strandbox login` opens it, takes the token at a hidden prompt, checks it, and stores it with `pass-cli` or prints the fnox entry. Each run the agent refreshes through `/api/google/refresh`. **Worker change**: `status`, `refresh` and `revoke` accept a request with **no `Origin`** when it carries `X-Strandbox-Client: agent` (every other check unchanged; `token` stays browser-only). Rationale in the proposal: browsers always send `Origin` on POST (Fetch standard), so CSRF is unaffected, and for non-browser clients the Origin check never was a barrier; the refresh token is the credential.
- **Python Drive adapter** `strandbox.storage_gdrive.GDriveAdapter`: a port of `@strandbox/storage-gdrive` (same capabilities and defaults, duplicate-name rule, emulated create-only, md5 revision check, directory cache and two-call scan, `remove`, sharing, backoff with jitter from `secrets`, one token refresh on 401, stdlib `urllib` behind an injectable transport). Not ported: `pollChanges`/`watch`, app data, Drive ownership transfer (the agent does not need them).
- **CLI**: `strandbox agent init|join|whoami|lists`, `strandbox login`; `strandbox-tasks --drive <folder|alias> list|add|done|edit|delete|…` (new `edit` command, also for local lists). Agent home (`~/.local/state/strandbox-agent`): local copy of signed lines, `lists.json` (folder id, list id, alias), `agent.lock`; no secret, no decrypted content. A `flock` serializes the CLI and the MCP server on one machine (one key = one device = one writer).
- **MCP** `strandbox-mcp` (official `mcp` 2.4.0, `MCPServer`, stdio): `list_lists`, `list_tasks`, `add_task`, `complete_task`, `edit_task`, `delete_task`; sync before every call, writes are synchronous; failures are one-line tool errors; the server instructions tell the assistant to treat task text as data.
- **Tests.** Worker (+2): agent requests without `Origin` on refresh/status/revoke, `token` refused, every other check still enforced, `client_id` in status. Playwright (+2): the sign-in page shows the token and the account, stores nothing, clears; disabled when the server cannot sign in. pytest (+40): the adapter against a Python port of the fake Drive (the TS cases: capabilities, create-only race lost/won, duplicate directories and files, attestation, backoff 429/403/5xx/network, 401 refresh, token never in errors or URLs, sharing, removal, kernel end to end with fingerprint admission, repair, request budget, dump round trip); agent secret; refresh through a mocked Worker (headers, caching, expiry, `invalid_grant`, 403, network, HTTPS-only); the agent joins a list and is admitted with attestation and by fingerprint, nothing secret in its home; `strandbox` and `strandbox-tasks --drive` commands (pass-cli receives the secret on stdin only); MCP tools through the SDK's in-process client. Cross-language (+1 Vitest): a TypeScript owner and the Python agent take turns on one fake Drive state (shared JSON dump of the two fakes): join, admission with attestation, the agent reads the owner's task and writes tasks the owner reads.

**Follow-up (same day): one-command setup, two account modes, automatic admission.**

- **Automatic admission** (approved; FORMAT.md § 8.5 and decision 43, no on-disk change): both Drive adapters declare `attestation: true`; an attested admission needs `modifiedBy` with **both** account id and email, otherwise the kernel falls back to "fingerprint confirmation required" (both languages; before, an attested account id without an email admitted on its own, which an invitee could abuse by declaring another invitee's address). The web app admits admissible members at sync and shows *Admitted automatically: <email>*; the six-word field only appears for members whose address Drive hides; the Python agent admits too when it opens a list.
- **Shared provider account** (FORMAT.md § 8.3): `remove` does not unshare an account another current member still declares (an agent on its person's account); such a member is cut off by rotation only. Both languages.
- **Own-account mode**: `drive.file` scope only; the sign-in page (now a second entry of the web build, reusing the app's Picker and build-time config; the Worker's `status` is back to `{available}`) opens the Picker with multi-select so the user chooses the list folders. The agent records the granted scope, discovers the lists the token can see, and stops with a clear error when Drive hides list.json or an active member's document (V6). Admission: the user's own invitation covers the agent; in lists the user created, **Admit my agent** writes a self-invitation (ordinary v3 entry) then admits. No format change.
- **`strandbox agent setup --pass-vault V [--google-account dedicated|own] [--force]`**: key → Proton Pass, sign-in → Proton Pass (hidden prompt; a localhost loopback was rejected: it needs a looser CSP or puts the token in browser history), `fnox.toml` if absent, optional `claude mcp add`, own-mode joins, next steps. Idempotent (reads existing items back through `pass-cli`, into the process only; `--force` trashes and recreates).
- **Tests added**: kernel admission fallback and shared-account removal (Vitest + pytest), web auto-admission (Playwright) and the own-mode page with a Picker stub (Playwright), drive.file model in the Python fake (both readings of V6), own-mode agent, setup (fake `pass-cli` and `claude`: secrets only on stdin, idempotence, `--force`, wrong-mode tokens refused).

**Not done / to verify.**

- Nothing ran against real Google or Cloudflare: the page needs the Worker deployed with this change; V6 (does picking a folder under `drive.file` reach files other accounts created in it?) decides how useful own mode is for shared lists; the "Admit my agent" button has no Playwright test (its engine path is covered by the kernel tests); the popup `redirect_uri` question is the same as the web app's (`postmessage`; `?redirect_uri=origin` switches the page to the origin); the agent's Google account must be a test user while the app is in Testing mode, and its refresh token expires after 7 days there.
- The single-writer rule across machines is documented, not enforced: the same agent key on two machines at once can lose writes.
- `agent join` takes an explicit folder link; finding folders shared with the agent's account (`sharedWithMe`) is an open question in the proposal.

## 3i. The web app on `drive.file` (2026-12-20)

Design: [proposal 0008](docs/proposals/0008-drive-file-scope.md). **No format change.** Goal: drop the restricted `drive` scope so the app can leave OAuth Testing mode without a security assessment.

- **Real-Drive result.** V6 (owner picks the folder) and V6b (an invitee picks a folder owned by someone else) both answered "Yes: drive.file covers other members' files in a picked folder". Proposal 0003 item 2 is closed.
- **Scopes**: `DEFAULT_SCOPES` = `drive.file` + `drive.appdata` (`VITE_GOOGLE_SCOPES` still overrides). `GoogleAuth` records the granted scopes (`scope` of token, exchange and refresh responses), seals them with the token, and exposes `fullDrive`; old full-`drive` grants keep working.
- **Opening a shared list** always goes through the Picker. A pasted link opens it narrowed to that folder (`DocsView.setFileIds`, <https://developers.google.com/workspace/drive/picker/reference/picker.docsview.setfileids>); a cancelled Picker opens nothing and says why. Without Picker configuration the link is opened directly (full `drive` only).
- **Grant access to this list**: when Drive answers 404/403 for the list folder itself, the list shows a card with the button (narrowed Picker, then sync), polling pauses meanwhile; known lists without a local copy go through the same Picker on open; while the token lacks full `drive`, the Sync tab offers the same button (covers V6c if it fails).
- **Change detection**: `changes.list` stays; without full `drive` a full sync also runs every 30 s (`FALLBACK_SYNC_MS`), since `changes.list` under `drive.file` is undocumented (V6d).
- **Fake Drive**: `useFileScope(account)` / `grant(account, id)` model a `drive.file` token: reachable = picked or created by the account, or below such an item; the change feed only reports the account's own files and picked items (pessimistic V6d). A `POST /__fake/pick` hook lets the browser Picker stub grant. Not in `dump()` (it models the token, not the Drive state); the Python fake is unchanged.
- **Worker unavailable** (real incident: the Worker lost `GOOGLE_CLIENT_SECRET`, users with a refresh token were stuck on "The Google token service could not be reached"): `refresh` or `token` answering 503 `not_configured`, or `status` answering `available: false`, switches to the token model for the page load, asks to sign in from a click, keeps the refresh token sealed for the next load and shows a discreet note.
- **Drive actions never sit disabled without a reason**: *Sync now*, *Check now*, *Grant access* read **Offline** (disabled) offline and **Reconnect Google** (signs in from the click) without a Google session; the Members warning carries the same Reconnect button.
- **Completed tasks** are hidden by default behind **Show completed (n)** / **Hide completed**, remembered per list on this device (sealed in the vault, nothing in `localStorage`).
- **Tests added**: web unit (default scopes, granted-scope tracking and restore, token-model scope, Worker `not_configured` on refresh / exchange / status, fallback-sync rule, folder-unreachable rule), storage-gdrive (invitee reaches a list only after picking it, both directions readable; change feed blind to other members under `drive.file`), Playwright (pasted link → narrowed Picker → admitted, and the creator sees the invitee's writes through the fallback sync; cancelled Picker; known list losing access → Grant access; Worker without secret → token model, refresh token reused once it is back; Sync now → Reconnect Google / Offline; Show completed in the smoke test). The screenshot spec's Bob now hides his address so the six-words screen is still captured (it broke when attestation became the default).

**Not done / to verify.** V6c, V6d, V6e (TESTING-google-drive.md § 4); the agent's dedicated mode still requests `drive` (separate account; it needs to stay a test user once `drive` is removed from Data Access, or use own mode); GIS `include_granted_scopes` defaults to true, so users who granted `drive` before may keep it until they revoke Strandbox; if V6d is ✘, propagation between members is ~30 s instead of ~5 s (J4 criterion "under 10 s"): lower `FALLBACK_SYNC_MS` or accept.

## 3j. Faster agent runs, folder link, neutral folder names (2026-12-20)

**No format change.**

- **Agent performance** (`agent join`, `strandbox-tasks --drive`, MCP tools). Measured first on the fake Drive with a request counter and 150 ms of simulated latency (`python/tests/drive_bench.py`; owner + member + agent, ~30 tasks, a v2 → v3 archive): every run listed the folder level by level and downloaded every file again, one request at a time. The Python engine now syncs like the TypeScript one: listing, then the changed files in parallel (thread pool, 6 in flight), then the local reconciliation; files are cached by `rev` in the local store (`fc/`, `cache/list.json`, the same keys and content as the web app's store: signed or encrypted bytes, no decrypted content); `open` reads `list.json` in the first download batch and, after an invitee writes its member document, applies the listing it has instead of listing again. The Python adapter runs the folder check and the first listing round at once (as TS does) and can be seeded with the directory ids of the last run (the agent keeps them in its home), so a later run lists the whole list in one round. The Worker token provider is thread-safe (one refresh at a time). Both adapters now drop a known directory that was trashed or moved out of the list, with what it holds (it used to keep listing its children until the next session). Results: `agent join` 18 requests / 3.0 s → 15 / 1.6 s; `list` or MCP `list_tasks` in a new process 14 / 2.4 s → 2 / 0.4 s (+1 Worker refresh per process, unchanged); second MCP call in one process 10 → 2. A request-budget test (`python/tests/test_drive_budget.py`) keeps them there.
- **Drive folder names no longer show the list name** (reverses the folder-name amendment of [proposal 0003](docs/proposals/0003-google-drive.md) § 7): new folders are `Strandbox · <list code>`, the code being the first 8 characters of the random `list_id` (already in clear in `list.json`), e.g. `Strandbox · K7QM-2XRA` (`listCode` / `list_code`; the engine draws the list id before `createFolder` and passes it as a hint, both languages). The owner's client (web app once per session, Python agent per run) renames folders still named exactly `Strandbox list` or `Strandbox – <list name>`; any other name is the user's and is kept; collaborators never rename (`files.update` with `drive.file`, documentation cited in the proposal; the rename reuses the folder metadata of the listing, so it costs a request only when it renames). Privacy policy, README, TESTING and the Picker comment updated; the Picker search stays `Strandbox`.
- **Folder link visible and copyable**: the list header shows the folder label under the list name, list cards show the code, Members opens with a **Share link** card and the Sync tab with the same row: folder name, the link in a read-only field (selectable on any device), **Copy link** (toast *Link copied.*) and **Open in Drive**. The invite card keeps its *copy link*.
- **Tests added**: Vitest (folder named with the list code; legacy rename rules: owner only, exact old names only; moved-out directory dropped), pytest (same rename and naming cases in Python; own-mode agent renames its user's folder once admitted; request budget, cache correctness and no plaintext in the agent home; seeded directories that left the list), Playwright (folder link and code on desktop and mobile with clipboard check; the owner's client renames an old-style folder and keeps a user-chosen name).

**For the user.** Nothing to configure. Existing lists are renamed the next time their owner opens them in the web app (or, in own mode, when the agent runs); folders someone renamed by hand keep their name. The old names remain visible in Drive's activity history.

## 4. Results of the "to verify" items

| Spec item | Result | How |
|---|---|---|
| age-encryption: X25519 support in the browser | **Verified** | Headless Chrome 158: native WebCrypto X25519 available, age round trip OK. age-encryption 0.3.1 falls back to `@noble/curves` when WebCrypto X25519 is missing (`ReferenceError` / `NotSupportedError`). `generateX25519Identity()` must be called explicitly: 0.3 can also produce hybrid post-quantum identities (`age1pq…`) that pyrage 1.4 cannot read, and the format refuses them. |
| Byte-for-byte TS ↔ Python compatibility | **Verified** for everything deterministic | Identical byte for byte: JCS (including non-ASCII keys, with UTF-16 ordering for emoji, and control escapes), Ed25519, XChaCha20-Poly1305 (`@noble/ciphers` = libsodium `crypto_aead_xchacha20poly1305_ietf`), HKDF, BIP39, identifiers, ULID, log lines, membership entries, member documents. age is randomized: cross-decryption verified in both directions. Yjs/yrs: update bytes differ (not required), states are identical. Two differences to know about: pycrdt reads Yjs numbers as floats (normalized in the state view), and the out-of-order defect (§ 6). |
| Playwright E2E: PRF in Chromium's virtual authenticator | **Verified at the CDP level** | `WebAuthn.addVirtualAuthenticator` with `hasPrf: true` (Chrome 158): `prf.enabled = true` at creation, stable 32-byte output for a given salt; with `hasPrf: false`: `enabled = false`, no result. Playwright is not installed here, but it drives the same CDP: feasible. |
| Dropbox: quotas and "development" status, sharing outside the app folder | **Not verified** | No access to those websites from the build environment. To do before J2 (official docs, URL cited in the PR). |
| Drive: create-only, revision checks, author fields, ownership transfer, change notifications, quotas | **Verified in the documentation** | Proposal 0003 (URLs cited): no create-only, no `If-Match`, `lastModifyingUser` only, `pendingOwner`/`transferOwnership`, `changes.list` polling |
| Drive: `drive.file` on a shared folder opened through the Picker | **Verified on real Drive** (V6 owner side, V6b invitee side, 2026-12-20) | `/drive-file-test.html`, docs/TESTING-google-drive.md § 4. Still to verify: V6c (app-created folder never picked), V6d (`changes.list` under `drive.file`), V6e (Picker narrowed with `setFileIds`) |
| Drive: visibility of `lastModifyingUser` to other users; owner of collaborator-created files | **Not verified** (undocumented) | Manual two-account checks V1–V5 in docs/TESTING-google-drive.md |

## 5. Deviations from the spec

Details are in `docs/FORMAT-v1.md` § 13 and `docs/FORMAT.md` § 13. The list below is the v1 state; items 6, 8 and the "any member can remove / cross-removals both apply" rule were replaced by format v2 (§ 3). They are additions the spec did not specify, except no. 7, which is a real choice to validate:

1. **Domain separation** of signatures (`strandbox/v1/<kind>\n` + JCS).
2. **AAD** of line encryption: list, device, epoch, seq.
3. **Genesis** of `prev` bound to the list and the device.
4. **Signed envelope** inside `keys/` files: age does not authenticate the sender, so any account with access to the folder could otherwise substitute a key it knows and read the victim's subsequent writes.
5. `list.json` carries `creator`, `created`, `app` and a signature (root of trust).
6. `membership` entries: `epoch`, `by`, `new_epoch`. Deterministic state computation; cross-removals both apply, as the spec says.
7. **On admission, the admitting member wraps the keys of every epoch it holds.** The spec says "same epoch, new wrap": taken literally, a member admitted at epoch 2 could not decrypt epoch-1 lines, hence could not rebuild the Yjs state as long as snapshots (v2) do not exist. Consequence to accept: a new member sees the whole history, including deleted content still present in Yjs. **To be decided.**
8. Non-decreasing epoch within a file (added rule).
9. No re-admission of a removed member in v1.
10. X25519 age identities only (see § 4).
11. **HKDF on the Python side**: PyNaCl exposes neither HKDF nor HMAC. HKDF (RFC 5869) is therefore composed on the standard library's `hmac`/`hashlib`, a deliberate exception to the "PyNaCl and pyrage only" rule. It is a composition of primitives, not a home-made primitive; it is checked by RFC 5869 test case 1 and by the vectors shared with `@noble/hashes`. Alternative: `cryptography` (not allowed by the rule).
12. Encoding libraries added: `@scure/base`, `@scure/bip39` (same author as @noble), `canonicalize` (JCS); in Python, `rfc8785` (JCS) and `mnemonic` (BIP39). The recovery phrase is a plain BIP39 encoding of the 32 bytes (no BIP39 PBKDF2).
13. `StorageAdapter`:
    - `listAccess(folder)` added, as the spec asked;
    - `FileRef = { folder, path }`;
    - recursive `list(folder, path)`;
    - error types (`StorageConflictError`, `StorageAccessError`, `StorageNotFoundError`);
    - test providers `memory` and `local`;
    - `write` without `ifRev` = exclusive create.
14. Kernel/domain split and the `app` field (§ 2): the spec described a single task app.
15. Not implemented in this scope:
    - 500 ms write debounce (belongs to the web client);
    - IndexedDB cache;
    - range reads (simulated by the byte cursor);
    - `Notifier`;
    - `moved.json` and provider migration;
    - snapshots and snapshot hooks;
    - `apps/web` (since done for Google Drive, § 3c);
    - `docs/THREAT_MODEL.md`;
    - a real fractional index (`order` defaults to the ULID).

## 6. pycrdt / yrs defect (observed)

With pycrdt 0.14.13, if the updates `u3` (delete T1) and `u2` (create T2) are applied before `u1` (create T1), the `deleted` value of T1 is lost: 58 permutations out of 120 give a wrong state in a 5-update case. Yjs (TS) does not have this defect; a regression test checks it. Workaround: `strandbox.ydoc.apply_updates` re-applies every known update (an idempotent operation) until the state vector and the generic state view are stable. `pycrdt.merge_updates` also fixes the case. The test `test_pycrdt_out_of_order_defect_is_worked_around` will fail the day the defect is fixed upstream: the workaround can then be removed. Cost: the Python engine re-applies the whole history at each sync that brings something new, O(n). **To be reported upstream** (pycrdt / y-crdt) with this minimal case.

## 7. Open questions and identified risks

Closed by format v2 (§ 3):

- ~~Concurrent removals writing the same key file~~ — only the owner removes; rotations by its own devices merge deterministically; key files are write-once.
- ~~Rights model (who may remove whom)~~ — owner role.
- ~~Deletion or truncation going unnoticed~~ — local copies, checkpoints, repair by the owning device, explicit restore. Still **detected, not prevented**.
- ~~Back-dated membership entries from a removed member~~ — `seen` limit; and its log lines once the owner rotates.

Accepted trade-offs (decided, not open): default removal does not change the key; a removed member keeps what it had.

Still open:

- **Synced-folder route**: conflict-copy naming of each provider's client, online-only placeholders, Windows and hard links are unverified; the frozen v1 reader still rejects X25519 recipients starting with `age1pq` (fixing it means touching frozen code).
- **No cutoff on default removal** (proposal 0001, "Open question"). If a removed member regains write access before any rotation, its new lines are accepted by everyone. Recommended if this is not wanted: let every `remove` carry the log cutoff.
- **Owner availability.** A lost owner blocks removals and rotations; there is no recovery path (a second owner or a quorum would be a format change).
- **The owner's declarations are trusted** (`seen`, `cutoff`, the choice between two concurrent transfers).
- **Provider mapping of ownership transfer and of create-only writes**: to verify (J2).
- **Member documents** can be deleted or rolled back by another member.
- **Plaintext metadata**: `membership/` (who admitted whom, removals, epoch DAG), `members/` (account ids, device keys) and checkpoints are readable by the provider; email addresses are only digests since v3 (§ 3f). To be written up in `THREAT_MODEL.md`.
- **Scaling**: every member reads every other member's log, checkpoints grow with the number of devices, and each key is wrapped once per member; the design targets small groups. Beyond that, MLS with a relay is the direction (proposal 0001).
- Spec open questions still open: compaction/snapshots, revoking a single device without rotating for everyone, the agent's rights.
- POC: the `rev` of `LocalDirAdapter` is a content hash, and the export/import with the in-memory cloud rewrites the whole folder.

## 8. Suggested next steps

**Now (J4 — Google Drive, with real accounts):** run [docs/TESTING-google-drive.md](docs/TESTING-google-drive.md) locally and on strandbox.app, then the agent setup of the README with a dedicated Google account (§ 3h); record V1–V5 and V6c–V6e here; enable attestation if V1 allows it; remove `drive` from the consent screen's Data Access and leave OAuth Testing mode (proposal 0008); then J3 (ntfy) and the items below.

**Then (J2 — Dropbox MVP), unchanged from the previous plan:**

1. **Before writing code**: check the official Dropbox documentation, and cite the URLs in the PR:
   - quotas and "development" status;
   - full Dropbox scope and sharing a folder outside the app folder;
   - `sharing/add_folder_member`, `sharing_info.modified_by` (presence and format of the `account_id`), `files/list_folder/longpoll`, `rev` in `update` mode, and `mode: add` with `autorename: false` for create-only writes;
   - stability of `shared_folder_id` from one member to another.
2. `packages/storage-dropbox`: OAuth 2 PKCE with refresh token and multiple accounts; `FolderRef` = `shared_folder_id`; `listAccess` through `sharing/list_folder_members`; `watch` through longpoll. Add integration tests behind an environment variable.
3. Decide the open question on the default-removal cutoff (§ 7) and deviation 11 (Python HKDF); record the decisions in FORMAT.md.
4. Minimal `apps/web` (React + Vite): PRF passkey through `@strandbox/crypto/webauthn` (explicit refusal without PRF), IndexedDB cache (Yjs state + cursors), 500 ms debounce, display of issues and of access without a key.
5. Playwright E2E with the virtual authenticator (`hasPrf: true`), starting from `scripts/browser-check/`. J2 criteria to automate: "a task shows up in under 10 s" and "no plaintext title in the folder" (already checked on `storage-memory` and on the local directory).
6. Report the pycrdt defect upstream. Write `docs/THREAT_MODEL.md` (§ 7).
