"""GDriveAdapter (Python) against the Python fake Drive: the same cases as packages/storage-gdrive/test/gdrive.test.ts."""

import pytest
from fake_gdrive import FOLDER, FakeAccount, FakeDrive

from strandbox.engine import ListEngine, Me
from strandbox.ids import list_code
from strandbox.keys import fingerprint, generate_device, generate_identity
from strandbox.storage import (
    MemoryStore,
    StorageAccessError,
    StorageConflictError,
    StorageExistsError,
    StorageNotFoundError,
)
from strandbox.storage_gdrive import DriveApiError, GDriveAdapter, parse_folder_id
from strandbox_tasks import TASKS_APP
from strandbox_tasks.api import TaskList


def adapter_for(d: FakeDrive, acct: FakeAccount, sleeps: list[float] | None = None, **kw) -> GDriveAdapter:
    return GDriveAdapter(
        lambda _refresh: acct.token,
        transport=d.transport,
        sleep=(sleeps.append if sleeps is not None else lambda _s: None),
        **kw,
    )


def member() -> Me:
    return Me(generate_identity(), generate_device())


def words(me: Me) -> str:
    return " ".join(fingerprint(me.identity.ed_pub, me.identity.age_recipient))


# ------------------------------------------------------------------ basics


def test_declares_drive_capabilities():
    d = FakeDrive()
    a = d.add_account("alice@example.com")
    c = adapter_for(d, a).capabilities
    assert (c.attestation, c.access_list, c.create_only) == (True, True, False)
    assert adapter_for(d, a, attestation=False).capabilities.attestation is False
    assert adapter_for(d, a).provider == "gdrive"


def test_names_a_new_list_folder_with_the_list_code_never_the_list_name():
    d = FakeDrive()
    alice = d.add_account("alice@example.com")
    e = ListEngine.create(adapter_for(d, alice), member(), TASKS_APP, "Secret plans")
    assert d.files[e.folder.id].name == f"Strandbox · {list_code(e.list_id)}"
    assert list_code("abcdefgh234567abcdefgh2345") == "ABCD-EFGH"


def test_renames_only_owned_folders_that_still_carry_an_old_strandbox_name():
    d = FakeDrive()
    alice = d.add_account("alice@example.com")
    bob = d.add_account("bob@example.com")
    lid = "abcdefgh234567abcdefgh2345"
    legacy = adapter_for(d, alice, folder_name=lambda n, _i: f"Strandbox – {n}")
    A = adapter_for(d, alice)
    f1 = legacy.create_folder("Groceries")
    A.list(f1, "")
    assert A.rename_legacy_folder(f1, lid, ["Groceries"]) == "Strandbox · ABCD-EFGH"
    assert d.files[f1.id].name == "Strandbox · ABCD-EFGH"
    assert A.rename_legacy_folder(f1, lid, ["Groceries"]) is None
    f2 = adapter_for(d, alice, folder_name=lambda _n, _i: "Strandbox list").create_folder("x")
    assert A.rename_legacy_folder(f2, lid, []) == "Strandbox · ABCD-EFGH"
    f3 = legacy.create_folder("Groceries")
    d.files[f3.id].name = "Strandbox – our shopping"
    assert A.rename_legacy_folder(f3, lid, ["Groceries"]) is None
    assert d.files[f3.id].name == "Strandbox – our shopping"
    f4 = legacy.create_folder("Groceries")
    A.share(f4, "bob@example.com")
    assert adapter_for(d, bob).rename_legacy_folder(f4, lid, ["Groceries"]) is None
    assert d.files[f4.id].name == "Strandbox – Groceries"


