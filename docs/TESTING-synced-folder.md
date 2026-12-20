# Testing Strandbox on a synced folder

A first real test with two people (here **Alice**, who creates the list and owns it, and **Bob**), each on their own computer, using the Python CLI on a folder that a desktop sync client keeps up to date: Proton Drive, Dropbox or Google Drive.

Strandbox does not talk to the provider here. It reads and writes files in a local folder; the provider's desktop app carries them. The design behind this route is in [proposals/0002-synced-folder-storage.md](proposals/0002-synced-folder-storage.md) and [FORMAT.md § 10.4](FORMAT.md).

> **How this guide was checked.** Every command and output below was run, but offline: two home directories and two copies of the list directory on one machine, with a file copy in both directions standing in for the sync client. The ids, fingerprints and task ids are from that run; yours will differ. What could not be checked that way is listed in [Not verified offline](#not-verified-offline).

## 1. Prerequisites (both people)

- [uv](https://docs.astral.sh/uv/) and git.
- The desktop app of the same provider, signed in, with a folder that syncs to disk.
- A way to talk to each other that is not the shared folder (a call, in person): needed once, to compare six words.

Get the code and define a shortcut. Adjust `~/strandbox` to where you cloned the repository (use the branch that contains this file):

```bash
cd ~/strandbox/python && uv sync
sb() { uv run --project ~/strandbox/python strandbox-tasks "$@"; }
```

Tell the CLI where your secrets live. **These two paths must be outside the synced folder** (see [§ 8](#8-where-your-secrets-are)):

```bash
export STRANDBOX_HOME=~/.strandbox
export STRANDBOX_RECOVERY_FILE=~/strandbox-recovery.txt
```

The shortcut and the two variables are needed in every new terminal.

## 2. Create your identity (both people, once)

```console
$ sb init --email alice@example.org --recovery-out ~/strandbox-recovery.txt
member_id=fgicpagyx4hgc53qkctv4ymh ; recovery phrase written to /tmp/g/alice/strandbox-recovery.txt
fingerprint: protect alley hotel copper index diet
```

Bob does the same with his email.

- `--email` is a **label you declare**. Nothing verifies it. It is what the owner types in `invite`, and what others see next to your member id. The optional `--account-id` is another such label and defaults to the email.
- Without `--recovery-out` the 24-word recovery phrase is printed once instead (`Recovery phrase (shown only once, write it down on paper):`); you then pass it with `STRANDBOX_RECOVERY_PHRASE` or put it in a file yourself.
- `sb whoami` prints your member id, device id and fingerprint again at any time. It shows no secret.

## 3. Alice creates the list and invites Bob

Alice picks (or creates) a folder inside her synced drive. It may already exist, but must not already hold a list.

```console
$ LIST=~/Drive/family-tasks
$ mkdir -p "$LIST"
$ sb create "$LIST" --name "Family tasks"
v6kmz32hjjcdxgudbxty7mebau
$ sb add "$LIST" "Buy milk"
01MA9AJXST6T3GYQVVQJTV1T54
$ sb invite "$LIST" bob@example.org
Invitation recorded. Now share this folder with bob@example.org in your storage provider's app.
```

Then, **in the provider's app**, Alice shares that folder with Bob **with edit rights**. Strandbox does not do this for you on this route.

The folder now contains only these (encrypted or signed) files:

```text
keys/e_dn4fe2z47xiomg2m5n5d64mjtisbedou/k_k6ojy5cq3grutgzk/fgicpagyx4hgc53qkctv4ymh.age
list.json
log/d_2v6ndzxs3vcqvweu.jsonl
members/fgicpagyx4hgc53qkctv4ymh.json
membership/d_2v6ndzxs3vcqvweu.jsonl
```

## 4. Bob joins

Bob accepts the share in the provider's app, waits for the folder to appear on his disk with the five files above, and points `LIST` at it (the path on *his* machine).

```console
$ LIST=~/Drive/family-tasks
$ sb join "$LIST"
pending admission
member id: utrc7dq36a2d2ooqc2yiaant
fingerprint: swift valley scale tobacco script six
Give your member id and these six words to a member over another channel (call, in person).
```

Until he is admitted Bob has no key: `sb list "$LIST"` prints nothing.

## 5. Compare fingerprints and admit

Bob reads his **six words** to Alice over the other channel (a call, in person — not a file in the shared folder, and not a message that whoever controls the folder could alter). The member id is not secret and can be sent any way; Alice also sees it in her `sync` report once Bob's file has arrived:

```console
$ sb sync "$LIST"
{
 "access_without_key": "access list unavailable for this storage",
 "active": [
  "fgicpagyx4hgc53qkctv4ymh"
 ],
 "epoch": "e_dn4fe2z47xiomg2m5n5d64mjtisbedou",
 "heads": [
  "e_dn4fe2z47xiomg2m5n5d64mjtisbedou"
 ],
 "issues": [],
 "owner": "fgicpagyx4hgc53qkctv4ymh",
 "pending": [
  {
   "admissible": false,
   "email": "bob@example.org",
   "member_id": "utrc7dq36a2d2ooqc2yiaant",
   "reason": "fingerprint confirmation required"
  }
 ],
 "repaired": []
}
```

Alice admits Bob by typing the words she **heard**:

```console
$ sb admit "$LIST" --member utrc7dq36a2d2ooqc2yiaant --fingerprint "swift valley scale tobacco script six"
utrc7dq36a2d2ooqc2yiaant
```

If the words do not match the keys in the folder, nothing is written:

```console
$ sb admit "$LIST" --member utrc7dq36a2d2ooqc2yiaant --fingerprint "wrong wrong wrong wrong wrong wrong"
error: cannot admit: fingerprint mismatch
```

A mismatch means the member document in the folder is not Bob's (or one of you mistyped). Do not work around it. On this storage a bare `sb admit "$LIST"` is refused (`this storage has no attestation: use --member ID --fingerprint "six words"`): there is no automatic admission.

## 6. Work together

Once Alice's files have reached Bob:

```console
$ sb sync "$LIST"
{
 "access_without_key": "access list unavailable for this storage",
 "active": [
  "fgicpagyx4hgc53qkctv4ymh",
  "utrc7dq36a2d2ooqc2yiaant"
 ],
 "epoch": "e_dn4fe2z47xiomg2m5n5d64mjtisbedou",
 "heads": [
  "e_dn4fe2z47xiomg2m5n5d64mjtisbedou"
 ],
 "issues": [],
 "owner": "fgicpagyx4hgc53qkctv4ymh",
 "pending": [],
 "repaired": []
}
$ sb list "$LIST"
[ ] 01MA9AJXST6T3GYQVVQJTV1T54  Buy milk
```

Both add a task at the same time, before the sync client has carried anything:

```console
$ sb add "$LIST" "Call the plumber"        # Bob
01MA9AK1J1FK6T09D0KQ5Q3M78
$ sb add "$LIST" "Book train tickets"      # Alice
01MA9AK1SYXMSQB200MNY56Z99
```

After the folder has synced, both see the same list:

```console
$ sb list "$LIST"
[ ] 01MA9AJXST6T3GYQVVQJTV1T54  Buy milk
[ ] 01MA9AK1J1FK6T09D0KQ5Q3M78  Call the plumber
[ ] 01MA9AK1SYXMSQB200MNY56Z99  Book train tickets
```

Bob ticks a task; Alice sees it after the next sync:

```console
$ sb done "$LIST" 01MA9AJXST6T3GYQVVQJTV1T54     # Bob
$ sb list "$LIST"                                 # Alice
[x] 01MA9AJXST6T3GYQVVQJTV1T54  Buy milk
[ ] 01MA9AK1J1FK6T09D0KQ5Q3M78  Call the plumber
[ ] 01MA9AK1SYXMSQB200MNY56Z99  Book train tickets
```

Every command reads the folder first; `sb sync` only adds the report. There is no background process: you see the other person's change when you run a command after the sync client has delivered it.

### Reading the `sync` report

| Field | Expected on this route |
|---|---|
| `access_without_key` | always the text `access list unavailable for this storage`. It does **not** mean "nobody else has access": Strandbox cannot see who the folder is shared with. Check that in the provider's app. |
| `active`, `owner` | member ids. Alice is the owner. |
| `epoch`, `heads` | one id, the same on both machines once synced. It changes on rotation. |
| `pending` | people who joined and wait for `admit`. `fingerprint confirmation required` is the normal state. |
| `issues` | empty in normal use. See below. |
| `repaired` | files of your own device that were restored from your local copy. Empty in normal use. |

Issues you may meet:

- `conflict copy` — the sync client made a second copy of a Strandbox file. Seen in the run by creating one by hand:

  ```text
  "issues": [
   {
    "path": "log/d_2v6ndzxs3vcqvweu (conflicted copy).jsonl",
    "reason": "conflict copy"
   }
  ],
  ```

  The copy is never read. It should not happen (each device writes only its own files); if it does, look at why, then delete the copy.
- `file truncated`, `file missing`, `chain diverged` — a file got shorter, disappeared or was rewritten after you had read it. If it stays after the sync client has finished, see `sb restore` in the README.

Other files in the folder (`.DS_Store`, `desktop.ini`, temporary or partially downloaded files) are ignored and not reported. A file that is still arriving is read up to its last complete line; the rest is picked up on a later run, without any issue.

## 7. Remove someone, rotate the key

Only the owner can do either. Bob trying:

```console
$ sb remove "$LIST" fgicpagyx4hgc53qkctv4ymh
error: only the owner can do this
```

Alice removes Bob:

```console
$ sb remove "$LIST" utrc7dq36a2d2ooqc2yiaant
Removal recorded. Now stop sharing this folder with bob@example.org in your storage provider's app.
Until you do (or rotate), they can still read and write the list.
```

Then Alice **stops sharing the folder with Bob in the provider's app**. That is what actually takes access away. Removal alone does not change the key.

To also change the key — when you do not trust the unshare alone, or after losing a device — Alice rotates (or uses `sb remove "$LIST" <member-id> --rotate` in one step). It prints the new epoch id:

```console
$ sb rotate "$LIST"
e_dkezgo6brsoemsav2d4ptwvc46mw5obi
```

In the run, the folder was deliberately still copied to Bob after that, as if Alice had forgotten to unshare. Alice added a task named "Secret after rotation". Bob's client sees the new epoch and that he is no longer a member, and cannot read the new task:

```console
$ sb sync "$LIST"                                 # Bob, after rotation
{
 "access_without_key": "access list unavailable for this storage",
 "active": [
  "fgicpagyx4hgc53qkctv4ymh"
 ],
 "epoch": "e_dkezgo6brsoemsav2d4ptwvc46mw5obi",
 ...
}
$ sb list "$LIST"
[x] 01MA9AJXST6T3GYQVVQJTV1T54  Buy milk
[ ] 01MA9AK1J1FK6T09D0KQ5Q3M78  Call the plumber
[ ] 01MA9AK1SYXMSQB200MNY56Z99  Book train tickets
```

Bob keeps what he already had: that is by design and cannot be taken back.

## 8. Where your secrets are

| Path | What it is |
|---|---|
| `$STRANDBOX_HOME/identity.enc` | your identity keys, encrypted with the recovery key |
| `$STRANDBOX_HOME/device.key` | this device's signing key (mode 0600, not encrypted) |
| `$STRANDBOX_HOME/config.json` | your declared email and account label, storage kind |
| `$STRANDBOX_HOME/store/` | local copy of the signed lines (used to detect truncation) |
| `$STRANDBOX_RECOVERY_FILE` | the 24-word recovery phrase, in clear (mode 0600) |

**Never put the home directory or the recovery file inside the synced folder, or inside any folder shared with someone else.** Anyone holding `identity.enc` and the recovery phrase is you; anyone holding `device.key` can sign as your device. The CLI refuses a home directory inside the list directory (`the home directory must not be inside the list directory: it holds your keys`), but it cannot know about other synced locations — and it does not check where the recovery file is. For this test the recovery phrase sits in a file next to the home; for real use, keep it on paper or in a password manager and pass it with `STRANDBOX_RECOVERY_PHRASE`.

Losing the home directory **and** the phrase means losing the identity. A second device for the same person is not covered by this guide.

In the run, no task title appeared in clear anywhere in the list folder (searched with `grep -r`).

## 9. Known limits of this route

- **Sharing is manual.** `invite`, `remove` and `leave` record the decision; you share and unshare in the provider's app. Strandbox cannot see who has access, so it cannot warn you about an account that has access without being a member.
- **Nothing attests who wrote a file.** That is why admission needs the fingerprint read over another channel. If you skip the comparison, anyone able to write to the folder can pose as the invitee.
- **Emails and account labels are self-declared** and shown for convenience only.
- **Removal without rotation relies on the provider's unshare.** A removed person keeps everything they had, and until unshared (or rotated) can still read and write.
- **No background sync and no notifications**: changes appear when you run a command.
- **Plaintext metadata**: the provider and anyone with folder access see member ids, declared emails, who invited/admitted/removed whom, device ids, file sizes and timing. Task contents and the list name are encrypted.
- **Anyone with write access to the folder can delete or damage files.** This is detected (issues above), not prevented.
- **Create-only writes are best effort.** The provider cannot refuse a second file at the same path; the format stays correct because each device only writes its own files and a key file's path contains the key id (proposal 0002).
- **Online-only / "files on demand" modes**: make the list folder available offline in the provider's app. Strandbox reads plain local files.
- The owner is a single person; if the owner's identity is lost, nobody can remove or rotate.

## Not verified offline

The run used a plain file copy instead of a real sync client. These points remain to be observed in the real test; please report what you see:

- How each provider names conflict copies. Strandbox reports as `conflict copy` any extra file in `log/`, `membership/`, `members/`, `checkpoints/` or `keys/…/` whose name starts with a Strandbox file's name stem and ends with its extension (for example `d_xxx (conflicted copy).jsonl`, `d_xxx (1).jsonl`); a different naming scheme would be silently ignored instead of reported.
- Online-only placeholders, and how each client exposes a file that is still downloading.
- Whether the clients upload Strandbox's temporary files (`.<name>.sb-tmp-<hex>`, renamed within milliseconds) — harmless for readers, but noise.
- Delays: how long before the other person's change is on your disk.
- Windows. The adapter was only run on Linux; it relies on atomic rename and hard links, which some synced or network file systems do not offer.
- The provider's own sharing screens and the exact rights needed (the other person must be able to add and modify files).
- Proton Drive, Dropbox and Google Drive specifically: none was contacted; no provider API is used.
