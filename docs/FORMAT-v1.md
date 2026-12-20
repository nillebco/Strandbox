# Strandbox file format — version 1 (frozen)

> **Superseded by [FORMAT.md](FORMAT.md) (version 2).** Version 1 is frozen: clients read v1 lists (read-only) so the v1 test vectors stay valid, and never write them. This document is kept as the reference for that reader.
> The two implementations (TypeScript `packages/*`, Python `python/`) are locked together by the vectors in `test-vectors/` (§ 12).

Strandbox has two layers:

- the **kernel** (§ 1–10) knows nothing about what a list contains: identities, members, epochs, key wrapping, signed hash-chained logs, and applying encrypted Yjs updates to a `Y.Doc`;
- a **domain** (§ 11) defines what lives in that `Y.Doc`. The reference domain is `tasks`. A list declares its domain in `list.json` (`app`), and a client refuses a list whose domain or schema version it does not know.

The word "list" below means "one shared, encrypted Strandbox document", whatever its domain.

## 1. Conventions

| Item | Rule |
|---|---|
| Text | UTF-8, no BOM. |
| Base64 | RFC 4648 standard **with** padding (`b64`). |
| Base32 | RFC 4648, **lowercase, no padding** (`b32`). |
| Hex | lowercase. |
| Timestamps `ts` / `added` / `created` | ISO 8601 UTC to the second, `YYYY-MM-DDTHH:MM:SSZ`. Informational only. |
| Canonical JSON | **JCS (RFC 8785)**. The format only uses safe integers (\|n\| ≤ 2⁵³−1): any float is refused, which removes number-serialization differences between implementations. |
| JSONL | one line = `JCS(object)` + `"\n"`. A non-canonical line, or a trailing remainder without `"\n"`, is invalid. |
| Randomness | `crypto.getRandomValues` (TS), libsodium `randombytes` (Python). |

## 2. Identifiers

| Identifier | Definition | Example |
|---|---|---|
| `member-id` | `b32(SHA-256(member ed25519_pub)[0:15])` — 24 characters | `cms3qugcq4mrn2xcapyo7q6i` |
| `device-id` | `"d_" + b32(SHA-256(device ed25519_pub)[0:10])` — 18 characters | `d_cms3qugcq4mrn2xc` |
| `list_id` | `b32(16 random bytes)` — 26 characters | `xe7tmtpevriojvsi52n7ewkydm` |
| ntfy topic | `b32(16 random bytes)`, regenerated at each epoch | |
| app id | `^[a-z][a-z0-9._-]{0,63}$` | `tasks` |

`member-id` and `device-id` are **verifiable**: a reader recomputes the hash of the public key and refuses the document if the file name or the field does not match.

## 3. Folder layout

```
<list>/
  list.json                       manifest signed by the creator (format, app, list_id, encrypted name)
  members/<member-id>.json        a member's public document (written by that member only)
  keys/<epoch>/<member-id>.age    list key of the epoch, wrapped with age for this member
  membership/<device-id>.jsonl    signed invite/admit/remove log (written by this device)
  log/<device-id>.jsonl           operations log (encrypted Yjs updates)
  snapshots/<device-id>.json      (v2, not implemented)
```

No file is written by two clients, except `keys/<epoch>/<member-id>.age` in case of concurrent removals (§ 13).

## 4. Signatures

All signatures are Ed25519 (RFC 8032, deterministic) over a message **with domain separation**:

```
message = UTF8("strandbox/v1/" + kind + "\n") || JCS(object without its "sig" key)
sig     = b64(Ed25519(key, message))
```

| `kind` | Object | Signing key |
|---|---|---|
| `list` | `list.json` | creator's identity |
| `member` | `members/<id>.json` | member's identity |
| `membership` | `membership/` entry | identity of the author (`by`) |
| `listkey` | list-key envelope (§ 7) | identity of the wrapper (`by`) |
| `log` | `log/` line | device key |

## 5. `list.json`

```json
{"app":{"id":"tasks","schema":1},"created":"2026-12-19T10:00:00Z","creator":"<member-id>","format":"strandbox",
 "list_id":"<list_id>","name":{"ct":"<b64>","epoch":1,"nonce":"<b64 24 B>"},"sig":"<b64>","v":1}
```

