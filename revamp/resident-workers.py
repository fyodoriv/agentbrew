"""G14. Join Orca's done records to a live memory snapshot, in memory only."""

import json
import re
import subprocess
import sys
import time


def read(*args):
    raw = subprocess.check_output(["orca", *args, "--json"], stderr=subprocess.DEVNULL)
    result = json.loads(raw)["result"]
    if result.get("truncated", False) is not False or not isinstance(result["worktrees"], list):
        raise ValueError
    return result


def key(value):
    if not isinstance(value, str) or not value:
        raise ValueError
    return value


def measure():
    listing = read("worktree", "ps", "--agent-wait")
    trees = listing["worktrees"]
    if listing["truncated"] is not False or listing.get("totalCount", len(trees)) != len(trees):
        raise ValueError
    snapshot = read("diagnostics", "memory")
    if snapshot["unattributedTerminalCount"] != 0 or snapshot["processMemoryMetric"] not in ("rss", "footprint"):
        raise ValueError
    sizes = {}
    unkeyed_trees = set()
    for tree in snapshot["worktrees"]:
        tree_id = key(tree["worktreeId"])
        for kind, field, records in (
            ("chats", "agentSessionId", tree.get("chats", [])),
            ("sessions", "paneKey", tree["sessions"]),
        ):
            if not isinstance(records, list):
                raise ValueError
            for item in records:
                size = item["memory"]
                if type(size) is not int or size < 0:
                    raise ValueError
                if kind == "sessions" and item[field] is None:
                    if size > 0:
                        unkeyed_trees.add(tree_id)
                    continue
                identity = (tree_id, kind, key(item[field]))
                if identity in sizes:
                    raise ValueError
                sizes[identity] = size

    cutoff = time.time() * 1000 - 86400000
    workers = set()
    stale = set()
    for tree in trees:
        if not isinstance(tree["agents"], list):
            raise ValueError
        for agent in tree["agents"]:
            if agent["state"] != "done" or agent["stateStartedAt"] >= cutoff:
                continue
            if agent.get("structuredHostOwned"):
                kind, field = "chats", "orcaSessionId"
            else:
                kind, field = "sessions", "paneKey"
            tree_id = key(tree["worktreeId"])
            identity = (tree_id, kind, key(agent[field]))
            if kind == "sessions" and identity not in sizes and tree_id in unkeyed_trees:
                raise ValueError
            # Sleeping panes remain in the listing after their processes exit.
            if sizes.get(identity, 0) > 0:
                stale.add(identity)
                if tree.get("cliCreated") is True and re.match(
                    r"^(sprint|finish|fin[0-9]+|audit|review)-", key(tree["path"]).split("/")[-1]
                ):
                    workers.add(identity)
    if sys.argv[1:] == ["--summary"]:
        for label, group in (("all", stale), ("workers", workers)):
            print(label, len(group), sum(sizes[item] for item in group))
    else:
        print(len(workers), len(trees))


if __name__ == "__main__":
    try:
        measure()
    except (OSError, subprocess.CalledProcessError, KeyError, TypeError, ValueError, AttributeError):
        sys.exit(1)
