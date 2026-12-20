# Strandbox file format — version 2

> This document is **authoritative** for the file format. Version 1 is frozen and described in [FORMAT-v1.md](FORMAT-v1.md); clients can still read v1 lists but only write v2. The original design spec is [SPEC.md](SPEC.md) (historical). Decisions and divergences are listed in § 13; the motivation for v2 is in [proposals/0001-membership-hardening.md](proposals/0001-membership-hardening.md).
> The two implementations (TypeScript `packages/*`, Python `python/`) are locked together by the vectors in `test-vectors/` (§ 12).

Strandbox has two layers:

- the **kernel** (§ 1–10) knows nothing about what a list contains: identities, members, epochs, key wrapping, signed hash-chained logs, and applying encrypted Yjs updates to a `Y.Doc`;
- a **domain** (§ 11) defines what lives in that `Y.Doc`. A list declares its domain in `list.json` (`app`), and a client refuses a list whose domain or schema version it does not know.

"List" below means "one shared, encrypted Strandbox document", whatever its domain. A list is **one shared folder**.

## 1. Conventions

| Item | Rule |
|---|---|
| Text | UTF-8, no BOM. |
| Base64 | RFC 4648 standard **with** padding (`b64`). |
| Base32 | RFC 4648, **lowercase, no padding** (`b32`). |
| Hex | lowercase. |
| Timestamps `ts` / `added` / `created` | ISO 8601 UTC to the second, `YYYY-MM-DDTHH:MM:SSZ`. Informational only. |
| Canonical JSON | **JCS (RFC 8785)**, safe integers only (\|n\| ≤ 2⁵³−1), no floats. |
| JSONL | one line = `JCS(object)` + `"\n"`. A non-canonical line, or a trailing remainder without `"\n"`, is invalid. |
| Line hash | `lh(line) = hex(SHA-256(bytes of the line without "\n"))`. |
| Tagged hash | `H2(tag, obj) = SHA-256(UTF8("strandbox/v2/" + tag + "\n") \|\| JCS(obj))`. |
| Head | `[seq, hash]`: the `seq` and line hash of the last line of a JSONL file as seen by someone; `[0, genesis]` for an empty or absent file (§ 9.2). |
| Randomness | `crypto.getRandomValues` (TS), libsodium `randombytes` (Python). |

## 2. Identifiers

| Identifier | Definition | Example |
|---|---|---|
| `member-id` | `b32(SHA-256(member ed25519_pub)[0:15])` — 24 characters | `cms3qugcq4mrn2xcapyo7q6i` |
| `device-id` | `"d_" + b32(SHA-256(device ed25519_pub)[0:10])` — 18 characters | `d_cms3qugcq4mrn2xc` |
| `list_id` | `b32(16 random bytes)` — 26 characters | |
| `epoch-id` | `"e_" + b32(H2("epoch", desc)[0:20])` — 34 characters, see § 8.1 | |
| `key-id` | `"k_" + b32(SHA-256(UTF8("strandbox/v2/key-id\n") \|\| key)[0:10])` — 18 characters | |
| ntfy topic | `b32(16 random bytes)`, regenerated at each epoch | |
| app id | `^[a-z][a-z0-9._-]{0,63}$` | `tasks` |

`member-id`, `device-id`, `epoch-id` and `key-id` are **verifiable**: a reader recomputes them and refuses any object whose name or field does not match.

## 3. Folder layout

```
<list>/
  list.json                                 manifest signed by the creator               (write-once)
  members/<member-id>.json                  a member's public document                    (rewritten by that member only)
  keys/<epoch-id>/<key-id>/<member-id>.age  a key of that epoch, wrapped for this member  (write-once)
  membership/<device-id>.jsonl              signed invite/admit/remove/merge log          (appended by this device only)
  log/<device-id>.jsonl                     operations and checkpoints                    (appended by this device only)
  snapshots/<device-id>.json                (not implemented)
```

