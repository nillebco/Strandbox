/**
 * Test helper: what a client with leftover write access (or a modified client) can do — build validly signed
 * log lines and write them straight to storage, bypassing the engine. Used by simulations and vector generation.
 */
import { buildCheckpointLine, buildOpLine, captureUpdate, type Heads, hashLine, initialCursor, validateLogFile } from "@strandbox/core";
import { fromB64, unwrapEpochKey, utf8 } from "@strandbox/crypto";
import type { MemoryCloud } from "@strandbox/storage-memory";
import { createTask } from "@strandbox/tasks";
import * as Y from "yjs";
import type { Actor } from "./helpers.js";

const id = (a: Actor) => a.me.identity.memberId;
const logPath = (a: Actor) => `log/${a.me.device.deviceId}.jsonl`;

export async function forge(cloud: MemoryCloud, folder: string, who: Actor, listId: string, ts = "2027-01-01T00:00:00Z") {
  const path = logPath(who);
  const bytes = cloud.rawFiles(folder).get(path)?.data ?? new Uint8Array(0);
  const chain = validateLogFile(bytes, initialCursor("log", listId, who.me.device.deviceId), who.me.device.pub);
  const keyOf = async (epoch: string) => {
    const files = cloud.rawFiles(folder);
    const p = [...files.keys()].find((f) => f.startsWith(`keys/${epoch}/`) && f.endsWith(`/${id(who)}.age`)) as string;
    const pubs = new Map<string, Uint8Array>();
    for (const [f, s] of files)
      if (f.startsWith("members/")) pubs.set(f.slice(8, -5), fromB64(JSON.parse(new TextDecoder().decode(s.data)).ed25519_pub));
    const kid = p.split("/")[2] as string;
    return (await unwrapEpochKey(who.me.identity, files.get(p)?.data as Uint8Array, { listId, epoch, kid }, (m) => pubs.get(m) ?? null))
      .key;
  };
  let seq = chain.cursor.lastSeq;
  let prev = chain.cursor.prev;
  let out = new TextDecoder().decode(bytes);
  const push = (raw: string) => {
    seq++;
    prev = hashLine(raw);
    out += `${raw}\n`;
    cloud.tamper(folder, path, utf8(out), { accountId: who.adapter.acct.accountId });
  };
  return {
    async op(epoch: string, title: string) {
      const d = new Y.Doc();
      const payload = captureUpdate(d, (x) => void createTask(x, { title })) as Uint8Array;
      push(buildOpLine({ listId, device: who.me.device, epoch, seq: seq + 1, prev, ts, key: await keyOf(epoch), payload }));
    },
    checkpoint(membership: Heads) {
      push(buildCheckpointLine({ device: who.me.device, seq: seq + 1, prev, ts, heads: { log: {}, membership } }));
    },
  };
}
