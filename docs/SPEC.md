# Spec — Encrypted shared tasks with no backend

> **Historical document.** This is an English translation of the original design spec (rev. 21, 2026-12-19), written before the project was named. The project is now called **Strandbox**; identifiers such as `tasks-e2e/v1/...` and `tasks-cli` below are the original ones and have since become `strandbox/v1/...` and `strandbox-tasks`. **[FORMAT.md](FORMAT.md) is authoritative** for the file format, and it has diverged from this text on a few points (kernel/domain split, `app` field, see FORMAT.md § 13).
> The embedded architecture diagram ("architecture · 6 client components, 3 external services") is not reproduced; the component table below carries the same content.

## Context and goals

We are building a static web app for shared task lists, end-to-end encrypted, with no backend operated by us: storage is the user's own drive, notifications go through the provider or ntfy.

Goals:

- No server to maintain: static app (GitHub Pages or Cloudflare Pages, stable subdomain).
- End-to-end encryption: the storage provider and the notification relay only ever see ciphertext.
- Storage identity through OAuth (Dropbox, Google Drive, later Proton), several accounts at once.
- Cryptographic identity through a passkey (WebAuthn PRF), independent of the provider.
- Sharing by email, transparent key exchange (TOFU attested by the provider, optional fingerprint verification).
- Documented, stable file format, usable by an agent through the operations API of the Python package.

Non-goals (v1):

- A list spread over several providers: a list lives at a single provider.
- Immediate permanent erasure: deleted content stays in the Yjs history until compaction and purge of old lines.
- Strict real time: a latency of a few seconds is accepted.
- Retroactive revocation: a removed member keeps whatever they already decrypted.
- Proton Drive, as long as its SDK is not announced ready for third parties.

## Architecture and components

All the logic runs in the client; the provider, ntfy and the authenticator never see any plaintext data.

*(diagram: architecture · 6 client components, 3 external services)*

The sync engine is the only orchestrating component: it reads through the adapters, verifies and decrypts through the crypto layer, and writes the result to the cache.

| Component | Package | Responsibility |
|---|---|---|
| UI | `apps/web` | lists, tasks, members, fingerprints, accounts |
| Sync engine | `packages/core` | triggering, incremental reads, validation, applying Yjs updates |
| Crypto | `packages/crypto` | PRF → KEK, identity bundle, age wrapping, signatures, epochs |
| Cache | `apps/web` | IndexedDB: local Yjs state, per-file read cursors, write queue |
| Storage adapters | `packages/storage-*` | one `StorageAdapter` implementation per provider |
| Notifier | `packages/notifier-ntfy` | ntfy publish and subscribe, choice between native events and ntfy |
| Agent | `agent/` (Python) | same format through `pycrdt`, operations API, CLI then MCP server, unlock without a passkey |

## Folder layout and formats

One list = one shared folder at a provider. Each client only writes its own files; no file is ever written by two clients.

```
<list>/
  list.json                    # plaintext manifest: format version, list_id, encrypted name
  members/<member-id>.json     # a member's public keys (written by that member only)
  keys/<epoch>/<member-id>.age # list key of the epoch, wrapped for this member
  membership/<device-id>.jsonl # signed log of additions/removals (written by its author)
  log/<device-id>.jsonl        # log of operations on tasks
  snapshots/<device-id>.json   # encoded, signed Yjs state (compaction, v2)
```

`member-id` = short hash (base32) of the member's Ed25519 public key, not their email: the email can change, and it must not leak into file names.

### members/&lt;member-id&gt;.json

```json
{
  "v": 1,
  "accounts": [
    {"provider": "dropbox", "account_id": "dbid:AAH...", "email": "alice@example.com"},
    {"provider": "gdrive", "account_id": "1084...", "email": "alice@example.org"}
  ],
  "age_recipient": "age1...",
  "ed25519_pub": "base64...",
  "devices": [{"device_id": "d_7f3k", "ed25519_pub": "base64...", "added": "2026-12-19T10:00:00Z"}],
  "sig": "member's Ed25519 signature over the rest of the document (JCS)"
}
```