def test_creates_a_neutral_folder_with_subfolders_writes_nested_paths_and_lists_them():
    d = FakeDrive()
    alice = d.add_account("alice@example.com")
    A = adapter_for(d, alice, attestation=False)
    folder = A.create_folder("Secret plans")
    assert d.files[folder.id].name == "Strandbox list"
    assert len(d.find("log", folder.id)) == 1
    A.write(folder, "list.json", b"{}", create_only=True)
    A.write(folder, "keys/e_x/k_y/m.age", b"key", create_only=True)
    listing = A.list(folder, "")
    assert [m.path for m in listing] == ["keys/e_x/k_y/m.age", "list.json"]
    assert listing[0].modified_by is None  # attestation off
    assert A.read(folder, "keys/e_x/k_y/m.age") == b"key"
    assert len(A.list(folder, "keys")) == 1
    with pytest.raises(StorageNotFoundError):
        A.read(folder, "nope.json")
    assert A.account() == {"accountId": alice.permission_id, "email": "alice@example.com"}


def test_emulates_create_only_and_the_revision_check_with_the_content_checksum():
    d = FakeDrive()
    A = adapter_for(d, d.add_account("alice@example.com"))
    folder = A.create_folder("l")
    m1 = A.write(folder, "log/d_a.jsonl", b"a\n", create_only=True)
    with pytest.raises(StorageExistsError):
        A.write(folder, "log/d_a.jsonl", b"b\n", create_only=True)
    m2 = A.write(folder, "log/d_a.jsonl", b"a\nb\n", m1.rev)
    assert m2.rev != m1.rev
    with pytest.raises(StorageConflictError):
        A.write(folder, "log/d_a.jsonl", b"a\nc\n", m1.rev)
    with pytest.raises(StorageConflictError):
        A.write(folder, "log/d_new.jsonl", b"x", "abc")
    assert A.read(folder, "log/d_a.jsonl") == b"a\nb\n"
    assert len(d.find("d_a.jsonl")) == 1


def test_reports_modified_by_only_with_attestation_and_email_only_when_visible():
    d = FakeDrive()
    alice = d.add_account("alice@example.com")
    bob = d.add_account("bob@example.com", email_visible=False)
    A = adapter_for(d, alice, attestation=True)
    folder = A.create_folder("l")
    A.share(folder, "bob@example.com")
    B = adapter_for(d, bob, attestation=True)
    B.write(folder, "members/bob.json", b"{}", create_only=True)
    A.write(folder, "members/alice.json", b"{}", create_only=True)
    by_path = {m.path: m.modified_by for m in A.list(folder, "members")}
    assert by_path["members/bob.json"] == {"accountId": bob.permission_id}
    assert by_path["members/alice.json"] == {"accountId": alice.permission_id, "email": "alice@example.com"}


def test_parses_folder_links_and_ids():
    assert parse_folder_id("https://drive.google.com/drive/folders/1AbCdEfGhIjKlMn?usp=sharing") == "1AbCdEfGhIjKlMn"
    assert parse_folder_id("https://drive.google.com/open?id=1AbCdEfGhIjKlMn") == "1AbCdEfGhIjKlMn"
    assert parse_folder_id("  1AbCdEfGhIjKlMn ") == "1AbCdEfGhIjKlMn"
    assert parse_folder_id("not a link") is None


# ------------------------------------------------------------------ duplicate names (proposal 0003 § 2)


def test_merges_duplicate_directories_and_picks_the_earliest_file():
    d = FakeDrive()
    alice = d.add_account("alice@example.com")
    A = adapter_for(d, alice)
    folder = A.create_folder("l")
    A.write(folder, "log/d_a.jsonl", b"first\n", create_only=True)
    log2 = d.put(alice, folder.id, "log", b"", FOLDER)
    d.put(alice, log2.id, "d_b.jsonl", b"b\n")
    dup = d.put(alice, log2.id, "d_a.jsonl", b"evil\n")
    d.put(alice, folder.id, "notes", b"", "application/vnd.google-apps.document")  # ignored
    assert [m.path for m in A.list(folder, "")] == ["log/d_a.jsonl", "log/d_b.jsonl"]
    assert A.read(folder, "log/d_a.jsonl") == b"first\n"
    assert A.conflict_copies(folder) == [f"log/d_a.jsonl (duplicate {dup.id})"]
    assert adapter_for(d, alice).read(folder, "log/d_a.jsonl") == b"first\n"