**Write discipline.** Write-once files are written with the storage adapter's **create-only** mode (the write fails if the path exists; Dropbox `mode: add` without autorename, Drive create with a precondition) and are never overwritten. If a create-only write of a key file fails because the path exists, the writer treats it as done: the path is derived from the key itself, so the file can only hold the same key. Append-only files are rewritten by their owner with the provider's revision check (`ifRev`), always as a byte extension of the previous content, except for repair (§ 10.3).

No path is ever written by two clients with different meaningful content; that is what removes the v1 conflict on `keys/<epoch>/<member-id>.age`.

## 4. Signatures

All signatures are Ed25519 (RFC 8032) over a message with domain separation:

```
message = UTF8("strandbox/v<n>/" + kind + "\n") || JCS(object without its "sig" key)
sig     = b64(Ed25519(key, message))
```

| `kind` | `n` | Object | Signing key |
|---|---|---|---|
| `list` | 2 | `list.json` | creator's identity |
| `member` | 1 | `members/<id>.json` (unchanged from v1) | member's identity |
| `membership` | 2 | `membership/` entry | identity of the author (`by`) |
| `listkey` | 2 | key envelope (§ 7) | identity of the wrapper (`by`) |
| `log` | 2 | `log/` line | device key |

## 5. `list.json`

```json
{"app":{"id":"tasks","schema":1},"created":"2026-12-19T10:00:00Z","creator":"<member-id>","format":"strandbox",
 "list_id":"<list_id>","name":{"ct":"<b64>","kid":"<key-id>","nonce":"<b64 24 B>"},"sig":"<b64>","v":2}
```

- `format` must be `"strandbox"`. `v = 2` is this document; `v = 1` is opened by the read-only v1 reader; anything else is refused.
- `app`: `id` and `schema` (integer ≥ 1), covered by the signature. A client opens a list only with the `{id, schema}` it implements; otherwise it refuses ("unknown application" / "unsupported schema") **before writing anything**.
- `name`: XChaCha20-Poly1305 under the genesis-epoch key named by `kid`, AAD = `UTF8("strandbox/v2/list-name\n" + list_id)`.
- The `list` signature is verified with `ed25519_pub` from `members/<creator>.json`. The creator is the root of trust for membership.

## 6. `members/<member-id>.json`

Unchanged from v1 (`"v": 1`, signature kind `member` with `n = 1`):

```json
{"accounts":[{"account_id":"dbid:AAH...","email":"alice@example.com","provider":"dropbox"}],
 "age_recipient":"age1...","devices":[{"added":"2026-12-19T10:00:00Z","device_id":"d_...","ed25519_pub":"<b64>"}],
 "ed25519_pub":"<b64>","sig":"<b64>","v":1}
```

Validation: `member-id(ed25519_pub)` = file name; `age_recipient` starts with `age1` and not `age1pq`; every `device_id` = `device-id(ed25519_pub)`; valid signature.

## 7. Keys: `keys/<epoch-id>/<key-id>/<member-id>.age`

An age v1 file (X25519 recipient, binary format) whose plaintext is the JCS of:

```json
{"by":"<wrapper member-id>","epoch":"<epoch-id>","key":"<b64 32 B>","kid":"<key-id>","list_id":"…","member":"<recipient member-id>","sig":"…","v":2}
```

Acceptance: `list_id`, `epoch`, `kid`, `member` match the list and the path; `kid = key-id(key)`; valid `listkey` signature by `by`; `by ∈ members(epoch)` (§ 8.2).

