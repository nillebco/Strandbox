"""The MCP server (docs/proposals/0007 § 5) through the SDK's in-process client, on the fake Drive."""

import anyio
from agent_world import words
from mcp import Client

from strandbox_tasks import agent as agent_mod
from strandbox_tasks.api import TaskList
from strandbox_tasks.mcp_server import build_server


def call(server, name, args=None):
    async def go():
        async with Client(server) as c:
            return await c.call_tool(name, args or {})

    return anyio.run(go)


def test_mcp_tools_end_to_end(world):
    server = build_server(agent_mod.Agent.from_env)
    folder = world.owner.folder.id
    pending = call(server, "list_tasks", {"list": folder})
    assert pending.is_error and words(world.secret) in pending.content[0].text
    world.owner.sync()
    world.owner.admit_pending()
    lists = call(server, "list_lists").structured_content["lists"]
    assert [(x["folder_id"], x["name"], x["status"]) for x in lists] == [(folder, "Home", "member")]
    tasks = call(server, "list_tasks", {"list": folder}).structured_content
    assert tasks["list"] == "Home"
    assert [(t["id"], t["title"], t["notes"]) for t in tasks["tasks"]] == [(world.milk, "Milk", "semi-skimmed")]
    added = call(server, "add_task", {"list": folder, "title": "Bread", "due": "2026-12-24"})
    bread = added.structured_content["task_id"]
    assert call(server, "complete_task", {"list": folder, "task_id": world.milk}).structured_content["done"] is True
    edited = call(
        server, "edit_task", {"list": folder, "task_id": bread, "fields": {"title": "Rye bread", "priority": 1}}
    )
    assert edited.structured_content["task"]["title"] == "Rye bread"
    # the owner sees the agent's writes
    world.owner.sync()
    by_title = {t["title"]: t for t in TaskList(world.owner).tasks().values()}
    assert by_title["Milk"]["done"] and by_title["Rye bread"]["due"] == "2026-12-24"
    open_only = call(server, "list_tasks", {"list": lists[0]["list_id"], "include_done": False}).structured_content
    assert [t["title"] for t in open_only["tasks"]] == ["Rye bread"]
    assert call(server, "delete_task", {"list": folder, "task_id": bread}).structured_content["deleted"] is True
    assert [t["title"] for t in call(server, "list_tasks", {"list": folder}).structured_content["tasks"]] == ["Milk"]
    # errors are one-line tool errors
    for name, args, msg in [
        ("complete_task", {"list": folder, "task_id": "nope"}, "unknown task"),
        ("edit_task", {"list": folder, "task_id": world.milk, "fields": {"owner": "x"}}, "editable fields"),
        ("add_task", {"list": folder, "title": "x", "due": "tomorrow"}, "invalid value for due"),
        ("list_tasks", {"list": "no such list"}, "unknown list"),
    ]:
        r = call(server, name, args)
        assert r.is_error and msg in r.content[0].text, (name, r.content[0].text)


def test_mcp_without_secrets_reports_a_tool_error(tmp_path, monkeypatch):
    monkeypatch.delenv("STRANDBOX_AGENT_KEY", raising=False)
    monkeypatch.setenv("STRANDBOX_HOME", str(tmp_path))
    r = call(build_server(agent_mod.Agent.from_env), "list_lists")
    assert r.is_error and "STRANDBOX_AGENT_KEY is not set" in r.content[0].text
