# Strandbox file format — version 3

> This document is **authoritative** for the file format. Version 3 differs from version 2 only in where email addresses go (none in clear, [proposal 0006](proposals/0006-no-plaintext-emails.md)): v2 lists stay readable and writable and are upgraded in place by their owner (§ 8.7). Version 1 is frozen and described in [FORMAT-v1.md](FORMAT-v1.md); clients can still read v1 lists but never write them. The original design spec is [SPEC.md](SPEC.md) (historical). Decisions and divergences are listed in § 13; the motivation for v2 is in [proposals/0001-membership-hardening.md](proposals/0001-membership-hardening.md); storage capabilities and synced folders in [0002](proposals/0002-synced-folder-storage.md); Google Drive in [0003](proposals/0003-google-drive.md).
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
| JSONL | one line = `JCS(object)` + `"\n"`. A non-canonical line is invalid. A trailing remainder without `"\n"` is **not read yet**: it is neither accepted nor an anomaly (§ 9.2). |
| Line hash | `lh(line) = hex(SHA-256(bytes of the line without "\n"))`. |
| Tagged hash | `H2(tag, obj) = SHA-256(UTF8("strandbox/v2/" + tag + "\n") \|\| JCS(obj))`. |
| Head | `[seq, hash]`: the `seq` and line hash of the last line of a JSONL file as seen by someone; `[0, genesis]` for an empty or absent file (§ 9.2). |
| Randomness | `crypto.getRandomValues` (TS), libsodium `randombytes` (Python). |
| Email digest | `email-digest(list_id, email) = b64(HKDF-SHA256(ikm = UTF8(normalize(email)), salt = UTF8(list_id), info = "strandbox/v3/email-digest", L = 32))`; `normalize` strips ASCII whitespace (U+0009–U+000D, U+0020) at both ends and maps ASCII `A`–`Z` to `a`–`z`, nothing else. No email address is ever written in clear in a v3 list (§ 6, § 8.1). |
| Tags | v3 keeps every v2 tag and signature context (`strandbox/v2/…`, member documents `strandbox/v1/member`); the `v` field inside each object tells versions apart. New in v3: `strandbox/v3/email-digest`, `strandbox/v3/archive`. |

## 2. Identifiers

| Identifier | Definition | Example |
|---|---|---|
| `member-id` | `b32(SHA-256(member ed25519_pub)[0:15])` — 24 characters | `cms3qugcq4mrn2xcapyo7q6i` |
| `device-id` | `"d_" + b32(SHA-256(device ed25519_pub)[0:10])` — 18 characters | `d_cms3qugcq4mrn2xc` |
| `list_id` | `b32(16 random bytes)` — 26 characters | |
| `epoch-id` | `"e_" + b32(H2("epoch", desc)[0:20])` — 34 characters, see § 8.4 | |
| `key-id` | `"k_" + b32(SHA-256(UTF8("strandbox/v2/key-id\n") \|\| key)[0:10])` — 18 characters | |
| ntfy topic | `b32(16 random bytes)`, regenerated at each epoch | |
| `archive-id` | `"a_" + b32(SHA-256(bytes of the archive file)[0:16])` — 28 characters, see § 8.7 | |
| app id | `^[a-z][a-z0-9._-]{0,63}$` | `tasks` |

`member-id`, `device-id`, `epoch-id`, `key-id` and `archive-id` are **verifiable**: a reader recomputes them and refuses any object whose name or field does not match.

## 3. Folder layout

```
<list>/
  list.json                                 manifest signed by the creator               (write-once)
  members/<member-id>.json                  a member's public document                    (rewritten by that member only)
  keys/<epoch-id>/<key-id>/<member-id>.age  a key of that epoch, wrapped for this member  (write-once)
  membership/<device-id>.jsonl              signed membership log (§ 8)                   (appended by this device only)
  log/<device-id>.jsonl                     operations and checkpoints                    (appended by this device only)
  archive/<epoch-id>/<key-id>/<archive-id>.json  encrypted archive of plaintext-bearing v2 files (§ 8.7) (write-once)
  snapshots/<device-id>.json                (not implemented)
```

**Write discipline.** Write-once files are written with the storage adapter's **create-only** mode (the write fails if the path exists; Dropbox `mode: add` without autorename; Google Drive has no such mode and the adapter emulates it, see § 10.4 and proposal 0003) and are never overwritten. If a create-only write of a key file fails because the path exists, the writer treats it as done: the path is derived from the key itself, so the file can only hold the same key. Append-only files are rewritten by their owner with the provider's revision check (`ifRev`), always as a byte extension of the previous content, except for repair (§ 10.3).

No path is ever written by two clients with different meaningful content; that is what removes the v1 conflict on `keys/<epoch>/<member-id>.age`.

## 4. Signatures