- Opening is refused if `format ≠ "strandbox"` or `v ≠ 1`.
- `app` names the domain: `id` (see § 2) and `schema` (integer ≥ 1). It is covered by the creator's signature. **Kernel check:** a client opens a list only with the `{id, schema}` it implements; otherwise it refuses with an explicit error ("unknown application" / "unsupported schema") **before writing anything** to the folder.
- `name`: XChaCha20-Poly1305, list key of epoch 1, AAD = `UTF8("strandbox/v1/list-name\n" + list_id)`.
- The `list` signature is verified with `ed25519_pub` from `members/<creator>.json`. The creator is the root of trust for admissions.

## 6. `members/<member-id>.json`

```json
{"accounts":[{"account_id":"dbid:AAH...","email":"alice@example.com","provider":"dropbox"}],
 "age_recipient":"age1...","devices":[{"added":"2026-12-19T10:00:00Z","device_id":"d_...","ed25519_pub":"<b64>"}],
 "ed25519_pub":"<b64>","sig":"<b64>","v":1}
```

Validation: `v = 1`; `member-id(ed25519_pub)` = file name; `age_recipient` starts with `age1` (post-quantum age recipients `age1pq…` are refused, see § 13); every `device_id` = `device-id(ed25519_pub)`; valid `member` signature.
A member adds a device by rewriting their document (concurrency control with `ifRev`).

## 7. `keys/<epoch>/<member-id>.age`

An age v1 file (X25519 recipient `age1…`, binary non-armored format) whose plaintext is:

```json
{"by":"<wrapper member-id>","epoch":2,"key":"<b64 32 B>","list_id":"…","member":"<recipient member-id>","sig":"…","v":1}
```

serialized with JCS and signed (`listkey`) by the wrapper's identity. On read: `list_id`, `epoch` and `member` must match, and `by` must be an admitted member not removed at that epoch (`epoch < removedAt(by)`). Without this signature, any account with access to the folder could substitute a key it knows (§ 13).

## 8. `membership/<device-id>.jsonl`

Each line:

```json
{"by":"<member-id>","email":"bob@example.com","epoch":<current epoch>,"op":"invite","prev":"<hex>","provider":"dropbox","seq":1,"sig":"…","ts":"…","v":1}
{"by":"…","epoch":1,"member":"<member-id>","op":"admit","prev":"…","seq":2,"sig":"…","ts":"…","v":1}
{"by":"…","epoch":1,"member":"<member-id>","new_epoch":2,"op":"remove","prev":"…","seq":3,"sig":"…","ts":"…","v":1}
```

- Exact fields per `op` (any extra or missing field invalidates the line).
- Chain: same rules as `log/` (§ 9.2), genesis `kind = "membership"`.
- `by` must exist in `members/` and list the `device-id` of the file name; `membership` signature by the identity of `by`.
- `remove.new_epoch > epoch`.

### 8.1 Membership state (deterministic)

1. `admitted` = fixed point starting from `{creator}`: an `admit` entry is valid if its author is admitted and not removed at its epoch.
2. `removedAt[m]` = min of `new_epoch` over the valid `remove` entries targeting `m`.
3. An entry by member `x` is valid if `x ∈ admitted` and (`x` is not removed or `entry.epoch < removedAt[x]`). Consequence: two concurrent cross-removals both apply.
4. `current epoch` = max(1, `new_epoch` of valid `remove` entries). `active = admitted \ dom(removedAt)`.
5. A removed member cannot be re-admitted (v1).

### 8.2 Admission (checked by the admitting member)

For a `members/<id>.json` with no wrap: valid signature; an account declared for the list's provider; the file's `modifiedBy.accountId` = the declared `account_id` (and `modifiedBy.email`, when provided, = the declared email, case-insensitive); a valid `invite` entry for that provider and email. The admitting member then writes `keys/<e>/<id>.age` **for every epoch whose key it holds** (§ 13), then an `admit` entry.

## 9. `log/<device-id>.jsonl`

### 9.1 Line

```json
{"ct":"<b64>","epoch":1,"nonce":"<b64 24 B>","prev":"<hex 64>","seq":1,"sig":"<b64>","ts":"2026-12-19T10:00:00Z","v":1}
```

Exactly these 8 fields.

- `ct = XChaCha20-Poly1305(list key[epoch], nonce, payload, AAD)` (libsodium IETF construction, 16-byte tag at the end).
- `AAD = UTF8("strandbox/v1/log-aad\n") || JCS({"device":<device-id>,"epoch":e,"list_id":<list_id>,"seq":s})`.
- `payload` = a Yjs **v1** update (Yjs `update` event / `encodeStateAsUpdate`, pycrdt `observe` / `get_update`) for **one** non-empty transaction.
- `sig` = the device's `log` signature.

### 9.2 Chain and validation (in order)