`accounts` lists the member's accounts at each provider: the inviter takes from it the email to use for the list's provider, and the attestation check compares `modifiedBy` with the account declared for that provider.

### log/&lt;device-id&gt;.jsonl

One line = one operation, append-only. The envelope is plaintext, the payload is encrypted.

```json
{"v":1,"epoch":3,"seq":42,"prev":"sha256 of the previous line","ts":"2026-12-19T10:02:11Z","nonce":"base64","ct":"base64 XChaCha20-Poly1305","sig":"device Ed25519 over everything else"}
```

Decrypted payload:

A binary Yjs update (one client transaction), applied to the list document:

```text
Y.Doc
  tasks: Y.Map<taskId (ULID), Y.Map>
    title: string
    notes: Y.Text
    done: boolean
    due: ISO 8601 | null
    priority: 0..3
    order: string        # fractional index
    parent: taskId | null
    labels: Y.Array<string>
    deleted: boolean     # soft delete
  settings: Y.Map        # list name, ntfy server and topic of the epoch
```

Merging: delegated to Yjs. Applying all validated lines, in any order, yields the same state. No line for an empty transaction. Deleting a task = `deleted: true`, never removing its Y.Map. `ts` is informational (display, debugging) and plays no part in merging. An agent never writes Yjs by hand: it goes through the operations API of the Python package (`create`, `set`, `done`, `delete`), translated into a Yjs transaction by `pycrdt`.

Validation rules on read: valid signature, device listed in `members/`, strictly increasing `seq`, consistent `prev`; otherwise the line and the rest of the file are ignored and reported in the UI.

## Cryptographic model

Three levels of keys: the passkey unlocks the member identity, the identity decrypts the list key, the list key encrypts operations.

| Key | Type | Where it lives | Role |
|---|---|---|---|
| KEK | 32 bytes, HKDF-SHA256 of the PRF output | memory only | decrypts the identity bundle |
| Member identity | X25519 (age) + Ed25519 | encrypted `identity.enc`, in the app folder of each provider account + IndexedDB | receives list keys, signs `members/` and `membership/` |
| Device key | Ed25519, one per device | IndexedDB (non-extractable if possible) | signs `log/` lines |
| List key | 32 random bytes, per epoch | `keys/<epoch>/<member-id>.age` | encrypts payloads (XChaCha20-Poly1305) |
| Recovery key | 32 bytes, shown once (BIP39 phrase or QR) | paper | decrypts the identity bundle if all passkeys are lost |

### Passkey PRF

- RP ID = the app's domain, frozen from v1 (stable subdomain): changing domain breaks every derivation.
- Constant, versioned PRF salt: `prf-salt = SHA-256("tasks-e2e/v1/identity")`.
- `identity.enc` contains one wrap of the bundle per registered passkey + one wrap per recovery key.
- If the browser or the password manager returns no PRF: refuse to register that passkey with a clear message, and offer the recovery key as the only unlock.

### List key and epochs

- List creation: epoch 1, key generated, wrapped with age for the creator.
- Adding a member: same epoch, new wrap `keys/<epoch>/<member-id>.age`.
- Removing a member: new epoch, new key wrapped for the remaining members; new lines use the new epoch. Old lines are not re-encrypted.
- The ntfy topic and notification identifiers are stored in the encrypted payload, and regenerated at each new epoch.

### Libraries

