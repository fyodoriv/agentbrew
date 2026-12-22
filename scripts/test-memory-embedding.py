"""Probe the published tokenizer and ONNX runtime against a scratch SQLite store."""

import asyncio
import hashlib
import subprocess
import sys
import tempfile
from pathlib import Path

RECORD = "The observatory tracks blue comets at dusk."
QUERY = "Which celestial objects does the telescope follow at nightfall?"


async def probe(phase: str) -> None:
    from mcp_memory_service.embeddings.onnx_embeddings import ONNXEmbeddingModel
    from mcp_memory_service.models.memory import Memory
    from mcp_memory_service.storage.sqlite_vec import SqliteVecMemoryStorage

    storage = SqliteVecMemoryStorage(str(Path.cwd() / "synthetic-memory.sqlite"))
    try:
        await storage.initialize()
        assert isinstance(storage.embedding_model, ONNXEmbeddingModel), "ONNX fell back to another backend"
        if phase == "store":
            record = Memory(content=RECORD, content_hash=hashlib.sha256(RECORD.encode()).hexdigest())
            stored, detail = await storage.store(record)
            assert stored, detail
            print("ONNX embedded and stored the synthetic record")
        else:
            matches = await storage.retrieve(QUERY, n_results=1)
            assert matches and matches[0].memory.content == RECORD, "semantic recall missed the synthetic record"
            print("ONNX recalled the synthetic record after process restart")
    finally:
        await storage.close()


def main() -> None:
    script = Path(__file__).resolve()
    run_probe = "import asyncio, runpy, sys; asyncio.run(runpy.run_path(sys.argv[1])['probe'](sys.argv[2]))"
    with tempfile.TemporaryDirectory(prefix="agentbrew-memory-probe-") as home:
        env = {"HOME": home, "MCP_MEMORY_STORAGE_BACKEND": "sqlite_vec"}
        for phase in ("store", "recall"):
            subprocess.run([sys.executable, "-I", "-c", run_probe, str(script), phase], cwd=home, env=env, check=True)


if __name__ == "__main__":
    main()