All signatures are Ed25519 (RFC 8032) over a message with domain separation:

```
message = UTF8("strandbox/v<n>/" + kind + "\n") || JCS(object without its "sig" key)
sig     = b64(Ed25519(key, message))
```

| `kind` | `n` | Object | Signing key |
|---|---|---|---|
| `list` | 2 | `list.json` (`v` 2 or 3) | creator's identity |
| `member` | 1 | `members/<id>.json` (document `v` 1 or 2) | member's identity |
| `membership` | 2 | `membership/` entry (`v` 2 or 3) | identity of the author (`by`) |
| `listkey` | 2 | key envelope (§ 7) | identity of the wrapper (`by`) |
| `log` | 2 | `log/` line | device key |

## 5. `list.json`

```json
{"app":{"id":"tasks","schema":1},"created":"2026-12-19T10:00:00Z","creator":"<member-id>","format":"strandbox",
 "list_id":"<list_id>","name":{"ct":"<b64>","kid":"<key-id>","nonce":"<b64 24 B>"},"sig":"<b64>","v":3}
```

- `format` must be `"strandbox"`. `v = 3`: a list created in this version. `v = 2`: a list created in version 2, read and written by v3 clients with the v2 rules until its owner upgrades it (§ 8.7); `list.json` is write-once and keeps `v = 2` after the upgrade. `v = 1` is opened by the read-only v1 reader; anything else is refused.
- A list is **in v3 mode** if `list.json` has `v = 3`, or it holds a valid `upgrade` entry (§ 8.7), or its folder holds an `archive/` file. In v3 mode clients write only v3 forms (version 2 member documents, v3 entries); otherwise (a v2 list not upgraded yet) they write v2 forms so that v2 clients keep working.
- `app`: `id` and `schema` (integer ≥ 1), covered by the signature. A client opens a list only with the `{id, schema}` it implements; otherwise it refuses ("unknown application" / "unsupported schema") **before writing anything**.
- `name`: XChaCha20-Poly1305 under the genesis-epoch key named by `kid`, AAD = `UTF8("strandbox/v2/list-name\n" + list_id)`.
- The `list` signature is verified with `ed25519_pub` from `members/<creator>.json`. The creator is the root of trust for membership.

## 6. `members/<member-id>.json`

Version 2 (written in v3 mode; signature kind `member` with `n = 1`):

```json
{"accounts":[{"account_id":"dbid:AAH...","email_h":"<b64 32 B>","provider":"dropbox"}],
 "age_recipient":"age1...","devices":[{"added":"2026-12-19T10:00:00Z","device_id":"d_...","ed25519_pub":"<b64>"}],
 "ed25519_pub":"<b64>","sig":"<b64>","v":2}
```