1. line = exact JCS of the object; expected fields and types; `v = 1`;
2. device signature (key read from the `members/` document that lists this `device-id`);
3. strictly increasing `seq` (first ≥ 1, gaps allowed);
4. `prev` = `hex(SHA-256(bytes of the previous line without "\n"))`; for the first line, `prev = hex(SHA-256(UTF8("strandbox/v1/log\n" + list_id + "\n" + device-id)))` (genesis bound to the list and the device);
5. non-decreasing `epoch` within a file.

At the first failure, **the line and the whole rest of the file are ignored** and the issue is reported (`{path, line, reason}`, `line` starting at 1). Then, for each valid line:

- author not admitted → the file is left pending (re-read later);
- author removed and `epoch ≥ removedAt` → line and rest ignored;
- key of the epoch missing → stop at this line, resume at the next sync;
- decryption failure or invalid Yjs update → issue, rest ignored.

Incremental read: the reader keeps a cursor `(offset, last_seq, prev, last_epoch)` per file and only validates the bytes after `offset` when the `rev` changes; a file shorter than `offset` is reported as "file truncated".

## 10. The Y.Doc: kernel part

- The kernel reserves one root, **`settings`** (`Y.Map`): `name`, `ntfy_server`, `ntfy_topic`, `epoch`. It writes it at creation and regenerates `ntfy_topic` at each new epoch. A domain must not declare a root named `settings`.
- A domain declares its own roots and their kinds (`map`, `array`, `text`) in its `AppSpec` (`id`, `schema`, `roots`).
- One operation = one transaction = one line. An empty transaction produces no line.
- `ts` plays no part in merging; merging is entirely delegated to Yjs.
- **Generic state view** (used to compare implementations): `{"settings": {...}, "<root>": ...}` for each declared root, with `Y.Text → string`, `Y.Array → list`, `Y.Map → object`, integral numbers normalized to integers (pycrdt/yrs reads Yjs numbers as floats), serialized with JCS.

## 11. Domains

### 11.1 `tasks` (schema 1) — `@strandbox/tasks`, `strandbox_tasks`

`app = {"id": "tasks", "schema": 1}`, roots: `tasks: map`.

```text
Y.Doc
  tasks: Y.Map<taskId, Y.Map>
           title: string · notes: Y.Text · done: boolean · due: ISO 8601 string | null
           priority: integer 0..3 · order: string · parent: taskId | null
           labels: Y.Array<string> · deleted: boolean
```

- `taskId`: ULID — 48 bits of time (ms) + 80 random bits, Crockford base32, 26 characters (e.g. `01KCV0YK5R04HMASW9NF6YY093`).
- Operations: `create`, `set`, `done`, `delete`. Setting a field to its current value is ignored (no line).
- `delete` = `deleted: true`; the Y.Map is never removed.
- `order` defaults to the task's ULID (chronological order); a real fractional index is deferred.
- Canonical state = the generic view of § 10: `{"settings": {...}, "tasks": {id: {fields}}}`.

### 11.2 `kvnotes` (schema 1) — test-only

A minimal second domain that exists only in the test suites (`packages/simulation/src/kv.ts`, `python/tests/kvnotes.py`) to prove the kernel is generic: roots `entries: map<string, string>` and `journal: array<string>`, operations put / remove / append.

## 12. Test vectors (`test-vectors/`)

| File | Content | Produced by | Checked by |
|---|---|---|---|
| `primitives.json` | JCS (non-ASCII keys, emoji, escapes), PRF salt, KEK (PRF and recovery), BIP39 phrases, identifiers, ULID, AEAD, signature, fingerprint, genesis hashes, 2 `log/` lines, 3 `membership/` entries, a `list.json` manifest, a `members/` document, an `identity.enc`, an age file | TS | TS + Python, **byte for byte** (signature and decryption only for the manifest, `identity.enc` and age, which use random nonces) |
| `age_py_to_ts.json` | age file produced by pyrage | Python | TS |
| `lists/ts-written/` | complete `tasks` list (3 members, cross admission, removal → epoch 2, soft delete, Unicode) | TS | TS + Python |
| `lists/py-written/` | same, written by the Python implementation | Python | TS + Python |
| `lists/tampered/` | `ts-written` with the 2nd line of one log altered | TS | TS + Python (same issues, same state) |
| `lists/kv-ts-written/`, `lists/kv-py-written/` | `kvnotes` lists (second domain) | TS / Python | TS + Python; also used to test the refusal of an unknown app |
| `lists/*.expected-state.json` | expected generic state (JCS) | | |
| `lists/*.secrets.json` | **test** identities of the readers — never reuse | | |

