# Proposal 0005 — Persistent session: remember this device, refresh Google access

Status: accepted for implementation (approved by the project owner, 2026-12-20). **No format change**: nothing in a shared folder, in `identity.enc` or in the identity backup changes; no version bump, no new vector. Everything below is client-local state, plus a small stateless endpoint on the Worker that already serves the app. Python is unchanged.

## Motivation

Today every page reload asks for the passkey (the identity is only ever held in memory), and the Google access token from the Identity Services **token model** lives about an hour with no refresh token; PR #9 keeps it sealed in the vault only for that hour. After a reload the next day the user has to unlock with the passkey *and* sign in to Google again before anything syncs. The goal: after a reload — even days later — the user lands in their lists with Google Drive access, with no prompt, on a device they chose to trust; and an explicit way back to the stricter behaviour.

## Two changes

1. **Remember this device.** After an unlock, the key of `identity.enc` (the DEK) is kept on the device, encrypted under a **non-extractable WebCrypto AES-GCM key** generated on the device. On load the app opens the stored `identity.enc` with it and unlocks silently.
2. **Google refresh token through the Worker.** The web app switches to the Identity Services **code model**; the Worker exchanges the code for an access token *and a refresh token* with the OAuth client secret, and later refreshes the access token. The refresh token is stored sealed on the device; the client secret never leaves the Worker.

## Threat model and trade-offs

What we protect against, and what we give up, on a device where "Remember this device" is on:

| Attacker | Before | After |
|---|---|---|
| Reads the disk / a backup of the browser profile (IndexedDB files) without running code as the user | Sees ciphertext only (vault, `identity.enc`, device key) | **Same.** The wrapping key is a non-extractable `CryptoKey`; IndexedDB stores it in the browser's own format and the browser never hands out its bytes to page scripts. Whether its raw bytes are readable on disk depends on the browser and the OS (Chrome on macOS/Windows encrypts it with the OS keystore-protected profile key; Linux without a keyring may not). We rely on the browser here, not on our own crypto. |
| Runs script in the strandbox.app origin (XSS, malicious extension with host access) | Could wait for the next unlock and read the identity from memory | Can unlock at any time: it can *use* the non-extractable key (decrypt), just not export it. The strict CSP (`script-src 'self'` + two Google script URLs) stays the main defence. |
| Has the unlocked device in hand (shared or stolen laptop with an open browser session) | Needs the passkey (user verification) or the 24 words | **Gets in** until the user locks, the 30-day idle limit passes, or site data is cleared. This is the explicit trade-off of the checkbox, and why it can be unticked and why "Lock" exists. |
| Steals a refresh token (by any of the above) | n/a (no refresh token) | Can mint Drive access tokens for the scopes granted, until the user revokes Strandbox at <https://myaccount.google.com/permissions> or the app signs out. It cannot do so from another origin without the client secret: the token endpoint requires it for a web client, and only the Worker holds it. |
| The Worker operator / Cloudflare | Serves the app (could already serve malicious code) | Additionally sees, in transit, Google authorization codes, refresh tokens and access tokens (never list content, keys or the identity). It stores none of them and logs none of them. Serving the JavaScript is already full trust, so this adds no new party. |

What does not change: list content, keys and the identity never leave the device unencrypted; Google still sees only ciphertext in Drive; the Worker never sees anything decrypted.

## Data stored

In the existing IndexedDB key/value store (`strandbox` → `kv`):

| Key | Content | Protection |
|---|---|---|
| `remember/key` | The device-binding `CryptoKey` (AES-GCM, 256 bits, `extractable: false`, usages `encrypt`/`decrypt`), stored as the object itself (structured clone). Never exported. | Browser |
| `remember/session` | `{ v: 1, memberId, lastUsed, iv, ct }`; `ct` = AES-GCM(`remember/key`, `iv`, JSON `{ dek }`, AAD = `"strandbox/web/v1/remember\n" + memberId`), a fresh 12-byte `iv` from `crypto.getRandomValues` per write | `remember/key` |
| `sessionStorage` `strandbox/google-oauth-state`, `strandbox/google-oauth-return` | During a redirect sign-in only: the random `state` and the path to return to. Not secret, single use, removed on return. | — |
| `sealed/<member-id>/google/token` | `{ token, expiresAt, hint, refreshToken? }` — the access token for its hour (unchanged) plus, new, the Google refresh token | The vault of proposal 0004 (XChaCha20-Poly1305 under a key derived from the identity) |

Only the DEK is kept, not the identity itself: on load the app opens the `identity.enc` already stored on the device (`identity`) with `openIdentityWithDek` and derives the identity and the device key exactly as after a passkey unlock. A DEK that no longer opens the stored file (another identity imported, file replaced) clears the record.

