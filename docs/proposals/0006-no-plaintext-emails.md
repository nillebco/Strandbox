# Proposal 0006 — No plaintext email addresses in a list folder (format v3)

Status: accepted. Normative text: [FORMAT.md](../FORMAT.md) (v3).

## Motivation

In format v2 every list folder holds email addresses in clear:

- `members/<member-id>.json` → `accounts[].email`, written by each member;
- `membership/<device-id>.jsonl` → `invite` entries → `email`, written by the inviter.

Anyone who can read the folder (every collaborator at the provider, a desktop sync client, a backup, a copy of
the folder) can read who is in the list and who was invited. Encryption covers the document but not the roster.
Goal: **no email address in plaintext anywhere in a list folder**, for new lists and for existing ones, without
asking anything of the users beyond the owner opening the list with an up-to-date client.

## Design in one page

1. **Per-list email digest.** Every place that held an email holds instead
   `email_h = b64(HKDF-SHA256(ikm = normalize(email), salt = UTF8(list_id), info = "strandbox/v3/email-digest", L = 32))`.
   `normalize` strips ASCII whitespace and lower-cases ASCII letters. HKDF is the primitive both implementations
   already use (`@noble/hashes` in TypeScript; RFC 5869 over the standard `hmac` module in Python): its extract
   step is HMAC-SHA256 keyed by the list id, so the digest is a keyed PRF of the email, different in every list.
   - member documents become version 2: `accounts[] = {provider, account_id, email_h}`;
   - membership entries become version 3: `invite` carries `email_h` instead of `email`; everything else is unchanged.
2. **Admission compares digests.** "An invite for the declared email" becomes "an invite whose digest equals the
   declared digest". With attestation, `modifiedBy.email` (when given) is digested and compared too; `account_id`
   is compared as before. The fingerprint fallback (decision 30) is unchanged.
3. **Display.** A client shows a member's email by looking up the member's `account_id` in the provider's access
   list (`listAccess`, which on Drive returns the email of every account the folder is shared with), or its own
   account. Nothing is stored. A storage without an access list (synced folder) shows member ids/fingerprints.
4. **New lists are v3** (`list.json` `"v": 3`): v3 entries and version 2 member documents only.
5. **Existing v2 lists are upgraded in place, transparently**, by the owner's client:
   - the owner appends a signed **`upgrade`** entry (v3, an owner entry like `rotate`); from then on every client
     writes v3 forms in that list;
   - the owner moves every plaintext-bearing file into an **encrypted archive**
     `archive/<epoch-id>/<key-id>/<archive-id>.json`: the verbatim bytes of every `membership/` file that
     contains a v2 line and of every version 1 member document, sealed with XChaCha20-Poly1305 under a key of the
     current epoch; then it **removes** those files from the folder (only if they did not change since);
   - every member's client replaces its own version 1 member document by a version 2 one the next time it opens
     the list;
   - a membership file is read as **archived prefix ++ folder content**: the chain continues across the archive,
     so line hashes, `seen` heads, checkpoints and content-addressed epoch ids are unchanged. The membership
     function is the same pure function of the same set of entries; it just gains the `upgrade` op.

Nothing is re-encrypted, nobody is re-invited or re-admitted, the folder link does not change, and no task is lost:
log files are not touched (they never held an email).

## Why these choices

**A keyed digest, not a secret.** The digest must be computable by an inviter (a member) and by an invitee
*before admission* (to declare it in its member document), and the invitee holds no list key then. So the key
can only be public information: the list id (already in the signed `list.json`). A random per-list salt in
`list.json` would be exactly as public and would need carrying into upgraded lists, so it buys nothing.

**This is pseudonymisation, not secrecy.** Whoever reads the folder and has a candidate email can test it with one
HKDF call; a list of candidates (an address book, a company directory) is tested as fast. What the digest does
remove: reading the roster without already knowing the addresses, correlating the same person across lists by
email, and harvesting addresses from a leaked copy of the folder. A slow KDF (scrypt/Argon2) was rejected: the
candidate space for targeted confirmation is tiny, so it would cost an attacker milliseconds per person while
making every client pay on each sync and invite; and on Drive every collaborator can already read the folder's
sharing list, emails included, from the provider itself. The digest keeps the folder's *files* clean; it cannot
hide what the provider shows.

**`account_id` stays in clear.** It is the provider's opaque account identifier (Drive `permissionId`, Dropbox
`dbid:`), not contact data; the provider already shows it to every collaborator through the permissions API, and
it is needed in clear to compare with `modifiedBy` and with the access list. It does link one person across lists,
but so does the member id (a hash of the identity key, the same in every list), so hashing it would add nothing.
Clients must not put an email in `account_id` (the Python CLI used to default the label of a synced-folder account
to the email: it no longer does).

**Display through the access list, no encrypted email field.** An encrypted `email_ct` sealed to an epoch key
would need re-sealing at every rotation, cannot be written by an invitee, and duplicates what the provider already
tells members. The access list answers the question with zero stored data.

**An archive, not a trusted snapshot.** The v2 membership logs are signed, hash-chained and append-only: they cannot
be edited in place without breaking every later line hash, the epoch ids derived from `rotate` lines, the `seen`
heads and the checkpoints. Two alternatives were considered:

- *An owner-signed snapshot of the membership state* that supersedes the logs. Verifiable only by clients that
  still hold the old entries; a new device or a new member would have to trust it on the owner's signature, and
  anybody with write access to the folder (a pending invitee) could plant a forged one first. It would also need to
  carry every member's identity keys, letting the owner attach devices to other members.
