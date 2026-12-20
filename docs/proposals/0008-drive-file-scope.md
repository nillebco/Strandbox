# Proposal 0008 — The web app uses `drive.file`, not the restricted `drive` scope

Status: accepted for implementation (requested by the project owner, 2026-12-20, after the real-Drive checks V6 and V6b). **No format change**: no byte of any file changes, no version bump, no new vector. It amends [proposal 0003](0003-google-drive.md) § 6 (scope decision) and [proposal 0005](0005-persistent-session.md) (Worker failure modes).

## Motivation

`https://www.googleapis.com/auth/drive` is a **restricted** scope: an app that requests it cannot leave OAuth *Testing* mode (100 test users, refresh tokens that die after 7 days) without Google's restricted-scope verification and a yearly third-party security assessment. `drive.file` and `drive.appdata` are **non-sensitive** scopes (<https://developers.google.com/workspace/drive/api/guides/api-specific-auth>): no verification beyond the brand review. Strandbox only ever touches its own list folders and its hidden app-data file, so full Drive access was never needed — the open question was whether `drive.file` is *enough* for a folder several accounts write into.

## What was verified on real Drive

Proposal 0003 left item 2 open: "whether `drive.file` + selecting the folder in the Picker gives access to the files *other* accounts created in it". It is undocumented: the scope's description is "files … that you open with an app or that the user shares with an app" (scopes guide above), and the Picker guide only says picking grants access to the picked items. The test page `/drive-file-test.html` (token model, `drive.file` only, `setAppId` set, nothing stored, contents never displayed) picks a list folder in the Picker, then lists it recursively and reads one byte of every file.

| Check | Who picks | Result (2026-12-20) |
|---|---|---|
| V6 | the folder's **owner** (Alice), on a list where Bob had written | ✔ "Yes: drive.file covers other members' files in a picked folder" — Bob's member document and logs listed and readable |
| V6b | an **invitee** (Bob, another Google account) picking the folder **Alice owns** | ✔ same answer — Alice's files (and those of other members) listed and readable |

So picking a list folder once in the Picker gives the app the whole sub-tree, in both directions. Still **to verify** (TESTING-google-drive.md):

