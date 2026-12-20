# Proposal 0001 — Membership hardening (format v2)

Status: accepted, implemented on branch `format-v2-membership-hardening`. Normative text: [FORMAT.md](../FORMAT.md) (v2).

## Motivation

Format v1 left three issues open (REPORT.md, "Open questions and identified risks"):

1. **Concurrent removals.** Two members removing someone at the same time both created "epoch n+1" with different keys and wrote the same `keys/<n+1>/<member>.age` path. Members could end up holding different keys for what they believed was the same epoch.
2. **Writes after removal.** v1 only ignored a removed member's lines whose epoch was later than the removal. A removed member with leftover write access (failed unshare, copied folder) could keep appending lines, and membership entries, at the previous epoch.
3. **Truncation and deletion.** Any member with write access to the shared folder can truncate or delete another member's log. v1 reported a shrunken file only to clients that still held a cursor in memory, and a new client silently lost the operations.

## Design in one page

- **Epochs are hashes** of what caused them, not integers. A removal creates the epoch `hash(parent, removal entry)`; two concurrent removals create two sibling epochs with different ids and different key paths.
- **Key files are write-once** at `keys/<epoch-id>/<key-id>/<member-id>.age`, written in a new create-only storage mode. An epoch can have several keys; lines name their key; writers use the lowest key id.
- **Merge epochs.** When a client sees several head epochs, it declares their merge. The merge id is a hash of the sorted parents only, so concurrent merges are the same epoch. Its members are the intersection of the parents' members, i.e. the union of all removals.
- **Membership is per epoch**, computed along the epoch DAG. A removal entry records the membership heads its author had seen; what the removed member appends afterwards does not enter the new epoch, and its late removals are void. In a mutual removal the more senior member (admission depth from the creator, then member id) wins.
- **Removal cutoff.** The removal entry records, for each device of the removed member, the last log line the remover accepted. Anything beyond is rejected whatever epoch it claims.
- **Checkpoints.** Devices periodically sign the heads (`seq` + hash) they have seen for every file. This makes "the author had seen the removal" verifiable for old-epoch lines, and makes truncation provable.
- **Local copies.** Clients keep the raw signed lines they have accepted. A file that shrinks, diverges or disappears raises a sync issue and the client keeps serving its copy. The owner repairs its own file automatically; another member can restore a truncated file only explicitly.

## Alternatives rejected

**One folder per member** (each member writes only inside a folder it owns, others read it). It would turn truncation/deletion from "detected" into "prevented", and make create-only a provider guarantee instead of a client discipline. Rejected for now because it changes the product model: a list becomes N shares instead of one, every member must share its folder with every other member (N² shares, and each invitation needs every member to act), provider quotas and "shared with me" clutter grow with the group, and migration between providers becomes N migrations. It stays a candidate for a later format version; nothing in v2 prevents it (paths are already per device).

**MLS (RFC 9420) with a delivery service.** MLS gives proper group key agreement, forward secrecy and post-compromise security, and handles concurrent membership changes with a defined commit order. Rejected for v1/v2 because it needs an ordering/delivery service (a relay), which contradicts "no backend", and because mature MLS libraries are not available in both target runtimes with the "audited primitives only" rule. It is the natural direction for large groups (dozens of members and more) together with a dedicated relay.

**An explicit owner role** (only the creator, or designated owners, can remove). Not rejected, but out of scope: it is a rights-model question the spec lists as open, and it can be added on top of v2 as an extra acceptance condition on `remove`. v2 only introduces the minimum needed for determinism: a seniority order used to settle mutual removals.

**"Both removals apply" for a mutual removal** (the v1 rule). Rejected after trying it: each side declares what it had seen of the other (`seen`, `cutoff`), and a retaliating removed member can declare "nothing". With both removals applied, that lie drops every member the other side admitted and every line it wrote. One side has to win, and the loser must not be able to choose.

**Lowest-hash-wins between sibling epochs** instead of merging. Rejected: the entry hash is grindable by its author (the `ts` field is free), so a removed member could make its own late branch win.

## Trade-offs that remain

- **Truncation is detected, not prevented.** A member (or a removed member with leftover access) can still delete data in the shared folder. Clients that had read it keep it, the owner republishes it, and checkpoints let a new client prove something is missing; but if nobody online holds the lines, they are gone.
- **A removed member keeps what it already decrypted**, including every key of the epochs it was in. Lines that remaining members write at an old epoch before they learn about the removal are readable by the removed member if it still has read access.
- **Seniority.** A senior member can always answer a junior's removal with one that wins, so the creator cannot be removed against its will by protocol alone; removing a senior member relies on the provider-side unshare. A concurrent third-party removal by a member who is being removed at the same moment is dropped and must be redone.
- **A remover's declarations are trusted.** A valid removal's `seen` and `cutoff` are taken at face value: a stale or malicious (but still active) remover can thereby drop members it had not seen admitted (they are re-admitted by the normal check) and lines of the removed member it had not read.
- **A remaining member can hide its view.** The "had not seen the removal" rule relies on the author's own checkpoints; a modified client that never checkpoints can keep writing at an old epoch. It is a member, so this is misbehaviour by a trusted party, not an outsider attack.
- **Rollback of the accepted set.** A removal can reject lines a client had already applied (lines beyond the cutoff). Clients rebuild the document; domains must not assume the Y.Doc object is immutable across syncs.
- **Create-only is a client discipline** on providers that let any collaborator overwrite a file. A malicious overwrite of a key file is caught by the key id and the signed envelope, not prevented.
- **Member documents** can still be rolled back to an older signed version by another member; not addressed here.
- **History for new members**: unchanged, they receive every past key until snapshots exist.
- **Cost**: every sync recomputes membership from all entries, and checkpoints grow with the number of devices. Fine for small groups, which is the target of the one-folder design.
