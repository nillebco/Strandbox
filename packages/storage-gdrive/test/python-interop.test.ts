/**
 * Cross-language test on one fake Drive state: a TypeScript owner and the Python agent (proposal 0007) take turns,
 * the state crossing the language boundary as a JSON dump shared by fake.ts and python/tests/fake_gdrive.py.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ListEngine, MemoryStore } from "@strandbox/core";
import { generateDevice, generateIdentity } from "@strandbox/crypto";
import { createTask, listTasks, TASKS_APP } from "@strandbox/tasks";
import { describe, expect, it } from "vitest";
import { FakeDrive } from "../src/fake.js";
import { GDriveAdapter } from "../src/index.js";

const PY = join(import.meta.dirname, "..", "..", "..", "python");
const hasUv = spawnSync("uv", ["--version"]).status === 0;

describe.skipIf(!hasUv)("the Python agent and a TypeScript owner on the same Drive", () => {
  it("the agent joins, is admitted with attestation, reads the owner's task and writes tasks the owner reads", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "strandbox-drive-interop-"));
    const dumpFile = join(tmp, "drive.json");
    let env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      STRANDBOX_HOME: join(tmp, "agent-home"),
      DUMP: dumpFile,
    };
    const py = (...args: string[]) =>
      JSON.parse(
        execFileSync("uv", ["run", "--project", PY, "--frozen", "--quiet", "python", join(PY, "tests", "drive_interop.py"), ...args], {
          env,
          encoding: "utf8",
          cwd: PY,
          stdio: ["ignore", "pipe", "pipe"],
        }),
      );

    let d = new FakeDrive();
    d.addAccount("alice@example.com");
    d.addAccount("agent@example.com");
    const owner = () =>
      new GDriveAdapter({ getAccessToken: async () => d.accounts[0]?.token as string, fetch: d.fetch, attestation: true });
    const me = { identity: await generateIdentity(), device: generateDevice() };
    const store = new MemoryStore();
    const L = await ListEngine.create(owner(), me, TASKS_APP, "Groceries", { store });
    let milk = "";
    await L.transact((doc) => {
      milk = createTask(doc, { title: "Milk" });
    });
    await L.invite("agent@example.com");
    const agent = py("init") as { secret: string; member_id: string };
    env = { ...env, STRANDBOX_AGENT_KEY: agent.secret, FOLDER: L.folder.id };
    const toPython = () => writeFileSync(dumpFile, JSON.stringify(d.dump()));
    const fromPython = () => {
      d = FakeDrive.load(JSON.parse(readFileSync(dumpFile, "utf8")));
    };

    toPython();
    expect(py("join")).toEqual({ result: { has_key: false }, issues: [] });
    fromPython();
    const L2 = await ListEngine.open(owner(), L.folder, me, TASKS_APP, { store });
    expect(await L2.admitPending()).toEqual([agent.member_id]);

    toPython();
    expect(py("tasks")).toEqual({ result: { [milk]: { title: "Milk", done: false } }, issues: [] });
    const bread = py("add", "Bread").result as string;
    expect(py("done", milk).issues).toEqual([]);
    fromPython();
    const L3 = await ListEngine.open(owner(), L.folder, me, TASKS_APP, { store });
    expect((await L3.sync()).issues).toEqual([]);
    expect(listTasks(L3.doc).map((t) => [t.id, t.title, t.done])).toEqual([
      [milk, "Milk", true],
      [bread, "Bread", false],
    ]);
    expect(L3.report().active.sort()).toEqual([me.identity.memberId, agent.member_id].sort());
  }, 60_000);
});