- *Redacted lines* (an invite replaced by its line hash). The redacted line is unverifiable, a trailing one is not
  pinned by any successor, and the files would still have to be rewritten by their single writers.

The archive keeps **every signed line verbatim**: a member decrypts it and verifies everything from the creator
exactly as in v2, so no new trust is introduced. Its content is self-authenticating (signed lines, signed member
documents), so it does not matter who wrote an archive or under which key: a forged archive can only contain lines
and documents their authors signed, i.e. at worst withhold some, which is the truncation case v2 already handles
(local copies, checkpoints). Several archives are merged (longest prefix per device; a conflict is reported as
`chain diverged`). Archives are encrypted under a list key, so only members (and former members who kept the key —
who saw those emails anyway) can read the old roster.

**Who upgrades: the owner.** Removing other people's files from a shared folder is a multi-writer action; giving it
to one role keeps it deterministic and matches "only the owner removes and rotates". The upgrade is automatic on
the owner's sync (the client option `autoUpgrade`, on in the web app and the CLI), i.e. **zero confirmations**;
the engine also exposes `upgrade()` for a client that prefers to ask. A list whose owner never comes back is never
upgraded (same limit as rotation, decision 18).

**The cleanup is an invariant, not a one-shot.** After the upgrade, at every sync, the owner archives and removes
any plaintext-bearing file it finds (a version 1 member document, a membership file with a v2 line). This is what
makes late writers harmless: a member who was offline during the upgrade and wrote a v2 entry, or a stale v2 client.

## Invitees, new devices, offline members

- **An invitee before admission** cannot read the archive. It cannot validate the membership files (their first
  lines continue an archived prefix) and may not see the creator's member document: it computes nothing, reports
  nothing, writes its version 2 member document and waits — the only thing it could do in v2 anyway. Once admitted
  it receives every key of every epoch (§ 7), decrypts the archive and verifies the whole history.
- **Key files before the state is known.** A key envelope's signer must be resolvable to verify it, and that
  signer's member document may only be in the archive. So key files are first unwrapped *tentatively* (any valid
  envelope addressed to me), archives are decrypted with those keys, then the state is computed and, as today, only
  keys wrapped by an admitted, non-excluded member are kept. Tentative keys are used for nothing but reading archives,
  whose content is self-authenticating.
- **A member offline for a long time** comes back with its local copy (full chains, plaintext included — local
  device storage, not the folder). Its file is read as archive ++ folder; it uploads only the part beyond the
  archived prefix. If it wrote v2 entries in the meantime they are uploaded once, then archived by the owner at its
  next sync. Its version 1 member document was archived; its client writes a version 2 one.

## v2 clients that have not been updated

They fail safe. The upgrade removes (archives) the creator's version 1 member document, or the creator rewrites it
as version 2, which a v2 client rejects as an unknown version. Either way a v2 client's sync stops with
`list.json: creator's member document not found` *before* it uploads or repairs anything, so it cannot restore a
plaintext file. A v2 client that already has the list open and performs a membership action before its next sync
(an invite, say) can still upload its full v2 membership file once; the owner's cleanup invariant archives it again.
A v2 client opening a v3 list refuses it (`unsupported format version (3)`).

## Provider-side residue (Google Drive)

- **Removing a file.** Only a file's owner can delete or trash it in My Drive
  (<https://developers.google.com/workspace/drive/api/guides/delete>: "Only the file owner can trash a file";
  permissions table: writer cannot delete). Members' files are owned by the members. The adapter therefore
  **permanently deletes** files the current user owns (`files.delete`,
  <https://developers.google.com/workspace/drive/api/reference/rest/v3/files/delete>, which also drops their
  revisions) and **removes from the list folder** the files it does not own (`files.update` with `removeParents`,
  <https://developers.google.com/workspace/drive/api/reference/rest/v3/files/update>; "Remove items from the My
  Drive folder" is allowed to owners and writers, <https://developers.google.com/workspace/drive/api/guides/ref-roles>).
  Such a file goes back to its owner's root and stops inheriting the folder's sharing. **To verify on real Drive**:
  that a folder owner may `removeParents` another user's file, and that collaborators then lose access to it. The
  residue is a file in the author's own Drive holding addresses that author wrote.
- **Revision history.** Drive keeps old revisions of binary files (purgeable revisions "typically preserved for 30
  days", <https://developers.google.com/workspace/drive/api/guides/manage-revisions>). Clients never overwrite a
  plaintext-bearing file in place: a member replaces its version 1 member document by **deleting it and creating**
  the version 2 one, and archived membership files are deleted, not rewritten, so no plaintext revision survives
  for files the user owns. `revisions.delete` exists for binary files but cannot delete the last revision and is
  not needed with delete-and-create
  (<https://developers.google.com/workspace/drive/api/reference/rest/v3/revisions/delete>).
- Drive's own trash, activity log and the sharing list itself are outside the format.

## Accepted trade-offs

- Digests are brute-forceable by anyone holding a candidate address (above).
- Until the owner syncs with an updated client, a v2 list keeps its plaintext; until then updated non-owner clients
  keep writing v2 forms, so that v2 clients keep working.
- The archive grows by one file per cleanup that found something; it is never compacted.
- Local caches on members' devices keep the v2 lines (outside the folder).
- On Drive, files of other members are removed from the folder, not destroyed (above).
