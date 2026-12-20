import { deviceFromSeed, generateListKey, utf8 } from "@strandbox/crypto";
import { describe, expect, it } from "vitest";
import { hashLine, v1 } from "../src/index.js";

const { buildLogLine, decryptLogLine, genesisPrev, initialCursor, validateLogFile } = v1;

const LIST = "listid";
const dev = deviceFromSeed(new Uint8Array(32).fill(1));
const key = generateListKey();

function makeLog(n: number, epochs: number[] = []): string[] {
  const out: string[] = [];
  let prev = genesisPrev("log", LIST, dev.deviceId);
  for (let i = 1; i <= n; i++) {
    const { raw } = buildLogLine({
      listId: LIST,
      device: dev,
      epoch: epochs[i - 1] ?? 1,
      seq: i,
      prev,
      ts: "2026-12-19T10:00:00Z",
      key,
      payload: utf8(`p${i}`),
    });
    out.push(raw);
    prev = hashLine(raw);
  }
  return out;
}
const bytes = (lines: string[], trailingNewline = true) => utf8(lines.join("\n") + (trailingNewline && lines.length ? "\n" : ""));
const validate = (b: Uint8Array) => validateLogFile(b, initialCursor("log", LIST, dev.deviceId), dev.pub);

describe("v1 reader: log/<device>.jsonl", () => {
  it("accepts a valid chain and decrypts", () => {
    const r = validate(bytes(makeLog(3)));
    expect(r.issue).toBeUndefined();
    expect(r.valid).toHaveLength(3);
    const first = r.valid[0];
    expect(first && new TextDecoder().decode(decryptLogLine(first.line, key, LIST, dev.deviceId))).toBe("p1");
  });
  it("tampered line: it and the rest are ignored", () => {
    const lines = makeLog(4);
    const o = JSON.parse(lines[1] as string);
    o.ct = o.ct.replace(/^./, (c: string) => (c === "A" ? "B" : "A"));
    lines[1] = JSON.stringify(o, Object.keys(o).sort());
    const r = validate(bytes(lines));
    expect(r.valid).toHaveLength(1);
    expect(r.issue?.line).toBe(2);
    expect(r.issue?.reason).toMatch(/signature/);
  });
  it("reordered / deleted line: prev mismatch", () => {
    const l = makeLog(3);
    expect(validate(bytes([l[0] as string, l[2] as string])).issue?.reason).toMatch(/seq|prev/);
    expect(validate(bytes([l[1] as string])).issue?.reason).toMatch(/prev/);
  });
  it("replayed seq", () => {
    const l = makeLog(2);
    expect(validate(bytes([l[0] as string, l[0] as string])).issue?.reason).toMatch(/seq/);
  });
  it("wrong device key", () => {
    const r = validateLogFile(bytes(makeLog(1)), initialCursor("log", LIST, dev.deviceId), deviceFromSeed(new Uint8Array(32).fill(2)).pub);
    expect(r.issue?.reason).toMatch(/signature/);
  });
  it("non-canonical JSON refused", () => {
    const l = makeLog(1);
    const o = JSON.parse(l[0] as string);
    expect(validate(bytes([JSON.stringify(o, null, 1).replace(/\n/g, "")])).issue?.reason).toMatch(/canonical/);
  });
  it("incomplete last line reported", () => {
    const r = validate(bytes(makeLog(2), false));
    expect(r.valid).toHaveLength(1);
    expect(r.issue?.reason).toMatch(/incomplete/);
  });
  it("decreasing epoch refused", () => {
    expect(validate(bytes(makeLog(2, [2, 1]))).issue?.reason).toMatch(/epoch/);
  });
  it("incremental read from a cursor", () => {
    const l = makeLog(3);
    const r1 = validate(bytes(l.slice(0, 2)));
    const r2 = validateLogFile(bytes(l), r1.cursor, dev.pub);
    expect(r2.valid.map((v) => v.line.seq)).toEqual([3]);
  });
  it("ciphertext is bound to the device and seq (AAD)", () => {
    const r = validate(bytes(makeLog(1)));
    const line = r.valid[0]?.line;
    expect(line).toBeDefined();
    if (!line) return;
    expect(() => decryptLogLine(line, key, LIST, "d_autre")).toThrow();
    expect(() => decryptLogLine({ ...line, seq: 9 }, key, LIST, dev.deviceId)).toThrow();
  });
});
