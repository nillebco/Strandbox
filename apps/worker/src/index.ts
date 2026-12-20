/**
 * The strandbox.app Worker: static assets (apps/web/dist) plus a small, stateless Google OAuth token endpoint
 * (docs/proposals/0005-persistent-session.md). Only `/api/*` runs this script (`assets.run_worker_first`); every
 * other path is answered by the asset layer.
 *
 * Google OAuth 2.0 for web server applications (token exchange, refresh, revocation):
 * https://developers.google.com/identity/protocols/oauth2/web-server
 * Identity Services code model (popup UX, X-Requested-With check): https://developers.google.com/identity/oauth2/web/guides/use-code-model
 * Worker script with static assets: https://developers.cloudflare.com/workers/static-assets/routing/worker-script/
 *
 * Nothing is stored and nothing is logged: there is no console call in this file, tokens only travel in bodies.
 */

export interface Env {
  /** OAuth client id (public, a plain var). */
  GOOGLE_CLIENT_ID?: string;
  /** OAuth client secret (a Worker secret, never a var). */
  GOOGLE_CLIENT_SECRET?: string;
  /** Allowed `Origin` values, separated by spaces or commas (e.g. "https://strandbox.app"). */
  ALLOWED_ORIGINS?: string;
  ASSETS?: { fetch(request: Request): Promise<Response> };
}

type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
export const MAX_BODY = 4096;
/** The web app's redirect-UX return path (apps/web/src/google.ts REDIRECT_PATH). */
export const REDIRECT_PATH = "/auth/google";
const MAX_FIELD = 2048;
/**
 * Non-browser clients (the Python agent, docs/proposals/0007-python-agent.md) send no `Origin` and this header.
 * The Origin and X-Requested-With checks defend browsers against cross-site requests; a browser always sends
 * `Origin` on a POST (https://fetch.spec.whatwg.org/#origin-header), so a request without one is not a browser's,
 * and for such a client the Origin check was never a barrier (it can send any header). What protects `refresh`
 * is the refresh token itself. The code exchange (`token`) stays browser-only.
 */
export const AGENT_HEADER = "X-Strandbox-Client";
const AGENT_ROUTES = ["status", "refresh", "revoke"];

const SECURITY_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
};

const json = (status: number, body: unknown, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { ...SECURITY_HEADERS, ...extra } });
const fail = (status: number, error: string, extra?: Record<string, string>) => json(status, { error }, extra);

const origins = (env: Env) => (env.ALLOWED_ORIGINS ?? "").split(/[\s,]+/).filter(Boolean);

/** Reads at most MAX_BODY bytes; null when the body is larger. */
async function readBody(request: Request): Promise<string | null> {
  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (declared > MAX_BODY) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

const str = (v: unknown, max = MAX_FIELD): string | null => (typeof v === "string" && v.length > 0 && v.length <= max ? v : null);

/** Posts a form to Google; returns the parsed JSON and the status, or null when Google cannot be reached or answers non-JSON. */
async function google(
  doFetch: Fetch,
  url: string,
  form: Record<string, string>,
): Promise<{ status: number; body: Record<string, unknown> } | null> {
  let res: Response;
  try {
    res = await doFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
    });
  } catch {
    return null;
  }
  const text = await res.text().catch(() => "");
  if (!text) return { status: res.status, body: {} };
  try {
    const body = JSON.parse(text) as unknown;
    return body && typeof body === "object" ? { status: res.status, body: body as Record<string, unknown> } : null;
  } catch {
    return null;
  }
}

/** Google's OAuth error code only (never its description or anything else from its answer). */
function googleError(r: { status: number; body: Record<string, unknown> }): Response {
  const code = typeof r.body.error === "string" && /^[a-z_]{1,64}$/.test(r.body.error) ? r.body.error : "google_error";
  return fail(r.status >= 500 ? 502 : 400, code);
}

function tokens(body: Record<string, unknown>, withRefresh: boolean): Record<string, unknown> | null {
  const access = str(body.access_token, 8192);
  const expires = Number(body.expires_in);
  if (!access || !Number.isFinite(expires) || expires <= 0) return null;
  const out: Record<string, unknown> = { access_token: access, expires_in: expires };
  if (typeof body.scope === "string") out.scope = body.scope;
  if (withRefresh && typeof body.refresh_token === "string") out.refresh_token = body.refresh_token;
  return out;
}