def test_a_create_that_loses_a_race_withdraws_its_copy():
    d = FakeDrive()
    alice = d.add_account("alice@example.com")
    bob = d.add_account("bob@example.com")
    A = adapter_for(d, alice)
    folder = A.create_folder("l")
    A.share(folder, "bob@example.com")
    A.write(folder, "keys/e_1/k_1/seed.age", b"x", create_only=True)
    keys_dir = d.find("k_1")[0].id
    raced = []

    def before(r):
        if not raced and r.account is bob and r.method == "POST" and r.path == "/upload/drive/v3/files":
            raced.append(1)
            d.put(alice, keys_dir, "m.age", b"same key, alice")
        return None

    d.before = before
    with pytest.raises(StorageExistsError):
        adapter_for(d, bob).write(folder, "keys/e_1/k_1/m.age", b"same key, bob", create_only=True)
    assert [f.data for f in d.find("m.age")] == [b"same key, alice"]


def test_a_create_that_wins_a_race_keeps_its_file_and_the_late_duplicate_is_reported():
    d = FakeDrive()
    alice = d.add_account("alice@example.com")
    A = adapter_for(d, alice)
    folder = A.create_folder("l")
    late = []

    def after(f):
        if f.name == "d_a.jsonl" and not late:
            late.append(d.put(alice, f.parents[0], "d_a.jsonl", b"late\n").id)

    d.after_create = after
    A.write(folder, "log/d_a.jsonl", b"mine\n", create_only=True)
    A.list(folder, "")
    assert A.read(folder, "log/d_a.jsonl") == b"mine\n"
    assert A.conflict_copies(folder) == [f"log/d_a.jsonl (duplicate {late[0]})"]


def test_concurrent_creation_of_the_same_subdirectory_reads_as_one():
    d = FakeDrive()
    alice = d.add_account("alice@example.com")
    bob = d.add_account("bob@example.com")
    A = adapter_for(d, alice)
    folder = A.create_folder("l")
    A.share(folder, "bob@example.com")
    raced = []

    def before(r):
        if not raced and r.account is bob and r.method == "POST" and r.path == "/drive/v3/files":
            raced.append(1)
            d.put(alice, d.find("keys", folder.id)[0].id, "e_2", b"", FOLDER)
        return None

    d.before = before
    adapter_for(d, bob).write(folder, "keys/e_2/k/b.age", b"b", create_only=True)
    A.write(folder, "keys/e_2/k2/a.age", b"a", create_only=True)
    assert len(d.find("e_2")) == 2
    assert [m.path for m in A.list(folder, "keys")] == ["keys/e_2/k/b.age", "keys/e_2/k2/a.age"]


# ------------------------------------------------------------------ HTTP behaviour


def test_backs_off_on_429_and_403_rate_limits_refreshes_once_on_401():
    d = FakeDrive()
    alice = d.add_account("alice@example.com")
    sleeps: list[float] = []
    refreshed = []
    n = []

    def token(refresh: bool) -> str:
        if refresh:
            refreshed.append(1)
        return alice.token if refreshed else "expired"

    A = GDriveAdapter(token, transport=d.transport, sleep=sleeps.append)

    def before(r):
        if r.path != "/drive/v3/about" or not r.account:
            return None
        n.append(1)
        if len(n) == 1:
            return 429, {
                "error": {"code": 429, "message": "Rate limit exceeded", "errors": [{"reason": "rateLimitExceeded"}]}
            }
        if len(n) == 2:
            return 403, {
                "error": {
                    "code": 403,
                    "message": "User rate limit exceeded",
                    "errors": [{"reason": "userRateLimitExceeded"}],
                }
            }
        return None

    d.before = before
    assert A.account()["email"] == "alice@example.com"
    assert len(refreshed) == 1
    assert len(sleeps) == 2
    assert 1.0 <= sleeps[0] <= 2.0
    assert 2.0 <= sleeps[1] <= 3.0