- **An epoch may have several keys.** Any member of an epoch may publish a candidate key for it (normally only the member who created the epoch does). Every accepted candidate is a valid key of the epoch; each log line names the key it uses (`kid`, § 9.1).
- **Writers use the lowest `key-id`** (byte order of the string) among the accepted candidates they hold for the current epoch. Two members who publish candidates concurrently therefore converge on one key without coordination, and lines written under the other candidate in the meantime stay readable.
- **Top-up.** A member who holds a candidate key of an epoch wraps it for any member of that epoch who has no file for that `key-id` (this also covers a creator that crashed between writing its entry and its key files).
- **Admission** (decision pending snapshots): the admitting member wraps, for the new member, every key it holds of **every epoch**, so the new member can rebuild the document from the logs. A new member therefore reads the whole history.

## 8. `membership/<device-id>.jsonl`

### 8.1 Entries and epochs

Each line has the common fields `v` (= 2), `seq`, `prev`, `ts`, `epoch`, `by`, `op`, `sig`, plus exactly the fields of its `op`:

| `op` | Extra fields | Meaning |
|---|---|---|
| `invite` | `provider`, `email` | the folder was shared with this account |
| `admit` | `member` | `member` joins `epoch` |
| `remove` | `member`, `seen`, `cutoff` | creates a new epoch without `member` |
| `merge` | `parents` | declares the merge epoch of `parents` |

- `seen` (remove): map `device-id → head` of **every** `membership/` file the author had accepted when writing the entry (its own file's head is the entry's `seq − 1`).
- `cutoff` (remove): map `device-id → head` of the `log/` file of **every device of the removed member**, as accepted by the author.
- `parents` (merge): at least two distinct epoch ids, sorted.
- Chain rules: § 9.2 with `kind = "membership"`. `by` must exist in `members/` and list the `device-id` of the file name.

**Epochs are content-addressed.** With `desc` the JCS object below, `epoch-id = "e_" + b32(H2("epoch", desc)[0:20])`:

| Epoch | `desc` | Parents |
|---|---|---|
| genesis | `{"kind":"genesis","list_id":L}` | none |
| created by a `remove` entry | `{"entry":lh(entry line),"kind":"remove","list_id":L,"parent":entry.epoch}` | `entry.epoch` |
| merge | `{"kind":"merge","list_id":L,"parents":[...sorted]}` | `parents` |

For a `merge` entry, `epoch` must equal the merge epoch id of its `parents`. The id of a merge epoch does not depend on who declares it: two members who merge the same epochs concurrently declare **the same epoch**.

### 8.2 Membership state (deterministic)

The state is the least fixed point of the following rules over all chain-valid entries; it does not depend on the order in which files or lines are read.

1. The genesis epoch exists; `base(genesis) = {creator}`, `removed(genesis) = ∅`.
2. `members(E) = base(E) ∪ {m : an accepted "admit" of m at E}`.
3. An entry `e` with `op ≠ merge` is **accepted** iff `e.epoch` exists and `e.by ∈ members(e.epoch)`; an `admit` is additionally ignored if its `member ∈ removed(e.epoch)` (a removed member cannot be re-admitted).
4. An accepted `remove` entry `r` creates the epoch `E' = id(r)` with parent `P = r.epoch`:
   - `removed(E') = removed(P) ∪ {r.member}`;
   - `base(E') = (base(P) ∪ {m : accepted "admit" of m at P that is within r.seen}) \ {r.member}`, where an entry from device `d` with sequence `s` is *within* `r.seen` iff `s ≤ r.seen[d][0]` (missing `d` counts as 0), or `d` is `r`'s own device and `s < r.seq`.
5. A `merge` entry `g` is accepted iff all its parents exist, `g.epoch` is their merge id and `g.by ∈ ⋂ members(parent)`. It creates the epoch `M` with `base(M) = ⋂ members(parent)` and `removed(M) = ⋃ removed(parent)`. The intersection applies **the union of all removals**, and drops anyone who was admitted on one side only (they are re-admitted in `M` by the normal admission check).

Because epoch ids are hashes of their causes, the epochs form a DAG and rules 1–5 are monotone: accepting more entries never invalidates an accepted one.

### 8.3 Late removals by a removed member, and seniority

