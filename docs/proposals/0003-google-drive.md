# Proposal 0003 — Google Drive storage (REST v3 from the browser)

Status: accepted for implementation. Normative text: [FORMAT.md](../FORMAT.md) § 3, § 8.1, § 10.4, decisions 33–36. **No change to the bytes of any file**: a Drive list is a format v2 list, readable by every v2 client, and no version bump or new vector is needed. It fits the storage-capabilities model of [proposal 0002](0002-synced-folder-storage.md).

## Motivation

The first real web client runs on <https://strandbox.app> and stores lists in Google Drive. Drive's REST API is weaker than the provider model the kernel was first written against (create-only writes, revision checks, attested authors). This proposal states what Drive actually guarantees, from Google's documentation, and how a Drive list stays correct anyway. It also moves the Google Drive milestone (J4) before Dropbox (J2): the first two-person test uses two Google accounts.

## What Drive guarantees (verified in the official documentation, 2026-12-20)

| Fact | Source |
|---|---|
| A file name "isn't necessarily unique within a folder"; a file has exactly one parent. | <https://developers.google.com/workspace/drive/api/reference/rest/v3/files> |
| `files.create` has no "fail if the name exists" mode; `files.update` (`PATCH`) documents no precondition, `If-Match` or etag. **No create-only write and no revision check.** | <https://developers.google.com/workspace/drive/api/reference/rest/v3/files/update>, <https://developers.google.com/workspace/drive/api/reference/rest/v3/files/create> |
| `files.generateIds` returns ids "which can be provided in create or copy requests" (idempotent retries of a create). | <https://developers.google.com/workspace/drive/api/reference/rest/v3/files/generateIds> |
| `md5Checksum` (output only) is the MD5 of a binary file's content; `version` is "monotonically increasing" and reflects every change, "even those not visible to the user". | files reference above |
| `lastModifyingUser` (output only) is "the last user to modify the file"; there is no "created by" field; `owners` is output only. `User.permissionId` is "the user's ID as visible in Permission resources"; `User.emailAddress` "may not be present … if the user has not made their email visible to the requester". | files reference, <https://developers.google.com/workspace/drive/api/reference/rest/v3/User> |
| Sharing: `permissions.create` (`role`, `type=user`, `emailAddress`), `permissions.list`, `permissions.delete`. `sendNotificationEmail` defaults to true for users. | <https://developers.google.com/workspace/drive/api/reference/rest/v3/permissions/create>, <https://developers.google.com/workspace/drive/api/reference/rest/v3/permissions/list>, <https://developers.google.com/workspace/drive/api/reference/rest/v3/permissions> |
| Ownership transfer between consumer accounts: the owner sets the prospective owner's permission to `role=writer`, `type=user`, `pendingOwner=true`; the prospective owner then sets its own permission to `role=owner` with `transferOwnership=true`; the previous owner becomes `writer`. Not supported in shared drives. | <https://developers.google.com/workspace/drive/api/guides/transfer-file> |
| `changes.watch` needs a webhook (we have no backend). `changes.getStartPageToken` + `changes.list` report changes "including those shared with a user". | <https://developers.google.com/workspace/drive/api/guides/manage-changes> |
| Quotas: 325,000 units per minute per user per project; list = 100 units, read = 5, edit = 50, download = 200. 403 "User rate limit exceeded" and 429 "Rate limit exceeded" → truncated exponential backoff `min(2^n s + random ≤ 1000 ms, 32–64 s)`. | <https://developers.google.com/workspace/drive/api/guides/limits> |
| Query syntax: `'<id>' in parents`, `name = '…'` with `\'` and `\\` escapes, `and`/`or`/parentheses, `trashed = false`; `parents` matches direct children only. | <https://developers.google.com/workspace/drive/api/guides/search-files> |
| Multipart upload: `POST https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart`, `multipart/related` with a JSON metadata part then the media part; content update with `PATCH …/upload/drive/v3/files/{id}?uploadType=media`. | <https://developers.google.com/workspace/drive/api/guides/manage-uploads> |

Not documented, therefore **to verify** with two real accounts (procedure in [TESTING-google-drive.md](../TESTING-google-drive.md)):

1. whether `lastModifyingUser.permissionId` / `emailAddress` are visible to another collaborator of the folder;
2. whether `drive.file` + selecting the folder in the Picker gives access to the files *other* accounts created in it — **verified ✔ in both directions** (owner and invitee picking the folder, TESTING-google-drive.md V6/V6b, [proposal 0008](0008-drive-file-scope.md));
3. who owns a file created by a collaborator inside someone else's folder (the Drive Help pages say the creator; the API docs do not), and whether a folder ownership transfer moves the files inside;
4. whether a `writer` can list and delete permissions of the folder (needed by `listAccess`, and by `unshare` before the Drive ownership has moved to the protocol owner);
5. the exact set of origins the Picker needs in the Content Security Policy.

