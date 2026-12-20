import { describe, expect, it, vi } from "vitest";
import worker, { type Env, handleApi, MAX_BODY, REVOKE_URL, TOKEN_URL } from "../src/index.js";

const ORIGIN = "https://strandbox.app";
const env: Env = {
  GOOGLE_CLIENT_ID: "cid.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "s3cret",
  ALLOWED_ORIGINS: `${ORIGIN} http://localhost:4173`,
};

function req(path: string, body: unknown, init: { method?: string; headers?: Record<string, string>; raw?: string } = {}) {
  const method = init.method ?? "POST";
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers: { Origin: ORIGIN, "Content-Type": "application/json", "X-Requested-With": "XmlHttpRequest", ...init.headers },
    ...(method === "GET" || method === "HEAD" ? {} : { body: init.raw ?? JSON.stringify(body) }),
  });
}

/** A fake Google token/revoke endpoint that records what it was sent. */
function fakeGoogle(answer: (url: string, form: URLSearchParams) => { status: number; body: unknown } | "throw") {
  const calls: { url: string; form: URLSearchParams; contentType: string }[] = [];
  const f = vi.fn(async (url: string, init: RequestInit) => {
    const form = new URLSearchParams(String(init.body));
    calls.push({ url, form, contentType: new Headers(init.headers).get("Content-Type") ?? "" });
    const a = answer(url, form);
    if (a === "throw") throw new TypeError("network down");
    return new Response(typeof a.body === "string" ? a.body : JSON.stringify(a.body), { status: a.status });
  });
  return { f, calls };
}

const okToken = {
  access_token: "ya29.access",
  expires_in: 3599,
  refresh_token: "1//refresh",
  scope: "drive",
  token_type: "Bearer",
  id_token: "x",
};