A removed member who still has write access to the folder can append entries at an epoch where it was still a member. Rule 4 already keeps its late `admit` entries out of the new epoch (they are not within `seen`). Its late `remove` entries would create sibling epochs; they are **voided** as follows.

**Seniority.** `depth(creator) = 0`; `depth(m) = 1 + min depth(author)` over the accepted `admit` entries of `m` (any epoch). Member `a` is *senior* to `b` iff `(depth(a), a) < (depth(b), b)` (depth first, then the member ids as strings). Seniority cannot be changed by the member itself after it joined.

For two `remove` entries `e` and `r` (different entries): `r` **cuts** `e` iff

- `r.member = e.by` (r removes the author of e), and
- `e` is not within `r.seen` (the author of r had not seen e), and
- not (`e.member = r.by` and `e.by` is senior to `r.by`).

The last condition is the **mutual removal** case (A removes B while B removes A): the two entries cannot be told apart from a retaliation written afterwards, and the declarations (`seen`, `cutoff`) of the two sides cannot both be trusted, so exactly one side must win and it must not be choosable by the loser: **the senior member's removal stands and the junior's is void**.

```
valid = ∅, void = ∅
repeat
  for every undecided remove entry e:
    C = { r not in void : r cuts e }
    if C = ∅              → e becomes valid
    else if C ∩ valid ≠ ∅ → e becomes void
  if nothing changed and some entries are undecided:
    the undecided entry whose author is most senior becomes valid
    (same author: lowest device id, then lowest seq)
until every entry is decided
```

An epoch is **ignored** iff it was created by a void entry or has an ignored parent. Ignored epochs never become current, lines written at them are not accepted (§ 9.3), and the `cutoff` of a void entry is not applied.

Consequences, all deliberate:

- a removed member cannot remove third parties afterwards, and cannot undo or answer the removal by a senior;
- a **concurrent** removal of a third party by a member who is being removed at the same time is void too (it is indistinguishable from a late one); the remaining members redo it if they want it;
- a senior member can always answer a junior's removal with a removal that wins. In particular **the creator cannot be removed against its will by protocol alone**; removing a senior relies on the provider-side `unshare`;
- the "nothing changed" branch only fires for a ring of three or more members each removing the next one concurrently.

### 8.4 Current epoch and merge rule

- The **heads** are the non-ignored epochs that are not a parent of another non-ignored epoch.
- One head: it is the **current epoch**. `active members = members(current)`.
- Several heads (concurrent removals): there is no current epoch until a merge epoch exists. **Any client that is in `⋂ members(heads)` and observes several heads, before it writes anything else, appends a `merge` entry whose parents are all the heads it sees**, then publishes a candidate key for the merge epoch (§ 7).

**Convergence.** Let all clients have read the same set of files and let no new `remove` entry be written. (a) They compute the same epochs, member sets, void set and heads, because § 8.2–8.3 are a function of the set of entries. (b) If there are several heads `Hs`, every client that merges declares `merge(Hs)`, the same epoch id; after it, `Hs` are parents and the only head is `merge(Hs)`, so no further merge happens. (c) If clients merged different head sets because they had seen different entries, each such merge is a head and (b) applies again; every merge strictly reduces the number of heads among the epochs known at that time, and new heads only appear with new `remove` entries, so the process terminates. (d) Concurrent candidate keys for the same epoch are all valid and writers pick the lowest `key-id` (§ 7), so key material converges without another epoch.

### 8.5 Admission (checked by the admitting member)

For a `members/<id>.json` whose member is not in `members(current)` and not in `removed(current)`: valid signature; an account declared for the list's provider; the file's `modifiedBy.accountId` = the declared `account_id` (and `modifiedBy.email`, when provided, = the declared email, case-insensitive); an accepted `invite` entry for that provider and email whose author is in `members(current)`. The admitting member then writes the key files (§ 7), then an `admit` entry at the current epoch.

