# Proposal 0002 — Storage without attestation: folders kept in sync by a desktop client

Status: accepted. Normative text: [FORMAT.md](../FORMAT.md) § 8.5, § 9.2, § 10.4. No change to the bytes of any file: format v2 lists written before and after this proposal are the same format.

## Motivation

The first real test of Strandbox is the Python CLI on a directory that a desktop sync client (Proton Drive, Dropbox, Google Drive) keeps in sync between machines and accounts. Such a directory is a storage with much weaker guarantees than a provider API:

- **no attestation**: nothing says which account wrote a file, so the `modifiedBy` check of the admission rule has nothing to check;
- **no access list**: the client cannot ask who the folder is shared with, and cannot share or unshare it;
- **no conditional writes**: create-only and revision checks only hold on the local disk; two machines can create the same path and the sync client then keeps one and renames the other;
- **eventual and messy delivery**: files arrive late, sometimes shorter than they will be, next to conflict copies, temporary files, placeholders and OS metadata.

The existing local-directory adapter simulates a provider (a shared `.meta/` directory holds the ACL and the attestation) and stays the test double. It cannot be used on a real synced folder: several devices would write the same `.meta` files.

## Design

1. **Capabilities are explicit.** Every storage adapter declares `attestation`, `access_list` and `create_only`. The kernel picks its rules from them, never from a provider name.
2. **Admission without attestation needs a human.** When `attestation` is false, a client never admits on its own. The admitting member must supply the invitee's **fingerprint** (the six words the invitee reads from its own client), obtained out of band; the client admits only if it matches the member document. An `invite` entry for the declared email is still required. The fingerprint is not displayed next to pending members, so it cannot be confirmed by copying it from the same screen.
3. **No access list** is reported as such ("access list unavailable for this storage"), never as "nobody else has access".
4. **Sharing is manual.** `share` and `unshare` do nothing on such a storage; the CLI says what to do in the provider's app. Removing a member therefore only takes effect when the owner stops sharing the folder; rotation is the only cryptographic cut, as before.
5. **Only format files are read.** A reader lists exactly the paths of FORMAT.md § 3 and ignores everything else. A file that is not a format file but sits where one would be and starts with the name of one (a conflict copy such as `d_abc (conflicted copy).jsonl` or `d_abc (1).jsonl`) is reported as the sync issue `conflict copy` and otherwise ignored.
6. **A trailing partial line is not an anomaly.** A file whose last line has no newline yet is read up to its last complete line; the remainder waits. This applies to every storage (it replaces the `incomplete last line` issue): a half-written or half-synced file is normal there, and a real truncation is still caught by the local copy and the checkpoints.
7. **Writes are atomic locally**: a temporary file in the same directory (a name readers ignore), then a rename; create-only uses an exclusive hard link.

> Amendment (2026-12-20, [proposal 0007](0007-python-agent.md) § 7, FORMAT.md decision 43): the fingerprint rule of item 2 also applies, **per file**, on a storage with attestation when a file's `modifiedBy` is missing or has no email (the account id alone does not tie a document to the invited address). With both attested, clients admit automatically.

## Why the design stays correct without conditional writes

- `log/` and `membership/` files have one writing device each, so no two machines ever produce different contents for the same path.
- A key file path contains the key id, so two machines can only collide on a path when they wrap **the same key** for the same member; whichever copy wins holds the same key. The loser shows up as a `conflict copy` issue, which is harmless.
- `list.json` is written once by the creator.
- `members/<id>.json` is written by the devices of one member. Two devices of the same member adding themselves at the same time can collide; one edit wins, the other device finds itself missing from the document at its next start and adds itself again.

## Trade-offs

- **Trust on first use is now manual.** Skipping the fingerprint comparison is not possible in the client, but the comparison is only as good as the channel the six words travel on. Six words are 66 bits.
- **A shorter file is still reported as `file truncated`.** On a synced folder this can be transient (the sync client has not finished). The client keeps serving its own copy either way; an issue that persists across syncs is a real one.
- **Emails and account ids are self-declared labels** on such a storage. Nothing checks them.
- **Removal is weaker**: the kernel cannot verify that the owner really stopped sharing the folder, and cannot warn when a non-member has access.
- **Conflict copies are reported, not cleaned up**; deleting them is left to the user.

## Alternatives rejected

- **Reusing the simulated provider on a synced folder**: its shared `.meta` files are multi-writer and would conflict; its attestation would be self-declared, i.e. worthless while looking like a check.
- **Admitting automatically on an invite alone**: anyone who can write to the folder could write a member document claiming the invited email and receive the keys.
- **Showing the fingerprint and asking "is this right?"**: in practice a yes/no prompt is answered yes. Typing the words forces the out-of-band exchange.
- **Treating a partial last line as tampering only on attested storage**: two rules for the same bytes; the local copy and checkpoints already cover real truncation.
