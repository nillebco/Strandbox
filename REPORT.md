# Strandbox POC report — milestones J0 and J1 (offline)

Last updated: 2026-12-20 (format v2). Scope: J0 and J1, entirely offline. Dropbox, Drive, ntfy, the React UI and the MCP server are out of scope.

## Summary

| | Result |
|---|---|
| `pnpm test` | **86 Vitest tests green** (crypto 10, core 28, tasks 5, storage-memory 1, simulation 42 including the simulations with the Python agent) |
| `cd python && uv run pytest` | **71 tests green** (including Hypothesis and the shared-vector tests, v1 and v2) |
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

## 3. Format v2 — membership hardening (2026-12-20)

Proposal: `docs/proposals/0001-membership-hardening.md`. Normative text: `docs/FORMAT.md` (v2). The list stays **one shared folder**; per-member folders and MLS over a relay remain possible later format versions.

What changed, per issue of the previous report:

1. **Concurrent removals** — closed.
   - Epochs are content-addressed (`e_…` = hash of the epoch's cause). A removal creates `hash(parent, removal entry)`; a merge epoch is `hash(sorted parents)` and therefore the same epoch for everyone who merges the same heads.
   - Key files are write-once at `keys/<epoch-id>/<key-id>/<member-id>.age`, written with the new create-only mode of `StorageAdapter.write`. An epoch can have several candidate keys; lines name their key and writers use the lowest key id.
   - Any client that sees several heads declares their merge before writing. Members of the merge = intersection of the parents' members = union of the removals.
   - Convergence is argued in FORMAT.md § 8.4 and tested: unit tests and property tests on the membership function (state independent of reading order, 300 random histories; merging the heads leaves one head), TS+TS and TS+Python simulations where two members remove concurrently and both merge concurrently.
2. **Writes after removal** — closed for log lines and for membership entries, with one residual case (seniority, below).
   - A `remove` entry carries a `cutoff` (last accepted `seq` + hash for each device of the removed member) and `seen` (the membership heads the author had accepted). Lines beyond the cutoff are rejected whatever epoch they claim; the removed member's late `admit` entries do not enter later epochs; its late `remove` entries are void.
   - Old-epoch lines of remaining members are accepted unless the author's own checkpoint shows it had seen the epoch superseded (`stale epoch`). Devices must checkpoint when their membership view changes, which makes "had not seen the removal" verifiable.
   - A removal can reject lines a client had already applied; the engine then rebuilds the document (`engine.doc` is replaced).
3. **Truncated / deleted logs** — detected and repaired, not prevented (inherent to one shared folder).
   - Each client keeps the raw signed lines it accepted (`LocalStore`; in memory by default, a directory for the CLI) and reports `file truncated`, `chain diverged` or `file missing` while still serving its copy.
   - Signed checkpoints carry the heads seen for every file, so a new client can prove a truncation it never witnessed.
   - The owning device rewrites its own file automatically at its next sync. Another member can republish the verbatim signed lines only as an explicit action (`restoreFile` / `strandbox-tasks restore`) and only when the remote file is a strict prefix of its copy. Automatic republication by non-owners was rejected: it would make every file multi-writer, and a whole-file rewrite racing with the returning owner can drop the owner's newer lines.

**Decision that goes beyond the brief — seniority.** The v1 rule "in a mutual removal both apply" turned out to be unsafe once removals carry `seen`/`cutoff`: the retaliating side chooses its own declarations and could use them to drop every other member, or every line its remover ever wrote. One side has to win and the loser must not be able to choose, so v2 settles a mutual removal by seniority (admission depth from the creator, then member id). Consequences: a removed member cannot answer a senior's removal; **a senior member can always answer a junior's removal with one that wins, so the creator cannot be removed by protocol alone**; a concurrent third-party removal by a member who is being removed at the same time is dropped. This is a rights-model choice the product owner should confirm; an explicit owner role would be the cleaner long-term answer.

**v1 readability.** Kept, as a frozen copy rather than a dual-version engine: `packages/core/src/v1/` and `python/src/strandbox/v1/` are the previous kernel files with every write path disabled (about 900 lines per language, no new logic). The v1 vectors moved to `test-vectors/v1/` byte-for-byte and are still read by both languages (55 of the tests above). A v1 list cannot be written or upgraded in place; the v2 engine refuses it with an explicit message.

**Not done / limits.**

- Snapshots (and snapshot hooks) are still not implemented; new members therefore still receive every key of every epoch (FORMAT.md decision 26).
- Member documents (`members/<id>.json`) are not covered by the local copy or by checkpoints: another member can delete one or roll it back to an older signed version. A deleted document makes its owner's files unverifiable until it is rewritten.
- Every sync recomputes membership and acceptance from all entries (no incremental path), and the Python engine re-applies all accepted updates because of the pycrdt defect (§ 6). Fine for small lists, not measured beyond the tests.
- Create-only is enforced by the test adapters; on real providers it has to be mapped to the provider's conditional write (to verify in J2).
- The periodic checkpoint cadence (every 16 operation lines) is arbitrary.

## 4. Results of the "to verify" items

| Spec item | Result | How |
|---|---|---|
| age-encryption: X25519 support in the browser | **Verified** | Headless Chrome 158: native WebCrypto X25519 available, age round trip OK. age-encryption 0.3.1 falls back to `@noble/curves` when WebCrypto X25519 is missing (`ReferenceError` / `NotSupportedError`). `generateX25519Identity()` must be called explicitly: 0.3 can also produce hybrid post-quantum identities (`age1pq…`) that pyrage 1.4 cannot read, and the format refuses them. |
| Byte-for-byte TS ↔ Python compatibility | **Verified** for everything deterministic | Identical byte for byte: JCS (including non-ASCII keys, with UTF-16 ordering for emoji, and control escapes), Ed25519, XChaCha20-Poly1305 (`@noble/ciphers` = libsodium `crypto_aead_xchacha20poly1305_ietf`), HKDF, BIP39, identifiers, ULID, log lines, membership entries, member documents. age is randomized: cross-decryption verified in both directions. Yjs/yrs: update bytes differ (not required), states are identical. Two differences to know about: pycrdt reads Yjs numbers as floats (normalized in the state view), and the out-of-order defect (§ 6). |
| Playwright E2E: PRF in Chromium's virtual authenticator | **Verified at the CDP level** | `WebAuthn.addVirtualAuthenticator` with `hasPrf: true` (Chrome 158): `prf.enabled = true` at creation, stable 32-byte output for a given salt; with `hasPrf: false`: `enabled = false`, no result. Playwright is not installed here, but it drives the same CDP: feasible. |
| Dropbox: quotas and "development" status, sharing outside the app folder | **Not verified** | No access to those websites from the build environment. To do before J2 (official docs, URL cited in the PR). |
| Drive: `drive.file` on a shared folder opened through the Picker; exact author fields | **Not verified** | Same, before J4. |

## 5. Deviations from the spec

Details are in `docs/FORMAT-v1.md` § 13 and `docs/FORMAT.md` § 13. The list below is the v1 state; items 6, 8 and the "cross-removals both apply" rule were replaced by format v2 (§ 3). They are additions the spec did not specify, except no. 7, which is a real choice to validate:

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

- ~~Concurrent removals writing the same key file~~ — sibling epochs, merge epoch, write-once key files.
- ~~Back-dated lines from a removed member~~ — removal cutoff, per-epoch membership, void late removals.
- ~~Deletion or truncation going unnoticed~~ — local copies, checkpoints, owner repair, explicit restore. Still **detected, not prevented**: if nobody online holds the lines, they are gone.

Still open:

- **Rights model.** Seniority settles mutual removals (§ 3) and gives the creator a de facto veto; whether to make this an explicit owner role is a product decision.
- **A remover's declarations are trusted.** A stale or malicious (still active) remover can, through `seen` and `cutoff`, drop members it had not seen admitted (they are re-admitted by the normal check) and lines of the removed member it had not read.
- **A remaining member can hide its view.** The stale-epoch rule relies on the author's own checkpoints; a modified client that never checkpoints can keep writing at an old epoch, whose key the removed member knows.
- **Member documents** can be deleted or rolled back by another member (see § 3, limits).
- **Plaintext metadata**: `membership/` (invited emails, admission graph, epoch DAG), `members/` (emails, accounts) and checkpoints (who had seen what) are readable by the provider. To be written up in `THREAT_MODEL.md`.
- **Scaling**: every member reads every other member's log, checkpoints grow with the number of devices, and admission wraps one key file per member per epoch key; the design targets small groups. Beyond that, MLS with a relay is the direction (proposal 0001).
- Spec open questions still open: compaction/snapshots, revoking a device without removing the member, the agent's rights (it holds the list key: read-only can only be a convention).
- POC: the `rev` of `LocalDirAdapter` is a content hash, and the export/import with the in-memory cloud rewrites the whole folder.

## 8. Suggested next steps (J2 — Dropbox MVP)

1. **Before writing code**: check the official Dropbox documentation, and cite the URLs in the PR:
   - quotas and "development" status;
   - full Dropbox scope and sharing a folder outside the app folder;
   - `sharing/add_folder_member`, `sharing_info.modified_by` (presence and format of the `account_id`), `files/list_folder/longpoll`, `rev` in `update` mode, and `mode: add` with `autorename: false` for create-only writes;
   - stability of `shared_folder_id` from one member to another.
2. `packages/storage-dropbox`: OAuth 2 PKCE with refresh token and multiple accounts; `FolderRef` = `shared_folder_id`; `listAccess` through `sharing/list_folder_members`; `watch` through longpoll. Add integration tests behind an environment variable.
3. Confirm or replace the seniority rule (§ 3), and decide on deviation 11 (Python HKDF); record the decisions in FORMAT.md.
4. Minimal `apps/web` (React + Vite): PRF passkey through `@strandbox/crypto/webauthn` (explicit refusal without PRF), IndexedDB cache (Yjs state + cursors), 500 ms debounce, display of issues and of access without a key.
5. Playwright E2E with the virtual authenticator (`hasPrf: true`), starting from `scripts/browser-check/`. J2 criteria to automate: "a task shows up in under 10 s" and "no plaintext title in the folder" (already checked on `storage-memory` and on the local directory).
6. Report the pycrdt defect upstream. Write `docs/THREAT_MODEL.md` (§ 7).
