import { deviceFromSeed, generateListKey, keyId, utf8 } from "@strandbox/crypto";
import { describe, expect, it } from "vitest";
import {
  buildCheckpointLine,
  buildOpLine,
  decryptOpLine,
  genesisPrev,
  hashLine,
  initialCursor,
  type OpLine,
  validateLogFile,
} from "../src/index.js";

const LIST = "listid";
const EPOCH = `e_${"a".repeat(32)}`;
const dev = deviceFromSeed(new Uint8Array(32).fill(1));
const key = generateListKey();
const ts = "2026-12-19T10:00:00Z";

function makeLog(n: number): string[] {
  const out: string[] = [];
  let prev = genesisPrev("log", LIST, dev.deviceId);
  for (let i = 1; i <= n; i++) {
    const raw =
      i === 2
        ? buildCheckpointLine({ device: dev, seq: i, prev, ts, heads: { log: { [dev.deviceId]: [1, prev] }, membership: {} } })
        : buildOpLine({ listId: LIST, device: dev, epoch: EPOCH, seq: i, prev, ts, key, payload: utf8(`p${i}`) });
    out.push(raw);
    prev = hashLine(raw);
  }
  return out;
}
const bytes = (lines: string[], nl = true) => utf8(lines.join("\n") + (nl && lines.length ? "\n" : ""));
const validate = (b: Uint8Array) => validateLogFile(b, initialCursor("log", LIST, dev.deviceId), dev.pub);

describe("v2 log/<device>.jsonl", () => {
  it("accepts a chain of operation and checkpoint lines, names the key and decrypts", () => {
    const r = validate(bytes(makeLog(3)));
    expect(r.issue).toBeUndefined();
    expect(r.valid.map((v) => v.line.t)).toEqual(["op", "cp", "op"]);
    const first = r.valid[0]?.line as OpLine;
    expect(first.kid).toBe(keyId(key));
    expect(new TextDecoder().decode(decryptOpLine(first, key, LIST, dev.deviceId))).toBe("p1");
    expect(() => decryptOpLine({ ...first, kid: "k_other" }, key, LIST, dev.deviceId)).toThrow();
    expect(() => decryptOpLine({ ...first, epoch: `e_${"b".repeat(32)}` }, key, LIST, dev.deviceId)).toThrow();
  });
  it("tampered line: it and the rest are ignored", () => {
    const lines = makeLog(4);
    const o = JSON.parse(lines[1] as string);
    o.heads.membership = { d_aaaa: [9, "0".repeat(64)] };
    lines[1] = JSON.stringify(o, Object.keys(o).sort());
    const r = validate(bytes(lines));
    expect(r.valid).toHaveLength(1);
    expect(r.issue).toMatchObject({ line: 2 });
  });
  it("reorder, replay, partial last line, wrong key, v1 line", () => {
    const l = makeLog(3);
    expect(validate(bytes([l[1] as string])).issue?.reason).toBe("prev mismatch");
    expect(validate(bytes([l[0] as string, l[0] as string])).issue?.reason).toBe("seq not strictly increasing");
    const partial = validate(bytes(l, false)); // a trailing partial line waits: not an issue
    expect([partial.issue, partial.valid.length]).toEqual([undefined, 2]);
    expect(
      validateLogFile(bytes(l), initialCursor("log", LIST, dev.deviceId), deviceFromSeed(new Uint8Array(32).fill(2)).pub).issue?.reason,
    ).toBe("invalid signature");
    expect(validate(utf8('{"v":1}\n')).issue?.reason).toBe("unknown line version");
  });
});
