# Proposal 0004 — Offline-first web client

Status: accepted for implementation. **No format change**: no file in the shared folder changes, no version bump, no new vector. Everything below is client-local state (FORMAT.md § 10.2 already says the local copy lives "outside the shared folder") and engine behaviour that produces exactly the bytes a v2 client would produce online. Python is unchanged: it keeps writing synchronously.

## Motivation

On Google Drive every open, create and write of the web app waited for Drive round trips: opening a list after a reload took 12 sequential calls, creating one 25, adding a task 2 (measured on the fake Drive, see REPORT.md § 3d). Nothing worked without a network, although the client already held most of what it needed: the local copy of signed lines (§ 10.2). The goal is a client that opens instantly from what it has, accepts writes offline, and catches up when the network is back — without weakening any rule of the format.

## What is stored locally

Per identity and per list, in IndexedDB, through the engine's `LocalStore`:

| Key | Content | New? |
|---|---|---|
| `raw/<path>` | local copy of every `log/` and `membership/` file: the longest chain-valid content seen (§ 10.2). For this device's own files it also holds the lines not uploaded yet. | existing |
| `acked/<path>` | own files only: how many bytes of `raw/<path>` are known to be on the storage | new |
| `cache/list.json` | `list.json` as read | new |
| `cache/listing` | the last folder listing (paths, revs, sizes, `modifiedBy`) and the conflict copies it reported | new |
| `fc/<path>` | last downloaded content of member documents, log and membership files, and **this member's** key files, tagged with their rev | new |

Not stored: decrypted lines, the Yjs document, epoch keys in clear. At open the engine unwraps the cached key files with the identity (in memory, unlocked), decrypts the cached lines and rebuilds the document — the same code path as an online sync, just fed from the cache. An encrypted snapshot of the document would make large lists open faster; it is left for later because it needs its own invalidation rules (rotation cutoffs can shrink the accepted set, § 9.3).

The web app also keeps its list index (folder id, list id, **list name**, account) — the name is decrypted content, so it moves into the same protected store.

## How it is protected

All of the above (and the list index) is sealed by the web app before it reaches IndexedDB: XChaCha20-Poly1305 (`@strandbox/crypto` `aeadSeal`), a fresh 24-byte nonce from `crypto.getRandomValues` per write, key = HKDF-SHA256(identity Ed25519 seed, `"strandbox/web/v1/local-store"`), AAD = `"strandbox/web/v1/local-store\n" + member id + "\n" + store key`, so an entry cannot be moved to another key or another identity. This is the construction the device key already uses at rest. Without the unlocked identity IndexedDB yields only ciphertext and key names (which contain folder ids, file paths and device ids — metadata Drive already exposes to every collaborator). Raw signed lines did not need it; they are sealed anyway because one rule for the whole store is simpler to audit.

Local copies written in clear by earlier versions (`store/<folder>/raw/...`) are signed ciphertext; they are imported into the sealed store once and deleted.

## How writes are queued and flushed

Engine option `deferWrites` (TypeScript only; the default stays synchronous):

1. **Apply locally.** `transact` builds the line from the head of the own local copy — pending lines included — signs and encrypts it, appends it to `raw/log/<device>.jsonl`, and applies it to the document. No adapter call, so it works offline and returns at local speed. `maintain()` (merge declaration, key top-up) is not run here; it runs at the next flush.
2. **Flush.** `flush()` runs `maintain()` when the client is an active member, then, for each own file whose local copy differs from what the storage is known to hold, uploads **the whole local copy** with the revision check against the last known remote rev (create-only if the file was never uploaded). On success `acked` = the uploaded length. The web app flushes after each write, on the `online` event, when the page becomes visible, and at each poll tick.
3. **Retry safety.** The upload content is the whole file, so a retried flush uploads the same bytes. If the revision check fails (`StorageConflictError`, or `StorageExistsError` on a first upload), the engine re-reads its own file:
   - the remote equals or extends the local copy → an earlier upload landed but its response was lost (or, in the extension case, § 10.3 "adopts the remote lines"): nothing is uploaded, `acked` moves forward;
   - the remote is a strict prefix of the local copy → upload again with the fresh rev;
   - neither (diverged) → § 10.3 owner repair: the local copy is written over it, and the next sync reports `chain diverged` as before.
4. **Membership entries and key files** (invite, admit, remove, rotate, transfer, leave, merge, top-up) need the network anyway (sharing, unsharing, wrapping keys for others). They are appended locally first and flushed immediately; if that flush fails the action throws, and the entry stays queued and is uploaded by the next flush (rather than being dropped and replaced by a different line with the same `seq`, which is what could happen before when an upload landed but its response was lost).