def test_gives_up_after_the_retry_budget_and_does_not_retry_other_403s():
    d = FakeDrive()
    alice = d.add_account("alice@example.com")
    A = adapter_for(d, alice, max_retries=2)
    d.before = lambda r: (
        503,
        {"error": {"code": 503, "message": "Backend Error", "errors": [{"reason": "backendError"}]}},
    )
    with pytest.raises(DriveApiError, match="503"):
        A.account()
    d.before = lambda r: (
        403,
        {"error": {"code": 403, "message": "no", "errors": [{"reason": "insufficientFilePermissions"}]}},
    )
    before = len(d.calls)
    with pytest.raises(StorageAccessError, match="access denied"):
        A.account()
    assert len(d.calls) - before == 1


def test_retries_network_failures_then_gives_up():
    d = FakeDrive()
    alice = d.add_account("alice@example.com")
    fails = []

    def flaky(method, url, headers, body):
        if len(fails) < 2:
            fails.append(1)
            raise ConnectionResetError("reset")
        return d.transport(method, url, headers, body)

    sleeps: list[float] = []
    A = GDriveAdapter(lambda _r: alice.token, transport=flaky, sleep=sleeps.append)
    assert A.account()["email"] == "alice@example.com"
    assert len(sleeps) == 2

    def down(*_a):
        raise OSError("down")

    with pytest.raises(DriveApiError, match="network error"):
        GDriveAdapter(lambda _r: alice.token, transport=down, sleep=lambda _s: None, max_retries=1).account()


def test_never_puts_the_token_in_an_error_or_a_url():
    d = FakeDrive()
    alice = d.add_account("alice@example.com")
    urls: list[str] = []

    def spy(method, url, headers, body):
        urls.append(url)
        return d.transport(method, url, headers, body)

    A = GDriveAdapter(lambda _r: alice.token, transport=spy, sleep=lambda _s: None, max_retries=0)
    folder = A.create_folder("l")
    A.write(folder, "log/d_a.jsonl", b"a\n", create_only=True)
    d.before = lambda r: (500, b"oops")
    with pytest.raises(DriveApiError) as e:
        A.account()
    assert alice.token not in str(e.value)
    assert all(alice.token not in u for u in urls)


# ------------------------------------------------------------------ sharing and removal


def test_shares_and_unshares_by_email_lists_access_never_removes_the_owner():
    d = FakeDrive()
    alice = d.add_account("alice@example.com")
    bob = d.add_account("bob@example.com")
    A = adapter_for(d, alice)
    folder = A.create_folder("l")
    A.share(folder, "Bob@Example.com")
    A.share(folder, "bob@example.com")  # idempotent
    assert sorted(x["accountId"] for x in A.list_access(folder)) == sorted([alice.permission_id, bob.permission_id])
    B = adapter_for(d, bob)
    assert B.list(folder, "") == []
    A.unshare(folder, "alice@example.com")
    A.unshare(folder, "bob@example.com")
    assert [x["accountId"] for x in A.list_access(folder)] == [alice.permission_id]
    with pytest.raises(StorageNotFoundError):
        B.list(folder, "")


def test_remove_deletes_own_files_and_takes_others_files_out_of_the_folder():
    d = FakeDrive()
    alice = d.add_account("alice@example.com")
    bob = d.add_account("bob@example.com")
    A = adapter_for(d, alice)
    folder = A.create_folder("l")
    A.share(folder, "bob@example.com")
    A.write(folder, "members/a.json", b"a", create_only=True)
    m = adapter_for(d, bob).write(folder, "members/b.json", b"b", create_only=True)
    A.list(folder, "")
    with pytest.raises(StorageConflictError):
        A.remove(folder, "members/b.json", "wrong")
    A.remove(folder, "members/b.json", m.rev)
    A.remove(folder, "members/a.json")
    A.remove(folder, "members/gone.json")  # already gone: not an error
    assert A.list(folder, "members") == []
    assert [f.parents for f in d.find("b.json")] == [[]]  # Bob's file left the folder, still Bob's
    assert d.find("a.json") == []


