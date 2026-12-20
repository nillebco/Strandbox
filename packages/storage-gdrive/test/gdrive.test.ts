import {
  CREATE_ONLY,
  ListEngine,
  listCode,
  MemoryStore,
  StorageConflictError,
  StorageExistsError,
  StorageNotFoundError,
} from "@strandbox/core";
import { fingerprint, generateDevice, generateIdentity, utf8 } from "@strandbox/crypto";
import { createTask, listTasks, setDone, TASKS_APP } from "@strandbox/tasks";
import { describe, expect, it } from "vitest";
import { type FakeAccount, FakeDrive } from "../src/fake.js";
import { DriveOfflineError, GDriveAdapter, type GDriveOptions } from "../src/index.js";

const noSleep: number[] = [];
function adapterFor(drive: FakeDrive, acct: FakeAccount, opts: Partial<GDriveOptions> = {}) {
  return new GDriveAdapter({
    getAccessToken: async () => acct.token,
    fetch: drive.fetch,
    sleep: async (ms) => {
      noSleep.push(ms);
    },
    ...opts,
  });
}
const text = (b: Uint8Array) => new TextDecoder().decode(b);

describe("GDriveAdapter basics", () => {
  it("declares Drive's capabilities: no create-only, access list, attestation on by default", () => {
    const d = new FakeDrive();
    const a = d.addAccount("alice@example.com");
    expect(adapterFor(d, a).capabilities).toEqual({ attestation: true, accessList: true, createOnly: false });
    expect(adapterFor(d, a, { attestation: false }).capabilities.attestation).toBe(false);
  });

  it("creates a neutral folder with the list sub-folders, writes nested paths and lists them recursively", async () => {
    const d = new FakeDrive();
    const alice = d.addAccount("alice@example.com");
    const A = adapterFor(d, alice, { attestation: false });
    const folder = await A.createFolder("Secret plans");
    expect(d.files.get(folder.id)?.name).toBe("Strandbox list");
    expect(d.find("log", folder.id)).toHaveLength(1);
    await A.write(folder, "list.json", utf8("{}"), CREATE_ONLY);
    await A.write(folder, "keys/e_x/k_y/m.age", utf8("key"), CREATE_ONLY);
    const listing = await A.list(folder, "");
    expect(listing.map((m) => m.path)).toEqual(["keys/e_x/k_y/m.age", "list.json"]);
    expect(listing[0]?.modifiedBy).toBeUndefined(); // attestation off
    expect(text(await A.read({ folder, path: "keys/e_x/k_y/m.age" }))).toBe("key");
    expect((await A.list(folder, "keys")).length).toBe(1);
    await expect(A.read({ folder, path: "nope.json" })).rejects.toBeInstanceOf(StorageNotFoundError);
    expect(await A.account()).toEqual({ accountId: alice.permissionId, email: "alice@example.com" });
  });

  it("names a new list folder with the list code, never the list name", async () => {
    const d = new FakeDrive();
    const alice = d.addAccount("alice@example.com");
    const A = adapterFor(d, alice);
    const e = await ListEngine.create(A, { identity: await generateIdentity(), device: generateDevice() }, TASKS_APP, "Secret plans");
    const name = d.files.get(e.folder.id)?.name;
    expect(name).toBe(`Strandbox · ${listCode(e.listId)}`);
    expect(name).toMatch(/^Strandbox · [A-Z2-7]{4}-[A-Z2-7]{4}$/);
    expect(listCode(e.listId)).toBe(`${e.listId.slice(0, 4).toUpperCase()}-${e.listId.slice(4, 8).toUpperCase()}`);
  });

  it("renames only folders it owns that still carry an old Strandbox name", async () => {
    const d = new FakeDrive();
    const alice = d.addAccount("alice@example.com");
    const bob = d.addAccount("bob@example.com");
    const listId = "abcdefgh234567abcdefgh2345";
    const legacy = adapterFor(d, alice, { folderName: (n) => `Strandbox – ${n}` });
    const f1 = await legacy.createFolder("Groceries");
    const A = adapterFor(d, alice);
    await A.list(f1, "");
    expect(await A.renameLegacyFolder(f1, listId, ["Groceries"])).toBe("Strandbox · ABCD-EFGH");
    expect(d.files.get(f1.id)?.name).toBe("Strandbox · ABCD-EFGH");
    expect(await A.renameLegacyFolder(f1, listId, ["Groceries"])).toBeNull(); // done once
    const f2 = await adapterFor(d, alice, { folderName: () => "Strandbox list" }).createFolder("x");
    expect(await A.renameLegacyFolder(f2, listId, [])).toBe("Strandbox · ABCD-EFGH");
    // a name the user chose, or an old name with another list name, is left alone
    const f3 = await legacy.createFolder("Groceries");
    d.files.get(f3.id)!.name = "Strandbox – our shopping";
    expect(await A.renameLegacyFolder(f3, listId, ["Groceries"])).toBeNull();
    expect(d.files.get(f3.id)?.name).toBe("Strandbox – our shopping");
    // not the owner: never renames, even an old name
    const f4 = await legacy.createFolder("Groceries");
    await A.share(f4, "bob@example.com");
    expect(await adapterFor(d, bob).renameLegacyFolder(f4, listId, ["Groceries"])).toBeNull();
    expect(d.files.get(f4.id)?.name).toBe("Strandbox – Groceries");
  });

  it("drops a known directory that was moved out of the list, with what it holds", async () => {
    const d = new FakeDrive();
    const alice = d.addAccount("alice@example.com");
    const A = adapterFor(d, alice);
    const folder = await A.createFolder("l");
    await A.write(folder, "log/d_a.jsonl", utf8("a\n"), CREATE_ONLY);
    await A.write(folder, "membership/d_a.jsonl", utf8("m\n"), CREATE_ONLY);
    expect((await A.list(folder, "")).map((m) => m.path)).toEqual(["log/d_a.jsonl", "membership/d_a.jsonl"]);
    // the directory id stays in the adapter's cache: its children must not be listed once it left the list
    const log = d.find("log", folder.id)[0] as { parents: string[] };
    log.parents = ["root"];
    expect((await A.list(folder, "")).map((m) => m.path)).toEqual(["membership/d_a.jsonl"]);
  });

  it("emulates create-only and the revision check with the content checksum", async () => {
    const d = new FakeDrive();
    const A = adapterFor(d, d.addAccount("alice@example.com"));
    const folder = await A.createFolder("l");
    const m1 = await A.write(folder, "log/d_a.jsonl", utf8("a\n"), CREATE_ONLY);
    await expect(A.write(folder, "log/d_a.jsonl", utf8("b\n"), CREATE_ONLY)).rejects.toBeInstanceOf(StorageExistsError);
    const m2 = await A.write(folder, "log/d_a.jsonl", utf8("a\nb\n"), { ifRev: m1.rev });
    expect(m2.rev).not.toBe(m1.rev);
    await expect(A.write(folder, "log/d_a.jsonl", utf8("a\nc\n"), { ifRev: m1.rev })).rejects.toBeInstanceOf(StorageConflictError);
    await expect(A.write(folder, "log/d_new.jsonl", utf8("x"), { ifRev: "abc" })).rejects.toBeInstanceOf(StorageConflictError);
    expect(text(await A.read({ folder, path: "log/d_a.jsonl" }))).toBe("a\nb\n");
    expect(d.find("d_a.jsonl")).toHaveLength(1);
  });

  it("reports modifiedBy from lastModifyingUser only when attestation is enabled, email only when visible", async () => {
    const d = new FakeDrive();
    const alice = d.addAccount("alice@example.com");
    const bob = d.addAccount("bob@example.com", { emailVisible: false });
    const A = adapterFor(d, alice, { attestation: true });
    const folder = await A.createFolder("l");
    await A.share(folder, "bob@example.com");
    const B = adapterFor(d, bob, { attestation: true });
    await B.write(folder, "members/bob.json", utf8("{}"), CREATE_ONLY);
    await A.write(folder, "members/alice.json", utf8("{}"), CREATE_ONLY);
    const byPath = Object.fromEntries((await A.list(folder, "members")).map((m) => [m.path, m.modifiedBy]));
    expect(byPath["members/bob.json"]).toEqual({ accountId: bob.permissionId });
    expect(byPath["members/alice.json"]).toEqual({ accountId: alice.permissionId, email: "alice@example.com" });
  });
});

