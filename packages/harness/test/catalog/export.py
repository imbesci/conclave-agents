"""Writes what the MCP servers say of their tools to servers.json, for the tests of tool search.

Run it after a tool or its description changed in conclave-data or conclave-sandbox, with the repos side by side:

    uv run --all-packages --project ../conclave-data python packages/harness/test/catalog/export.py store1 docs crm actions
    uv run --all-packages --project ../conclave-sandbox python packages/harness/test/catalog/export.py sandbox
"""

import asyncio
import importlib
import json
import pathlib
import sys
from unittest.mock import MagicMock

OUT = pathlib.Path(__file__).with_name("servers.json")


async def tools_of(server: str) -> list[dict]:
    # Only the declarations are wanted, so nothing the server would talk to is there.
    app = importlib.import_module(f"{server}_mcp.server").create(core=MagicMock(), jwks={"keys": []})
    return [
        {"server": server, "name": t.name, "description": t.description or "", "inputSchema": t.input_schema}
        for t in await app.list_tools()
    ]


def main() -> None:
    known = json.loads(OUT.read_text()) if OUT.exists() else []
    for server in sys.argv[1:]:
        known = [t for t in known if t["server"] != server] + asyncio.run(tools_of(server))
    known.sort(key=lambda t: (t["server"], t["name"]))
    OUT.write_text(json.dumps(known, indent=1, ensure_ascii=False) + "\n")
    print(f"{len(known)} tools in {OUT}")


main()