# ------------------------------------------------------------------ kernel end to end


def test_two_accounts_share_a_task_list_admission_by_fingerprint():
    d = FakeDrive()
    alice = d.add_account("alice@example.com")
    bob = d.add_account("bob@example.com")
    # attestation off: the fingerprint path (the attested path has its own tests)
    A, B = adapter_for(d, alice, attestation=False), adapter_for(d, bob, attestation=False)
    meA, meB = member(), member()
    LA = ListEngine.create(A, meA, TASKS_APP, "Groceries")
    milk = TaskList(LA).create("Milk")
    LA.invite("bob@example.com")
    LB = ListEngine.open(B, LA.folder, meB, TASKS_APP)
    r = LA.sync()
    assert [(p.member_id, p.admissible, p.reason) for p in r.pending] == [
        (meB.identity.member_id, False, "fingerprint confirmation required")
    ]
    assert LA.check_access() == [{"accountId": bob.permission_id, "email": "bob@example.com"}]
    assert LA.report().pending[0].email == "bob@example.com"
    LA.admit(meB.identity.member_id, words(meB))
    assert LA.check_access() == []
    LB.sync()
    assert LB.list_name() == "Groceries"
    tb = TaskList(LB)
    assert [t["title"] for t in tb.tasks().values()] == ["Milk"]
    tb.done(milk)
    tb.create("Bread")
    LA.sync()
    assert sorted((t["title"], t["done"]) for t in TaskList(LA).tasks().values()) == [("Bread", False), ("Milk", True)]
    for f in d.files.values():
        assert b"Milk" not in f.data and b"Groceries" not in f.data and b"@example.com" not in f.data
    # a duplicate of Bob's log is reported and ignored
    bob_log = d.find(f"{meB.device.device_id}.jsonl")[0]
    d.put(alice, bob_log.parents[0], bob_log.name, b"garbage\n")
    r2 = LA.sync()
    dup = d.find(bob_log.name)[1]
    assert [i.as_dict() for i in r2.issues] == [
        {"path": f"log/{bob_log.name} (duplicate {dup.id})", "reason": "conflict copy"}
    ]
    LA.remove(meB.identity.member_id)
    assert [x["accountId"] for x in A.list_access(LA.folder)] == [alice.permission_id]
    with pytest.raises(StorageNotFoundError):
        LB.sync()
    assert LA.sync().active == [meA.identity.member_id]


def test_admission_with_attestation_on_drive():
    d = FakeDrive()
    alice = d.add_account("alice@example.com")
    agent = d.add_account("agent@example.com")
    LA = ListEngine.create(adapter_for(d, alice, attestation=True), member(), TASKS_APP, "Home")
    LA.invite("agent@example.com")
    meG = member()
    ListEngine.open(adapter_for(d, agent), LA.folder, meG, TASKS_APP)
    LA.sync()
    assert LA.admit_pending() == [meG.identity.member_id]


def test_truncated_own_log_is_repaired():
    d = FakeDrive()
    alice = d.add_account("alice@example.com")
    meA = member()
    LA = ListEngine.create(adapter_for(d, alice), meA, TASKS_APP, "L", store=MemoryStore())
    TaskList(LA).create("one")
    log = d.find(f"{meA.device.device_id}.jsonl")[0]
    log.data = log.data[: log.data.index(b"\n") + 1]
    r = LA.sync()
    assert r.repaired == [f"log/{meA.device.device_id}.jsonl"]
    assert [i.reason for i in r.issues] == ["file truncated"]
    assert LA.sync().issues == []