describe("duplicate names (proposal 0003 § 2)", () => {
  it("merges duplicate directories and picks the earliest file; the others are conflict copies", async () => {
    const d = new FakeDrive();
    const alice = d.addAccount("alice@example.com");
    const A = adapterFor(d, alice);
    const folder = await A.createFolder("l");
    await A.write(folder, "log/d_a.jsonl", utf8("first\n"), CREATE_ONLY);
    // a second "log" directory and a later duplicate of the same file, made outside the adapter
    const log2 = d.put(alice, folder.id, "log", new Uint8Array(), "application/vnd.google-apps.folder");
    d.put(alice, log2.id, "d_b.jsonl", utf8("b\n"));
    const dup = d.put(alice, log2.id, "d_a.jsonl", utf8("evil\n"));
    d.put(alice, folder.id, "notes", new Uint8Array(), "application/vnd.google-apps.document"); // ignored
    const paths = (await A.list(folder, "")).map((m) => m.path);
    expect(paths).toEqual(["log/d_a.jsonl", "log/d_b.jsonl"]);
    expect(text(await A.read({ folder, path: "log/d_a.jsonl" }))).toBe("first\n");
    expect(await A.conflictCopies(folder)).toEqual([`log/d_a.jsonl (duplicate ${dup.id})`]);
    // every reader agrees, whatever the order Drive returns
    const B = adapterFor(d, alice);
    expect(text(await B.read({ folder, path: "log/d_a.jsonl" }))).toBe("first\n");
  });

  it("a create that loses a race withdraws its copy and fails like a refused create-only write", async () => {
    const d = new FakeDrive();
    const alice = d.addAccount("alice@example.com");
    const bob = d.addAccount("bob@example.com");
    const A = adapterFor(d, alice);
    const folder = await A.createFolder("l");
    await A.share(folder, "bob@example.com");
    const keysDir = await A.write(folder, "keys/e_1/k_1/seed.age", utf8("x"), CREATE_ONLY).then(() => d.find("k_1")[0]?.id as string);
    // Bob's create is checked, then Alice creates the same name before Bob's create lands
    let raced = false;
    d.before = (r) => {
      if (!raced && r.account === bob && r.method === "POST" && r.path === "/upload/drive/v3/files") {
        raced = true;
        d.put(alice, keysDir, "m.age", utf8("same key, alice"));
      }
      return undefined;
    };
    const B = adapterFor(d, bob);
    await expect(B.write(folder, "keys/e_1/k_1/m.age", utf8("same key, bob"), CREATE_ONLY)).rejects.toBeInstanceOf(StorageExistsError);
    expect(d.find("m.age").map((f) => text(f.data))).toEqual(["same key, alice"]);
  });

  it("a create that wins a race keeps its file; the late duplicate is reported", async () => {
    const d = new FakeDrive();
    const alice = d.addAccount("alice@example.com");
    const A = adapterFor(d, alice);
    const folder = await A.createFolder("l");
    let late = "";
    d.afterCreate = (f) => {
      if (f.name === "d_a.jsonl" && !late) late = d.put(alice, f.parents[0] as string, "d_a.jsonl", utf8("late\n")).id;
    };
    await A.write(folder, "log/d_a.jsonl", utf8("mine\n"), CREATE_ONLY);
    await A.list(folder, "");
    expect(text(await A.read({ folder, path: "log/d_a.jsonl" }))).toBe("mine\n");
    expect(await A.conflictCopies(folder)).toEqual([`log/d_a.jsonl (duplicate ${late})`]);
  });

  it("concurrent creation of the same sub-directory leaves two directories that read as one", async () => {
    const d = new FakeDrive();
    const alice = d.addAccount("alice@example.com");
    const bob = d.addAccount("bob@example.com");
    const A = adapterFor(d, alice);
    const folder = await A.createFolder("l");
    await A.share(folder, "bob@example.com");
    let raced = false;
    d.before = (r) => {
      if (!raced && r.account === bob && r.method === "POST" && r.path === "/drive/v3/files") {
        raced = true;
        const logDir = d.find("keys", folder.id)[0]?.id as string;
        d.put(alice, logDir, "e_2", new Uint8Array(), "application/vnd.google-apps.folder");
      }
      return undefined;
    };
    await adapterFor(d, bob).write(folder, "keys/e_2/k/b.age", utf8("b"), CREATE_ONLY);
    await A.write(folder, "keys/e_2/k2/a.age", utf8("a"), CREATE_ONLY);
    expect(d.find("e_2")).toHaveLength(2);
    expect((await A.list(folder, "keys")).map((m) => m.path)).toEqual(["keys/e_2/k/b.age", "keys/e_2/k2/a.age"]);
  });
});

