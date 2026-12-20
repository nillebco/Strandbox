# Testing the web app with two Google accounts

This guide walks two people (Alice and Bob, each with their own Google account) through sharing an encrypted task list stored in a Google Drive folder, first locally (`pnpm --filter @strandbox/web dev`), then on <https://strandbox.app>. It also contains the checks that settle the "to verify" points of [proposal 0003](proposals/0003-google-drive.md), including the `drive.file` experiment.

Everything described here has been exercised automatically only against a **fake** Drive (unit tests and a Playwright test with two browser contexts). Nothing has been run against real Google yet: this guide is that test.

## 0. One-time setup (project owner)

In the Google Cloud project `83519627408`:

1. **APIs**: enable the *Google Drive API* and the *Google Picker API*.
2. **OAuth consent screen**: publishing status *Testing*; add both Google accounts as **test users** (Testing mode allows up to 100; consent expires after 7 days, then the app simply asks again). Scopes: `.../auth/drive` and `.../auth/drive.appdata`.
3. **OAuth client** (type *Web application*, id `83519627408-s5mdr4n1s5itd0efc3uc1j3lt9bqgmqd.apps.googleusercontent.com`): *Authorized JavaScript origins* `http://localhost:5173`, `http://localhost:4173` and `https://strandbox.app`. *Authorized redirect URIs* (redirect sign-in, proposal 0005): `https://strandbox.app/auth/google`, `http://localhost:5173/auth/google`, `http://localhost:4173/auth/google`. Copy the client **secret** into the Worker secret `GOOGLE_CLIENT_SECRET` (README § "Google refresh tokens"); without it the app uses the token model (a popup every hour).
4. **API key** (optional, for the Picker): *Credentials → Create credentials → API key*, restrict it to *HTTP referrers* `http://localhost:5173/*` and `https://strandbox.app/*` and to the *Google Picker API*. Without a key the app still opens a list from its Drive folder link.

## 1. Run locally

```bash
pnpm install
cp apps/web/.env.example apps/web/.env.local     # fill VITE_GOOGLE_API_KEY if you made one; never commit .env.local
pnpm --filter @strandbox/web dev                 # http://localhost:5173
```

Use exactly `http://localhost:5173` (not `127.0.0.1`): the passkey relying party is `localhost` in development and `strandbox.app` in production, nothing else.

Two people on one computer: use **two browser profiles** (or Chrome and another Chromium browser). Passkeys, IndexedDB and the Google session are per profile. A passkey provider with the **PRF** extension is needed (recent Chrome/Edge with Google Password Manager or a platform authenticator, Safari 18+ with iCloud Keychain). Without PRF the app says so and offers an identity unlocked by the recovery phrase only.

## 2. The two-account test

Write down what you see at each ✔ (it goes into REPORT.md).

### Alice

