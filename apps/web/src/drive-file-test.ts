/**
 * Check V6 of docs/TESTING-google-drive.md: with only the `drive.file` scope and a list folder picked in the Google
 * Picker, can this app list and read files that other members created in that folder?
 * Token model only (no Worker); nothing is stored; contents are never displayed.
 */
import { readConfig } from "./config.js";
import { loadScript, pickFolders } from "./google.js";

const DRIVE_FILE = "https://www.googleapis.com/auth/drive.file";
const FOLDER = "application/vnd.google-apps.folder";
const cfg = readConfig(import.meta.env as Record<string, string | undefined>);
const el = (id: string) => document.getElementById(id) as HTMLElement;

interface DriveItem {
  id: string;
  name: string;
  mimeType: string;
  owners?: { me?: boolean }[];
}

async function token(): Promise<string> {
  await loadScript("https://accounts.google.com/gsi/client");
  const g = window.google;
  if (!g) throw new Error("Google Identity Services did not load.");
  return new Promise((resolve, reject) => {
    const client = g.accounts.oauth2.initTokenClient({
      client_id: cfg.clientId,
      scope: DRIVE_FILE,
      callback: (r) => (r.access_token ? resolve(r.access_token) : reject(new Error(r.error ?? "Google sign-in failed."))),
    });
    client.error_callback = (e) => reject(new Error(e.message ?? "Google sign-in was cancelled."));
    client.requestAccessToken({ prompt: "consent" });
  });
}

async function children(t: string, parent: string): Promise<{ items: DriveItem[]; status: number }> {
  const q = encodeURIComponent(`'${parent}' in parents and trashed = false`);
  const res = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=1000&fields=files(id,name,mimeType,owners(me))`, {
    headers: { Authorization: `Bearer ${t}` },
    cache: "no-store",
  });
  if (!res.ok) return { items: [], status: res.status };
  return { items: ((await res.json()) as { files?: DriveItem[] }).files ?? [], status: res.status };
}

async function readable(t: string, id: string): Promise<string> {
  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?alt=media`, {
    headers: { Authorization: `Bearer ${t}`, Range: "bytes=0-0" },
    cache: "no-store",
  });
  return res.ok ? "yes" : `no (${res.status})`;
}

function row(path: string, owner: string, ok: string) {
  const tr = document.createElement("tr");
  for (const v of [path, owner, ok]) {
    const td = document.createElement("td");
    td.textContent = v;
    tr.append(td);
  }
  el("rows").append(tr);
}

async function run() {
  el("error").textContent = "";
  el("verdict").textContent = "";
  el("rows").replaceChildren();
  try {
    el("status").textContent = "Signing in…";
    const t = await token();
    el("status").textContent = "Pick the list folder…";
    const [folder] = await pickFolders(cfg, t, { title: "Pick a Strandbox list folder" });
    if (!folder) {
      el("status").textContent = "No folder picked.";
      return;
    }
    el("status").textContent = "Listing and reading files…";
    const stats = { mine: { seen: 0, ok: 0 }, others: { seen: 0, ok: 0 } };
    const queue: [string, string][] = [[folder, ""]];
    let listFailures = 0;
    while (queue.length) {
      const [id, prefix] = queue.shift() as [string, string];
      const { items, status } = await children(t, id);
      if (status !== 200) {
        listFailures++;
        row(prefix || "(folder)", "—", `cannot list (${status})`);
      }
      for (const f of items) {
        const path = prefix ? `${prefix}/${f.name}` : f.name;
        if (f.mimeType === FOLDER) {
          queue.push([f.id, path]);
          continue;
        }
        const mine = f.owners?.some((o) => o.me) ?? false;
        const ok = await readable(t, f.id);
        const s = mine ? stats.mine : stats.others;
        s.seen++;
        if (ok === "yes") s.ok++;
        row(path, mine ? "you" : "another member", ok);
      }
    }
    const { seen: os, ok: or } = stats.others;
    el("status").textContent =
      `Done: ${stats.mine.seen} of your files (${stats.mine.ok} readable), ${os} of other members' files (${or} readable).`;
    el("verdict").textContent =
      os === 0
        ? listFailures
          ? "Inconclusive: the folder could not be listed."
          : "Inconclusive: no file from another member was visible. Either drive.file hides them, or nobody else wrote in this list yet."
        : or === os
          ? "Yes: drive.file covers other members' files in a picked folder."
          : "No: other members' files are visible but not readable with drive.file.";
  } catch (e) {
    el("status").textContent = "";
    el("error").textContent = (e as Error).message;
  }
}

el("run").addEventListener("click", () => void run());