describe("HTTP behaviour", () => {
  it("backs off on 429 and 403 rate limits, refreshes the token once on 401, and maps errors", async () => {
    const d = new FakeDrive();
    const alice = d.addAccount("alice@example.com");
    const sleeps: number[] = [];
    let refreshed = 0;
    let n = 0;
    const A = new GDriveAdapter({
      getAccessToken: async (o) => {
        if (o?.refresh) refreshed++;
        return refreshed ? alice.token : "expired";
      },
      fetch: d.fetch,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    d.before = (r) => {
      if (r.path !== "/drive/v3/about" || !r.account) return undefined;
      n++;
      if (n === 1)
        return { status: 429, body: { error: { code: 429, message: "Rate limit exceeded", errors: [{ reason: "rateLimitExceeded" }] } } };
      if (n === 2)
        return {
          status: 403,
          body: { error: { code: 403, message: "User rate limit exceeded", errors: [{ reason: "userRateLimitExceeded" }] } },
        };
      return undefined;
    };
    expect((await A.account()).email).toBe("alice@example.com");
    expect(refreshed).toBe(1);
    expect(sleeps).toHaveLength(2);
    expect(sleeps[0]).toBeGreaterThanOrEqual(1000);
    expect(sleeps[0]).toBeLessThanOrEqual(2000);
    expect(sleeps[1]).toBeGreaterThanOrEqual(2000);
    expect(sleeps[1]).toBeLessThanOrEqual(3000);
  });

  it("gives up after the retry budget and does not retry other 403s", async () => {
    const d = new FakeDrive();
    const alice = d.addAccount("alice@example.com");
    const A = adapterFor(d, alice, { maxRetries: 2 });
    d.before = () => ({ status: 503, body: { error: { code: 503, message: "Backend Error", errors: [{ reason: "backendError" }] } } });
    await expect(A.account()).rejects.toThrow(/503/);
    d.before = () => ({ status: 403, body: { error: { code: 403, message: "no", errors: [{ reason: "insufficientFilePermissions" }] } } });
    const before = d.calls.length;
    await expect(A.account()).rejects.toThrow(/access denied/);
    expect(d.calls.length - before).toBe(1);
  });

  it("fails fast with DriveOfflineError while offline: no request, no backoff on network failures", async () => {
    const d = new FakeDrive();
    const alice = d.addAccount("alice@example.com");
    let offline = true;
    const sleeps: number[] = [];
    let fetches = 0;
    const A = adapterFor(d, alice, {
      isOffline: () => offline,
      sleep: async (ms) => void sleeps.push(ms),
      fetch: async (url, init) => {
        fetches++;
        if (offline) throw new TypeError("Failed to fetch");
        return d.fetch(url, init);
      },
    });
    await expect(A.account()).rejects.toBeInstanceOf(DriveOfflineError);
    expect({ fetches, sleeps: sleeps.length }).toEqual({ fetches: 0, sleeps: 0 });
    offline = false;
    expect((await A.account()).email).toBe("alice@example.com");
  });

  it("never puts the token in an error message", async () => {
    const d = new FakeDrive();
    const alice = d.addAccount("alice@example.com");
    const A = adapterFor(d, alice, { maxRetries: 0 });
    d.before = () => ({ status: 500, body: "oops" });
    const e = (await A.account().catch((x) => x)) as Error;
    expect(e.message).not.toContain(alice.token);
  });
});

describe("sharing, ownership and changes", () => {
  it("shares and unshares by email, lists access by permission id, never removes the owner", async () => {
    const d = new FakeDrive();
    const alice = d.addAccount("alice@example.com");
    const bob = d.addAccount("bob@example.com");
    const A = adapterFor(d, alice);
    const folder = await A.createFolder("l");
    await A.share(folder, "Bob@Example.com");
    await A.share(folder, "bob@example.com"); // idempotent
    expect((await A.listAccess(folder)).map((x) => x.accountId).sort()).toEqual([alice.permissionId, bob.permissionId].sort());
    const B = adapterFor(d, bob);
    expect((await B.list(folder, "")).length).toBe(0);
    await A.unshare(folder, "alice@example.com");
    await A.unshare(folder, "bob@example.com");
    expect((await A.listAccess(folder)).map((x) => x.accountId)).toEqual([alice.permissionId]);
    await expect(B.list(folder, "")).rejects.toBeInstanceOf(StorageNotFoundError);
  });

  it("transfers Drive ownership in two steps (pendingOwner, then transferOwnership)", async () => {
    const d = new FakeDrive();
    const alice = d.addAccount("alice@example.com");
    const bob = d.addAccount("bob@example.com");
    const A = adapterFor(d, alice);
    const B = adapterFor(d, bob);
    const folder = await A.createFolder("l");
    await A.share(folder, "bob@example.com");
    expect(await B.isPendingOwner(folder)).toBe(false);
    await A.offerOwnership(folder, "bob@example.com");
    expect(await B.isPendingOwner(folder)).toBe(true);
    await B.acceptOwnership(folder);
    expect(await A.folderOwner(folder)).toBe("bob@example.com");
  });

  it("polls changes.list and reports only changes inside the list", async () => {
    const d = new FakeDrive();
    const alice = d.addAccount("alice@example.com");
    const bob = d.addAccount("bob@example.com");
    const A = adapterFor(d, alice);
    const folder = await A.createFolder("l");
    await A.share(folder, "bob@example.com");
    const B = adapterFor(d, bob);
    await B.list(folder, "");
    expect(await B.pollChanges(folder)).toBe(false); // takes the start token
    expect(await B.pollChanges(folder)).toBe(false);
    d.put(alice, "root", "unrelated.txt", utf8("x"));
    expect(await B.pollChanges(folder)).toBe(false);
    await A.write(folder, "log/d_a.jsonl", utf8("a\n"), CREATE_ONLY);
    expect(await B.pollChanges(folder)).toBe(true);
    expect(await B.pollChanges(folder)).toBe(false);
  });

  it("stores app data in the hidden app folder, per account", async () => {
    const d = new FakeDrive();
    const alice = d.addAccount("alice@example.com");
    const bob = d.addAccount("bob@example.com");
    const A = adapterFor(d, alice).appData();
    expect(await A.read("identity.enc")).toBeNull();
    await A.write("identity.enc", utf8("v1"));
    await A.write("identity.enc", utf8("v2"));
    expect(text((await A.read("identity.enc")) as Uint8Array)).toBe("v2");
    expect(await adapterFor(d, bob).appData().read("identity.enc")).toBeNull();
  });
});

describe("a shared task list on the fake Drive (kernel end to end)", () => {
  it("two accounts: create, invite, admission by fingerprint, tasks both ways, removal by unshare, duplicates reported", async () => {
    const d = new FakeDrive();
    const alice = d.addAccount("alice@example.com");
    const bob = d.addAccount("bob@example.com");
    // attestation off: the fingerprint path (the attested path is the test above)
    const A = adapterFor(d, alice, { attestation: false });
    const B = adapterFor(d, bob, { attestation: false });
    const meA = { identity: await generateIdentity(), device: generateDevice() };
    const meB = { identity: await generateIdentity(), device: generateDevice() };
    const LA = await ListEngine.create(A, meA, TASKS_APP, "Groceries");
    let milk = "";
    await LA.transact((doc) => {
      milk = createTask(doc, { title: "Milk" });
    });
    await LA.invite("bob@example.com");
    const LB = await ListEngine.open(B, LA.folder, meB, TASKS_APP);
    const r = await LA.sync();
    expect(r.pending).toEqual([
      { memberId: meB.identity.memberId, admissible: false, reason: "fingerprint confirmation required", email: "" },
    ]);
    expect(r.accessWithoutKey).toEqual([]);
    expect(await LA.checkAccess()).toEqual([{ accountId: bob.permissionId, email: "bob@example.com" }]);
    // the member document only holds a digest: the email shown comes from Drive's access list
    expect(LA.report().pending[0]?.email).toBe("bob@example.com");
    await LA.admit(meB.identity.memberId, fingerprint(meB.identity.edPub, meB.identity.ageRecipient).join(" "));
    expect(await LA.checkAccess()).toEqual([]);
    await LB.sync();
    expect(LB.listName()).toBe("Groceries");
    expect(listTasks(LB.doc).map((t) => t.title)).toEqual(["Milk"]);
    await LB.transact((doc) => setDone(doc, milk));
    await LB.transact((doc) => {
      createTask(doc, { title: "Bread" });
    });
    await LA.sync();
    expect(listTasks(LA.doc).map((t) => [t.title, t.done])).toEqual([
      ["Milk", true],
      ["Bread", false],
    ]);
    // nothing in plaintext on Drive
    for (const f of d.files.values()) expect(text(f.data)).not.toMatch(/Milk|Bread|Groceries|@example\.com/);
    expect(LA.emailOf(meB.identity.memberId)).toBe("bob@example.com");
    // a duplicate of Bob's log, added by someone with write access, is reported and ignored
    const bobLog = d.find(`${meB.device.deviceId}.jsonl`)[0];
    d.put(alice, bobLog?.parents[0] as string, `${meB.device.deviceId}.jsonl`, utf8("garbage\n"));
    const r2 = await LA.sync();
    expect(r2.issues).toEqual([
      { path: `log/${meB.device.deviceId}.jsonl (duplicate ${d.find(`${meB.device.deviceId}.jsonl`)[1]?.id})`, reason: "conflict copy" },
    ]);
    expect(listTasks(LA.doc)).toHaveLength(2);
    // owner removes Bob: Drive unshare + signed entry
    await LA.remove(meB.identity.memberId);
    expect((await A.listAccess(LA.folder)).map((x) => x.accountId)).toEqual([alice.permissionId]);
    await expect(LB.sync()).rejects.toBeInstanceOf(StorageNotFoundError);
    expect((await LA.sync()).active).toEqual([meA.identity.memberId]);
  });

  it("attestation: admitted without words when Drive shows the writer's email, by fingerprint when it hides it", async () => {
    const d = new FakeDrive();
    const alice = d.addAccount("alice@example.com");
    const bob = d.addAccount("bob@example.com");
    const carol = d.addAccount("carol@example.com", { emailVisible: false });
    const A = adapterFor(d, alice, { attestation: true });
    const meA = { identity: await generateIdentity(), device: generateDevice() };
    const meB = { identity: await generateIdentity(), device: generateDevice() };
    const meC = { identity: await generateIdentity(), device: generateDevice() };
    const LA = await ListEngine.create(A, meA, TASKS_APP, "L");
    await LA.invite("bob@example.com");
    await LA.invite("carol@example.com");
    await ListEngine.open(adapterFor(d, bob, { attestation: true }), LA.folder, meB, TASKS_APP);
    await ListEngine.open(adapterFor(d, carol, { attestation: true }), LA.folder, meC, TASKS_APP);
    const r = await LA.sync();
    const why = Object.fromEntries(r.pending.map((p) => [p.memberId, [p.admissible, p.reason]]));
    expect(why[meB.identity.memberId]).toEqual([true, "ok"]);
    // no email in lastModifyingUser: the account id alone does not tie the document to the invited address
    expect(why[meC.identity.memberId]).toEqual([false, "fingerprint confirmation required"]);
    expect(await LA.admitPending()).toEqual([meB.identity.memberId]);
    await expect(LA.admit(meC.identity.memberId, "wrong words here a b c")).rejects.toThrow(/fingerprint mismatch/);
    await LA.admit(meC.identity.memberId, fingerprint(meC.identity.edPub, meC.identity.ageRecipient).join(" "));
    expect((await LA.sync()).active.sort()).toEqual([meA, meB, meC].map((m) => m.identity.memberId).sort());
  });

  it("agents on members' own Google accounts: the member's invitation covers them, the creator invites itself; removal keeps the member's access", async () => {
    const d = new FakeDrive();
    const olivia = d.addAccount("olivia@example.com");
    const alice = d.addAccount("alice@example.com");
    const gen = async () => ({ identity: await generateIdentity(), device: generateDevice() });
    const [meO, meA, agentA, agentO] = [await gen(), await gen(), await gen(), await gen()];
    const LO = await ListEngine.create(adapterFor(d, olivia), meO, TASKS_APP, "L");
    await LO.invite("alice@example.com");
    const LA = await ListEngine.open(adapterFor(d, alice), LO.folder, meA, TASKS_APP);
    await LO.sync();
    expect(await LO.admitPending()).toEqual([meA.identity.memberId]);
    // each agent writes its member document with its person's account (Drive attests both account and address)
    await ListEngine.open(adapterFor(d, alice), LO.folder, agentA, TASKS_APP);
    await ListEngine.open(adapterFor(d, olivia), LO.folder, agentO, TASKS_APP);
    const why = Object.fromEntries((await LO.sync()).pending.map((p) => [p.memberId, p.reason]));
    expect(why).toEqual({ [agentA.identity.memberId]: "ok", [agentO.identity.memberId]: "no valid invitation for this email" });
    await LO.invite("olivia@example.com"); // the creator was never invited: it vouches for its agent with a self-invite
    expect((await LO.admitPending()).sort()).toEqual([agentA.identity.memberId, agentO.identity.memberId].sort());
    await LO.remove(agentA.identity.memberId, { rotate: true });
    // Alice's account still belongs to a current member (Alice): it stays shared
    expect((await adapterFor(d, olivia).listAccess(LO.folder)).map((x) => x.accountId).sort()).toEqual(
      [olivia.permissionId, alice.permissionId].sort(),
    );
    await LA.sync();
    expect([LA.hasKey(), LA.report().active.includes(agentA.identity.memberId)]).toEqual([true, false]);
  });

  it("upgrade of a v2 list: own files are deleted, other members' files are taken out of the folder (proposal 0006)", async () => {
    const d = new FakeDrive();
    const alice = d.addAccount("alice@example.com");
    const bob = d.addAccount("bob@example.com");
    const A = adapterFor(d, alice);
    const B = adapterFor(d, bob);
    const meA = { identity: await generateIdentity(), device: generateDevice() };
    const meB = { identity: await generateIdentity(), device: generateDevice() };
    const LA = await ListEngine.create(A, meA, TASKS_APP, "Groceries", { createVersion: 2 });
    await LA.invite("bob@example.com");
    const LB = await ListEngine.open(B, LA.folder, meB, TASKS_APP);
    await LA.sync();
    await LA.admit(meB.identity.memberId, fingerprint(meB.identity.edPub, meB.identity.ageRecipient).join(" "));
    await LB.sync();
    await LB.invite("alice@example.com"); // Bob's own membership file now holds an address too
    await LB.transact((doc) => void createTask(doc, { title: "Bread" }));
    const inFolder = () => {
      const under = (id: string | undefined, n = 0): boolean =>
        id === LA.folder.id || (!!id && n < 10 && (d.files.get(id)?.parents ?? []).some((p) => under(p, n + 1)));
      return [...d.files.values()].filter((f) => f.parents.some((p) => under(p)));
    };
    const withEmail = () => inFolder().filter((f) => /@example\.com/.test(text(f.data)));
    expect(withEmail().length).toBeGreaterThan(0);
    const LA2 = await ListEngine.open(A, LA.folder, meA, TASKS_APP, { autoUpgrade: true });
    expect((await LA2.sync()).issues).toEqual([]);
    expect(withEmail()).toEqual([]);
    // Bob's files were removed from the folder, not deleted: Drive only lets their owner delete them
    const outside = [...d.files.values()].filter((f) => f.parents.length === 0);
    expect(outside.map((f) => [f.owner, f.name].join(" ")).sort()).toEqual(
      [`${bob.permissionId} ${meB.device.deviceId}.jsonl`, `${bob.permissionId} ${meB.identity.memberId}.json`].sort(),
    );
    const rb = await LB.sync();
    expect([rb.issues, rb.format, listTasks(LB.doc).map((t) => t.title)]).toEqual([[], 3, ["Bread"]]);
    expect(withEmail()).toEqual([]);
    expect(listTasks(LA2.doc).map((t) => t.title)).toEqual(["Bread"]);
  });

  it("a second engine instance on the same device catches the lost update and the owner repairs it", async () => {
    const d = new FakeDrive();
    const alice = d.addAccount("alice@example.com");
    const A = adapterFor(d, alice);
    const meA = { identity: await generateIdentity(), device: generateDevice() };
    const LA = await ListEngine.create(A, meA, TASKS_APP, "L");
    await LA.transact((doc) => {
      createTask(doc, { title: "one" });
    });
    // someone truncates Alice's log in place (no revision check on Drive)
    const log = d.find(`${meA.device.deviceId}.jsonl`)[0];
    if (!log) throw new Error("no log");
    log.data = log.data.slice(0, log.data.indexOf(10) + 1);
    const r = await LA.sync();
    expect(r.repaired).toEqual([`log/${meA.device.deviceId}.jsonl`]);
    expect(r.issues.map((i) => i.reason)).toEqual(["file truncated"]);
    expect((await LA.sync()).issues).toEqual([]);
  });
});

describe("drive.file scope (proposal 0008)", () => {
  it("an invitee reaches the list only after picking it; then every member's files are readable both ways", async () => {
    const d = new FakeDrive();
    const alice = d.addAccount("alice@example.com");
    const bob = d.addAccount("bob@example.com");
    d.useFileScope(alice);
    d.useFileScope(bob);
    const A = adapterFor(d, alice);
    const B = adapterFor(d, bob);
    const meA = { identity: await generateIdentity(), device: generateDevice() };
    const meB = { identity: await generateIdentity(), device: generateDevice() };
    const LA = await ListEngine.create(A, meA, TASKS_APP, "Groceries");
    await LA.transact((doc) => {
      createTask(doc, { title: "Milk" });
    });
    await LA.invite("bob@example.com");
    // shared with Bob, but his drive.file token cannot reach a folder he never picked
    await expect(ListEngine.open(B, LA.folder, meB, TASKS_APP)).rejects.toBeInstanceOf(StorageNotFoundError);
    d.grant(bob, LA.folder.id);
    const LB = await ListEngine.open(B, LA.folder, meB, TASKS_APP);
    // the creator reads the files Bob created in her folder (V6c, assumed) and admits him automatically
    expect((await LA.sync()).pending.map((p) => [p.memberId, p.admissible])).toEqual([[meB.identity.memberId, true]]);
    expect(await LA.admitPending()).toEqual([meB.identity.memberId]);
    await LB.sync();
    expect(listTasks(LB.doc).map((t) => t.title)).toEqual(["Milk"]);
    await LB.transact((doc) => {
      createTask(doc, { title: "Bread" });
    });
    await LA.sync();
    expect(listTasks(LA.doc).map((t) => t.title)).toEqual(["Milk", "Bread"]);
  });

  it("changes.list may not report other members' files to a drive.file token: the client cannot rely on it alone", async () => {
    const d = new FakeDrive();
    const alice = d.addAccount("alice@example.com");
    const bob = d.addAccount("bob@example.com");
    d.useFileScope(alice);
    const A = adapterFor(d, alice);
    const B = adapterFor(d, bob);
    const meA = { identity: await generateIdentity(), device: generateDevice() };
    const meB = { identity: await generateIdentity(), device: generateDevice() };
    const LA = await ListEngine.create(A, meA, TASKS_APP, "Groceries");
    await LA.invite("bob@example.com");
    await A.pollChanges(LA.folder);
    await ListEngine.open(B, LA.folder, meB, TASKS_APP);
    // Bob wrote his member document and log in Alice's folder: a full sync sees them, the change feed does not
    expect(await A.pollChanges(LA.folder)).toBe(false);
    expect((await LA.sync()).pending.map((p) => p.memberId)).toEqual([meB.identity.memberId]);
  });
});

describe("default fetch", () => {
  it("calls the global fetch with the global object as receiver (browsers throw 'Illegal invocation' otherwise)", async () => {
    const original = globalThis.fetch;
    let receiver: unknown = null;
    globalThis.fetch = function (this: unknown) {
      receiver = this;
      return Promise.resolve(
        new Response(JSON.stringify({ user: { permissionId: "p1", emailAddress: "a@example.com" } }), { status: 200 }),
      );
    } as typeof fetch;
    try {
      const A = new GDriveAdapter({ getAccessToken: async () => "t" });
      expect((await A.account()).accountId).toBe("p1");
      expect(receiver === globalThis || receiver === undefined).toBe(true);
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("request budget (each Drive call costs a round trip in the browser)", () => {
  it("creating a list, syncing it and reopening it stay within a small number of calls", async () => {
    const d = new FakeDrive();
    const alice = d.addAccount("alice@example.com");
    const A = adapterFor(d, alice);
    const me = { identity: await generateIdentity(), device: generateDevice() };
    const L = await ListEngine.create(A, me, TASKS_APP, "L");
    await L.sync();
    const created = d.calls.length;
    await L.transact((doc) => {
      createTask(doc, { title: "Milk" });
    });
    const written = d.calls.length - created;
    const L2 = await ListEngine.open(adapterFor(d, alice), L.folder, me, TASKS_APP);
    await L2.sync();
    const reopened = d.calls.length - created - written;
    expect({ created: created <= 26, written: written <= 3, reopened: reopened <= 14 }).toEqual({
      created: true,
      written: true,
      reopened: true,
    });
  });

  it("offline-first: the list opens from the local store with no call, writes cost nothing until the flush", async () => {
    const d = new FakeDrive();
    const alice = d.addAccount("alice@example.com");
    const me = { identity: await generateIdentity(), device: generateDevice() };
    const opts = { store: new MemoryStore(), deferWrites: true };
    const c0 = d.calls.length;
    const L = await ListEngine.create(adapterFor(d, alice), me, TASKS_APP, "L", opts);
    const created = d.calls.length - c0;
    const c1 = d.calls.length;
    await L.transact((doc) => {
      createTask(doc, { title: "Milk" });
    });
    expect(d.calls.length).toBe(c1);
    expect(await L.flush()).toBe(2); // the settings line written at creation, and the task
    const flushed = d.calls.length - c1;
    const c2 = d.calls.length;
    const O = await ListEngine.openLocal(adapterFor(d, alice), L.folder, me, TASKS_APP, opts);
    expect(d.calls.length).toBe(c2);
    expect(O && listTasks(O.doc).map((t) => t.title)).toEqual(["Milk"]);
    await O?.sync();
    const synced = d.calls.length - c2;
    expect({ created, flushed, synced }).toEqual({
      created: Math.min(created, 18),
      flushed: Math.min(flushed, 3),
      synced: Math.min(synced, 6),
    });
  });
});
