import os

os.environ.pop("UV_NATIVE_TLS", None)

from agent_world import world  # noqa: E402,F401 (fixture shared by the agent tests)