export async function handleApi(request: Request, env: Env, doFetch: Fetch = (i, o) => fetch(i, o)): Promise<Response> {
  const path = new URL(request.url).pathname;
  const route = path.startsWith("/api/google/") ? path.slice("/api/google/".length) : null;
  if (!route || !["status", "token", "refresh", "revoke"].includes(route)) return fail(404, "not_found");
  if (request.method !== "POST") return fail(405, "method_not_allowed", { Allow: "POST" });
  const origin = request.headers.get("Origin");
  const agent = origin === null && request.headers.get(AGENT_HEADER) === "agent" && AGENT_ROUTES.includes(route);
  if (!agent && (!origin || !origins(env).includes(origin))) return fail(403, "origin_not_allowed");
  if (request.headers.get("X-Requested-With") !== "XmlHttpRequest") return fail(403, "missing_header");
  if (!(request.headers.get("Content-Type") ?? "").toLowerCase().startsWith("application/json")) return fail(415, "json_required");
  const text = await readBody(request);
  if (text === null) return fail(413, "body_too_large");
  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(text || "{}") as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return fail(400, "invalid_request");
    body = parsed as Record<string, unknown>;
  } catch {
    return fail(400, "invalid_request");
  }

  const clientId = env.GOOGLE_CLIENT_ID ?? "";
  const secret = env.GOOGLE_CLIENT_SECRET ?? "";
  // the client id is public (it ships in the web app); the agent sign-in page reads it here
  if (route === "status") return json(200, { available: Boolean(clientId && secret), ...(clientId ? { client_id: clientId } : {}) });
  if (!clientId || !secret) return fail(503, "not_configured");

  if (route === "token") {
    const code = str(body.code);
    const redirect = str(body.redirect_uri, 256);
    if (!code || !redirect) return fail(400, "invalid_request");
    // popup UX exchanges with "postmessage" (or an origin, if registered by hand); redirect UX with <origin>/auth/google
    const allowed = ["postmessage", ...origins(env), ...origins(env).map((o) => `${o}${REDIRECT_PATH}`)];
    if (!allowed.includes(redirect)) return fail(400, "invalid_redirect_uri");
    const form: Record<string, string> = {
      client_id: clientId,
      client_secret: secret,
      code,
      grant_type: "authorization_code",
      redirect_uri: redirect,
    };
    if (body.code_verifier !== undefined) {
      const v = str(body.code_verifier, 128);
      if (!v || !/^[A-Za-z0-9._~-]{43,128}$/.test(v)) return fail(400, "invalid_request");
      form.code_verifier = v;
    }
    const r = await google(doFetch, TOKEN_URL, form);
    if (!r) return fail(502, "upstream_unavailable");
    if (r.status !== 200) return googleError(r);
    const out = tokens(r.body, true);
    return out ? json(200, out) : fail(502, "upstream_invalid");
  }

  if (route === "refresh") {
    const refresh = str(body.refresh_token);
    if (!refresh) return fail(400, "invalid_request");
    const r = await google(doFetch, TOKEN_URL, {
      client_id: clientId,
      client_secret: secret,
      grant_type: "refresh_token",
      refresh_token: refresh,
    });
    if (!r) return fail(502, "upstream_unavailable");
    if (r.status !== 200) return googleError(r);
    const out = tokens(r.body, false);
    return out ? json(200, out) : fail(502, "upstream_invalid");
  }

  // revoke
  const token = str(body.token, 8192);
  if (!token) return fail(400, "invalid_request");
  const r = await google(doFetch, REVOKE_URL, { token });
  if (!r) return fail(502, "upstream_unavailable");
  if (r.status !== 200) return googleError(r);
  return json(200, { revoked: true });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (new URL(request.url).pathname.startsWith("/api/")) return handleApi(request, env);
    // only reached if run_worker_first is widened: hand everything else to the asset layer
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("Not found", { status: 404 });
  },
};