### 8.6 Removal (performed by the removing member)

After merging if needed (§ 8.4): provider `unshare`; append the `remove` entry with `seen` and `cutoff`; publish a key for the new epoch to `base(new epoch)`; regenerate the ntfy topic.

## 9. `log/<device-id>.jsonl`

### 9.1 Lines

Operation line — exactly these fields:

```json
{"ct":"<b64>","epoch":"<epoch-id>","kid":"<key-id>","nonce":"<b64 24 B>","prev":"<hex 64>","seq":1,"sig":"<b64>","t":"op","ts":"…","v":2}
```

- `ct = XChaCha20-Poly1305(key[kid], nonce, payload, AAD)`, `AAD = UTF8("strandbox/v2/log-aad\n") || JCS({"device":<device-id>,"epoch":…,"kid":…,"list_id":…,"seq":…})`.
- `payload` = a Yjs **v1** update for **one** non-empty transaction.

Checkpoint line — exactly these fields, nothing encrypted:

```json
{"heads":{"log":{"<device-id>":[12,"<hex>"]},"membership":{"<device-id>":[3,"<hex>"]}},"prev":"<hex 64>","seq":2,"sig":"<b64>","t":"cp","ts":"…","v":2}
```

`heads` are the heads of every `log/` and `membership/` file the device has accepted, its own files included (its own `log/` head is the line before the checkpoint). A device **must** write a checkpoint before its next operation line whenever the `membership` heads it has accepted differ from those of its last checkpoint, and **should** write one from time to time otherwise (the implementations do so every 16 operation lines when any head changed, and on request).

### 9.2 Chain validation (in order)

1. line = exact JCS of the object; expected fields and types; `v = 2`;
2. signature (device key for `log/`, identity of `by` for `membership/`);
3. strictly increasing `seq` (first ≥ 1, gaps allowed);
4. `prev` = line hash of the previous line; for the first line, `genesis = hex(SHA-256(UTF8("strandbox/v2/<kind>\n" + list_id + "\n" + device-id)))` with `kind` = `log` or `membership`.

At the first failure, **the line and the whole rest of the file are ignored** and an issue `{path, line, reason}` is reported (`line` starting at 1).

### 9.3 Acceptance of chain-valid lines

Let `d` be the device, `y` its owner. Lines are examined in order:

1. **Removal cutoff.** If `y` is removed by at least one non-void `remove` entry, let `c = max` over those entries of `cutoff[d][0]` (missing `d` counts as 0). A line with `seq > c` and every line after it are rejected, **whatever epoch they claim** (issue `beyond removal cutoff`). The maximum is used so that every line some remover had already accepted stays accepted by everyone.
2. A checkpoint line that passes 1 is accepted and becomes the device's *view* for the lines that follow.
3. An operation line `L` is **accepted** iff
   - `L.epoch` is a non-ignored epoch and `y ∈ members(L.epoch)` (otherwise the line waits: the membership it depends on may not have been read yet), and
   - **the author had not seen that epoch superseded**: no non-void accepted `remove` entry with `epoch = L.epoch`, and no accepted `merge` entry having `L.epoch` among its parents, is within the `membership` heads of the last checkpoint that precedes `L` in the file (same *within* test as § 8.2; with no checkpoint nothing is within). Otherwise the line alone is rejected (issue `stale epoch`), and
   - the key `L.kid` of `L.epoch` is held and decryption succeeds (a missing key makes the line and the rest wait; a decryption or Yjs failure is an issue and stops the file).

So a remaining member's line at an old epoch is accepted when it was written before its author saw the removal, even if it reaches the folder later, and is rejected once the author's own checkpoint shows it had seen the removal. An honest device never writes such a line: it switches to the new epoch, and the mandatory checkpoint of § 9.1 makes its view verifiable. Rules 1–3 can reject a line that was accepted before the removal was read; implementations then rebuild the `Y.Doc` from the accepted lines.

