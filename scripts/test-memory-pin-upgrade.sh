#!/usr/bin/env bash
# Exercise the two released SQLite backends on one made-up record.
set -euo pipefail

fixture="$(mktemp -d)"
trap 'rm -rf "$fixture"' EXIT
mkdir "$fixture/home"
export HOME="$fixture/home" XDG_DATA_HOME="$fixture/data" XDG_CONFIG_HOME="$fixture/config"
export XDG_CACHE_HOME="$fixture/cache" UV_CACHE_DIR="$fixture/uv-cache"
export HF_HOME="$fixture/hf" HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1
export MCP_MEMORY_BASE_DIR="$fixture/data" MCP_MEMORY_SQLITE_PATH="$fixture/fixture.sqlite"
export MCP_MEMORY_STORAGE_BACKEND=sqlite_vec MCP_MEMORY_ALLOW_HASH_EMBEDDINGS=1
cd "$fixture"

python3 -m venv tools
tools/bin/pip install --quiet 'uv==0.9.22'

cat > upgrade.py <<'PY'
import asyncio
import hashlib
import sqlite3
import sys

from mcp_memory_service.models.memory import Memory
from mcp_memory_service.storage.sqlite_vec import SqliteVecMemoryStorage

CONTENT = "Synthetic memory upgrade fixture"
KEY = hashlib.sha256(CONTENT.encode()).hexdigest()


async def check(path, *, seed=False):
    storage = SqliteVecMemoryStorage(path)
    try:
        await storage.initialize()
        if seed:
            stored, message = await storage.store(Memory(content=CONTENT, content_hash=KEY))
            assert stored, message
        record = await storage.get_by_hash(KEY)
        assert record and record.content == CONTENT, "The synthetic record could not be recalled"
    finally:
        await storage.close()


if sys.argv[1] == "seed":
    asyncio.run(check("fixture.sqlite", seed=True))
    with sqlite3.connect("fixture.sqlite") as source, sqlite3.connect("verified-copy.sqlite") as copy:
        source.backup(copy)
    asyncio.run(check("verified-copy.sqlite"))
    print("12.9.0 seeded one record and verified the backup copy")
else:
    asyncio.run(check("fixture.sqlite"))
    print("14.1.0 opened the 12.9.0 store and recalled the record")
PY

tools/bin/uv run --no-project --isolated --python 3.13 \
  --with 'mcp-memory-service[sqlite]==12.9.0' --with 'tokenizers==0.23.3' python -I upgrade.py seed
tools/bin/uv run --no-project --isolated --python 3.13 \
  --with 'mcp-memory-service[sqlite]==14.1.0' --with 'tokenizers==0.23.3' python -I upgrade.py verify