- age: `age-encryption` (Filippo Valsorda's official TypeScript implementation) — to verify: X25519 support in the browser.
- Symmetric encryption and signatures: `@noble/ciphers`, `@noble/curves`, `@noble/hashes` (audited, no WASM).
- JSON canonicalization for signatures: JCS (RFC 8785).
- No home-made cryptography beyond composing these primitives.

Python side (agent): `pyrage` for age, `PyNaCl` (libsodium) for XChaCha20-Poly1305 and Ed25519, `pycrdt` for Yjs. To verify: byte-for-byte compatibility with the TypeScript libraries, guaranteed by shared test vectors.

## Storage adapters

Every access to the provider goes through a single interface; the sync engine knows no provider.

```ts
interface StorageAdapter {
  readonly provider: 'dropbox' | 'gdrive' | 'proton';
  account(): Promise<{ accountId: string; email: string }>;
  pickFolder(): Promise<FolderRef>;                 // user selection
  createFolder(name: string): Promise<FolderRef>;
  list(folder: FolderRef, path: string): Promise<FileMeta[]>;
  read(file: FileRef): Promise<Uint8Array>;
  write(folder: FolderRef, path: string, data: Uint8Array, ifRev?: string): Promise<FileMeta>;
  share(folder: FolderRef, email: string): Promise<void>;
  unshare(folder: FolderRef, email: string): Promise<void>;
  watch(folder: FolderRef, onChange: () => void): Unsubscribe | null; // null = no native events
  appData(): AppDataStore;                         // for identity.enc
}

interface FileMeta { path: string; rev: string; size: number; modifiedBy?: { accountId: string; email?: string } }
```

`modifiedBy` is essential: it is the provider's attestation that binds a `members/` file to an account, hence to an email.

Rules on references and sharing:

- `FolderRef` is based on a stable identifier, never on a path: `shared_folder_id` or file id on Dropbox (the path differs from one member to another and changes if the folder is moved), `fileId` on Drive.
- `share()` always shares the list folder directly, never a parent folder: on Drive, only direct permissions survive a move, inherited permissions are replaced by the destination's.
- The adapter also exposes `listAccess(folder)`: the accounts that have access according to the provider. The sync engine compares it with `members/` (see Sync).

| Provider | Browser auth | Selection | Sharing by email | File author | Events | Status |
|---|---|---|---|---|---|---|
| Dropbox | OAuth 2 PKCE + refresh token | in-app navigation (full Dropbox scope) | sharing API, member by email | `sharing_info.modified_by` | `files/list_folder/longpoll` | v1 |
| Google Drive | Google Identity Services, token model (no refresh token, silent renewal) | Google Picker, `drive.file` scope | `permissions.create` | `lastModifyingUser` | `changes.watch` needs a webhook → polling `changes.list` + ntfy | v1.1 |
| Proton Drive | official SDK | to be defined | to be defined | to be defined | none known | after the SDK stabilizes |

To verify before implementation: quotas and "development" status of Dropbox apps (number of users), whether a folder outside the app folder can be shared, behaviour of `drive.file` on a folder shared by another user and opened through the Picker, exact fields returned for the author.

Writes use the provider's concurrency control (Dropbox `rev`, Drive `etag`) even though a single client writes each file: protection against the same device being open in two tabs.

## Flows

All flows are asynchronous: none assumes that two members are online at the same time.

### First launch

1. The user creates a passkey (PRF required) and writes down the recovery key.
2. The client generates the identity (X25519 + Ed25519) and a device key, and encrypts the bundle with the KEK.
3. It connects one or more provider accounts; `identity.enc` is written to the app folder of each.
4. On a new device: provider sign-in, read `identity.enc`, unlock with a synced passkey or the recovery key, add the new device key to every `members/<member-id>.json`.

### Creating or opening a list

1. Create: `createFolder`, write `list.json`, `members/<me>.json`, `keys/1/<me>.age`.
2. Open: `pickFolder`, read `list.json` (refuse if the format version is unknown), then full sync.
3. The list of known lists (provider, account, FolderRef) is stored locally and in `identity.enc` so it can be found again on another device.

### Inviting by email

1. The inviter types an email; the client calls `share(folder, email)` and writes a signed `invite` entry to `membership/<device>.jsonl`.
2. The invitee opens the list (provider share link, then `pickFolder`). Their client writes `members/<their-id>.json`.
3. The client of any existing member, at its next sync, sees a `members/` file with no key wrap. It checks: the file's `modifiedBy` = the invited email's account, a valid `invite` entry exists, the document signature is valid.
4. If everything is consistent, it writes `keys/<epoch>/<their-id>.age` and an `admit` entry to its `membership/` log.
5. The invitee can now decrypt. A notification is sent.

The UI shows a short fingerprint (6 words or QR) per member; comparing it out of band marks the member "verified". Non-blocking.

### Removing a member

1. `unshare(folder, email)` on the provider side.
2. Signed `remove` entry in `membership/`, new epoch, new key wrapped for the remaining members, new ntfy topic.
3. Clients ignore any line from the removed member's devices whose epoch is later than the removal.

v1 rights: any member can invite, admit and remove. Conflict (A removes B while B removes A): both removals apply; documented, not resolved in v1.

### Migrating to another provider

The format does not depend on the provider: migrating = copying the bytes, then redoing sharing and attestation. `member-id`, the `keys/` wraps, the logs and their signatures stay valid without re-encryption.

1. A member picks the destination account and folder.
2. The client copies the whole folder, with the same `list_id`.
3. It writes a signed `moved.json` marker to the old folder, whose new address (provider + FolderRef) is encrypted with the list key: the old provider does not learn where the list went.
4. It shares the new folder with the email each member declares in `accounts` for the new provider.
5. Every client that opens the old folder reads the marker, opens the new one, rewrites its `members/<id>.json` from its new account (new `modifiedBy` attestation) and updates its list of known lists.
6. The old folder becomes read-only: clients no longer write to it after the marker.
7. A member with no account at the new provider is removed (new epoch). Once all remaining members have re-attested, the old folder is deleted.

Proton Drive follows the same flow as soon as its adapter exists.

### Sync

1. Trigger: opening, provider event, ntfy ping, or timer (60 s in the foreground).
2. `list` the `members/`, `keys/`, `membership/`, `log/` folders; only re-read files whose `rev` changed, and only from the byte already read when the provider supports ranges.
3. Verify, decrypt, merge into IndexedDB; rebuild the view.
4. Local write: append the line to the in-memory log, `write` `log/<device>.jsonl` (500 ms debounce), then ntfy ping.

Access-without-key detection: at each full sync, compare `listAccess(folder)` with `members/`. An account that has provider-side access without being a member (folder moved into a shared folder, manual share) is shown as a warning, with a "revoke access" action. It only sees ciphertext: no key is wrapped for it.

## Notifications

A notification never carries data: it only says "re-read the list".

- Order of preference: the adapter's native `watch()` (Dropbox longpoll); otherwise ntfy; as a last resort the sync timer.
- ntfy server configurable per list (default `https://ntfy.sh`), stored in the list's encrypted settings.
- Topic = 128 random bits encoded in base32, regenerated at each epoch.
- Published message: `{"v":1,"e":<epoch>}`, nothing else. Subscription through SSE or WebSocket from the browser.
- Loop prevention: a client ignores a ping received less than 2 s after its own write; 1 s debounce on incoming pings.
- A ping forged by a third party only triggers a useless sync; limit to one sync every 5 s per list.

## Stack, repository structure and tests

TypeScript for the web app, Python for the agent; both implement the same format, locked by shared test vectors.

- App: React + Vite, PWA (service worker for offline use), Yjs, IndexedDB through `idb` (or `y-indexeddb` for local state).
- TypeScript core: strict, ESM, no direct network access (everything through `StorageAdapter` and `Notifier`).
- Agent: Python 3.12+, `pycrdt`, `pyrage`, `PyNaCl`, `httpx`; CLI (`typer`) then MCP server; unlock with the recovery key or a dedicated device key (no passkey on the CLI). It can run on the inference backend and serve the voice assistant.
- Monorepo: pnpm for TypeScript, `uv` for Python; Biome and Ruff for lint and format.

```
apps/
  web/                 # React PWA
packages/
  core/                # validation, log, applying Yjs
  crypto/              # PRF, KEK, age, signatures, epochs
  storage-dropbox/
  storage-gdrive/
  storage-memory/      # in-memory adapter for tests
  notifier-ntfy/
agent/                 # Python package: format, crypto, adapters, operations API, CLI, MCP
test-vectors/          # frozen list files, read by the TS and Python tests
docs/
  FORMAT.md            # file format specification, versioned
  THREAT_MODEL.md
```

Tests:

- Unit: Vitest on `core` and `crypto`, pytest on `agent`.
- Interoperability: a list written by TypeScript is read identically by Python, and vice versa (`test-vectors/`).
- Convergence: same final state whatever the order lines are applied in (fast-check on the TS side, Hypothesis on the Python side).
- Multi-client simulation on `storage-memory`: 3 members including a Python agent, invitations, removal, concurrent writes, tampered files.
- E2E (Playwright) with Chromium's virtual WebAuthn authenticator — to verify: PRF support in the virtual authenticator.
- Dropbox integration tests behind an environment variable, on a test account.

## Milestones and acceptance criteria

Each milestone ends with a green PR and a demo; the next one does not start before its criteria are checked.

### J0 — Format and core

- [ ] `docs/FORMAT.md` written from this spec, with test vectors.
- [ ] `core`: parsing, validation (signature, seq, prev), applying Yjs updates.
- [ ] Convergence tests green, first vectors in `test-vectors/`.

### J1 — Crypto

- [ ] Identity, device key, recovery key, age wrapping, epochs.
- [ ] KEK from PRF in the browser; clean refusal if PRF is absent.
- [ ] 3-member simulation on `storage-memory`: invitation, admission, removal, tampered line rejected.

### J2 — Dropbox MVP

- [ ] OAuth PKCE with refresh, multiple accounts.
- [ ] Create, open, invite by email, remove.
- [ ] Two browsers, two Dropbox accounts: a task created on one side shows up on the other in under 10 s through longpoll.
- [ ] The content of the Dropbox folder, opened by hand, contains no task title in plaintext.

### J3 — ntfy notifications

- [ ] `notifier-ntfy`, configurable server, per-epoch topic.
- [ ] The published message only contains the version and the epoch.

### J4 — Google Drive

- [ ] GIS token model, Picker, `drive.file`.
- [ ] Sync by polling `changes.list` + ntfy.

### J5 — Agent CLI

- [ ] `tasks-cli add|done|list|sync` in Python on a Dropbox list, signing with a dedicated device key; TS ↔ Python interoperability tests green.
- [ ] Local MCP server exposing the same commands (v2).

## Instructions for Claude Code

Copy this block into `CLAUDE.md` at the repository root.

```markdown
# Project rules

- The spec is authoritative; docs/FORMAT.md is authoritative for the file format. Any divergence = propose a change to the spec, do not improvise.
- Go milestone by milestone (J0 → J5). Do not start a milestone before the previous one's criteria are green.
- No hand-written cryptographic primitive: only @noble/* and age-encryption in TypeScript, PyNaCl and pyrage in Python. No Math.random for keys or nonces (crypto.getRandomValues).
- No secret, key or decrypted content in logs, including in debug.
- packages/core and packages/crypto import neither the DOM nor fetch; all I/O goes through StorageAdapter and Notifier.
- Every format change bumps the version and adds test vectors; old vectors stay readable.
- Before using a Dropbox, Google or Proton API, check the current official documentation and cite the URL in the PR. Do not guess an endpoint or a field.
- Points marked "to verify" in the spec are verified and documented before being implemented.
- Tests: pnpm test must pass before any commit; add a failing test before every bug fix.
```

## Open questions

- Rights: do we need an owner role that alone can remove members, to avoid cross-removals?
- Compaction: when and by whom should snapshots be written, and how to verify a snapshot signed by another member?
- Lost device: revoking a device key without removing the member (new epoch or a simple revocation list?).
- Proton Drive: watch the SDK status before opening the milestone.
- Agent: a dedicated device key per agent, with which rights (is read-only possible?), given that it holds the list key.
