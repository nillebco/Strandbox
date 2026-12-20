# Proposal 0001 — Membership hardening (format v2)

Status: accepted. Normative text: [FORMAT.md](../FORMAT.md) (v2). This document was rewritten once before v2 was released: the first draft settled conflicts between removers by seniority; the final design has an owner role instead.

## Motivation

Format v1 left three issues open:

1. **Concurrent removals.** Two members removing someone at the same time both created "epoch n+1" with different keys and wrote the same `keys/<n+1>/<member>.age` path.
2. **Writes after removal.** A removed member with leftover write access could keep appending lines and membership entries at the previous epoch.
3. **Truncation and deletion.** Any member with write access to the shared folder can truncate or delete another member's log, and a new client silently lost the operations.

## Design in one page

- **One owner.** A list has exactly one owner: its creator, then whoever ownership was transferred to. Any member can invite and admit, and can leave. **Only the owner removes other members, rotates the key and transfers ownership.** A `remove`, `rotate` or `transfer` not signed by the current owner is ignored by every client and shows up as a sync issue. The owner cannot leave without transferring first. The protocol owner is meant to be the owner of the shared folder at the provider (mapping to verify per provider).
- **Removing is unsharing.** `remove` = provider unshare + a signed entry. Clients stop listing the member. No key changes and nothing is re-encrypted.
- **Rotation is explicit.** The owner rotates the key when it wants to cut someone off cryptographically ("remove and rotate"), or after losing a device. A rotation starts a new epoch, publishes a new key to the current members, and records a cutoff for every member that is gone: their lines beyond it are rejected whatever epoch they claim.
- **Epochs are hashes** of what caused them; **key files are write-once** at `keys/<epoch-id>/<key-id>/<member-id>.age` (create-only storage mode). An epoch can have several keys; lines name their key; writers use the lowest key id.
- **Concurrent rotations** can only come from two devices of the owner. They give sibling epochs; any member that sees several heads declares their **merge epoch**, whose id is a hash of the sorted parents, so concurrent merges are the same epoch.
- **Local copies and checkpoints.** Clients keep the raw signed lines they accepted and periodically sign the heads they have seen. A file that shrinks, diverges or disappears raises a sync issue while the client keeps serving its copy; the device that owns the file repairs it automatically; another member can restore a truncated file only explicitly.

How the three issues are answered: (1) only the owner removes, so removals no longer conflict, and concurrent rotations by its own devices merge deterministically; (2) a removed member's membership entries stop counting, and a rotation cuts its log lines; (3) detection through local copies and checkpoints, repair by the owning device.

## Accepted trade-offs

- **Default removal does not protect later data cryptographically.** The removed member keeps the list key and everything it had. If it regains read access to the folder it can decrypt what was written since; if it regains write access its lines are still accepted. Protection rests on the provider's share permissions until the owner rotates. A test makes this limit explicit (a removed member who regains access reads later lines; after remove-and-rotate it cannot).
- **Truncation is detected, not prevented.** If nobody online holds the lines, they are gone.
- **A removed member keeps what it already decrypted**, with or without rotation.
- **The owner is a single point of authority.** A list whose owner is gone without transferring can no longer remove or rotate. The owner's declarations (`seen`, `cutoff`, the choice between two concurrent transfers) are taken at face value.
- **Rotation can un-accept lines** that a client had applied but the owner had not read (they are beyond the cutoff); clients rebuild the document.
- **Create-only is a client discipline** on providers that let any collaborator overwrite a file; a wrong key file is caught by its key id and signed envelope, not prevented.
- **Member documents** can still be deleted or rolled back to an older signed version by another member; not addressed here.
- **History for new members**: unchanged, they receive every past key until snapshots exist.
- **No re-admission**: a member that left or was removed needs a new identity to come back.

## Open question — no cutoff on default removal

The decision is: a removal without rotation puts **no cutoff** on the removed member's `log/` files. This is implemented as decided. It converges (every client applies the same rule: accept every chain-valid line), so no extra rule was needed for agreement. Two points deserve a second look:

1. **Writes after removal are accepted.** If a removed member regains write access to the folder (re-share by mistake, the folder moved under a shared parent — the case `listAccess` warns about), its new lines enter everyone's document although the UI no longer lists it. Recommended fix if this is not wanted: let every `remove` entry carry the cutoff (the heads of the removed member's `log/` files as seen by the owner) and apply § 9.3 rule 1 to it. It costs nothing cryptographically and needs no rotation; the price is that lines the removed member wrote before the removal but the owner had not yet read are dropped.
2. **Membership entries are limited even without rotation.** `remove`, `leave` and `transfer` carry `seen`, and later membership entries of that member do not count. This is the one limit that had to stay: without it clients would either let a removed member's late `admit` introduce a puppet that receives the next rotated key, or undo every admission the member ever made. It does not touch log lines.

## Alternatives rejected

**Seniority between removers** (first draft of this proposal). Any member could remove any member; a mutual removal was won by the more senior member (admission depth from the creator, then member id). It worked and converged, but it was a hierarchy nobody had asked for, hard to explain ("the creator cannot be removed by protocol alone"), and it needed a void-resolution algorithm and per-epoch member sets. An explicit owner gives the same guarantee with rules users already know from shared folders.

**Removal by any member** (v1). It is what creates conflicts between removers. "Both removals apply" is unsafe once removals carry declarations about what the remover had seen: a retaliating removed member can declare that it saw nothing and thereby drop every other member. Any fix needs an order between members, i.e. a hierarchy.

**Always rotate on removal** (first draft). Safer by default, but every removal then costs a new epoch, one key file per member, a cutoff that can drop unread lines, and a merge if two devices act at once — for a protection users do not expect from "remove from the shared folder". Rotation stays available as an explicit action.

**"Lowest epoch id wins" between concurrent rotations.** It discards one of the two rotations, possibly the one that excluded a member, and the corrective rotation can collide again. The merge epoch has an id that depends only on its parents and a key wrapped for the computed member set.

**A "stale epoch" rule** (first draft): rejecting old-epoch lines once the author's checkpoint showed it had seen the new epoch. Dropped: the old key is known to whoever was cut off anyway, so rejecting the line protects nothing, and a client that hides its view defeats it.

**One folder per member.** It would turn truncation from "detected" into "prevented". Rejected for now: a list becomes N shares instead of one, every invitation needs every member to act, quotas and clutter grow with the group, provider migration becomes N migrations. It remains a candidate for a later format version.

**MLS (RFC 9420) with a delivery service.** Proper group key agreement with forward secrecy and post-compromise security, and a defined order for concurrent commits. It needs an ordering/delivery service (a relay), which contradicts "no backend", and mature libraries are not available in both runtimes under the "audited primitives only" rule. It is the direction for large groups, together with a dedicated relay.