The `.meta/` directory inside each frozen list is not part of the format: it is how the local-directory test adapter stores the simulated ACL and `modifiedBy` attestation.

Excerpts (see `primitives.json`):

```
prf-salt = SHA-256("strandbox/v1/identity") = f37fd244f86cec05be1f253e4acd729c71e730c170fcbd830b37cbf19068d9d3
KEK(PRF = 0x01 × 32) = e46fca80e41614478ac8211ad05e4b6f5a30c9bc9dfd2d293cc42c852ab40ad7
device seed 0x22 × 32 → ed25519_pub = oJql9HpnWYAv+VX43C0qFKXJnSO+l/hkEn/5ODRVpPA=, device-id = d_cms3qugcq4mrn2xc
log genesis (list_id = "a"×26, d_cms3qugcq4mrn2xc) = 49eb622746412bc7771cd4d2f9ebc5b76cd9de57f8d9fcd655f75e8916d27975
line 1 (key 0x33 × 32, nonce 0x40 × 24, payload "payload-1") =
{"ct":"zJqxp/beyobE10j4vAcrFimyM0jD6KTqLA==","epoch":1,"nonce":"QEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBA","prev":"49eb622746412bc7771cd4d2f9ebc5b76cd9de57f8d9fcd655f75e8916d27975","seq":1,"sig":"rumsnOG4ZqhQ6yhXTgpH9qJst5sLVHuQy4vY/XitGrdcxIRAcaVjXiIgYQ0T/9Ww30i7cJxJAhlf9fisUzagCw==","ts":"2026-12-19T10:00:00Z","v":1}
```

Regenerating (only when the format changes, bumping `v`): `pnpm --filter @strandbox/simulation gen:vectors`, then `cd python && uv run python scripts/gen_vectors.py`. Old vectors must stay readable.

## 13. Divergences from and additions to the original spec

| # | Topic | v1 choice | Reason |
|---|---|---|---|
| 1 | Signature domain separation | prefix `strandbox/v1/<kind>\n` | one identity key signs several kinds of documents |
| 2 | AAD of line encryption | list + device + epoch + seq | prevents replaying a ciphertext in another list or position |
| 3 | `prev` of the first line | genesis hash bound to list and device | prevents copying a whole log elsewhere |
| 4 | Wrapped list key | signed JSON envelope (`listkey`) inside age | age does not authenticate the sender: key substitution would otherwise be possible |
| 5 | `list.json` | `creator`, `created`, `app` fields and a signature | root of trust for admissions; one kernel can host several domains |
| 6 | `membership` entries | `epoch`, `by`, `new_epoch` fields | deterministic computation of the state and the epoch |
| 7 | Admission | the admitting member wraps **every** epoch it holds | without snapshots (v2), an invitee cannot rebuild the Yjs state without the history |
| 8 | Non-decreasing epoch within a file | added rule | consistency of removals |
| 9 | `age_recipient` | X25519 only | pyrage 1.4 cannot read the hybrid post-quantum identities of age-encryption 0.3 |
| 10 | Re-admitting a removed member | forbidden | keeps the v1 state computation simple |
| 11 | Concurrent removals | both apply, but two clients can write `keys/<e>/<m>.age` for the same epoch with different keys | not resolved in v1 (the spec says "documented, not resolved") |
| 12 | Recovery phrase | English BIP39, 24 words, plain encoding of the 32 bytes (no BIP39 PBKDF2) | `@scure/bip39` / `mnemonic` |
| 13 | KEK | `HKDF-SHA256(ikm = PRF output, salt = empty, info = "strandbox/v1/kek", 32)`; recovery: `info = "strandbox/v1/recovery-kek"`; PRF input: `SHA-256("strandbox/v1/identity")` | details missing from the spec |
| 14 | `identity.enc` | `{v, nonce, ct, wraps[{kind: "prf"\|"recovery", credential_id?, nonce, ct}]}`: bundle encrypted with a random DEK (AAD `strandbox/v1/identity`), DEK wrapped by each KEK (AAD `strandbox/v1/identity-wrap\n<kind>\n<credential_id>`) | adding a passkey does not require re-encrypting the bundle |
| 15 | Kernel / domain split | the kernel reserves the `settings` root; the task schema is a domain (§ 11) | the same kernel can carry other shared documents |
| 16 | Naming | every `tasks-e2e/v1/...` string of the spec is `strandbox/v1/...`; `format` is `"strandbox"` | project name |
