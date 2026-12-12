"""Read-only capacity probes and deterministic admission limits."""

import json
import math
import os
from pathlib import Path
import re
import subprocess

from usage import duration


def command(*args):
    return subprocess.run(
        args, check=True, text=True, capture_output=True, timeout=45
    ).stdout


def machine():
    """Account for worker process trees under Orca without reading command arguments."""
    rows = {}
    children = {}
    for line in command("ps", "-A", "-o", "pid=,ppid=,rss=,comm=").splitlines():
        pid, parent, rss, exe = line.strip().split(None, 3)
        rows[pid] = (parent, int(rss) * 1024, Path(exe).name)
        children.setdefault(parent, []).append(pid)

    def footprint(pid):
        return rows[pid][1] + sum(footprint(child) for child in children.get(pid, []))

    hosts = {"codex": "codex", "claude": "claude", "kimi-code": "kimi"}
    cost = {}
    for pid, (parent, _, exe) in rows.items():
        if exe not in hosts:
            continue
        while parent in rows and rows[parent][2] not in hosts:
            if rows[parent][2] == "orca-provider-exec":
                host = hosts[exe]
                cost[host] = max(cost.get(host, 0), footprint(pid))
                break
            parent = rows[parent][0]
    free, pressure, total = map(
        int,
        command(
            "sysctl",
            "-n",
            "kern.memorystatus_level",
            "kern.memorystatus_vm_pressure_level",
            "hw.memsize",
        ).split(),
    )
    load = os.getloadavg()[0]
    return dict(
        available=total * free // 100,
        pressure=pressure,
        load=load,
        cores=os.cpu_count() or 1,
        cost=cost,
        total=total,
    )


def work(repos, reviewed):
    registry = json.loads(command("orca", "repo", "list", "--json"))["result"]["repos"]
    tasks = []
    waiting = green = 0
    for repo in repos:
        if not re.fullmatch(r"[\w.-]+/[\w.-]+", repo):
            raise ValueError("invalid repo")
        matches = [
            r
            for r in registry
            if (r.get("gitRemoteIdentity") or {}).get("canonicalKey", "").lower()
            == f"github.com/{repo}".lower()
        ]
        if len(matches) != 1:
            raise ValueError("repo registration unknown")
        local = Path(matches[0]["path"])
        # Skip backends which cannot provide the issue identity required by reap.sh.
        declarations = []
        for name in ("Agentfile.yaml", ".agents/tasks.config.yaml"):
            if (local / name).is_file():
                declarations.extend(
                    re.findall(
                        r"^task_backend:\s*['\"]?([\w-]+)",
                        (local / name).read_text(),
                        re.M,
                    )
                )
        if set(declarations) != {"github-issues"}:
            print(f"{repo}: no GitHub issue backend, skipping")
            continue
        prs = json.loads(
            command(
                "gh",
                "pr",
                "list",
                "--repo",
                repo,
                "--limit",
                "500",
                "--json",
                "headRefName,closingIssuesReferences,statusCheckRollup,title,body",
            )
        )
        if len(prs) >= 500:
            raise ValueError("incomplete PR inventory")
        linked = set()
        for pr in prs:
            linked.update(i["number"] for i in pr["closingIssuesReferences"])
            linked.update(
                map(
                    int,
                    re.findall(
                        r"(?:#|/issues/)(\d+)\b", pr["title"] + " " + pr["body"]
                    ),
                )
            )
            if not re.search(r"(?:^|/)sprint-", pr["headRefName"]):
                continue
            checks = pr["statusCheckRollup"]
            if checks and all(
                (c.get("conclusion") or c.get("state"))
                in ("SUCCESS", "NEUTRAL", "SKIPPED")
                for c in checks
            ):
                green += 1
            else:
                waiting += 1
        workflow_tree = json.loads(
            command("gh", "api", f"repos/{repo}/contents/.github")
        )
        digest = next(
            (d["sha"] for d in workflow_tree if d["name"] == "workflows"), None
        )
        if not digest or reviewed.get(repo) != digest:
            print(f"{repo}: draft Linux-only workflow review missing or stale")
            continue
        issues = json.loads(
            command(
                "gh",
                "api",
                "--paginate",
                "--slurp",
                f"repos/{repo}/issues?state=open&labels=tasks.md&per_page=100",
            )
        )
        for page in issues:
            for issue in page:
                number = issue["number"]
                if (
                    number in linked
                    or issue["assignees"]
                    or "pull_request" in issue
                    or issue.get("issue_dependencies_summary", {}).get("blocked_by")
                    != 0
                ):
                    continue
                details = " ".join(
                    [
                        issue["title"],
                        issue["body"] or "",
                        *(i["name"] for i in issue["labels"]),
                    ]
                )
                if re.search(
                    r"\b(blocked|depends on|live data|secrets?|credentials?|api keys?|dependency)\b",
                    details,
                    re.I,
                ):
                    continue
                tasks.append((repo, matches[0]["id"], number))
    return tasks, waiting, green


def plan(host, rows, previous, active, now, machine_data, ci, review, backlog, cap):
    costs = machine_data.get("cost", {})
    cost = costs.get(host)
    memory = max(0, machine_data["available"] - machine_data["total"] // 4)
    slots = min(
        memory // cost if cost else 0,
        max(0, math.floor(machine_data["cores"] * 0.8 - machine_data["load"])),
    )
    limits = dict(
        machine=slots if machine_data["pressure"] == 1 else 0,
        ci=max(0, ci),
        review=max(0, review),
        backlog=backlog,
        host=max(0, cap - active),
    )
    room = 100
    for row in rows:
        name, reset, used = row["window"], row["reset"], row["used"]
        past = previous.get(name, {})
        target = rate = None
        measured = 0
        budget = 0
        if reset and used is not None:
            target = max(0, min(95, 95 * (1 - (reset - now) / duration(name, reset))))
            room = min(room, target - used)
            if (
                past.get("reset") == reset
                and past.get("active") == active
                and active > 0
                and past.get("used") is not None
            ):
                elapsed = row["stamp"] - past["stamp"]
                if 0 < elapsed <= 1800 and used > past["used"]:
                    rate = (used - past["used"]) * 60 / (elapsed * active)
                    measured = row["stamp"]
            if (
                not rate
                and past.get("reset") == reset
                and now - past.get("measured", 0) <= 3600
            ):
                rate = past.get("rate")
                measured = past.get("measured", 0)
            if (
                rate
                and not row["reason"]
                and 0 <= now - row["stamp"] <= 900
                and reset - now > 300
            ):
                spent_since_sample = active * rate * (now - row["stamp"]) / 60
                budget = max(
                    0,
                    math.floor((target - used - spent_since_sample) / (rate * 15))
                    - active,
                )
        if name == "5-hour":
            limits["5-hour cap"] = (
                max(0, math.floor((95 - used) / (rate * 15)) - active)
                if rate and used is not None
                else 0
            )
        limits["usage:" + name] = budget
        row.update(target=target, rate=rate, active=active, measured=measured)
    return limits, room