- **V6c** — a folder the app *created* and the creator never picked: does the creator's `drive.file` token see the files **other members** later create inside it? Google documents access to files the app created, not to their future children written by other accounts. If ✘, the creator sees members' files disappear from listings (they cannot be admitted, their lines are not read): the Sync tab offers **Grant access to this list** (below), which picks the folder once and fixes it. The fake Drive assumes ✔.
- **V6d** — does `changes.list` with a `drive.file` token report changes to files other accounts created in a picked folder? `changes.list` accepts `drive.file` (<https://developers.google.com/workspace/drive/api/reference/rest/v3/changes/list>) but neither it nor the changes guide (<https://developers.google.com/workspace/drive/api/guides/manage-changes>) says which files a narrowed token sees. The client therefore does not rely on it (fallback below). The fake Drive assumes the pessimistic answer (only the account's own files and the items it picked are reported).
- **V6e** — the Picker narrowed to one folder id (`DocsView.setFileIds`) shows that folder and lets the user pick it, for a folder shared with the user.

## Decision

1. **Web app scopes**: `drive.file` + `drive.appdata` by default (`DEFAULT_SCOPES` in `apps/web/src/config.ts`); `VITE_GOOGLE_SCOPES` still overrides. The Google Cloud consent screen ("Data Access") declares `drive.file` and `drive.appdata` and no longer `drive`.
2. **Creating a list**: unchanged. Folders and files the app creates are covered by `drive.file`.
3. **Opening a shared list always goes through the Picker**, because the Picker is what grants `drive.file` access:
   - **Choose a folder in Google Drive**: the Picker with the *Shared with me* view first and the search prefilled with `Strandbox` (unchanged).
   - **Paste a folder link**: the app parses the id, then opens the Picker **narrowed to that one folder** with `DocsView.setFileIds(id)` — "Sets the file IDs included in the view … If you include the file ID of a file that the user doesn't have access to, the file is excluded from the view" (<https://developers.google.com/workspace/drive/picker/reference/picker.docsview.setfileids>; it overrides `setParent`/`setEnableDrives`, so neither is set). The user confirms with one click (**Select**). If the picked id is not the pasted one, or the Picker is cancelled, nothing opens. Without Picker configuration (`VITE_GOOGLE_APP_ID` unset) the app opens the id directly, which only works with a token that has full `drive`.
4. **Lists already known on this device** keep opening from the local store. If Drive answers 404 (or 403) for the list folder — expected after the scope change for a list that was opened by link and never picked — the list shows **Grant access to this list**, which opens the narrowed Picker on it and syncs again. The same button is in the Sync tab while the token has no full `drive` (covers V6c).
5. **Existing tokens**: the app records the scopes Google granted (`scope` of the token, code-exchange and refresh responses; GIS `TokenResponse.scope` / `CodeResponse.scope`, "a space-delimited list of scopes that are approved by the user", <https://developers.google.com/identity/oauth2/web/reference/js-reference>) and keeps them with the sealed token. A refresh token issued with full `drive` keeps working: nothing assumes `drive.file`, and nothing assumes `drive`. GIS's `include_granted_scopes` defaults to `true` (same reference), so a user who once granted `drive` may still get it back at a new sign-in until they revoke Strandbox at <https://myaccount.google.com/permissions>; the app only **requests** `drive.file` + `drive.appdata`.
6. **Change detection**: `changes.list` stays the fast path. While the granted scopes do not include full `drive`, the session also runs a full sync every `FALLBACK_SYNC_MS` (30 s) while the page is visible, whatever the change feed says (V6d). Cost: one `files.list` per directory level (≈ 4 × 100 units) every 30 s, about 800 units per minute per user, 0.25 % of the per-user quota (<https://developers.google.com/workspace/drive/api/guides/limits>).
7. **Python agent**: unchanged. `own` mode already uses `drive.file` + the Picker (proposal 0007); V6/V6b settle its open question in its favour. `dedicated` mode keeps `drive` on a separate Google account whose Drive holds nothing else; if the web client is published, the agent sign-in page (`/agent-login.html`) still asks for `drive` in dedicated mode, which only works for test users while `drive` is not declared — use `own` mode, or keep the dedicated account as a test user (open question below).

## UX consequences

- An invitee always goes through one Picker click, even when pasting the link. The share email's message already says "choose this folder".
- A list opened by link before this change, on a device whose new token has only `drive.file`, needs one **Grant access to this list** click.
- The app cannot discover lists by itself (it never could: there is no listing of "all Strandbox folders"); the Picker's prefilled search does that job.
- The consent screen shrinks from "See, edit, create and delete all of your Google Drive files" to "See, edit, create and delete only the specific Google Drive files you use with this app".

## Worker unavailable (amends proposal 0005, "Failure modes")

Real incident: the Worker lost `GOOGLE_CLIENT_SECRET`; `/api/google/status` answered `{available: false}` and `/api/google/refresh` 503 `not_configured`. A user with a sealed refresh token was stuck on "The Google token service could not be reached", because a restored refresh token forces code mode and a 5xx was treated as a transient failure forever.

New behaviour:

| Event | Behaviour |
|---|---|
| `refresh` (or `token`) answers 503 `not_configured` | Code mode is off for this page load: the app uses the GIS token model (one-hour tokens, popup or redirect at the next user gesture) and shows a discreet note ("Google's token service is unavailable: Google may ask you to sign in again every hour"). The refresh token is **kept** sealed; the next page load tries it again. |
| `status` answers `{available: false}`, or cannot be reached, at a sign-in | Token model for this page load (as before), same note. |
| Other 5xx, or the Worker cannot be reached during a refresh | Unchanged: transient, the refresh token stays, the next sync retries. |

## Alternatives rejected

- **Keep `drive` and pass the restricted-scope verification**: a yearly paid security assessment for a scope the app does not need.
- **`drive.readonly` + `drive.file`**: `drive.readonly` is restricted too.
- **Asking every member to re-pick at every open**: unnecessary; Drive keeps the grant per file for the app.
