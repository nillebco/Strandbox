"""Test helper: what a client with leftover write access (or a modified client) can do.

Builds validly signed log lines and writes them straight to storage, bypassing the engine.
TS counterpart: packages/simulation/src/forge.ts.
"""

import json

from strandbox.encoding import from_b64
from strandbox.keys import unwrap_epoch_key
from strandbox.log import build_op_line, hash_line, initial_cursor, validate_log_file
from strandbox.ydoc import capture_update
from strandbox_tasks import doc as ops

TS = "2027-01-01T00:00:00Z"


class Forge:
    """What a client with leftover write access can do: validly signed lines written straight to storage."""

    def __init__(self, root, me, list_id, ts=TS):
        self.root, self.me, self.list_id, self.ts = root, me, list_id, ts
        self.path = root / f"log/{me.device.device_id}.jsonl"
        data = self.path.read_bytes() if self.path.exists() else b""
        chain = validate_log_file(data, initial_cursor("log", list_id, me.device.device_id), me.device.pub)
        self.seq, self.prev, self.text = chain.cursor.last_seq, chain.cursor.prev, data.decode()

    def _key(self, epoch):
        f = next((self.root / "keys" / epoch).glob(f"*/{self.me.identity.member_id}.age"))
        pubs = {
            p.stem: from_b64(json.loads(p.read_text())["ed25519_pub"]) for p in (self.root / "members").glob("*.json")
        }
        return unwrap_epoch_key(self.me.identity, f.read_bytes(), self.list_id, epoch, f.parent.name, pubs.get)[0]

    def _push(self, raw):
        self.seq, self.prev, self.text = self.seq + 1, hash_line(raw), self.text + raw + "\n"
        self.path.write_text(self.text)

    def op(self, epoch, title):
        payload = capture_update(ops.new_doc(), lambda d: ops.create_task(d, title))
        dev = self.me.device
        self._push(
            build_op_line(
                list_id=self.list_id,
                device=dev,
                epoch=epoch,
                seq=self.seq + 1,
                prev=self.prev,
                ts=self.ts,
                key=self._key(epoch),
                payload=payload,
            )
        )