def test_request_budget():
    d = FakeDrive()
    alice = d.add_account("alice@example.com")
    me = member()
    L = ListEngine.create(adapter_for(d, alice), me, TASKS_APP, "L")
    L.sync()
    created = len(d.calls)
    TaskList(L).create("Milk")
    written = len(d.calls) - created
    L2 = ListEngine.open(adapter_for(d, alice), L.folder, me, TASKS_APP)
    L2.sync()
    reopened = len(d.calls) - created - written
    assert (created <= 30, written <= 4, reopened <= 14) == (True, True, True), (created, written, reopened)


def test_dump_and_load_round_trip():
    d = FakeDrive()
    alice = d.add_account("alice@example.com")
    A = adapter_for(d, alice)
    folder = A.create_folder("l")
    A.write(folder, "log/d_a.jsonl", b"\x00\xffa\n", create_only=True)
    d2 = FakeDrive.load(d.dump())
    assert d2.dump() == d.dump()
    assert adapter_for(d2, d2.account("alice@example.com")).read(folder, "log/d_a.jsonl") == b"\x00\xffa\n"
    assert d2.new_id() == d.new_id()


def test_attestation_without_the_writers_email_falls_back_to_the_fingerprint():
    d = FakeDrive()
    alice = d.add_account("alice@example.com")
    bob = d.add_account("bob@example.com")
    carol = d.add_account("carol@example.com", email_visible=False)
    LA = ListEngine.create(adapter_for(d, alice, attestation=True), member(), TASKS_APP, "L")
    LA.invite("bob@example.com")
    LA.invite("carol@example.com")
    meB, meC = member(), member()
    ListEngine.open(adapter_for(d, bob, attestation=True), LA.folder, meB, TASKS_APP)
    ListEngine.open(adapter_for(d, carol, attestation=True), LA.folder, meC, TASKS_APP)
    why = {p.member_id: (p.admissible, p.reason) for p in LA.sync().pending}
    assert why[meB.identity.member_id] == (True, "ok")
    # no email in lastModifyingUser: the account id alone does not tie the document to the invited address
    assert why[meC.identity.member_id] == (False, "fingerprint confirmation required")
    assert LA.admit_pending() == [meB.identity.member_id]
    with pytest.raises(ValueError, match="fingerprint mismatch"):
        LA.admit(meC.identity.member_id, "wrong words here a b c")
    LA.admit(meC.identity.member_id, words(meC))
    assert meC.identity.member_id in LA.sync().active


def test_agents_on_own_accounts_invitation_coverage_and_removal_keeps_the_members_access():
    d = FakeDrive()
    olivia = d.add_account("olivia@example.com")
    alice = d.add_account("alice@example.com")
    meO, meA, agentA, agentO = member(), member(), member(), member()
    LO = ListEngine.create(adapter_for(d, olivia), meO, TASKS_APP, "L")
    LO.invite("alice@example.com")
    LA = ListEngine.open(adapter_for(d, alice), LO.folder, meA, TASKS_APP)
    LO.sync()
    assert LO.admit_pending() == [meA.identity.member_id]
    ListEngine.open(adapter_for(d, alice), LO.folder, agentA, TASKS_APP)
    ListEngine.open(adapter_for(d, olivia), LO.folder, agentO, TASKS_APP)
    why = {p.member_id: p.reason for p in LO.sync().pending}
    assert why == {agentA.identity.member_id: "ok", agentO.identity.member_id: "no valid invitation for this email"}
    LO.invite("olivia@example.com")
    assert sorted(LO.admit_pending()) == sorted([agentA.identity.member_id, agentO.identity.member_id])
    LO.remove(agentA.identity.member_id, rotate=True)
    access = sorted(x["accountId"] for x in adapter_for(d, olivia).list_access(LO.folder))
    assert access == sorted([olivia.permission_id, alice.permission_id])
    LA.sync()
    assert LA.has_key() and agentA.identity.member_id not in LA.report().active