## Design

### 1. Capabilities

The Drive adapter (`@strandbox/storage-gdrive`) declares:

| Capability | Value | Why |
|---|---|---|
| `attestation` | **false by default**, configurable | `lastModifyingUser` exists, but its visibility to other users is undocumented (item 1). Until the manual test confirms it, admission on Drive is admission by fingerprint (proposal 0002, § 8.5). When the option is on, `modifiedBy = {accountId: lastModifyingUser.permissionId, email: lastModifyingUser.emailAddress?}`. |
| `access_list` | true | `permissions.list`, `permissions.create`, `permissions.delete`. The account id is the `permissionId`, which is also what `about.get` returns for the signed-in user, so `checkAccess` compares like with like. If the listing is refused (item 4), the adapter throws: it never reports "nobody else has access". |
| `create_only` | **false** | Neither create-only nor revision checks exist (above). The adapter emulates them as well as it can (§ 3 below), and correctness relies on what proposal 0002 already established for synced folders: single-writer files, and the key id in key paths. |

The kernel does not change. It already picks its rules from these three facts.

> Amendment (2026-12-20, [proposal 0007](0007-python-agent.md) § 7, FORMAT.md decision 43, approved by the project owner): `attestation` is now **true by default**. `modifiedBy` carries the email only when Drive returns `lastModifyingUser.emailAddress`; the kernel admits automatically only when both the account id and the email are attested, and falls back to the fingerprint, per file, when the email is missing (the open question of the trade-offs below is thereby closed). Item 1 is still to be measured (TESTING-google-drive.md V1), but its outcome no longer decides correctness: a hidden address only means six words instead of an automatic admission.

### 2. Paths, folders and duplicate names