describe("Worker /api/google (proposal 0005)", () => {
  it("exchanges a code with the client secret and returns only the token fields", async () => {
    const g = fakeGoogle(() => ({ status: 200, body: okToken }));
    const res = await handleApi(req("/api/google/token", { code: "4/abc", redirect_uri: "postmessage" }), env, g.f);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ access_token: "ya29.access", expires_in: 3599, refresh_token: "1//refresh", scope: "drive" });
    expect(g.calls).toHaveLength(1);
    const c = g.calls[0] as (typeof g.calls)[number];
    expect(c.url).toBe(TOKEN_URL);
    expect(c.contentType).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(c.form)).toEqual({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: "s3cret",
      code: "4/abc",
      grant_type: "authorization_code",
      redirect_uri: "postmessage",
    });
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("passes a PKCE code_verifier through and refuses a malformed one", async () => {
    const g = fakeGoogle(() => ({ status: 200, body: okToken }));
    const v = "a".repeat(43);
    expect((await handleApi(req("/api/google/token", { code: "c", redirect_uri: "postmessage", code_verifier: v }), env, g.f)).status).toBe(
      200,
    );
    expect(g.calls[0]?.form.get("code_verifier")).toBe(v);
    const bad = await handleApi(req("/api/google/token", { code: "c", redirect_uri: "postmessage", code_verifier: "short" }), env, g.f);
    expect(bad.status).toBe(400);
    expect(g.calls).toHaveLength(1);
  });

  it("accepts only postmessage or an allowed origin as redirect_uri", async () => {
    const g = fakeGoogle(() => ({ status: 200, body: okToken }));
    expect((await handleApi(req("/api/google/token", { code: "c", redirect_uri: ORIGIN }), env, g.f)).status).toBe(200);
    expect((await handleApi(req("/api/google/token", { code: "c", redirect_uri: `${ORIGIN}/auth/google` }), env, g.f)).status).toBe(200);
    expect(g.calls[1]?.form.get("redirect_uri")).toBe(`${ORIGIN}/auth/google`);
    const res = await handleApi(req("/api/google/token", { code: "c", redirect_uri: "https://evil.example" }), env, g.f);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_redirect_uri" });
    expect(g.calls).toHaveLength(2);
  });

  it("refreshes an access token", async () => {
    const g = fakeGoogle(() => ({
      status: 200,
      body: { access_token: "ya29.new", expires_in: 3599, scope: "drive", token_type: "Bearer" },
    }));
    const res = await handleApi(req("/api/google/refresh", { refresh_token: "1//refresh" }), env, g.f);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ access_token: "ya29.new", expires_in: 3599, scope: "drive" });
    expect(Object.fromEntries(g.calls[0]?.form ?? [])).toEqual({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: "s3cret",
      grant_type: "refresh_token",
      refresh_token: "1//refresh",
    });
  });

  it("passes Google's error code (only the code) through, e.g. invalid_grant", async () => {
    const g = fakeGoogle(() => ({
      status: 400,
      body: { error: "invalid_grant", error_description: "Token has been expired or revoked." },
    }));
    const res = await handleApi(req("/api/google/refresh", { refresh_token: "1//old" }), env, g.f);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_grant" });
  });

  it("revokes a token", async () => {
    const g = fakeGoogle(() => ({ status: 200, body: "" }));
    const res = await handleApi(req("/api/google/revoke", { token: "1//refresh" }), env, g.f);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ revoked: true });
    expect(g.calls[0]?.url).toBe(REVOKE_URL);
    expect(Object.fromEntries(g.calls[0]?.form ?? [])).toEqual({ token: "1//refresh" });
  });

  it("reports whether it is configured, and refuses to exchange without the secret", async () => {
    const g = fakeGoogle(() => ({ status: 200, body: okToken }));
    expect(await (await handleApi(req("/api/google/status", {}), env, g.f)).json()).toMatchObject({ available: true });
    const bare: Env = { GOOGLE_CLIENT_ID: "cid", ALLOWED_ORIGINS: ORIGIN };
    expect(await (await handleApi(req("/api/google/status", {}), bare, g.f)).json()).toEqual({ available: false, client_id: "cid" });
    const res = await handleApi(req("/api/google/token", { code: "c", redirect_uri: "postmessage" }), bare, g.f);
    expect(res.status).toBe(503);
    expect(g.calls).toHaveLength(0);
  });

  it("is strict: POST only, allowed Origin, X-Requested-With, JSON, small body", async () => {
    const g = fakeGoogle(() => ({ status: 200, body: okToken }));
    const body = { refresh_token: "r" };
    const get = await handleApi(req("/api/google/refresh", null, { method: "GET" }), env, g.f);
    expect(get.status).toBe(405);
    expect(get.headers.get("Allow")).toBe("POST");
    expect((await handleApi(req("/api/google/refresh", body, { headers: { Origin: "https://evil.example" } }), env, g.f)).status).toBe(403);
    const noOrigin = new Request(`${ORIGIN}/api/google/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Requested-With": "XmlHttpRequest" },
      body: JSON.stringify(body),
    });
    expect((await handleApi(noOrigin, env, g.f)).status).toBe(403);
    expect((await handleApi(req("/api/google/refresh", body, { headers: { "X-Requested-With": "" } }), env, g.f)).status).toBe(403);
    expect((await handleApi(req("/api/google/refresh", body, { headers: { "Content-Type": "text/plain" } }), env, g.f)).status).toBe(415);
    const big = await handleApi(
      req("/api/google/refresh", null, { raw: JSON.stringify({ refresh_token: "x".repeat(MAX_BODY) }) }),
      env,
      g.f,
    );
    expect(big.status).toBe(413);
    expect((await handleApi(req("/api/google/refresh", null, { raw: "{not json" }), env, g.f)).status).toBe(400);
    expect((await handleApi(req("/api/google/refresh", null, { raw: "[]" }), env, g.f)).status).toBe(400);
    expect((await handleApi(req("/api/google/refresh", {}), env, g.f)).status).toBe(400);
    expect((await handleApi(req("/api/google/other", body), env, g.f)).status).toBe(404);
    // localhost is allowed through the var
    expect((await handleApi(req("/api/google/status", {}, { headers: { Origin: "http://localhost:4173" } }), env, g.f)).status).toBe(200);
    expect(g.calls).toHaveLength(0);
  });

  it("tells the public client id in status (the agent sign-in page needs it)", async () => {
    const g = fakeGoogle(() => ({ status: 200, body: okToken }));
    expect(await (await handleApi(req("/api/google/status", {}), env, g.f)).json()).toEqual({
      available: true,
      client_id: env.GOOGLE_CLIENT_ID,
    });
  });

  it("lets a non-browser agent (no Origin, X-Strandbox-Client: agent) refresh, revoke and ask the status, not exchange a code", async () => {
    const g = fakeGoogle(() => ({ status: 200, body: { access_token: "ya29.new", expires_in: 3599 } }));
    const agent = (path: string, body: unknown, headers: Record<string, string> = {}) =>
      new Request(`${ORIGIN}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Requested-With": "XmlHttpRequest", "X-Strandbox-Client": "agent", ...headers },
        body: JSON.stringify(body),
      });
    const ok = await handleApi(agent("/api/google/refresh", { refresh_token: "1//refresh" }), env, g.f);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ access_token: "ya29.new", expires_in: 3599 });
    expect((await handleApi(agent("/api/google/status", {}), env, g.f)).status).toBe(200);
    expect((await handleApi(agent("/api/google/revoke", { token: "1//refresh" }), env, g.f)).status).toBe(200);
    // the code exchange stays browser-only
    const token = await handleApi(agent("/api/google/token", { code: "c", redirect_uri: "postmessage" }), env, g.f);
    expect(token.status).toBe(403);
    expect(await token.json()).toEqual({ error: "origin_not_allowed" });
    // still required: the refresh token, X-Requested-With, JSON; and the agent header only waives a missing Origin
    expect((await handleApi(agent("/api/google/refresh", {}), env, g.f)).status).toBe(400);
    expect((await handleApi(agent("/api/google/refresh", { refresh_token: "r" }, { "X-Requested-With": "" }), env, g.f)).status).toBe(403);
    expect((await handleApi(agent("/api/google/refresh", { refresh_token: "r" }, { "Content-Type": "text/plain" }), env, g.f)).status).toBe(
      415,
    );
    expect(
      (await handleApi(agent("/api/google/refresh", { refresh_token: "r" }, { "X-Strandbox-Client": "other" }), env, g.f)).status,
    ).toBe(403);
    const forged = await handleApi(agent("/api/google/refresh", { refresh_token: "r" }, { Origin: "https://evil.example" }), env, g.f);
    expect(forged.status).toBe(403);
    expect(g.calls.map((c) => c.form.get("grant_type") ?? "revoke")).toEqual(["refresh_token", "revoke"]);
  });

  it("maps an unreachable or garbled Google to 502 without details", async () => {
    const down = fakeGoogle(() => "throw");
    const r1 = await handleApi(req("/api/google/refresh", { refresh_token: "r" }), env, down.f);
    expect(r1.status).toBe(502);
    expect(await r1.json()).toEqual({ error: "upstream_unavailable" });
    const garbled = fakeGoogle(() => ({ status: 200, body: "<html>" }));
    expect((await handleApi(req("/api/google/refresh", { refresh_token: "r" }), env, garbled.f)).status).toBe(502);
    const noToken = fakeGoogle(() => ({ status: 200, body: { expires_in: 10 } }));
    expect((await handleApi(req("/api/google/refresh", { refresh_token: "r" }), env, noToken.f)).status).toBe(502);
  });

  it("never logs", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const g = fakeGoogle(() => ({ status: 400, body: { error: "invalid_grant" } }));
    await handleApi(req("/api/google/token", { code: "c", redirect_uri: "postmessage" }), env, g.f);
    await handleApi(req("/api/google/refresh", { refresh_token: "r" }), env, fakeGoogle(() => "throw").f);
    for (const s of spies) {
      expect(s).not.toHaveBeenCalled();
      s.mockRestore();
    }
  });

  it("hands non-API paths to the asset binding", async () => {
    const assets = { fetch: vi.fn(async () => new Response("index")) };
    const res = await worker.fetch(new Request(`${ORIGIN}/somewhere`), { ...env, ASSETS: assets });
    expect(await res.text()).toBe("index");
    expect(assets.fetch).toHaveBeenCalledOnce();
  });
});