## 10. Kernel state

### 10.1 The Y.Doc

- The kernel reserves one root, **`settings`** (`Y.Map`): `name`, `ntfy_server`, `ntfy_topic`, `epoch` (the epoch id at which the topic was generated). A domain must not declare a root named `settings`.
- A domain declares its roots and their kinds (`map`, `array`, `text`) in its `AppSpec` (`id`, `schema`, `roots`).
- One operation = one transaction = one line. An empty transaction produces no line. Merging is delegated to Yjs.
- **Generic state view**: `{"settings": {...}, "<root>": ...}` with `Y.Text → string`, `Y.Array → list`, `Y.Map → object`, integral numbers as integers, serialized with JCS.

### 10.2 Local state: detecting truncation and divergence

Every client keeps, outside the shared folder, for each `log/` and `membership/` file: the raw bytes of the longest chain-valid content it has seen (which gives the last `seq` and line hash). At each sync, with `R` the remote content and `L` the local copy:

| Situation | Action | Issue `reason` |
|---|---|---|
| `R` extends `L` | validate the new lines, extend `L` | — |
| `R` is a strict prefix of `L` | keep using `L` | `file truncated` |
| neither is a prefix of the other | keep using `L`, ignore `R` | `chain diverged` |
| the file is gone | keep using `L` | `file missing` |

A client without a local copy (new device) relies on **checkpoints**: for every head `[seq, hash]` attested by an accepted checkpoint, if the file it has ends before `seq` it reports `file truncated`; if it has a line `seq` with another hash, or no line `seq` while later lines exist, it reports `chain diverged`. A checkpoint thus makes a truncation provable to third parties. Detection never blocks: the client keeps serving every line it holds.

### 10.3 Repair

