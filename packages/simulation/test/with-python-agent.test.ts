/**
 * Simulations including the Python agent (`strandbox-tasks`): Alice, Bob and Dave in TypeScript on storage-memory,
 * the agent on a local directory. The folder is exchanged by export/import in LocalDirAdapter format, modifiedBy included.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ListEngine, StorageAccessError } from "@strandbox/core";
import { canonicalize, utf8 } from "@strandbox/crypto";
import { canonicalState, createTask, setTaskField, TASKS_APP } from "@strandbox/tasks";
import { describe, expect, it } from "vitest";
import { forge } from "../src/forge.js";
import { exportToDir, importFromDir } from "../src/fsbridge.js";
import { actor, MemoryCloud } from "../src/helpers.js";

const PY = join(import.meta.dirname, "..", "..", "..", "python");
const hasUv = spawnSync("uv", ["--version"]).status === 0;

describe.skipIf(!hasUv)("simulation with the Python agent", () => {
  it("cross admission, concurrent writes, concurrent removals (TS + Python) converging, cutoff, truncation repaired by the agent", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "strandbox-agent-"));
    const dir = join(tmp, "list");
    const env = { ...process.env, STRANDBOX_HOME: join(tmp, "agent-home"), STRANDBOX_RECOVERY_FILE: join(tmp, "recovery.txt") };
    const cli = (...args: string[]) =>
      execFileSync("uv", ["run", "--project", PY, "--frozen", "--quiet", "strandbox-tasks", ...args], {
        env,
        encoding: "utf8",
        cwd: tmp,
      }).trim();

    const cloud = new MemoryCloud();
    const [alice, bob, dave] = await Promise.all(["alice", "bob", "dave"].map((n) => actor(cloud, n)));
    if (!alice || !bob || !dave) throw new Error("setup");
    const agentAcct = { accountId: "acct-agent", email: "agent@example.com" };
    cloud.addAccount(agentAcct);
    const accounts = [alice, bob, dave].map((a) => a.adapter.acct).concat([agentAcct]);

    cli(
      "init",
      "--account-id",
      agentAcct.accountId,
      "--email",
      agentAcct.email,
      "--provider",
      "memory",
      "--recovery-out",
      env.STRANDBOX_RECOVERY_FILE,
    );
    const who = JSON.parse(cli("whoami")) as { member_id: string; device_id: string };
    const agentLog = `log/${who.device_id}.jsonl`;
    const agentOwns = (path: string, exists: boolean) =>
      path.includes(who.device_id) || path === `members/${who.member_id}.json` || (path.startsWith("keys/") && !exists);

    const A = await ListEngine.create(alice.adapter, alice.me, TASKS_APP, "Home");
    let bulb = "";
    await A.transact((d) => {
      bulb = createTask(d, { title: "Change the light bulb" });
    });
    for (const email of ["agent@example.com", "bob@example.com", "dave@example.com"]) await A.invite(email);
    const toDir = () => exportToDir(cloud, A.folder.id, dir, accounts);
    const fromDir = () => importFromDir(cloud, A.folder.id, dir);

    // the agent joins and is admitted by Alice; Bob joins and is admitted by the agent (modifiedBy check in Python)
    toDir();
    expect(cli("join", dir)).toBe("pending admission");
    fromDir();
    await A.sync();
    expect(await A.admitPending()).toEqual([who.member_id]);
    const B = await ListEngine.open(bob.adapter, A.folder, bob.me, TASKS_APP);
    toDir();
    expect(cli("admit", dir)).toBe(bob.me.identity.memberId);
    fromDir();
    await B.sync();
    expect(B.hasKey()).toBe(true);
    const D = await ListEngine.open(dave.adapter, A.folder, dave.me, TASKS_APP);
    await A.sync();
    expect(await A.admitPending()).toEqual([dave.me.identity.memberId]);

    // concurrent writes: TS, TS and Python with no sync in between
    await A.transact((d) => setTaskField(d, bulb, "priority", 2));
    await B.transact((d) => void createTask(d, { title: "Buy bread" }));
    toDir();
    const agentTask = cli("add", dir, "Reminder: electricity bill", "--label", "admin", "--priority", "3");
    cli("done", dir, bulb);
    fromDir();
    for (const e of [A, B, D]) await e.sync();
    toDir();
    expect(cli("state", dir)).toBe(canonicalize(A.state()));
    expect(canonicalState(A.doc).tasks[bulb]).toMatchObject({ done: true, priority: 2 });
    expect(canonicalState(B.doc).tasks[agentTask]).toMatchObject({ title: "Reminder: electricity bill", labels: ["admin"] });

    // --- concurrent removals: the agent (Python) removes Dave on its copy while Alice (TS) removes Bob
    const eAgent = cli("remove", dir, dave.me.identity.memberId);
    const eAlice = await A.remove(bob.me.identity.memberId);
    importFromDir(cloud, A.folder.id, dir, { only: agentOwns, intersectAccess: true });
    let ra = await A.sync();
    expect(ra.heads).toEqual([eAgent, eAlice].sort());
    expect(ra.epoch).toBeNull();
    await expect(B.sync()).rejects.toBeInstanceOf(StorageAccessError);
    await expect(D.sync()).rejects.toBeInstanceOf(StorageAccessError);
    // both merge before either sees the other's merge
    toDir();
    let rp = JSON.parse(cli("sync", dir, "--maintain"));
    await A.maintain();
    importFromDir(cloud, A.folder.id, dir, { only: agentOwns, intersectAccess: true });
    ra = await A.sync();
    toDir();
    rp = JSON.parse(cli("sync", dir));
    expect(ra.epoch).not.toBeNull();
    expect(rp.epoch).toBe(ra.epoch);
    expect(rp.heads).toEqual([ra.epoch]);
    expect(ra.active).toEqual([alice.me.identity.memberId, who.member_id].sort());
    expect(rp.active).toEqual(ra.active);
    expect([ra.issues, rp.issues]).toEqual([[], []]);
    const kids = new Set(
      [...cloud.rawFiles(A.folder.id).keys()].filter((f) => f.startsWith(`keys/${ra.epoch}/`)).map((f) => f.split("/")[2]),
    );
    expect(kids.size).toBe(2); // one candidate key from each language
    await A.transact((d) => void createTask(d, { title: "After the merge" }));
    toDir();
    cli("add", dir, "Agent after the merge");
    fromDir();
    await A.sync();
    expect(cli("state", dir)).toBe(canonicalize(A.state()));
    for (const path of [agentLog, `log/${alice.me.device.deviceId}.jsonl`]) {
      const last = JSON.parse(new TextDecoder().decode(cloud.rawFiles(A.folder.id).get(path)?.data).trimEnd().split("\n").at(-1) as string);
      expect(last).toMatchObject({ epoch: ra.epoch, kid: [...kids].sort()[0] });
    }

    // --- a removed member's line beyond the cutoff is rejected by both, with the same issue
    await (await forge(cloud, A.folder.id, bob, A.listId)).op(eAgent, "from bob, after his removal");
    ra = await A.sync();
    toDir();
    rp = JSON.parse(cli("sync", dir));
    expect(ra.issues).toHaveLength(1);
    expect(ra.issues[0]).toMatchObject({ path: `log/${bob.me.device.deviceId}.jsonl`, reason: "beyond removal cutoff" });
    expect(rp.issues).toEqual(ra.issues);
    expect(cli("state", dir)).toBe(canonicalize(A.state()));

    // --- truncation: the agent detects Alice's truncated log, and repairs its own from its local copy
    const aliceFile = join(dir, "log", `${alice.me.device.deviceId}.jsonl`);
    const full = readFileSync(aliceFile, "utf8");
    writeFileSync(aliceFile, utf8(`${full.trimEnd().split("\n").slice(0, -1).join("\n")}\n`));
    const agentFile = join(dir, "log", `${who.device_id}.jsonl`);
    const agentFull = readFileSync(agentFile, "utf8");
    writeFileSync(agentFile, utf8(`${agentFull.trimEnd().split("\n").slice(0, -2).join("\n")}\n`));
    rp = JSON.parse(cli("sync", dir));
    expect(rp.issues).toContainEqual({ path: `log/${alice.me.device.deviceId}.jsonl`, reason: "file truncated" });
    expect(rp.repaired).toEqual([agentLog]);
    expect(readFileSync(agentFile, "utf8")).toBe(agentFull);
    expect(cli("state", dir)).toBe(canonicalize(A.state())); // still serves the lines it has
    // Alice sees her own file truncated in the folder and repairs it
    fromDir();
    expect((await A.sync()).repaired).toEqual([`log/${alice.me.device.deviceId}.jsonl`]);
    toDir();
    rp = JSON.parse(cli("sync", dir));
    expect(rp.issues.filter((i: { reason: string }) => i.reason !== "beyond removal cutoff")).toEqual([]);
  }, 180_000);
});