The refresh token goes into the vault rather than into its own device-bound record: on a remembered device the vault is readable at load (the identity is unlocked silently), so the refresh token is usable without any prompt; on a device that is not remembered, or after "Lock", it is only readable after a passkey or recovery unlock — which is the behaviour we want, and keeps one place for Google credentials. Nothing decrypted is ever put in `localStorage` or `sessionStorage`.

## Lock policy

- **Default on.** The unlock and creation screens show **Remember this device** (ticked). Unticking it unlocks for this page load only, and removes any existing record.
- **Lock** (header button) removes `remember/key` and `remember/session`, then locks. The next load asks for the passkey or the 24 words. The Google refresh token stays sealed in the vault, so after the next unlock Drive works again without a Google popup.
- **Use another identity** (forget the identity on this device) removes both records too.
- **Different identity in the backup**: when the identity backup sync reports that the Google account holds another identity (`DifferentIdentityError`), the records are removed (the next load asks again), so a device never keeps silently unlocking an identity that disagrees with its Google account.
- **Idle limit**: `REMEMBER_MAX_IDLE_DAYS = 30` (a constant in `apps/web/src/remember.ts`). `lastUsed` is updated at every silent unlock and at most once a day while the page is visible; a record older than the limit is deleted at load instead of being used.
- Removing the key is enough to make the record useless; the record is deleted as well.

## Google: code model and refresh through the Worker

Verified in the official documentation (2026-12-20):