- `email_h` = `email-digest(list_id, email)` of the account's email (§ 1). `account_id` is the provider's opaque account id; it must not be an email address.
- Version 1 (v2 mode only, and in archives) is identical except `accounts[] = {account_id, email, provider}` and `"v": 1`. Its digest, where needed, is `email-digest(list_id, email)`.
- A member replaces its version 1 document by a version 2 one the first time it syncs a list in v3 mode, by **removing the file and creating it again** (never an in-place overwrite, which would leave the plaintext in the provider's revision history, proposal 0006).

Validation (both versions): `member-id(ed25519_pub)` = file name; `age_recipient` is an age X25519 recipient, i.e. matches `^age1[02-9ac-hj-np-z]{58}$` (the bech32 alphabet has no `1`, so other recipient kinds such as `age1pq1…` never match; an X25519 recipient may itself start with `age1pq`); every `device_id` = `device-id(ed25519_pub)`; valid signature.

## 7. Keys: `keys/<epoch-id>/<key-id>/<member-id>.age`

An age v1 file (X25519 recipient, binary format) whose plaintext is the JCS of:

```json
{"by":"<wrapper member-id>","epoch":"<epoch-id>","key":"<b64 32 B>","kid":"<key-id>","list_id":"…","member":"<recipient member-id>","sig":"…","v":2}
```

Acceptance: `list_id`, `epoch`, `kid`, `member` match the list and the path; `kid = key-id(key)`; valid `listkey` signature by `by`; `by` is admitted (§ 8.2) and `by ∉ excluded(epoch)` (§ 8.4).

- **An epoch may have several keys.** Any member may publish a candidate key for an epoch (normally only the owner device that rotated does; a merge epoch gets one from each member that merged). Every accepted candidate is a valid key of the epoch; each log line names the key it uses (`kid`, § 9.1).
- **Writers use the lowest `key-id`** (byte order of the string) among the accepted candidates they hold for the current epoch. Two members who publish candidates concurrently therefore converge on one key without coordination, and lines written under the other candidate in the meantime stay readable.
- **Top-up.** A member who holds a candidate key of an epoch wraps it for any current member who has no file for that `key-id` (this also covers an owner device that crashed between writing its `rotate` entry and its key files).
- **Admission** (decision pending snapshots): the admitting member wraps, for the new member, every key it holds of **every epoch**, so the new member can rebuild the document from the logs. A new member therefore reads the whole history.

## 8. `membership/<device-id>.jsonl`

### 8.1 Roles and entries

A list has exactly **one owner**: its creator at first, then whoever ownership was transferred to. The intent is that the protocol owner is also the owner of the shared folder at the provider. The provider-side transfer is a separate client action that never changes the protocol rules: on Google Drive the client offers the folder's ownership (`pendingOwner`) after a `transfer` entry and the new owner accepts it ([proposal 0003](proposals/0003-google-drive.md) § 8); Dropbox: to verify.

| Action | Who |
|---|---|
| invite, admit, declare a merge epoch | any member |
| leave (remove oneself) | any member except the owner |
| remove another member, rotate the key, transfer ownership | **the owner only** |

Each line has the common fields `v`, `seq`, `prev`, `ts`, `epoch`, `by`, `op`, `sig`, plus exactly the fields of its `op`. `v = 3` in a list whose `list.json` has `v = 3`; `v = 2` or `3` in a list created in v2 (v3 entries are written there only in v3 mode). Versions 2 and 3 differ only in `invite` and in the `upgrade` op (v3 only):

| `op` | Extra fields | Meaning |
|---|---|---|
| `invite` | `provider`, `email_h` (v3) — `provider`, `email` (v2) | the folder was shared with this account; `email_h = email-digest(list_id, email)` |
| `admit` | `member` | `member` joins the list |
| `leave` | `seen` | `by` leaves the list |
| `remove` | `gen`, `member`, `seen` | the owner removes `member`; **no new key** |
| `rotate` | `gen`, `cutoff` | the owner starts a new epoch (new key) whose parent is `epoch` |
| `transfer` | `gen`, `member`, `seen` | the owner hands ownership to `member` |
| `merge` | `parents` | declares the merge epoch of `parents` (§ 8.4) |
| `upgrade` | `gen` | v3 only: the owner puts a list created in v2 in v3 mode (§ 8.7) |

- `epoch`: the current epoch of the author when writing (for `rotate`: the parent of the new epoch; for `merge`: the merge epoch id itself).
- `gen`: the ownership generation the author acts under: 0 for the creator, +1 at each transfer.
- `seen`: map `device-id → head` of `membership/` files. In `remove`: the files of **the removed member's devices**, as accepted by the owner. In `leave` and `transfer`: the files of the author's **other** devices. It fixes which entries of that member still count (below).
- `cutoff` (rotate): map `member-id → {device-id → head}` giving, for **every member removed or gone at that time** and each of its devices, the head of its `log/` file as accepted by the owner (`{}` for a member with no log).
- `parents` (merge): at least two distinct epoch ids, sorted.
- Chain rules: § 9.2 with `kind = "membership"`. `by` must exist in `members/` and list the `device-id` of the file name.

An entry `e` is **within** an entry `x` of the same member iff they are in the same file and `e.seq < x.seq`, or they are in different files and `e.seq ≤ x.seen[e's device][0]` (a missing device counts as 0).

### 8.2 Membership state (deterministic)

The state is a pure function of the set of chain-valid entries; it does not depend on the order in which files or lines are read.

**Owners.** `owner₀ = creator`. For `g = 0, 1, …`: among the `transfer` entries with `gen = g`, `by = owner_g`, `member ≠ by`, whose `member` has been admitted by someone (rule "admitted" below, ignoring limits) and is not the target of a `remove` entry of a generation `< g`, or of generation `g` and within the transfer, the one with the **lowest line hash** is `T_g`, and `owner_{g+1} = T_g.member`. If there is none, `owner_g` is the current owner.

**Owner entries.** A `remove`, `rotate`, `transfer` or `upgrade` entry `e` is valid iff `e.by = owner_{e.gen}`, and, if `T_{e.gen}` exists and is not `e`, `e` is within `T_{e.gen}`; a `remove` must also have `member ≠ by`. Every other `remove` / `rotate` / `transfer` / `upgrade` entry is **ignored by every client and reported** as the sync issue `not signed by the owner`. So an ordinary member cannot remove or rotate, and a former owner's owner-only entries written after its transfer have no effect.

**Leaving.** A `leave` entry is valid unless its author is the current owner (issue `the owner cannot leave`); the owner transfers first.

**Limits.** A member is *gone* once it is the target of a valid `remove` or the author of a valid `leave`. An entry of a gone member still counts iff it is within at least one of those entries. A gone member is never admitted again (it would need a new identity).

**Admitted.** Least fixed point: every owner (the creator and each transfer target) is admitted; `m` is admitted if an `admit` of `m` exists whose author is admitted and whose entry counts under the limits.

**Members** = admitted members that are not gone. The owner is always a member.

**Upgraded** = there is at least one valid `upgrade` entry.

**Invites** = the `invite` entries whose author is a member; each one's digest is its `email_h` (v3) or `email-digest(list_id, email)` (v2).

### 8.3 Removal without rotation — what it does and does not give

`remove` (and `leave`) is: provider `unshare` + the signed entry. Clients stop listing the member and its devices, stop wrapping keys for it, and ignore its later membership entries (limits above). **Nothing is re-encrypted and no key changes.** The removed member keeps the list key, everything it already read, and its valid device signatures. Consequences, accepted as the default trade-off:

- Confidentiality of later data against a removed member rests **only on the provider's share permissions**. If it regains read access to the folder (re-share, the folder moved under a shared parent), it can decrypt everything written since.
- There is **no cutoff** on its `log/` files: lines it wrote before the unshare took effect, and any line it manages to write later, are accepted by every client like before. Clients agree because the rule is the same for all (accept every chain-valid line); see proposal 0001, "Open question".
- `listAccess` (§ storage adapter) is how a client notices that a non-member has access again.

To actually cut a member off, the owner **rotates** (§ 8.4), alone or as "remove and rotate".

**Shared provider account.** Several members may declare the same provider account (an agent running on its person's own account, proposal 0007). Removing one of them does **not** unshare that account while another current member still declares it: only the entry (and the rotation, if any) takes effect. Such a member is only cut off by rotation.

### 8.4 Epochs, rotation and the merge rule

**Epochs are content-addressed.** With `desc` the JCS object below, `epoch-id = "e_" + b32(H2("epoch", desc)[0:20])`:

| Epoch | `desc` | Parents |
|---|---|---|
| genesis | `{"kind":"genesis","list_id":L}` | none |
| created by a valid `rotate` entry | `{"entry":lh(entry line),"kind":"rotate","list_id":L,"parent":entry.epoch}` | `entry.epoch` |
| merge | `{"kind":"merge","list_id":L,"parents":[...sorted]}` | `parents` |

- A valid `rotate` entry whose `epoch` exists creates an epoch. `excluded(E) = excluded(parent) ∪ keys(cutoff)`: the members that were gone when it was created.
- A `merge` entry is accepted iff all its parents exist, `epoch` is their merge id, and its author is admitted and the entry counts under the limits. `excluded(M) = ⋃ excluded(parent)`.
- The **heads** are the epochs that are not a parent of another epoch. One head: it is the **current epoch**. Writers always use the current epoch.

**Rotation** (owner): append the `rotate` entry, then publish a fresh key for the new epoch to the current members (§ 7), then regenerate the ntfy topic. From then on (§ 9.3) the lines of the members listed in `cutoff` are cut at the recorded heads, and they hold no key of the new epoch.

**Concurrent rotations** can only come from two devices of the owner. They create sibling epochs, hence several heads and no current epoch. **Any member that observes several heads, before it writes anything else, appends a `merge` entry whose parents are all the heads it sees**, then publishes a candidate key for the merge epoch to the current members (§ 7).

**Convergence.** Let all clients have read the same files and let no new `rotate` be written. (a) They compute the same owners, members, epochs and heads (§ 8.2 is a function of the entry set). (b) With several heads `Hs`, every merging client declares `merge(Hs)`, the same id; after it the only head is `merge(Hs)`. (c) Merges of different head sets are themselves heads and (b) applies again; each merge strictly reduces the number of heads among the epochs known at that time, and new heads only appear with new `rotate` entries. (d) Concurrent candidate keys for one epoch are all valid and writers pick the lowest `key-id`.

*Why a merge epoch and not "lowest epoch id wins":* picking one sibling would silently discard the other rotation, which may be the one that excluded a member (the winning key could have been wrapped for that member by the device that had not seen the removal); the owner would have to notice and rotate again, and that second rotation can collide in the same way. The merge id depends only on its parents, so concurrent merges coincide and the process ends, and the merge key is wrapped for the members as computed by § 8.2, which already reflects every removal.

### 8.5 Admission (checked by the admitting member)

Admission is a decision of the admitting client; the `admit` entry has the same form in both cases below. For a `members/<id>.json` in the folder whose member is neither a member nor gone, always: valid signature; an account declared for the list's provider; an invite (§ 8.2) for that provider whose digest equals the declared account's digest (`email_h`, or the digest of `email` for a version 1 document). Then, depending on the storage (§ 10.4):

- **Storage with attestation, for this file**: when the file's `modifiedBy` gives both an `accountId` and an `email`, it must hold that `modifiedBy.accountId` = the declared `account_id` and `email-digest(list_id, modifiedBy.email)` = the declared digest. The client may then admit without asking anyone (clients admit such members automatically at sync).
- **Otherwise** (storage without attestation, or a `modifiedBy` missing or without `email` for this file): the admitting member must supply the invitee's **fingerprint** (§ 10.5), obtained from the invitee out of band, and the client admits only if it equals the fingerprint computed from the member document. A client **never admits automatically** in this case, and must not offer the computed fingerprint for a yes/no confirmation. The account id alone is not enough: it does not tie the document to the invited address.
- A `modifiedBy.accountId` that differs from the declared `account_id` is a refusal (`modifiedBy ≠ declared account`), fingerprint or not.

The admitting member then writes the key files (§ 7), then the `admit` entry.

### 8.6 Ownership transfer

The owner appends a `transfer` entry naming a current member, with `gen` = its generation. Two transfers of the same generation (two devices of the owner) are resolved by the lowest line hash (§ 8.2); the owner is trusted for this choice. A list whose owner is gone without transferring cannot remove members or rotate any more (accepted limit).

### 8.7 Upgrade of a v2 list and the archive

**Upgrade** (owner, any time it holds a key of the current epoch; clients do it automatically at the owner's sync): append an `upgrade` entry `{"op":"upgrade","gen":<gen>}` (v3) to its own membership file; the list is now in v3 mode for everyone. Then run the cleanup.

**Cleanup** (owner, at every sync of a list in v3 mode). The *plaintext-bearing* files are: the member documents of version 1, and the `membership/` files whose folder content contains a line with `v = 2`. If there are any, the owner:

1. writes one archive (below) holding the effective content (§ 8.7, "Reading") of each such membership file and the bytes of each such member document, under the lowest key id it holds of the current epoch;
2. removes each of those files from the folder, only if its revision did not change since it was read (a file that changed is left for the next sync). The storage adapter's `remove` deletes the file for good, or, on a storage where only a file's owner can delete it (Google Drive), takes it out of the list folder (proposal 0006).

**Archive file** `archive/<epoch-id>/<key-id>/<archive-id>.json`, create-only, content `JCS(object)`:

```json
{"ct":"<b64>","epoch":"<epoch-id>","kid":"<key-id>","list_id":"…","nonce":"<b64 24 B>","v":3}
```

- `ct = XChaCha20-Poly1305(key[kid], nonce, JCS(plain), AAD)`, `AAD = UTF8("strandbox/v3/archive\n") || JCS({"epoch":…,"kid":…,"list_id":…})`;
- `plain = {"members":{"<member-id>":"<document text>",…},"membership":{"<device-id>":"<file text>",…},"v":3}`: the verbatim bytes of each archived file as a UTF-8 string;
- validation: `archive-id` = hash of the file bytes, `epoch`/`kid`/`list_id` match the path and the list, decryption succeeds, `plain` has exactly these fields, every member document is valid for its member id (§ 6) and every membership text ends with `"\n"`. Otherwise the whole archive is ignored and reported as `invalid archive` (path of the archive). An archive whose key the client does not hold waits.

Anybody can be the writer of an archive: its content is made of signed documents and signed chains, validated like folder files, so a forged archive can only withhold content.

**Reading.** Let `A(d)` be the longest archived text of device `d` among the archives the client can read (if two archived texts of `d` are not prefixes of one another, the client keeps the longest one sorting first by bytes and reports `chain diverged` on `membership/<d>.jsonl`), and `F(d)` the folder content of `membership/<d>.jsonl`. The **effective remote content** of that file, used everywhere instead of the folder content (§ 10.2), is:

| Case | Effective content |
|---|---|
| no `A(d)` | `F(d)` |
| `F(d)` absent, or `F(d)` is a prefix of `A(d)` | `A(d)` |
| `F(d)` starts with `A(d)` | `F(d)` |
| the first line of `F(d)` has `prev` = line hash of the last line of `A(d)` | `A(d) ‖ F(d)` |
| otherwise | `A(d)`, issue `chain diverged` |

So a chain continues across the archive: line hashes, epoch ids, `seen` heads and checkpoints are unchanged, and the membership state (§ 8.2) is computed from the same entries. A device appending to its file in a list with an archived prefix uploads only the bytes beyond `A(d)`.

**Identities.** Archived member documents are read like folder ones. A member's identity is its folder document, if any, else its archived one; its devices are the union of the devices of all its documents (folder and archives). Admission (§ 8.5) only considers documents in the folder.

**Keys before the state.** To read archives before the membership state is known, a client first unwraps every key file addressed to it whose envelope is valid and signed by a resolvable identity (*tentative* keys), reads the archives it can decrypt with them, and repeats while new identities appear. Tentative keys are used only to read archives; the keys used for anything else are those accepted by § 7.

**A client that cannot read the archives** (an invitee before admission) and cannot resolve the creator's identity does not verify `list.json` yet, computes no state from membership files that do not start at their genesis, reports no issue for them, and only writes its member document. Once admitted it receives every key (§ 7) and verifies everything.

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

`heads` are the heads of every `log/` and `membership/` file the device has accepted, its own files included (its own `log/` head is the line before the checkpoint). Checkpoints have one purpose: **making truncation and divergence provable** to clients that never saw the missing lines (§ 10.2). They play no part in accepting lines. A device should write one from time to time (the implementations do so every 16 operation lines when any head changed, and on request).

### 9.2 Chain validation (in order)

1. line = exact JCS of the object; expected fields and types; `v = 2` for `log/` lines (log lines are unchanged in v3), the versions of § 8.1 for `membership/` entries;
2. signature (device key for `log/`, identity of `by` for `membership/`);
3. strictly increasing `seq` (first ≥ 1, gaps allowed);
4. `prev` = line hash of the previous line; for the first line, `genesis = hex(SHA-256(UTF8("strandbox/v2/<kind>\n" + list_id + "\n" + device-id)))` with `kind` = `log` or `membership`.

At the first failure, **the line and the whole rest of the file are ignored** and an issue `{path, line, reason}` is reported (`line` starting at 1).

A trailing remainder without `"\n"` is not examined: the file is read up to its last complete line and the remainder waits for the next sync. It is not an issue (a file can be half-written or half-synced); a real truncation is caught by § 10.2.

### 9.3 Acceptance of chain-valid lines

Let `d` be the device, `y` its owner (the member whose document lists `d`). `y` must be admitted (§ 8.2); otherwise the file waits. Lines are examined in order:

1. **Rotation cutoff.** If `y` appears in the `cutoff` of at least one valid `rotate` entry, let `c = max` over those entries of `cutoff[y][d][0]` (missing `d` counts as 0). A line with `seq > c` and every line after it are rejected, **whatever epoch they claim** (issue `beyond rotation cutoff`). The maximum is used so that a line an earlier rotation had kept stays accepted.
2. A checkpoint line that passes 1 is accepted (it is only used by § 10.2).
3. An operation line that passes 1 is **accepted** iff its `epoch` exists, `y ∉ excluded(epoch)`, the key `kid` of that epoch is held, and decryption succeeds. An unknown epoch or a missing key makes the line and the rest of the file wait; a decryption or Yjs failure is an issue and stops the file.

There is deliberately no other rule:

- lines of a **current member at an old epoch** are accepted (a device that has not seen a rotation yet; rejecting them would not un-leak anything). Writers must use the newest epoch they know;
- lines of a **member removed without rotation** are accepted without limit (§ 8.3).

Rule 1 can reject a line a client had already applied before it read the rotation; implementations then rebuild the `Y.Doc` from the accepted lines.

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

### 10.4 Storage capabilities

A storage adapter declares what the storage guarantees; the kernel chooses its rules from these three facts, never from a provider name.

| Capability | Meaning | When absent |
|---|---|---|
| `attestation` | the storage tells which account last wrote a file (`modifiedBy`) | admission requires the fingerprint (§ 8.5); also, per file, when `modifiedBy` or its `email` is missing |
| `access_list` | the storage can list the accounts that have access, and share/unshare by email | the sync report says `access list unavailable for this storage`; sharing and unsharing are done by the user in the provider's own app |
| `create_only` | create-only writes and revision checks are enforced by the storage | they only hold on the local device; correctness then relies on single-writer files and on key ids in key paths (§ 3, § 7) |

Every adapter also offers `remove(path, ifRev)` (§ 8.7): it deletes the file, or, where the user may not delete a file it does not own (Google Drive), takes it out of the list folder.

**Reading a storage that delivers files loosely** (a folder kept in sync by a desktop client):

- only the paths of § 3 are format files; every other file is ignored (temporary files, OS metadata, placeholders);
- a non-format file located in a format directory and named `<stem><anything><extension>`, where `<stem>` and `<extension>` are those of a format file of that directory (`list` + `.json`, a member id + `.json` or `.age`, a device id + `.jsonl`) — a conflict copy such as `d_… (conflicted copy).jsonl` or `<member-id> (1).json` — is reported as the sync issue `conflict copy` (with its path) and otherwise ignored;
- a file shorter than the local copy is reported as `file truncated` (§ 10.2) even though it may only be late; the client keeps serving its copy, and the issue disappears when the file is complete.

**Storage whose names are not unique in a directory** (Google Drive, proposal 0003): every reader resolves duplicates the same way. Directories with the same name are one directory (union of their children). Among files with the same name in a directory, the **canonical** one is the earliest by creation time, then the smallest file id; it is the only one read or updated, and every other copy is reported as `conflict copy` (path `<path> (duplicate <file id>)`) and ignored. Such a storage has `create_only` false; an adapter that emulates create-only by "create, then list again, and withdraw if not canonical" gives the same outcome as a refused create.

### 10.5 Fingerprint

`fingerprint(member)` = six words of the BIP39 English list encoding the first 66 bits of `SHA-256(UTF8("strandbox/v1/fingerprint\n" + ed25519_pub (b64) + "\n" + age_recipient))`. It identifies a member's identity keys, is the same in every list, and is compared ignoring case and surrounding whitespace.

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
| `v1/`, `v2/` | the frozen version-1 and version-2 vectors, byte-identical to their original publication; read by the v1 readers of both implementations |
| `v2/primitives.json` | epoch ids, key id, tagged hashes, an operation line, a checkpoint line, one membership entry of each kind, a manifest, a key envelope — produced by TS, rebuilt **byte for byte** by Python (signature and decryption only where a random nonce or age is involved) |
| `v2/lists/ts-written/`, `v2/lists/py-written/` | complete `tasks` lists including a removal without rotation, an ownership transfer, a leave, two concurrent rotations by two devices of the owner and their merge epoch, a line beyond a rotation cutoff and a `remove` signed by a non-owner; each is read by both implementations with the same state, epoch, owner, members and issues |
| `v2/lists/tampered/` | `ts-written` with one log line altered |
| `v3/primitives.json` | email digests, a version 2 member document, a v3 invite and upgrade entry, a v3 manifest, an archive — produced by TS, rebuilt byte for byte by Python (archive: decryption only) |
| `v3/lists/ts-written/`, `v3/lists/py-written/` | `tasks` lists created in v3 with an invite, an admission, a removal and a rotation; no file contains an email |
| `v3/lists/upgraded-ts/`, `v3/lists/upgraded-py/` | a list created in v2 by two members (with a pending invitation) and upgraded in place: archive, suffix membership files, version 2 member documents |
| `v2/lists/kv-ts-written/`, `v2/lists/kv-py-written/` | `kvnotes` lists (second domain) |
| `*/lists/*.expected.json` (v2, v3), `*.expected-state.json` (v1) | expected state, current epoch, owner, members and issues |
| `*/lists/*.secrets.json` | **test** identities of the readers — never reuse |

The `.meta/` directory inside each frozen list is not part of the format (simulated ACL and `modifiedBy` of the local-directory test adapter).

Regenerating v3 vectors (only when the format changes, bumping `v`): `pnpm --filter @strandbox/simulation gen:vectors`, then `cd python && uv run python scripts/gen_vectors.py`. v1 and v2 vectors are frozen and never regenerated.

## 13. Decisions

Decisions 1–16 of version 1 are in [FORMAT-v1.md § 13](FORMAT-v1.md); those that still apply unchanged: domain separation of signatures (1), AAD of line encryption (2), genesis bound to list and device (3), signed key envelope (4), signed `list.json` with `app` (5), X25519-only recipients (9), no re-admission of a gone member (10), BIP39 recovery phrase (12), KEK and `identity.enc` (13, 14, identity strings stay `strandbox/v1/...`), kernel/domain split (15).

| # | Topic | v2 decision | Reason |
|---|---|---|---|
| 17 | Shape of a list | still **one shared folder**. Per-member folders, and MLS over a relay for large groups, are possible later format versions | see proposal 0001 |
| 18 | Owner role | exactly one owner (the creator, then by `transfer`); only the owner removes others, rotates and transfers; anyone may leave; a non-owner's `remove`/`rotate`/`transfer` is ignored and reported (§ 8.1–8.2) | matches what users expect from a shared folder, and removes every conflict between removers (no mutual removals, no seniority) |
| 19 | Default removal | `remove` = unshare + signed entry, **no key rotation, no cutoff on log lines** (§ 8.3) | cheap and predictable; later confidentiality against the removed member rests on the provider's share permissions, which is stated as an accepted trade-off |
| 20 | Key rotation | explicit owner action (`rotate`, or "remove and rotate"); creates a content-addressed epoch and carries the cutoff for every gone member (§ 8.4, § 9.3) | the only operation that cryptographically cuts a member off |
| 21 | Epoch identity and key files | epoch id = hash of its cause; `keys/<epoch-id>/<key-id>/<member-id>.age`, create-only, several keys per epoch, lowest `key-id` for writing (§ 7) | no path is written with two different contents; concurrent key publication converges without coordination |
| 22 | Concurrent rotations (two devices of the owner) | sibling epochs, then a merge epoch whose id depends only on its parents, declared by any member (§ 8.4) | provably converges; "lowest id wins" was rejected because it can discard the rotation that excluded someone |
| 23 | Membership entries of a gone member | `remove` / `leave` / `transfer` carry `seen`; later entries of that member do not count (§ 8.2) | without it a removed member's late `admit` would either count (a puppet would receive the next rotated key) or all its past admits would be undone. This is the one limit kept on default removal; it concerns membership entries only, not log lines |
| 24 | Old-epoch lines | accepted (§ 9.3) | rejecting them does not un-leak anything; the earlier checkpoint-based "stale epoch" rule was removed |
| 25 | Truncation and deletion | detected (local copy, checkpoints), not prevented; owner of the file repairs automatically; others restore only explicitly and only prefix-extending (§ 10) | a shared folder cannot enforce per-file write rights; see § 10.3 for why non-owner repair is not automatic |
| 26 | History for new members | a new member receives every key of every epoch (§ 7) | kept from v1 (decision 7) **pending snapshots**: without them a new member cannot rebuild the document; consequence: it reads the whole history, deleted content included |
| 27 | Member documents | unchanged from v1 | rolling a member document back to an older signed version is not detected yet (open) |
| 28 | v1 lists | read-only: opened by the v1 reader, never written, no in-place upgrade | keeps old vectors readable at the cost of a frozen copy of the v1 reader |
| 29 | Storage capabilities | `attestation`, `access_list`, `create_only` declared by the adapter (§ 10.4) | the same kernel runs on a provider API and on a folder kept in sync by a desktop client; see proposal 0002 |
| 30 | Admission without attestation | fingerprint supplied by the admitting member, never automatic (§ 8.5) | without attestation an invite alone would let anyone who can write to the folder obtain the keys |
| 31 | Trailing partial line | not read, not an issue (§ 9.2) — replaces the `incomplete last line` issue | half-written and half-synced files are normal on a synced folder; real truncation is covered by § 10.2 |
| 32 | `age_recipient` validation | exact X25519 recipient pattern (§ 3) instead of "starts with `age1` and not `age1pq`" | the old rule rejected about one valid X25519 recipient in 1024 (those whose first two data characters are `pq`); the v1 reader is frozen and keeps the old rule |
| 33 | Google Drive capabilities | `attestation` true since decision 43 (was false until verified; configurable), `access_list` true, `create_only` false; create-only emulated with pre-generated ids and read-after-write; `rev` = content MD5 (proposal 0003) | Drive documents neither create-only, nor `If-Match`, nor the visibility of `lastModifyingUser` to other users |
| 34 | Duplicate names | duplicate directories are merged; the canonical file is the earliest created, then the smallest id; other copies are `conflict copy` (§ 10.4) | deterministic for every reader; a winning duplicate is no worse than an in-place overwrite, which any collaborator can already do |
| 35 | Provider ownership | a protocol `transfer` is followed by an optional provider transfer (Drive: `pendingOwner`, then `transferOwnership`); the protocol owner stays authoritative either way (§ 8.1) | keeps the kernel rule independent of a provider step that needs the other person's consent |
| 36 | Change detection on Drive | polling `changes.list` (about every 5 s while visible), no `changes.watch` | `changes.watch` needs a webhook, i.e. a backend |
| 37 | Email addresses | none in clear: member documents (version 2) and `invite` entries (v3) carry `email-digest(list_id, email)` (§ 1, § 6, § 8.1); admission compares digests (§ 8.5); clients show emails from the provider's access list | pseudonymisation only: a candidate address can be tested; see proposal 0006 for why no secret key and no slow KDF |
| 38 | Account ids | kept in clear | opaque provider ids, already visible to collaborators through the provider and needed to compare with `modifiedBy`; the member id links a person across lists anyway |
| 39 | Existing v2 lists | upgraded in place by the owner (signed `upgrade` entry), no new folder, no re-admission; plaintext-bearing files go into an encrypted archive and are removed (§ 8.7) | an owner-signed snapshot was rejected: it would introduce trust in the owner's word and could be planted by anyone with write access |
| 40 | Archive | verbatim signed files, sealed under a current epoch key, merged by longest prefix; a membership file is read as archive ‖ folder (§ 8.7) | keeps every v2 rule and every content-addressed id; self-authenticating content needs no signature on the archive |
| 41 | Cleanup | owner-only, at every sync in v3 mode, conditional on the file revision (§ 8.7) | late v2 entries (offline member, stale v2 client) are archived too; one actor for a multi-writer action |
| 42 | Replacing a plaintext file | remove then create, never overwrite in place | the provider's revision history would keep the plaintext |
| 43 | Attestation per file; automatic admission | an attested admission needs `modifiedBy` with both the account id and the email; without the email it falls back to the fingerprint; clients admit admissible members automatically at sync; Google Drive declares `attestation` (proposal 0007 § 7) | `lastModifyingUser.emailAddress` may be hidden from other users: the account id alone cannot be tied to the invited address, so it must not admit on its own; when Drive shows the address, an invitation plus Drive's word is what a person checking would check |