- **By the owner (automatic).** A device that finds its own file truncated, diverged or missing rewrites it from its local copy (with the provider's revision check), and reports the issue. If the remote file extends the local copy, the device adopts the remote lines instead.
- **By another member (explicit only).** Another member holding the verbatim signed lines **may** republish them, but only as an explicit action, only when the remote file is a strict prefix of its copy (truncated or missing — never diverged), and with the revision check. It is never done automatically: automatic republication would turn every file into a multi-writer file, where two helpers and the returning owner race and a whole-file rewrite can drop the owner's newer lines. Explicit restoration is safe for integrity because the lines are signed and chained, so whoever uploads them cannot alter them.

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

- `taskId`: ULID (48 bits of ms time + 80 random bits, Crockford base32, 26 characters).
- Operations: `create`, `set`, `done`, `delete`. Setting a field to its current value is ignored (no line). `delete` = `deleted: true`; the Y.Map is never removed. `order` defaults to the task's ULID.

### 11.2 `kvnotes` (schema 1) — test-only

A minimal second domain that exists only in the test suites to prove the kernel is generic: roots `entries: map<string, string>` and `journal: array<string>`.

## 12. Test vectors (`test-vectors/`)

| Path | Content |
|---|---|
| `v1/` | the frozen version-1 vectors, byte-identical to their original publication; read by the v1 readers of both implementations |
| `v2/primitives.json` | epoch ids, key id, tagged hashes, an operation line, a checkpoint line, the four membership entries, a manifest, a key envelope — produced by TS, rebuilt **byte for byte** by Python (signature and decryption only where a random nonce or age is involved) |
| `v2/lists/ts-written/`, `v2/lists/py-written/` | complete `tasks` lists including two concurrent removals, the merge epoch, a removed member's post-cutoff lines and a stale-epoch line; each is read by both implementations with the same state, epoch, members and issues |
| `v2/lists/tampered/` | `ts-written` with one log line altered |
| `v2/lists/kv-ts-written/`, `v2/lists/kv-py-written/` | `kvnotes` lists (second domain) |
| `*/lists/*.expected.json` (v2), `*.expected-state.json` (v1) | expected state, current epoch, active members and issues |
| `*/lists/*.secrets.json` | **test** identities of the readers — never reuse |

The `.meta/` directory inside each frozen list is not part of the format (simulated ACL and `modifiedBy` of the local-directory test adapter).

Regenerating v2 vectors (only when the format changes, bumping `v`): `pnpm --filter @strandbox/simulation gen:vectors`, then `cd python && uv run python scripts/gen_vectors.py`. v1 vectors are never regenerated.

## 13. Decisions

Decisions 1–16 of version 1 are in [FORMAT-v1.md § 13](FORMAT-v1.md); those that still apply unchanged: domain separation of signatures (1), AAD of line encryption (2), genesis bound to list and device (3), signed key envelope (4), signed `list.json` with `app` (5), X25519-only recipients (9), no re-admission (10), BIP39 recovery phrase (12), KEK and `identity.enc` (13, 14, identity strings stay `strandbox/v1/...`), kernel/domain split (15).

| # | Topic | v2 decision | Reason |
|---|---|---|---|
| 17 | Shape of a list | still **one shared folder**. Per-member folders, and MLS over a relay for large groups, are possible later format versions | see proposal 0001 |
| 18 | Epoch identity | content hash of the epoch's cause instead of an integer (§ 8.1) | concurrent removals can no longer claim the same epoch number |
| 19 | Key files | `keys/<epoch-id>/<key-id>/<member-id>.age`, create-only, several keys per epoch, lowest `key-id` for writing (§ 7) | no path is written with two different contents; concurrent key publication converges without coordination |
| 20 | Concurrent removals | sibling epochs, then a merge epoch whose id depends only on its parents; member set = intersection of the parents' members = union of removals (§ 8.2, § 8.4) | deterministic, coordination-free, convergence argument in § 8.4 |
| 21 | Membership per epoch | `members(E)` is computed along the epoch DAG; a `remove` entry commits to the membership heads it saw (`seen`) | a removed member's late `admit` cannot leak into later epochs |
| 22 | Late removals by a removed member; mutual removal | late removals are void; in a mutual removal the senior member wins (§ 8.3). This replaces the v1 rule "both removals apply" | bounds what a removed member with leftover write access can do. "Both apply" was unsafe: the retaliating side chooses its own `seen`/`cutoff`, and could use them to drop every other member or every line of its remover. A non-grindable order is needed; seniority gives one, at the price of a soft hierarchy (the creator cannot be removed by protocol alone). An explicit owner role remains an open question |
| 23 | Removal cutoff for `log/` | per-device `[seq, hash]` in the `remove` entry; maximum over concurrent removals (§ 9.3) | a removed member cannot add lines at any epoch; using the maximum never un-accepts a line a remover had accepted |
| 24 | Old-epoch lines of remaining members | accepted unless the author's own checkpoint shows it had seen the epoch superseded (§ 9.3) | "had not seen the removal" becomes verifiable; a member that hides its view is not prevented from writing at an old epoch (it is a trusted member, and the key it uses is known to the removed member — see proposal) |
| 25 | Truncation and deletion | detected (local copy, checkpoints), not prevented; owner repairs automatically; others restore only explicitly and only prefix-extending (§ 10) | a shared folder cannot enforce per-file write rights; see § 10.3 for why non-owner repair is not automatic |
| 26 | History for new members | a new member receives every key of every epoch (§ 7) | kept from v1 (decision 7) **pending snapshots**: without them a new member cannot rebuild the document; consequence: it reads the whole history, deleted content included |
| 27 | Member documents | unchanged from v1 | not affected by the three issues; rolling a member document back to an older signed version is not detected yet (open) |
| 28 | v1 lists | read-only: opened by the v1 reader, never written, no in-place upgrade | keeps old vectors readable at the cost of a frozen copy of the v1 reader |