- Code model in the browser, popup UX: `google.accounts.oauth2.initCodeClient({ client_id, scope, ux_mode: 'popup', callback, error_callback, login_hint, select_account })`, then `requestCode()`; the callback receives `{ code, scope }` or `{ error }`. In popup mode `redirect_uri` is "ignored" by the client. The guide recommends a custom header such as `X-Requested-With: XmlHttpRequest` on the request that sends the code to the backend, checked by the server, against CSRF. <https://developers.google.com/identity/oauth2/web/guides/use-code-model>, <https://developers.google.com/identity/oauth2/web/reference/js-reference>
- Code exchange: `POST https://oauth2.googleapis.com/token` (form-encoded) with `client_id`, `client_secret`, `code`, `grant_type=authorization_code`, `redirect_uri`; response `access_token`, `expires_in`, `refresh_token`, `scope`, `token_type`. Refresh: same endpoint with `grant_type=refresh_token`, `refresh_token`; response `access_token`, `expires_in`, `scope`, `token_type`. Revocation: `POST https://oauth2.googleapis.com/revoke` with `token` (access or refresh token; revoking an access token also revokes its refresh token), 200 on success, 400 with an error code otherwise. `invalid_grant` on a refresh means the token "may have expired or has been invalidated" (revoked, account deleted or disabled). A refresh token is only returned with `access_type=offline`, and a second one for the same user only with `prompt=consent`. <https://developers.google.com/identity/protocols/oauth2/web-server>
- `access_type` and `prompt` are not options of `initCodeClient` (they are not in the reference). Reading Google's served client script (`https://accounts.google.com/gsi/client`, 2026-12-20) shows that the code client always sends `access_type=offline` and `prompt=consent` (`select_account consent` with `select_account: true`), so every code exchange returns a refresh token; the consent screen is shown at every Google sign-in, which now happens rarely.
- **Exchange `redirect_uri` for the popup flow — to verify against real Google.** The guide says the value used at the exchange "is the origin of the calling page". The client script, in popup mode, sends `redirect_uri=storagerelay://https/<host>?id=…`, the mechanism for which Google's server-side libraries have long used the literal `postmessage` at the exchange. The app sends `postmessage` by default (`VITE_GOOGLE_CODE_REDIRECT_URI` changes it; the Worker only accepts `postmessage` or one of its allowed origins). If the manual test gets `redirect_uri_mismatch`, set it to `https://strandbox.app` and add that URI under *Authorized redirect URIs* of the OAuth client. With `postmessage`, no redirect URI has to be registered; the *Authorized JavaScript origins* are what the popup checks.
- **Redirect UX for installed web apps.** On iOS, an app added to the Home Screen (`display-mode: standalone`, `navigator.standalone`) cannot use the GIS popup (it opens nothing or cannot report back: reported on a real device). There, and whenever the popup fails to open (`error_callback` type `popup_failed_to_open`), the app uses the code client with `ux_mode: 'redirect'` and `redirect_uri: <origin>/auth/google`. Google then "sends a GET request to the endpoint specified by redirect_uri, sharing the authorization code in the URL code parameter", with `state`; the guide recommends the OAuth 2.0 `state` parameter against CSRF in redirect mode (RFC 6749 § 10.12) (<https://developers.google.com/identity/oauth2/web/guides/use-code-model#redirect_mode>). The client script navigates with `window.location` (no form post, so `form-action 'self'` does not interfere). The app keeps a random 256-bit `state` and the path to come back to in `sessionStorage` (neither is secret; single use), and at `/auth/google` it takes the code and state out of the address bar at once (`history.replaceState`), checks the state, exchanges the code through `/api/google/token` with `redirect_uri = <origin>/auth/google`, and continues at the saved path. The redirect URI **must be registered** under *Authorized redirect URIs*: `https://strandbox.app/auth/google`, plus `http://localhost:4173/auth/google` and `http://localhost:5173/auth/google` (and `http://localhost:8787/auth/google` for `wrangler dev`) for development. On Cloudflare `/auth/google` is not an asset, so the SPA fallback serves `index.html`; the service worker answers that navigation with the cached shell, and the query string stays in the page's address. If the identity is locked when the user comes back (device not remembered), the code is exchanged anyway and the tokens are kept in memory, then sealed into the vault right after the unlock.
- **PKCE is not used.** Neither the GIS code client (its reference has no `code_challenge`; the served script has none) nor the web-server guide documents PKCE for a web application client; the confidential client secret (held by the Worker) plus `state` (redirect) or the `X-Requested-With` check (popup) are what Google documents for this flow. The Worker accepts an optional `code_verifier` (documented for installed apps, <https://developers.google.com/identity/protocols/oauth2/native-app>) so a future PKCE flow needs no Worker change; the web app does not send it.
- **Testing mode**: Google's OAuth documentation states elsewhere that for an app in publishing status *Testing* with an external user type, refresh tokens expire after 7 days. That is the expected behaviour until the app leaves Testing mode: after 7 days the refresh fails with `invalid_grant` and the app shows **Reconnect Google** once.

Worker (`apps/worker`, Cloudflare Workers static assets + script; <https://developers.cloudflare.com/workers/static-assets/routing/worker-script/>, <https://developers.cloudflare.com/workers/static-assets/binding/#run_worker_first>): `wrangler.jsonc` gains `main` and `assets.binding: "ASSETS"`, and `assets.run_worker_first: ["/api/*"]`, so every other path is still served by the asset layer (SPA fallback included) without running the script. Routes:

| Route | Body | Answer |
|---|---|---|
| `POST /api/google/status` | `{}` | `{ available }`: true when the client id and the secret are configured |
| `POST /api/google/token` | `{ code, redirect_uri, code_verifier? }`; `redirect_uri` ∈ {`postmessage`, an allowed origin, an allowed origin + `/auth/google`} | `{ access_token, expires_in, refresh_token?, scope? }` |
| `POST /api/google/refresh` | `{ refresh_token }` | `{ access_token, expires_in, scope? }` |
| `POST /api/google/revoke` | `{ token }` | `{ revoked: true }` |

> Amendment (2026-12-20, [proposal 0007](0007-python-agent.md)): `status`, `refresh` and `revoke` accept a request **without** an `Origin` header when it carries `X-Strandbox-Client: agent` (non-browser agent; every other check unchanged). `token` stays browser-only.

Every request must be `POST`, `Content-Type: application/json`, carry `X-Requested-With: XmlHttpRequest`, come from an allowed `Origin` (`ALLOWED_ORIGINS` var: `https://strandbox.app`; a local `.dev.vars` adds `http://localhost:5173` / `http://localhost:4173` / `http://localhost:8787`), and have a body of at most 4 KiB. Errors are `{ error: "<code>" }` with Google's OAuth error code passed through (`invalid_grant`, …) and nothing else from Google's answer. The Worker stores nothing, has no `console` call, and never puts a token in a URL (the Workers invocation logs record request metadata, not bodies). Same origin, so no CORS headers. Since `_headers` is not applied to Worker responses (<https://developers.cloudflare.com/workers/static-assets/headers/>), the script sets its own `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'` and `Referrer-Policy: no-referrer`. The client secret is a Worker **secret** (`GOOGLE_CLIENT_SECRET`), the client id a plain var (`GOOGLE_CLIENT_ID`, public). The service worker of proposal 0004 never handles `/api/*` (it only answers GET for the app shell; this is now explicit).

Web app: `GoogleAuth` gets two modes. **Code mode** (Worker available): sign-in = code popup + `/api/google/token`; `getAccessToken()` returns the current token, or refreshes through `/api/google/refresh` (one request at a time, never a popup); `invalid_grant` drops the refresh token and shows **Reconnect Google**; a network failure leaves it in place (offline). **Token mode** (the current behaviour, kept as the fallback): used when the Worker is not there (local `vite dev`/`preview` without `wrangler dev`, or a Worker without the secret). The mode is chosen by `VITE_GOOGLE_AUTH_MODE` = `code` | `token` | `auto` (default `auto`: one `POST /api/google/status` at the first sign-in or refresh; anything but `{ available: true }` means token mode for this page load). Sign-out revokes the refresh token through `/api/google/revoke`.

## Failure modes

| Event | Behaviour |
|---|---|
| Refresh token revoked by the user, expired (7 days in Testing mode), or account disabled | `/api/google/refresh` → `invalid_grant`: the refresh token is dropped from the vault, the banner says **Reconnect Google**; one popup gets a new one. Pending changes stay queued (proposal 0004). |
| Client secret rotated in the Google console | Old refresh tokens keep working with the new secret (they belong to the client, not to the secret); during the switch, set the new value as the Worker secret first. If Google answers `invalid_client`, the app treats it like `invalid_grant` for the user (reconnect) and it is a configuration error to fix in Cloudflare. |
| Secret missing (fresh deployment, local dev) | `status` says `available: false`: token mode, exactly today's behaviour. |
| Offline | Silent unlock works offline (it is local). The access token is not refreshed; lists open from the local store and writes queue; refresh happens at the next sync once online. |
| Worker down or returning 5xx | Refresh fails as a network error: the refresh token is kept and the next attempt retries; the banner offers a reconnect popup only if the user wants to. |
| Worker without its secret (`refresh`/`token` → 503 `not_configured`) | *Amended by [proposal 0008](0008-drive-file-scope.md):* token model for this page load (one-hour tokens, popup at the next user gesture) with a discreet note; the refresh token is kept sealed and tried again at the next page load. Before, the user was stuck on "The Google token service could not be reached". |
| IndexedDB cleared / private window | No record: normal unlock. |
| Browser cannot store a `CryptoKey` in IndexedDB or lacks AES-GCM | Saving the record fails silently and the app behaves as if the box was unticked. |
| Popup cannot open, or installed iOS web app | Redirect UX (above). A state that does not match, a cancelled consent or a refused exchange is shown to the user; a sign-in never fails silently. |
| Two tabs | Both read the same record; the Web Lock of proposal 0004 still lets one write. "Lock" in one tab clears the record for both; the other keeps its in-memory session until reload. |

## Consistency with earlier decisions

- **No hand-written cryptography.** The device-binding key is WebCrypto AES-GCM with a non-extractable key, which is the point: the key never exists in JavaScript memory, which `@noble/*` cannot offer. This is a **narrow exception approved by the project owner**, now written in CLAUDE.md: WebCrypto non-extractable keys may be used **for local device-binding only**; everything that is shared, synced or part of the format stays on `@noble/*` / age (TypeScript) and PyNaCl / pyrage (Python). Random values still come from `crypto.getRandomValues`.
- **"No backend" (README).** The Worker already serves the app; the script adds a stateless token exchange that holds a credential the browser must not hold. It sees no list data and stores nothing. Without it the app works as before (token mode).
- **Proposal 0003 § 6** said "token model, no refresh token in the browser". The refresh token now does live in the browser, sealed; minting access tokens from it still needs the Worker (client secret). § 6 is amended by this proposal; the scope decision is unchanged.
- **Proposal 0004**: the vault stays the one store for data at rest; the remembered record is an additional, smaller wrapper around the DEK; the service worker still never touches non-shell or cross-origin traffic.
- **Logging rule**: nothing secret in logs, in the app or in the Worker.

## Alternatives rejected

- **Keep the identity itself (or the vault key) in the record** instead of the DEK: same exposure, more data; the DEK plus the stored `identity.enc` already rebuild everything with the existing code path.
- **`@noble` AES/XChaCha with a key in IndexedDB**: the key bytes would be readable by any script and from the profile files; no gain over plain storage.
- **A Worker-side session (cookie) holding the refresh token**: the Worker would become stateful (KV/D1), and a cookie session is a new attack surface (CSRF); the stateless exchange keeps the token on the device.
- **Our own popup to Google's authorization endpoint with PKCE** instead of GIS: gives explicit `access_type`/`prompt`/PKCE, but needs a registered redirect page and our own popup handling; GIS already sends `access_type=offline` and `prompt=consent` in code mode. The Worker accepts an optional `code_verifier` so this stays possible.
- **Passkey on every load with a longer-lived Google grant only**: solves half the problem; the passkey prompt on every reload is the main complaint.
