/**
 * Minimal Drive REST v3 client: token injection, retries with truncated exponential backoff, error mapping.
 * Backoff as recommended in https://developers.google.com/workspace/drive/api/guides/limits
 * (403 "User rate limit exceeded", 429 "Rate limit exceeded": wait 2^n s + up to 1000 ms, capped).
 * Never logs or embeds the access token in an error: it only travels in the Authorization header.
 */
import { StorageAccessError, StorageNotFoundError } from "@strandbox/core";

export const DRIVE_API = "https://www.googleapis.com/drive/v3";
export const DRIVE_UPLOAD = "https://www.googleapis.com/upload/drive/v3";

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: Uint8Array | string },
) => Promise<{
  status: number;
  ok: boolean;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
}>;

export interface HttpOptions {
  /** Returns an OAuth access token; `refresh: true` after a 401 asks for a new one. */
  getAccessToken: (opts?: { refresh: boolean }) => Promise<string>;
  fetch?: FetchLike;
  /** Retries after the first attempt for rate limits and 5xx (default 5). */
  maxRetries?: number;
  /** Cap of the backoff in ms (default 32 000). */
  maxBackoffMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /**
   * True while the device is known to be offline (e.g. `!navigator.onLine`): requests fail at once with
   * DriveOfflineError instead of being sent, and a network failure is not retried.
   */
  isOffline?: () => boolean;
}

/** The device is offline: nothing was sent (or a network failure happened while offline). */
export class DriveOfflineError extends Error {
  constructor() {
    super("offline: Google Drive cannot be reached");
    this.name = "DriveOfflineError";
  }
}

export class DriveApiError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
    message: string,
  ) {
    super(`Drive API ${status}${reason ? ` ${reason}` : ""}: ${message}`);
    this.name = "DriveApiError";
  }
}

const RATE_REASONS = new Set(["userRateLimitExceeded", "rateLimitExceeded"]);

function jitterMs(): number {
  const b = new Uint16Array(1);
  globalThis.crypto.getRandomValues(b);
  return (b[0] as number) % 1001;
}

export interface Req {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  url: string;
  query?: Record<string, string | number | boolean | undefined>;
  json?: unknown;
  body?: Uint8Array;
  contentType?: string;
}

export class DriveHttp {
  private readonly f: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  constructor(private readonly o: HttpOptions) {
    // unbound, the browser fetch throws "Illegal invocation" when called as a method of this object
    this.f = o.fetch ?? (globalThis.fetch.bind(globalThis) as unknown as FetchLike);
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  private buildUrl(r: Req): string {
    const q = Object.entries(r.query ?? {}).filter(([, v]) => v !== undefined) as [string, string | number | boolean][];
    if (!q.length) return r.url;
    return `${r.url}?${q.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join("&")}`;
  }

  /** Sends a request and returns the raw body; throws DriveApiError / Storage*Error. */
  async raw(r: Req, what = ""): Promise<Uint8Array> {
    const url = this.buildUrl(r);
    const max = this.o.maxRetries ?? 5;
    let refreshed = false;
    let refreshNow = false;
    for (let attempt = 0; ; attempt++) {
      if (this.o.isOffline?.()) throw new DriveOfflineError();
      const token = await this.o.getAccessToken(refreshNow ? { refresh: true } : undefined);
      refreshNow = false;
      const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
      let body: Uint8Array | string | undefined;
      if (r.json !== undefined) {
        headers["Content-Type"] = "application/json; charset=UTF-8";
        body = JSON.stringify(r.json);
      } else if (r.body) {
        headers["Content-Type"] = r.contentType ?? "application/octet-stream";
        body = r.body;
      }
      let res: Awaited<ReturnType<FetchLike>> | null = null;
      try {
        res = await this.f(url, { method: r.method, headers, ...(body !== undefined ? { body } : {}) });
      } catch (e) {
        // network failure: retried like a 5xx (creates carry a pre-generated id, so a retry cannot duplicate)
        if (this.o.isOffline?.()) throw new DriveOfflineError();
        if (attempt >= max) throw e;
      }
      if (res?.ok) return new Uint8Array(await res.arrayBuffer());
      let reason = "";
      let message = "network error";
      if (res) {
        message = `HTTP ${res.status}`;
        try {
          const j = JSON.parse(await res.text()) as { error?: { message?: string; errors?: { reason?: string }[] } };
          reason = j.error?.errors?.[0]?.reason ?? "";
          message = j.error?.message ?? message;
        } catch {
          // non-JSON error body
        }
        if (res.status === 401 && !refreshed) {
          refreshed = true;
          refreshNow = true;
          attempt--;
          continue;
        }
        const retryable = res.status === 429 || res.status >= 500 || (res.status === 403 && RATE_REASONS.has(reason));
        if (!retryable || attempt >= max) {
          if (res.status === 404) throw new StorageNotFoundError(what || r.method);
          if (res.status === 403 && !RATE_REASONS.has(reason)) throw new StorageAccessError(`${what || r.method} (${reason || message})`);
          throw new DriveApiError(res.status, reason, message);
        }
      }
      await this.sleep(Math.min(2 ** attempt * 1000 + jitterMs(), this.o.maxBackoffMs ?? 32_000));
    }
  }

  async json<T>(r: Req, what = ""): Promise<T> {
    const b = await this.raw(r, what);
    return (b.length ? JSON.parse(new TextDecoder().decode(b)) : {}) as T;
  }
}

/** Escapes a string literal for the Drive query language (`\'` and `\\`). */
export const qstr = (s: string): string => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

/** multipart/related body: JSON metadata part, then the media part. */
export function multipart(meta: unknown, data: Uint8Array): { body: Uint8Array; contentType: string } {
  const rnd = new Uint8Array(12);
  globalThis.crypto.getRandomValues(rnd);
  const boundary = `strandbox_${[...rnd].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  const te = new TextEncoder();
  const head = te.encode(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`,
  );
  const tail = te.encode(`\r\n--${boundary}--`);
  const body = new Uint8Array(head.length + data.length + tail.length);
  body.set(head);
  body.set(data, head.length);
  body.set(tail, head.length + data.length);
  return { body, contentType: `multipart/related; boundary=${boundary}` };
}
