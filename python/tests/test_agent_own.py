"""The agent on its person's own Google account with the drive.file scope (proposal 0007 § 2, `own` mode)."""

import pytest
from agent_world import REFRESH, FakeWorker
from fake_gdrive import FakeDrive

from strandbox.agent_secret import generate_agent_secret
from strandbox.engine import ListEngine, Me
from strandbox.google_auth import SCOPE_DRIVE_FILE, WorkerTokenProvider
from strandbox.keys import generate_device, generate_identity
from strandbox.storage import StorageAccessError
from strandbox.storage_gdrive import GDriveAdapter
from strandbox_tasks import TASKS_APP
from strandbox_tasks.agent import Agent
from strandbox_tasks.api import TaskList


def member() -> Me:
    return Me(generate_identity(), generate_device())


def full(d, acct):
    return GDriveAdapter(lambda _r: acct.token, transport=d.transport)


def own_agent(d, acct, tmp_path):
    """An agent on `acct`'s account whose token only has drive.file; returns it and the Picker's grant set."""
    grants = d.add_drive_file_token(acct, "limited-token")
    tokens = WorkerTokenProvider(REFRESH, transport=FakeWorker("limited-token", scope=SCOPE_DRIVE_FILE))
    return Agent(
        generate_agent_secret(), GDriveAdapter(tokens, transport=d.transport), tmp_path / "home", tokens
    ), grants


@pytest.fixture
def setup(tmp_path):
    d = FakeDrive()
    olivia = d.add_account("olivia@example.com")
    LO = ListEngine.create(full(d, olivia), member(), TASKS_APP, "Home")
    TaskList(LO).create("Milk")
    agent, grants = own_agent(d, olivia, tmp_path)
    return d, olivia, LO, agent, grants


def test_the_token_sees_the_lists_the_app_created_for_this_user_and_the_picked_ones(setup):
    d, olivia, LO, agent, grants = setup
    unrelated = full(d, olivia).create_folder("unrelated")  # created by the app, but not a list
    bob = d.add_account("bob@example.com")
    LB = ListEngine.create(full(d, bob), member(), TASKS_APP, "Bob's")
    LB.invite("olivia@example.com")
    assert agent.tokens.file_scoped
    # created by this app for Olivia: visible with no pick
    assert agent.adapter.list_folders() == ([LO.folder.id], [unrelated.id])
    grants.add(LB.folder.id)  # Bob's list: visible once picked, but not its list.json (pessimistic reading of V6)
    assert agent.adapter.list_folders() == ([LO.folder.id], [unrelated.id, LB.folder.id])
    d.picked_folder_grants_children = True
    assert agent.adapter.list_folders() == ([LO.folder.id, LB.folder.id], [unrelated.id])


def test_own_agent_joins_its_creators_list_on_a_self_invite(setup):
    d, olivia, LO, agent, grants = setup
    grants.add(LO.folder.id)
    with agent.lock():
        e = agent.open(LO.folder.id)
    assert not e.has_key()
    r = LO.sync()
    assert [p.reason for p in r.pending] == ["no valid invitation for this email"]
    LO.invite("olivia@example.com")  # the creator vouches for its agent (web app: "Admit my agent")
    assert LO.admit_pending() == [agent.me.identity.member_id]
    with agent.lock():
        e = agent.open(LO.folder.id)
    assert [t["title"] for t in TaskList(e).tasks().values()] == ["Milk"]


def test_own_agent_renames_its_users_list_folder_that_still_shows_the_list_name(setup):
    """Proposal 0003 § 7: a folder named by the web app before the list code ("Strandbox – Home") gets the neutral
    name when a client of the folder owner opens the list; the agent of that owner does it too."""
    from strandbox.ids import list_code

    d, olivia, LO, agent, grants = setup
    d.files[LO.folder.id].name = "Strandbox – Home"
    grants.add(LO.folder.id)
    with agent.lock():
        agent.open(LO.folder.id)
    assert d.files[LO.folder.id].name == "Strandbox – Home"  # not admitted yet: it cannot read the list name
    LO.sync()
    LO.invite("olivia@example.com")
    assert LO.admit_pending() == [agent.me.identity.member_id]
    with agent.lock():
        agent.open(LO.folder.id)
    assert d.files[LO.folder.id].name == f"Strandbox · {list_code(LO.list_id)}"


@pytest.mark.parametrize("grants_children", [False, True])
def test_files_written_by_other_members_are_out_of_reach_unless_drive_extends_the_pick(setup, grants_children):
    d, olivia, LO, agent, grants = setup
    d.picked_folder_grants_children = grants_children
    grants.add(LO.folder.id)
    bob = d.add_account("bob@example.com")
    LO.invite("bob@example.com")
    meB = member()
    LB = ListEngine.open(full(d, bob), LO.folder, meB, TASKS_APP)
    LO.sync()
    LO.admit_pending()
    LB.sync()
    TaskList(LB).create("Bread")
    with agent.lock():
        agent.open(LO.folder.id)
    LO.invite("olivia@example.com")
    LO.sync()
    LO.admit_pending()
    if not grants_children:
        with pytest.raises(StorageAccessError, match="drive.file") as e, agent.lock():
            agent.open(LO.folder.id)
        assert "dedicated Google account" in str(e.value)
    else:
        with agent.lock():
            e = agent.open(LO.folder.id)
        assert sorted(t["title"] for t in TaskList(e).tasks().values()) == ["Bread", "Milk"]


def test_a_list_created_by_someone_else_is_reported_clearly(tmp_path):
    d = FakeDrive()
    bob = d.add_account("bob@example.com")
    olivia = d.add_account("olivia@example.com")
    LB = ListEngine.create(full(d, bob), member(), TASKS_APP, "Bob's")
    LB.invite("olivia@example.com")
    agent, grants = own_agent(d, olivia, tmp_path)
    grants.add(LB.folder.id)
    with pytest.raises(StorageAccessError, match="drive.file"), agent.lock():
        agent.open(LB.folder.id)
