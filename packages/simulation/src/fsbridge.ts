/**
 * Bridge between MemoryCloud and a local directory in the format of the Python `LocalDirAdapter`
 * (list files + `.meta/acl.json`, `.meta/files.json`, `.meta/accounts.json`).
 * Used by the test vectors and by the simulation with the Python agent. Node only.
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import type { AccountRef } from "@strandbox/core";
import type { MemoryCloud } from "@strandbox/storage-memory";

const sorted = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)));

export function exportToDir(cloud: MemoryCloud, folderId: string, dir: string, accounts: { accountId: string; email: string }[]): void {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, ".meta"), { recursive: true });
  const snap = cloud.exportFolder(folderId);
  const files: Record<string, { modifiedBy: AccountRef }> = {};
  for (const f of snap.files) {
    const p = join(dir, ...f.path.split("/"));
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, f.data);
    files[f.path] = { modifiedBy: f.modifiedBy };
  }
  const owner = snap.access[0]?.accountId ?? "";
  writeFileSync(join(dir, ".meta", "acl.json"), `${JSON.stringify({ owner, access: snap.access }, null, 1)}\n`);
  writeFileSync(join(dir, ".meta", "files.json"), `${JSON.stringify(sorted(files), null, 1)}\n`);
  writeFileSync(
    join(dir, ".meta", "accounts.json"),
    `${JSON.stringify(sorted(Object.fromEntries(accounts.map((a) => [a.email.toLowerCase(), a.accountId]))), null, 1)}\n`,
  );
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

export function readDirSnapshot(dir: string): {
  access: AccountRef[];
  files: { path: string; data: Uint8Array; modifiedBy: AccountRef }[];
} {
  const acl = JSON.parse(readFileSync(join(dir, ".meta", "acl.json"), "utf8")) as { access: AccountRef[] };
  const meta = JSON.parse(readFileSync(join(dir, ".meta", "files.json"), "utf8")) as Record<string, { modifiedBy: AccountRef }>;
  const files = walk(dir)
    .map((p) => relative(dir, p).split(sep).join("/"))
    .filter((p) => !p.startsWith(".meta/") && !p.endsWith(".tmp"))
    .sort()
    .map((path) => ({
      path,
      data: new Uint8Array(readFileSync(join(dir, ...path.split("/")))),
      modifiedBy: meta[path]?.modifiedBy ?? { accountId: "unknown" },
    }));
  return { access: acl.access, files };
}

export function importFromDir(
  cloud: MemoryCloud,
  folderId: string,
  dir: string,
  opts: { only?: (path: string, exists: boolean) => boolean; intersectAccess?: boolean } = {},
): void {
  cloud.importFolder(folderId, readDirSnapshot(dir), opts);
}
