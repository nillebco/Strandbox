import { StorageAccessError, StorageNotFoundError } from "@strandbox/core";
import { describe, expect, it } from "vitest";
import { FALLBACK_SYNC_MS, fallbackSyncDue, isFolderUnreachable } from "../src/session.js";

describe("list session under drive.file (proposal 0008)", () => {
  it("runs a periodic full sync only when the token has no full drive scope", () => {
    const now = 1_000_000;
    expect(fallbackSyncDue(true, null, now)).toBe(false);
    expect(fallbackSyncDue(true, now - 10 * FALLBACK_SYNC_MS, now)).toBe(false);
    expect(fallbackSyncDue(false, null, now)).toBe(true);
    expect(fallbackSyncDue(false, now - FALLBACK_SYNC_MS + 1, now)).toBe(false);
    expect(fallbackSyncDue(false, now - FALLBACK_SYNC_MS, now)).toBe(true);
  });

  it("recognises Drive refusing the list folder itself, not a missing file inside it", () => {
    expect(isFolderUnreachable(new StorageNotFoundError("folder123"), "folder123")).toBe(true);
    expect(isFolderUnreachable(new StorageAccessError("files.get"), "folder123")).toBe(true);
    expect(isFolderUnreachable(new StorageNotFoundError("list.json"), "folder123")).toBe(false);
    expect(isFolderUnreachable(new Error("not found: folder123"), "folder123")).toBe(false);
  });
});