1. Open the app, **Create identity with a passkey**. Write down the 24 words, tick the box, **Continue**.
2. **Sign in with Google** (Alice's account), accept the Drive consent.
3. **New list** → `Weekend` → **Create**. Add two tasks, tick one.
4. ✔ In <https://drive.google.com>, Alice sees a folder **Strandbox list** with `keys/`, `log/`, `members/`, `membership/` and `list.json`. Download `log/d_….jsonl`: no task title in clear.
5. **Members** → invite Bob's Gmail address → **Invite**. ✔ Bob receives Google Drive's share email.

### Bob

6. Open the app in his own profile, create his identity (passkey), **Sign in with Google** with Bob's account.
7. **Open a shared list**: **Choose a folder in Google Drive** (the Picker, tab *Shared with me*) or paste the folder link from the email → **Open**.
8. ✔ Bob sees **Waiting for admission** and six words.

### Admission (automatic, or out of band)

Since FORMAT.md decision 43 the Drive adapter trusts `lastModifyingUser` when Drive gives both the account and its address (V1).

9. ✔ Alice: **Members** shows *Admitted automatically: bob@…* within about 5 s of Bob opening the list (her client checked the invitation and Drive's word for Bob's account and address). Record ✔/✘.
10. Only if instead *Waiting for admission* asks for six words (Drive hid Bob's address from Alice): Bob reads his six words to Alice **by phone or in person**; ✔ a wrong word gives `fingerprint mismatch`; Bob's six words → **Admit**.
11. ✔ Within about 5 s Bob's page shows the list name and Alice's tasks.

### Working together

12. Both add, edit (click a title), tick and delete tasks. ✔ Each change shows on the other side within ~5 s while the tab is visible (time it; the J4 criterion is "under 10 s").
13. ✔ **Sync** tab: no issue; *Access without a key*: "Only members have access".
14. Alice shares the folder by hand (Drive web) with a third address. ✔ After **Sync now**, the *Sync* tab lists that address under *Access without a key*. Remove that share again.
15. Open a second tab of the app in the same profile and unlock. ✔ It says Strandbox is open in another tab.
16. **Lock**, then unlock with the passkey; lock again and unlock with the 24 words. ✔ Both work.
17. Leave a tab open more than an hour (the Google access token lifetime). ✔ With the Worker secret set: syncing goes on with no banner and no popup (the token is refreshed through `/api/google/refresh`). Without it (token model): a banner offers **Reconnect Google**; after it, syncing resumes.

### Owner actions

18. Alice **Make owner** on Bob. ✔ Bob's *Members* shows him as owner and an **Accept Drive ownership** button; Alice's Drive receives nothing yet. Bob accepts. ✔ In Drive, the folder's owner is now Bob (Drive's own consent screen may appear, by email).
19. Bob (now owner) **Remove** Alice. ✔ Alice's next sync fails with "not found"; Bob's *Members* lists only Bob; the folder's sharing no longer shows Alice.
20. Optional: re-share by hand, re-admit is **not** possible with the same identity (by design); try **Remove + rotate** and **Rotate key** on a fresh list with a third account.

### Second device

21. On another browser profile signed in to Alice's Google account: **Restore from Google Drive** (the encrypted identity is backed up in the hidden app-data folder), then unlock with the passkey (if synced) or the 24 words. ✔ Alice's lists open; her new device is added to her member document automatically.
22. On that second profile, unlocked: in **Passkeys**, **Add a passkey on this device**. ✔ Two passkeys are listed. **Lock**, then **Unlock with passkey** with the new one. ✔ It opens. Back on the first profile: **Lock**, unlock with the first passkey. ✔ It still opens, and **Passkeys** now lists both (merged from the Drive backup). **Remove** the second one there. ✔ One passkey left; the recovery phrase still unlocks.
23. Proton Pass (or any provider that syncs one passkey to several apps): create the identity with a Proton Pass passkey on one client (e.g. the iOS app), restore it on another (e.g. the browser extension) and **Unlock with passkey**. If it says the passkey *did not unlock your identity*, unlock with the 24 words: the app offers **Re-register this passkey for this device** or **Add a passkey**. Try **Add a passkey** first (a new Proton Pass passkey for this client), lock, unlock with it. ✔ It opens here, and the original client still opens with its own. Record which client gives which result; re-registering instead replaces the passkey's entry in the identity file (see REPORT § 3e).

## 2b. Persistent session (proposal 0005)

On strandbox.app with `GOOGLE_CLIENT_SECRET` set (`POST /api/google/status` answers `{"available":true}`, README).

1. Fresh profile: create or restore the identity with **Remember this device** ticked (default), **Sign in with Google**. ✔ Google's consent screen appears in a popup (it appears at every Google sign-in in code mode — expected). ✔ The app shows the account. DevTools → Network: one `POST /api/google/token` answered 200. ✔/✘ If it answers 400 `redirect_uri_mismatch`, record it: the popup exchange `redirect_uri` must then change (proposal 0005, "to verify").
2. Close the tab, come back after more than an hour (or the next day): ✔ the lists show with no passkey prompt and no Google popup; opening a list syncs (`POST /api/google/refresh` 200 in Network).
3. **Lock**, reload: ✔ the passkey is asked; after it, ✔ Drive works with no Google popup.
4. Untick **Remember this device** at the next unlock, reload: ✔ the passkey is asked again.
5. Offline: with the device remembered, turn the network off and reload: ✔ the app opens unlocked, lists open from the device, a task can be added (**Offline — 1 change waiting**), ✔ no request to `/api/` in DevTools while offline. Network back on: ✔ **Synced** with no popup.
6. Revoke Strandbox at <https://myaccount.google.com/permissions>, then add a task: ✔ within a sync the app shows **Reconnect Google** (refresh refused with `invalid_grant`); after reconnecting, syncing resumes. (In OAuth *Testing* mode the same happens by itself after 7 days.)
7. iPhone: Safari → strandbox.app → Share → *Add to Home Screen*; open it from the Home Screen, create or restore the identity, **Sign in with Google**. ✔ The app goes to Google's page and comes back to Strandbox (to `/auth/google`, then the address is cleaned) signed in. Record whether the return happens inside the installed app or in Safari, and any message shown (a sign-in failure is always shown, never silent).
8. DevTools → Application → IndexedDB → `strandbox` → `kv`: ✔ `remember/key` is a `CryptoKey` (extractable: false), `remember/session` holds binary `iv`/`ct` only; ✔ *Local storage* is empty; ✔ *Cache storage* has no `/api/` URL.

## 3. Checks that settle the "to verify" items (proposal 0003)

Use the API Explorer ("Try this method") on <https://developers.google.com/workspace/drive/api/reference/rest/v3/files/get>, **signed in as Bob**, with a file id taken from the Drive web URL of one of **Alice's** files (`members/<alice-id>.json`) and `fields=owners,lastModifyingUser`. Then the same signed in as Alice on one of Bob's files.

| # | Question | How | Record |
|---|---|---|---|
| V1 | Does another collaborator see `lastModifyingUser.permissionId` and `emailAddress`? | the request above, and step 9 | both fields present? Attestation is on by default since decision 43: with both, admission is automatic; without the address, the app falls back to the six words (no failure either way) |
| V3 | Who owns a file Bob created in Alice's folder? Does a folder ownership transfer move the files inside? | `owners` of Bob's `log/…` file before and after step 18 | owner email(s) |
| V3b | After removal (step 19), can the removed account still open its own files? | Alice, removed: open <https://drive.google.com/drive/shared-with-me> and search `d_` | visible / not |
| V4 | Can a writer list the folder's permissions? | step 13 on **Bob's** side, before step 18 | list shown, or "Access list unavailable" |
| V5 | Content Security Policy | on strandbox.app, DevTools console during sign-in, Picker and sync | any "Refused to …" message, with the blocked URL |

## 4. The `drive.file` experiment

Goal: find out whether the narrow `drive.file` scope is enough, so the app can leave Testing mode without Google's restricted-scope verification.

1. Both accounts: revoke Strandbox at <https://myaccount.google.com/permissions>.
2. In `apps/web/.env.local` set
   `VITE_GOOGLE_SCOPES=https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive.appdata`
   and restart `pnpm --filter @strandbox/web dev`. Also add `drive.file` to the consent screen scopes.
3. Alice creates a **new** list and invites Bob (files created by the app are always accessible to it under `drive.file`).
4. Bob opens it **through the Picker** (pasting the link cannot grant `drive.file` access). Record:
   - ✔/✘ the list opens (Bob can list and read `list.json`, `members/`, Alice's `log/`);
   - ✔/✘ Bob can write his member document and log;
5. Alice syncs: ✔/✘ she can read **Bob's** files (she never picked them; they were created by the app under Bob's account).
6. After admission, both add tasks: ✔/✘ changes propagate both ways (also check that `changes.list` reports the other account's files).

If any ✘ appears, keep the full `drive` scope (the current default). Record the result in REPORT.md § "Google Drive".

## 4a. The agent (proposal 0007)

Needs the Worker and the web build deployed with this branch (`/agent-login.html`, `X-Strandbox-Client`), `pass-cli` logged in, `fnox`, and a Proton Pass vault (here `agents`).

**Dedicated account** (a third Google account, `agent@…`, added as a test user):

1. `cd python && uv run strandbox agent setup --pass-vault agents`: sign in with the **agent's** account on the page that opens, paste the token. ✔/✘ both items appear in Proton Pass; `~/.config/strandbox/fnox.toml` is written; answer `y` to register the MCP server if you use Claude Code.
2. Alice invites `agent@…` to a list; then `fnox -c ~/.config/strandbox/fnox.toml exec -- uv run strandbox agent join "<folder link>"`. ✔/✘ Alice's Members screen says *Admitted automatically: agent@…* within about 5 s.
3. `fnox -c ~/.config/strandbox/fnox.toml exec -- uv run strandbox-tasks --drive "<folder link>" add "From the agent"`: ✔/✘ the task shows in Alice's app.
4. Rerun step 1: ✔/✘ everything is *reused*, nothing is asked.

**Own account** (`--google-account own`, scope `drive.file`):

5. `uv run strandbox agent setup --pass-vault agents-own --google-account own --fnox-file ~/.config/strandbox/fnox-own.toml`: sign in with **Alice's** account; ✔/✘ the consent screen only asks for files Strandbox uses (not the whole Drive); choose Alice's list folders in the Picker, plus one list **Bob created** and shared with her. ✔/✘ the CLI lists the lists it joined.
6. In a list Alice created: Members → **Admit my agent**. ✔/✘ admitted; `strandbox-tasks --drive <link> list` (with `fnox-own.toml`) shows the tasks.

| # | Question | How | Record |
|---|---|---|---|
| V6 | With `drive.file`, does picking a **folder** give the token access to the files **other accounts** created in it? (undocumented: the Picker docs only say picking grants access to the picked items) | step 5–6 on the list Bob created, and on Alice's list once Bob has written to it | ✔ the agent reads Bob's member document and log / ✘ the agent stops with "Google Drive does not give this agent the files other members wrote…" |
| V7 | Is the popup `redirect_uri` of the agent page accepted (`postmessage`)? | step 1 | ✔, or `redirect_uri_mismatch` (then retry with `/agent-login.html?redirect_uri=origin`) |

If V6 is ✘, own mode only works for lists whose files were all created by the user's own Strandbox (lists the user created, before anyone else writes): use the dedicated mode for shared lists.

## 4b. Offline check (proposal 0004)

Needs a production build (the service worker is only registered there): `pnpm --filter @strandbox/web build && pnpm --filter @strandbox/web preview` (http://localhost:4173), or strandbox.app.

1. Alice opens the list once online, waits for **Synced** in the list header, then reloads the page once (the service worker now controls it).
2. Turn the network off (airplane mode, or DevTools → Network → Offline). Reload: ✔/✘ the app loads; unlock with the passkey; ✔/✘ the list name shows under *Your lists* and the list opens with its tasks, without signing in to Google.
3. Add, tick and edit a few tasks: ✔/✘ each change shows at once; the header says **Offline — N changes waiting** with the right N.
4. Open *Members*: ✔/✘ invite, admit, remove, rotate and make owner are disabled with the "needs a connection" message.
5. Turn the network back on. If the header says **Reconnect Google**, click the banner's button. ✔/✘ the header goes to **Synced** within a few seconds, and Bob sees the changes at his next poll (about 5 s).
6. Two tabs: open strandbox.app in a second tab of the same browser: ✔/✘ it says Strandbox is open in another tab; close the first tab: ✔/✘ the second one takes over without a reload.
7. In DevTools → Application → Cache storage: ✔/✘ only strandbox.app URLs (no `googleapis.com`); in IndexedDB → `strandbox` → `kv`: ✔/✘ list entries are under `sealed/<member-id>/` and their values are binary (no task title, no list name in clear).
8. On strandbox.app: `curl -sI https://strandbox.app/sw.js` shows `Cache-Control: no-cache` and a JavaScript content type; `curl -sI https://strandbox.app/manifest.json` a JSON content type; Chrome → ⋮ → *Install Strandbox* is offered (✔/✘; the manifest has only an SVG icon, see REPORT.md § 3d).

## 5. On strandbox.app

Deployment is a Cloudflare **Worker with static assets** and a small script for `/api/*` only (proposal 0005), configured by `wrangler.jsonc` at the repository root ([static assets](https://developers.cloudflare.com/workers/static-assets/), [`_headers`](https://developers.cloudflare.com/workers/static-assets/headers/), [script + assets](https://developers.cloudflare.com/workers/static-assets/routing/worker-script/)):

- build command: `pnpm install --frozen-lockfile && pnpm --filter @strandbox/web build` (Node 22);
- deploy command: `npx wrangler deploy` (wrangler is a root dev dependency);
- build variables: `VITE_GOOGLE_CLIENT_ID`, `VITE_GOOGLE_APP_ID`, `VITE_GOOGLE_API_KEY` (public values, compiled into the bundle);
- custom domain `strandbox.app` attached in the dashboard;
- Worker secret `GOOGLE_CLIENT_SECRET` (Settings → Variables and Secrets → Add → type Secret), see README.

Then repeat section 2 with Alice and Bob on two different computers, and run V5. Check the response headers of `https://strandbox.app/` (`Content-Security-Policy`, `Cross-Origin-Opener-Policy`) with `curl -sI https://strandbox.app/`, and of a deep link such as `https://strandbox.app/anything` (SPA fallback: same headers, `index.html`).

## What to send back

The ✔/✘ of sections 2–4b (including 2b and 4a), the V1–V7 answers, the propagation time measured at step 12, and any message from the *Sync* tab's issue list or from the browser console (they never contain keys or task content).
