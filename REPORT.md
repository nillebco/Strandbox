# Strandbox POC report — milestones J0 and J1 (offline)

Last updated: 2026-12-21 (format v2, owner role). Scope: J0 and J1, entirely offline. Dropbox, Drive, ntfy, the React UI and the MCP server are out of scope.

## Summary

| | Result |
|---|---|
| `pnpm test` | **91 Vitest tests green** (crypto 10, core 29, tasks 5, storage-memory 1, simulation 46 including the simulations with the Python agent) |
| `cd python && uv run pytest` | **91 tests green** (including Hypothesis and the shared-vector tests, v1 and v2) |
| `pnpm typecheck`, `pnpm lint` (Biome), `ruff check`, `ruff format --check` | green |
| TS ↔ Python interoperability | primitives and signed documents are **identical byte for byte**; lists written by one side are read by the other with an identical state, for two different domains; both sides reject tampered lines the same way |
| File format | **v2** since the membership-hardening work (§ 3); v1 lists stay readable through a frozen read-only reader |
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
- [~] KEK from PRF in the browser; clean refusal if PRF is absent. The derivation is tested with fake PRF outputs. The browser wrapper is written but **has no automated test**. By hand, in headless Chrome (`scripts/browser-check/run.mjs`), the virtual authenticator returns a deterministic 32-byte PRF output for the format's salt; without PRF, `prf.enabled = false` and no result, the case where `getPrfOutput` throws `PrfUnavailableError`. Still to do: a Playwright E2E test that calls `getPrfOutput` itself (J2).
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

## 4. Results of the "to verify" items

| Spec item | Result | How |
|---|---|---|
| age-encryption: X25519 support in the browser | **Verified** | Headless Chrome 158: native WebCrypto X25519 available, age round trip OK. age-encryption 0.3.1 falls back to `@noble/curves` when WebCrypto X25519 is missing (`ReferenceError` / `NotSupportedError`). `generateX25519Identity()` must be called explicitly: 0.3 can also produce hybrid post-quantum identities (`age1pq…`) that pyrage 1.4 cannot read, and the format refuses them. |
| Byte-for-byte TS ↔ Python compatibility | **Verified** for everything deterministic | Identical byte for byte: JCS (including non-ASCII keys, with UTF-16 ordering for emoji, and control escapes), Ed25519, XChaCha20-Poly1305 (`@noble/ciphers` = libsodium `crypto_aead_xchacha20poly1305_ietf`), HKDF, BIP39, identifiers, ULID, log lines, membership entries, member documents. age is randomized: cross-decryption verified in both directions. Yjs/yrs: update bytes differ (not required), states are identical. Two differences to know about: pycrdt reads Yjs numbers as floats (normalized in the state view), and the out-of-order defect (§ 6). |
| Playwright E2E: PRF in Chromium's virtual authenticator | **Verified at the CDP level** | `WebAuthn.addVirtualAuthenticator` with `hasPrf: true` (Chrome 158): `prf.enabled = true` at creation, stable 32-byte output for a given salt; with `hasPrf: false`: `enabled = false`, no result. Playwright is not installed here, but it drives the same CDP: feasible. |
| Dropbox: quotas and "development" status, sharing outside the app folder | **Not verified** | No access to those websites from the build environment. To do before J2 (official docs, URL cited in the PR). |
| Drive: `drive.file` on a shared folder opened through the Picker; exact author fields | **Not verified** | Same, before J4. |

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
    - `apps/web`;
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
- **Plaintext metadata**: `membership/` (invited emails, who admitted whom, removals, epoch DAG), `members/` and checkpoints are readable by the provider. To be written up in `THREAT_MODEL.md`.
- **Scaling**: every member reads every other member's log, checkpoints grow with the number of devices, and each key is wrapped once per member; the design targets small groups. Beyond that, MLS with a relay is the direction (proposal 0001).
- Spec open questions still open: compaction/snapshots, revoking a single device without rotating for everyone, the agent's rights.
- POC: the `rev` of `LocalDirAdapter` is a content hash, and the export/import with the in-memory cloud rewrites the whole folder.

## 8. Suggested next steps (J2 — Dropbox MVP)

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