- A list is one Drive folder (`FolderRef.id` = the folder's file id, stable across members and moves). The format paths of § 3 map to real sub-folders (`members/`, `keys/<epoch>/<kid>/`, `membership/`, `log/`), so a Drive list synced to a desktop by Google Drive for desktop is the same layout the Python CLI reads (proposal 0002).
- The creator pre-creates `members`, `keys`, `membership`, `log` when it creates the list, so the common sub-folders exist before anyone else can race on them. `keys/<epoch>` and `keys/<epoch>/<kid>` are created on demand.
- **Duplicate names are resolved deterministically.** Several non-trashed items with the same name in the same directory are possible (two writers racing, a crash between create and clean-up, or a collaborator doing it on purpose). Every reader applies the same rule:
  - **duplicate directories are one directory**: the listing is the union of their children;
  - **duplicate files**: the *canonical* file is the one with the earliest `createdTime`, then the smallest file id (byte order). It is the one listed, read and updated. Every other copy is reported through `conflictCopies` and becomes the sync issue `conflict copy` (FORMAT.md § 10.4), with a path of the form `<path> (duplicate <file id>)`, and is otherwise ignored.
- Files whose MIME type is a Google Workspace type (`application/vnd.google-apps.*`, other than folders) have no binary content and are ignored, like foreign names.

Why a duplicate gives an attacker nothing new: any collaborator with write access to the folder can already overwrite or truncate any file in place (Drive has no per-file write rights inside a shared folder). A duplicate that wins the canonical rule is equivalent to such an overwrite, which the signatures, the local copy and the checkpoints already detect (§ 10.2). A duplicate that loses is reported and ignored.

### 3. Writes

- **Create-only** (`list.json`, key files, first write of any file):
  1. query the directory for the name; if it exists, fail with `StorageExistsError`;
  2. take an id from `files.generateIds` and create the file with it (`uploadType=multipart`). A retried create reuses the id, so a network retry never creates a second file;
  3. **read after write**: list the name again. If the canonical file is not ours, delete our copy (its creator owns it, so it may) and fail with `StorageExistsError`, exactly as if the create had been refused.

  The window between steps 1 and 3 is where two creators can both succeed in Drive; step 3 makes all but one of them behave as refused, so the outcome is the create-only outcome. For key files this matters little anyway: the path names the key, so every copy holds the same key.
- **Revision check** (`ifRev`, for `members/<id>.json` and appends to `log/` and `membership/`): `rev` is the content's `md5Checksum` (not `version`, which also moves on changes invisible to the user and would cause spurious conflicts). The adapter reads the canonical file's `md5Checksum`, fails with `StorageConflictError` if it differs, then uploads the new content with `PATCH`. A write by someone else between the check and the upload is lost **for them**; it cannot be prevented on Drive. On the files concerned this is acceptable because each has one writer:
  - `log/<device>.jsonl` and `membership/<device>.jsonl` are written by one device. The only other writer of the same path is the same device in a second browser tab: the web client holds a [Web Locks](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API) lock per device and refuses to write from a second tab. Anything else writing there is an attacker, and the existing truncation / divergence detection and owner repair apply (§ 10.2–10.3);
  - `members/<id>.json` is rewritten by the devices of one member. Two of its devices adding themselves at the same time can lose one edit; the losing device finds itself missing at its next open and adds itself again (as in proposal 0002);
  - `list.json` is written once, by the creator, in a folder nobody else knows yet.
- Uploads use `application/octet-stream` so that Drive never converts a file.

### 4. Change detection

`watch()` and an explicit `pollChanges()` use `changes.getStartPageToken` once, then `changes.list` with the saved token (`includeRemoved=true`, `restrictToMyDrive=false`, `spaces=drive`). A change counts when its file id is one the adapter listed for the folder, or when one of its parents is a directory of the list. The web client polls every 5 s while the page is visible: one `changes.list` call (100 units) every 5 s is 1,200 units per minute per user, under 0.4 % of the per-user quota. A full listing of a list costs one `files.list` per directory level (4 levels, `or`-joined `in parents` clauses, paginated), only when something changed.

### 5. Errors and backoff

403 with reason `userRateLimitExceeded` / `rateLimitExceeded`, 429 and 5xx are retried with truncated exponential backoff (`2^n s` + up to 1000 ms of jitter from `crypto.getRandomValues`, capped at 32 s, 5 retries by default). 401 asks the injected token provider for a fresh token once, then retries. Other 4xx are not retried: 404 becomes `StorageNotFoundError`, other 403 `StorageAccessError`.

### 6. Authentication and scope

- The adapter receives `getAccessToken(opts?: { refresh: boolean })`; it does not load Google Identity Services. The web app uses the GIS **token model** and asks for a new token when it expires (no refresh token in the browser).

  > Amendment (2026-12-20, [proposal 0005](0005-persistent-session.md)): when the Worker holds the OAuth client secret, the web app uses the GIS **code model**; the Worker exchanges the code and refreshes access tokens, and the refresh token is kept sealed on the device. The token model stays as the fallback without the Worker.
- **Scope decision: `https://www.googleapis.com/auth/drive` (full Drive) for now**, plus `drive.appdata` for the encrypted identity backup. Whether `drive.file` plus a Picker selection of the folder grants access to files created by the other account is undocumented (item 2). The app is in OAuth "Testing" mode (fewer than 100 test users, re-consent every 7 days), where the full scope needs no verification. The scope is configurable (`VITE_GOOGLE_SCOPES`); [TESTING-google-drive.md](../TESTING-google-drive.md) contains the two-account experiment that decides whether `drive.file` is enough before the app leaves Testing mode.
  > Amendment (2026-12-20, [proposal 0008](0008-drive-file-scope.md)): V6 and V6b showed on real Drive that picking a list folder in the Picker under `drive.file` gives access to every file in it, whoever created it. **The web app now requests `drive.file` + `drive.appdata` only**; shared lists are opened through the Picker (also when a link is pasted), known lists Drive no longer serves offer **Grant access to this list**, and a periodic full sync backs up `changes.list` under a narrowed token. The Python agent's dedicated mode keeps `drive`.
- No token, key or decrypted content is logged. Request URLs logged in errors never include the token (it travels in the `Authorization` header).

### 7. Folder name

The engine passes the list name to `createFolder`. On Drive the folder name is plaintext metadata visible to Google and to every collaborator, while the list name is encrypted in `list.json`. The adapter therefore names the folder with a configurable function; the default is the neutral `Strandbox list`.

> ~~Amendment (2026-12-20): the web app names the folder `Strandbox – <list name>`. Several lists named `Strandbox list` could not be told apart in Drive, and invitations went to the wrong one. The trade-off is that the list name becomes visible to Google and to anyone the folder is shared with; task contents stay encrypted. The adapter's default stays neutral for other clients. Folders are referenced by id, so renaming one in Drive is safe.~~
>
> Amendment (2026-12-20, reverses the one above, approved by the project owner): the folder name must not reveal the list name. **New folders are named `Strandbox · <list code>`** (the default of both Drive adapters; the web app no longer overrides it), where the *list code* is the first 8 characters of the `list_id`, upper-cased and split in two, e.g. `Strandbox · K7QM-2XRA` (`listCode` / `list_code` in the kernel). The `list_id` is random and already in clear in `list.json`, so the code reveals nothing new; it is distinguishable (2^40 values) and stable, but it is a label, not an identifier. The engine now draws the `list_id` before `createFolder` and passes it as a hint (`createFolder(name, { listId })`, `create_folder(name, list_id=…)`); no file changes. The web app shows the same label under the list name, on the list cards and next to the folder link (Members → *Share link*, Sync), so a folder in Drive can be matched with its list. The Picker's prefilled search stays `Strandbox`, which matches old and new names.
>
> **Renaming old folders.** A client that owns the folder (`ownedByMe` in the folder metadata it already reads at each listing) and holds the list key renames it to the new scheme, once per session (web app) or run (Python agent), only if its current name is exactly one Strandbox gave it: `Strandbox list`, or `Strandbox – <name>` for the list's name (from `list.json` or the `settings` root) as the web app wrote it. Any other name — one the user chose — is left alone; collaborators never rename. Drive: `files.update` (`PATCH /drive/v3/files/{id}`, body `{name}`) accepts `drive.file` (<https://developers.google.com/workspace/drive/api/reference/rest/v3/files/update>), whose access covers the files the app created or the user picked (<https://developers.google.com/workspace/drive/api/guides/api-specific-auth>); `name` is writable (<https://developers.google.com/workspace/drive/api/reference/rest/v3/files>); writers may also modify metadata (<https://developers.google.com/workspace/drive/api/guides/ref-roles>), but only the owner's client does it, to avoid races and surprises. A failure (no access, offline) is ignored and tried again later. The old names stay in Drive's activity history; that cannot be undone from the API.

### 8. Owner role mapping (FORMAT.md § 8.1)

The approved design is unchanged: one protocol owner, removal by unshare, explicit rotation, fingerprint admission when there is no attestation. On Drive:

- **The creator owns the Drive folder**, which matches the initial protocol owner.
- **Protocol transfer + Drive transfer.** `transfer` stays a signed membership entry with exactly its current meaning. The web client then *offers* the Drive ownership of the folder (`permissions.update`/`create` with `role=writer`, `pendingOwner=true`); the new protocol owner's client shows "accept Drive ownership" and sets `role=owner`, `transferOwnership=true`. The two steps are independent: the protocol owner is authoritative for the kernel whether or not the Drive transfer completed. Files inside the folder keep their own owners (item 3).
- **Removal = unshare**: `permissions.delete` of the member's direct permission on the folder (an inherited permission cannot be deleted there and is reported by `checkAccess`). Known Drive-specific limit, consistent with the accepted trade-off of § 8.3: if Drive keeps a removed collaborator as the owner of the files it created (item 3), that account can still read and write **its own** files (its member document and its own logs), and nothing else. Its own lines are accepted without rotation anyway (§ 8.3); after "remove and rotate" they are cut.
- Any collaborator with share rights can also unshare others at the Drive level; that is a provider-level denial of service that the protocol cannot prevent (as on Dropbox).

## Trade-offs

- **No storage-level create-only or revision check.** Lost updates are possible against a concurrent writer of the same path; the format's single-writer discipline and its detection (signatures, local copy, checkpoints) carry correctness. Same model as synced folders.
- **Admission by fingerprint** until attestation is verified: one extra out-of-band step (six words) per invitee.
- ~~If attestation is turned on and `lastModifyingUser` is missing for a member document, admission of that member fails~~ — since proposal 0007 § 7 the kernel falls back to the fingerprint for that file (both languages).
- Polling, not push: a change shows up within about 5 s while the page is visible, and at the next focus otherwise.
- ~~The full `drive` scope is broader than needed; acceptable only while the app is in Testing mode.~~ — replaced by `drive.file` (proposal 0008).

## Alternatives rejected

- **Content-addressed or unique file names for every file** (e.g. `log/<device>-<n>.jsonl` chunks): would avoid in-place updates, but it is a format change (every reader, both languages, new vectors) to solve a problem single-writer files already solve; and Drive still lets anyone delete or add files.
- **Using `version` as the revision**: it moves on metadata changes too, which would turn harmless events into write conflicts.
- **App properties as a lock** (`appProperties`, compare-and-set by convention): Drive offers no atomic compare-and-set, so a lock is as racy as the write it protects.
- **`changes.watch`**: needs an HTTPS webhook, i.e. a backend.
- **Folder ownership as attestation** (`owners` of each file as "created by"): undocumented for files created in another user's folder, and ownership can be transferred; not a reliable author.
