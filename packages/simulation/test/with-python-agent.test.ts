/**
 * 3-member simulation including the Python agent (spec § Tests): Alice and Bob in TypeScript on storage-memory,
 * the agent through `strandbox-tasks`. The folder is exchanged by export/import in LocalDirAdapter format, modifiedBy included.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ListEngine, StorageAccessError } from "@strandbox/core";
import { canonicalize, generateDevice, utf8 } from "@strandbox/crypto";
import { canonicalState, createTask, setTaskField, TASKS_APP } from "@strandbox/tasks";
import { describe, expect, it } from "vitest";
import { exportToDir, importFromDir } from "../src/fsbridge.js";
import { actor, MemoryCloud } from "../src/helpers.js";

const AGENT = join(import.meta.dirname, "..", "..", "..", "python");
const hasUv = spawnSync("uv", ["--version"]).status === 0;

describe.skipIf(!hasUv)("simulation with the Python agent", () => {
  it("invite, cross admission, concurrent writes, removal by the agent, tampering", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "strandbox-agent-"));
    const home = join(tmp, "agent-home");
    const rec = join(tmp, "recovery.txt");
    const dir = join(tmp, "list");
    const env = { ...process.env, STRANDBOX_HOME: home, STRANDBOX_RECOVERY_FILE: rec };
    const cli = (...args: string[]) =>
      execFileSync("uv", ["run", "--project", AGENT, "--frozen", "--quiet", "strandbox-tasks", ...args], {
        env,
        encoding: "utf8",
        cwd: tmp,
      }).trim();

    const cloud = new MemoryCloud();
    const alice = await actor(cloud, "alice");
    const bob = await actor(cloud, "bob");
    const agentAcct = { accountId: "acct-agent", email: "agent@example.com" };
    cloud.addAccount(agentAcct);
    const accounts = [alice, bob].map((a) => ({ accountId: a.adapter.acct.accountId, email: a.adapter.acct.email })).concat([agentAcct]);

    cli("init", "--account-id", agentAcct.accountId, "--email", agentAcct.email, "--provider", "memory", "--recovery-out", rec);
    const agentId = JSON.parse(cli("whoami")).member_id as string;

    const A = await ListEngine.create(alice.adapter, alice.me, TASKS_APP, "Home");
    let ampoule = "";
    await A.transact((d) => {
      ampoule = createTask(d, { title: "Change the light bulb" });
    });
    await A.invite("agent@example.com");
    await A.invite("bob@example.com");
    const toDir = () => exportToDir(cloud, A.folder.id, dir, accounts);
    const fromDir = () => importFromDir(cloud, A.folder.id, dir);

    // the agent joins: it writes members/<agent>.json from its own account
    toDir();
    expect(cli("join", dir)).toBe("pending admission");
    fromDir();
    const pend = (await A.sync()).pending.find((p) => p.memberId === agentId);
    expect(pend?.admissible).toBe(true);
    expect(await A.admitPending()).toEqual([agentId]);

    // Bob joins; the Python agent admits him (modifiedBy check on the Python side)
    const B = await ListEngine.open(bob.adapter, A.folder, bob.me, TASKS_APP);
    toDir();
    expect(cli("admit", dir)).toBe(bob.me.identity.memberId);
    fromDir();
    await B.sync();
    expect(B.hasKey(1)).toBe(true);

    // concurrent writes: Alice and Bob (TS) and the agent (Python) with no sync in between
    await A.transact((d) => setTaskField(d, ampoule, "priority", 2));
    await B.transact((d) => {
      createTask(d, { title: "Buy bread" });
    });
    toDir();
    const agentTask = cli("add", dir, "Reminder: electricity bill", "--label", "admin", "--priority", "3");
    cli("done", dir, ampoule);
    fromDir();
    await A.sync();
    await B.sync();
    toDir();
    const pyState = cli("state", dir);
    expect(canonicalize(canonicalState(A.doc))).toBe(pyState);
    expect(canonicalize(canonicalState(B.doc))).toBe(pyState);
    const st = canonicalState(A.doc).tasks;
    expect(st[ampoule]).toMatchObject({ done: true, priority: 2 });
    expect(st[agentTask]).toMatchObject({ title: "Reminder: electricity bill", labels: ["admin"], priority: 3 });

    // the agent removes Bob: new epoch, key wrapped for Alice and the agent only, "provider"-side unshare
    expect(cli("remove", dir, bob.me.identity.memberId)).toBe("2");
    fromDir();
    await A.sync();
    expect(A.epoch).toBe(2);
    expect(A.hasKey(2)).toBe(true);
    await expect(B.sync()).rejects.toBeInstanceOf(StorageAccessError);
    await A.transact((d) => {
      createTask(d, { title: "After Bob's removal" });
    });
    toDir();
    expect(JSON.parse(cli("list", dir, "--json"))).toHaveProperty([
      Object.keys(canonicalState(A.doc).tasks).find((k) => canonicalState(A.doc).tasks[k]?.title === "After Bob's removal") as string,
    ]);
    expect(cli("state", dir)).toBe(canonicalize(canonicalState(A.doc)));

    // tampering with a line written by the agent: rejected by a new device of Alice
    const report = JSON.parse(cli("sync", dir));
    expect(report.issues).toEqual([]);
    const agentDevice = JSON.parse(cli("whoami")).device_id as string;
    const logPath = join(dir, "log", `${agentDevice}.jsonl`);
    const lines = readFileSync(logPath, "utf8").trimEnd().split("\n");
    const o = JSON.parse(lines[0] as string);
    o.epoch = 2;
    lines[0] = canonicalize(o);
    writeFileSync(logPath, utf8(`${lines.join("\n")}\n`));
    fromDir();
    const A2 = await ListEngine.open(alice.adapter, A.folder, { identity: alice.me.identity, device: generateDevice() }, TASKS_APP);
    const r = await A2.sync();
    expect(r.issues.map((i) => [i.path, i.line, i.reason])).toContainEqual([`log/${agentDevice}.jsonl`, 1, "invalid signature"]);
    expect(Object.keys(canonicalState(A2.doc).tasks)).not.toContain(agentTask);
    // and the agent itself reports the same issue
    const pyReport = JSON.parse(cli("sync", dir));
    expect(pyReport.issues).toContainEqual({ path: `log/${agentDevice}.jsonl`, line: 1, reason: "invalid signature" });
  }, 120_000);
});
