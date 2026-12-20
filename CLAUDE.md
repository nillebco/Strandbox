# Project rules

- docs/FORMAT.md (format v2) is authoritative for the file format; docs/FORMAT-v1.md describes the frozen v1; docs/SPEC.md is the historical design spec. Any divergence = propose a change to the docs, do not improvise.
- Go milestone by milestone (J0 → J5). Do not start a milestone before the previous one's criteria are green.
- No hand-written cryptographic primitive: only @noble/* and age-encryption in TypeScript, PyNaCl and pyrage in Python. No Math.random for keys or nonces (crypto.getRandomValues).
- Exception (approved, docs/proposals/0005-persistent-session.md): WebCrypto with **non-extractable** keys may be used in `apps/web` for local device-binding only (wrapping local secrets so that they only open on this device). Nothing shared, synced or part of the format may use it.
- No secret, key or decrypted content in logs, including in debug.
- packages/core and packages/crypto import neither the DOM nor fetch; all I/O goes through StorageAdapter and Notifier.
- Every format change bumps the version and adds test vectors; old vectors stay readable. Format v1 lives on as a read-only reader (`packages/core/src/v1`, `python/src/strandbox/v1`) with its vectors in `test-vectors/v1/`: do not change either.
- Before using a Dropbox, Google or Proton API, check the current official documentation and cite the URL in the PR. Do not guess an endpoint or a field.
- Points marked "to verify" in the spec are verified and documented before being implemented.
- Tests: pnpm test must pass before any commit; add a failing test before every bug fix.

## Kernel vs domain

- The kernel (`packages/crypto`, `packages/core`, Python `strandbox`) must never reference a domain concept such as "task". It is generic over a Y.Doc described by an `AppSpec` (`id`, `schema`, `roots`) and only reserves the `settings` root.
- A domain (`packages/tasks`, Python `strandbox_tasks`) contains a schema, its operations and its views — no crypto, no storage, no sync.
- Any kernel change must keep the test-only `kvnotes` domain passing in both languages.
- Authorization lives in the membership function, not in the UI: a list has one owner; only owner-signed `remove`, `rotate` and `transfer` entries have effect, and clients report the others.

## Conventions

- Everything public-facing is in English: docs, code comments, test names, error messages, CLI help, commit messages.
- Error messages are part of the cross-language contract where tests compare them (sync issues `reason`): keep TypeScript and Python strings identical.
- Test commands: `pnpm test` (root) and `cd python && uv run pytest`. Also `pnpm typecheck`, `pnpm lint`, `cd python && uv run ruff check . && uv run ruff format --check .`.
- Format decisions taken so far: docs/FORMAT.md § 13 and docs/proposals/; status and open issues: REPORT.md.
- A format change starts as a proposal in docs/proposals/ and an update of docs/FORMAT.md, then failing tests, then code.
- The membership computation (`computeMembership` / `compute_membership`) must stay a pure function of the set of entries, identical in both languages; any change needs the order-independence property tests to pass.
- Storage differences are expressed as adapter capabilities (`attestation`, `access_list`, `create_only`), never by testing a provider name. `LocalDirAdapter` / `MemoryAdapter` are the test doubles; `SyncedDirAdapter` is the real synced-folder adapter (Python).