`sync()` downloads, reconciles and recomputes, then flushes (which is also how the owner's repair of § 10.3 happens). Reading is parallel (at most 6 concurrent downloads): every file whose rev changed since the cache, plus the key files addressed to this member.

## Ordering and conflict guarantees

- **Own files are single-writer.** A log or membership file is written by one device; the engine is the only writer of its own local copy, and the local copy only grows. Every line is built from the local head, so `seq` stays strictly increasing and `prev` chains across offline appends, flushes and retries. The bytes uploaded are always a prefix-extension of what the storage was last known to hold (§ 3 write discipline) except in the § 10.3 repair case.
- **Partial success.** One upload replaces one file atomically (Drive's media update). A flush can therefore only succeed for some files and not others (e.g. log uploaded, membership not); each file's chain is valid on its own, and the next flush finishes the rest. A response lost after a successful upload is case 3 above.
- **Pending lines are not truncation.** For an own file, a remote that is a strict prefix of the local copy is reported as `file truncated` only if it is shorter than `acked` (something the storage held is gone). Otherwise the difference is simply not uploaded yet. Without an `acked` entry (stores written by earlier versions, which uploaded synchronously) `acked` is the local length, i.e. the old rule.
- **Other members' view.** Offline lines reach others at the next flush, in order. Their content is what the client would have written online at that moment, with the epoch it knew: if the owner rotated meanwhile the lines are old-epoch lines of a current member, accepted (§ 9.3, decision 24); if the owner removed this member with rotation, the lines are beyond the cutoff and rejected (§ 9.3) — the correct outcome.
- **Merges.** If the client sees several epoch heads (no current epoch), § 8.4 requires a `merge` entry before anything else is written. An offline `transact` then fails ("a merge is pending") instead of writing; the next online flush declares the merge.
- **Two tabs of one device.** Both would write the same own files (Drive has no real revision check). The web app keeps the existing **Web Lock** (`navigator.locks`, one lock per device id): the tab holding it is the only one that opens lists; a second tab says so and **takes over automatically** when the first one closes (it queues on the lock instead of giving up). A BroadcastChannel "follower" tab was not chosen: it would need a read-only engine mode and a protocol between tabs, for little gain on a personal device.
- **Two devices of one member** have different device ids, hence different files: nothing changes.

## What offline cannot do

Creating a list, opening a list that was never opened on this device, invite, admission, remove, rotate, transfer, leave, accepting Drive ownership and the access check all need Google Drive. While offline the web app disables these actions and says why ("needs a connection"). Writes are also refused while a merge is pending or when no key of the current epoch is held (both need the network to resolve). A Google token that expired is shown as "Reconnect Google"; pending changes stay queued until then.

Status line: "Synced", "Syncing…", "Offline — N changes waiting" (N = pending log lines), "Reconnect Google".

## Installable app

A web app manifest and a small hand-written service worker (no workbox: one file, no extra dependency, nothing inline, so the strict CSP stays as is). It precaches the built app shell — `index.html`, the hashed `assets/*`, the icon and the manifest — under a cache named after the build, serves same-origin GET requests from that cache (navigations get the cached `index.html`), and deletes older caches when a new version activates. **It never handles cross-origin requests**: Google API, Identity Services and Picker traffic never touch the cache. CSP gains explicit `worker-src 'self'` and `manifest-src 'self'` (both already implied by `default-src 'self'`; MDN: worker-src falls back to child-src, script-src then default-src, manifest-src to default-src). `/sw.js` is served with `Cache-Control: no-cache` (Cloudflare `_headers`, <https://developers.cloudflare.com/workers/static-assets/headers/>), so a deploy is picked up at the next visit.

## Trade-offs

- A list opened from the cache may be stale until the background sync ends (seconds); the status line says "Syncing…".
- Open time grows with history (every cached line is decrypted at open) until snapshots exist.
- The sealed store costs one AEAD per IndexedDB write; negligible next to a network round trip.
- If IndexedDB is cleared with lines still pending, those lines are lost. They were never on the storage, so nobody else saw them and no chain breaks: the next line simply reuses the `seq`.

## Alternatives rejected

- **Queue of operations replayed later** (instead of signed lines appended locally): the line would only be built at flush time with whatever head and epoch exist then, so the local document and the uploaded line could disagree, and a crash between the two would lose the operation.
- **Storing the decrypted document and epoch keys** (sealed): faster open, but two more things to keep consistent with the accepted set and to protect, for a speed-up the measurements do not need yet.
- **vite-plugin-pwa / workbox**: a dependency tree and generated code for a cache of a dozen files.
