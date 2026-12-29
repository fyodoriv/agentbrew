"""Read-only capacity probes and deterministic admission limits."""

import base64
import json
import math
import os
from pathlib import Path
import re
import subprocess

from usage import duration


def command(*args, cwd=None, timeout=45):
    return subprocess.run(
        args, check=True, text=True, capture_output=True, timeout=timeout, cwd=cwd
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


def task_backend(local, repo):
    declared = set()
    for name in ("Agentfile.yaml", "Agentfile.yml", ".agents/tasks.config.yaml"):
        path = local / name
        if path.is_file():
            data = (
                json.loads(
                    command(
                        "yq",
                        "-o=json",
                        '{"task_backend": .task_backend, "repo": .repo}',
                        str(path),
                    )
                )
                or {}
            )
            if data.get("task_backend"):
                if (data.get("repo") or repo) != repo:
                    raise ValueError(
                        "backend repository differs from the configured repository"
                    )
                declared.add(data["task_backend"])
    if len(declared) > 1:
        raise ValueError("conflicting task backends")
    if declared:
        return declared.pop()
    config = local / ".tasksmd.json"
    return (
        json.loads(config.read_text()).get("backend", "tasks-md")
        if config.is_file()
        else "tasks-md"
    )


def file_tasks(repo, selector, prs):
    import tempfile

    # Parse the default branch's canonical queue with the tasks CLI.
    raw = command(
        "gh",
        "api",
        "-H",
        "Accept: application/vnd.github.raw+json",
        f"repos/{repo}/contents/TASKS.md",
    )
    with tempfile.TemporaryDirectory() as directory:
        (Path(directory) / "TASKS.md").write_text(raw)
        listed = json.loads(
            command(
                "tasks",
                "list",
                "--backend",
                "tasks-md",
                "--unclaimed",
                "--unblocked",
                "--json",
                cwd=directory,
            )
        )
    descriptions = " ".join(
        p["headRefName"] + " " + p["body"] + " " + p["title"] for p in prs
    )
    lines = raw.splitlines()
    eligible = []
    for item in listed:
        key = item.get("id") or ""
        if (
            not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}", key)
            or key in descriptions
        ):
            continue
        start = item["line"] - 1
        if start < 0 or start >= len(lines) or not lines[start].startswith("- [ ]"):
            continue
        end = next(
            (
                j
                for j in range(start + 1, len(lines))
                if lines[j].startswith(("- [", "#"))
            ),
            len(lines),
        )
        if not excluded(" ".join(lines[start:end])):
            eligible.append((repo, selector, "task-" + key))
    return eligible


def excluded(text):
    return re.search(
        r"\b(blocked|depends on|live data|secrets?|credentials?|api keys?|dependency|publishing hold|human-approval-required)\b",
        text,
        re.I,
    )


def required_guard_terms(guard):
    # A top-level OR can bypass any conjunct. Quoted literals do not group terms.
    depth = start = 0
    terms = []
    for token in re.finditer(r"'(?:''|[^'])*'|[()']|&&|\|\|", guard):
        value = token.group()
        if value == "'" or (value == ")" and not depth):
            return []
        if value == "(":
            depth += 1
        elif value == ")":
            depth -= 1
        elif depth == 0 and value == "||":
            return []
        elif depth == 0 and value == "&&":
            terms.append(guard[start:token.start()].strip())
            start = token.end()
    return [] if depth else terms + [guard[start:].strip()]


def draft_job_skips(job, event):
    runner = job.get("runs-on")
    if isinstance(runner, str):
        if re.fullmatch(r"ubuntu-(?:latest|[0-9]+\.[0-9]+)(?:-arm)?", runner):
            return True
        if event == "pull_request" and runner.strip() == (
            "${{ github.event_name == 'pull_request' && 'ubuntu-latest' || 'macos-latest' }}"
        ):
            return True
    guard = (
        str(job.get("if", "")).strip().removeprefix("${{").removesuffix("}}").strip()
    )
    false_conditions = {
        "github.event_name == 'workflow_dispatch'",
        f"github.event_name != '{event}'",
    }
    if event in ("pull_request", "pull_request_target"):
        false_conditions.update(
            [
                "!github.event.pull_request.draft",
                f"github.event_name != '{event}' || !github.event.pull_request.draft",
            ]
        )
    # GitHub evaluates && before ||. An OR containing the draft guard must
    # itself be the whole expression or a parenthesized required term.
    required = set(required_guard_terms(guard))
    return guard in false_conditions or any(
        f"({condition})" in required
        or ("||" not in condition and condition in required)
        for condition in false_conditions
    )


def linux_only_drafts(workflow):
    events = workflow.get("on", {})
    if isinstance(events, str):
        events = [events]
    if isinstance(events, list):
        events = dict.fromkeys(events)
    if not isinstance(events, dict):
        return False
    for event in events.keys() & {
        "pull_request",
        "pull_request_target",
        "push",
        "workflow_run",
    }:
        trigger = events[event] or {}
        if event == "push":
            branches = trigger.get("branches")
            if branches and all(
                re.fullmatch(r"[A-Za-z0-9_./-]+", b) and "sprint-" not in b
                for b in branches
            ):
                continue
            if (
                "tags" in trigger
                and "branches" not in trigger
                and "branches-ignore" not in trigger
            ):
                continue
        if not all(draft_job_skips(job, event) for job in workflow["jobs"].values()):
            return False
    return True


def verify_workflows(repo, digest):
    # Git trees and blobs are immutable, so the transport cache is keyed by content.
    tree = json.loads(
        command("gh", "api", "--cache", "24h", f"repos/{repo}/git/trees/{digest}")
    )
    if tree["truncated"]:
        return False
    for item in tree["tree"]:
        if not item["path"].endswith((".yml", ".yaml")):
            continue
        if item["mode"] != "100644":
            return False
        blob = json.loads(
            command(
                "gh", "api", "--cache", "24h", f"repos/{repo}/git/blobs/{item['sha']}"
            )
        )
        content = base64.b64decode(blob["content"])
        parsed = subprocess.run(
            ["yq", "-p=yaml", "-o=json", "explode(.)", "-"],
            input=content,
            capture_output=True,
            check=True,
            timeout=10,
        )
        if not linux_only_drafts(json.loads(parsed.stdout)):
            return False
    return True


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
        backend = task_backend(local, repo)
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
        if not digest or (
            reviewed.get(repo) != digest and not verify_workflows(repo, digest)
        ):
            print(f"{repo}: draft Linux-only jobs could not be verified")
            continue
        if backend == "tasks-md":
            tasks.extend(file_tasks(repo, matches[0]["id"], prs))
            continue
        if backend != "github-issues":
            print(f"{repo}: no configured issue reader for {backend}")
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
                if excluded(details):
                    continue
                tasks.append((repo, matches[0]["id"], number))
    return tasks, waiting, green


# Weekly points per worker-minute measured in the field sprint (#1760). It is
# a stand-in until two samples give a fresh rate; it is never stored as one.
FIELD_RATE = {("claude", "weekly"): 0.00616}

# Owner rule #1825: a host at NEAR_LIMIT% on any window keeps at most
# NEAR_SHARE% of each tick's launches; it stops fully at HARD_STOP% or when
# its projected use crosses 100% before reset.
NEAR_LIMIT = 95
NEAR_SHARE = 20
HARD_STOP = 99


def near_limit(rows):
    return any(r.get("used") is not None and r["used"] >= NEAR_LIMIT for r in rows)


def hard_stop(row, workers, now):
    """True when workers on this window must pause."""
    used, rate = row["used"], row.get("rate")
    if used >= HARD_STOP:
        return True
    if not rate:
        return False
    if used + rate * workers * 15 >= HARD_STOP:
        return True
    minutes = max(0, row["reset"] - now) / 60
    return used >= NEAR_LIMIT and used + rate * workers * minutes >= 100


def handoff_room(used, rate, active, seconds_left):
    """New workers a near-limit window can take before its hard stop."""
    if used >= HARD_STOP:
        return 0
    before_reset = math.ceil((100 - used) / (rate * seconds_left / 60)) - 1
    next_tick = math.floor((HARD_STOP - used) / (rate * 15))
    return max(0, min(before_reset, next_tick) - active)


def line(name, reset, now):
    """Pace target: 0% at window start, rising to 95% at reset."""
    return max(0, min(95, 95 * (1 - (reset - now) / duration(name, reset))))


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
            target = line(name, row.get("pace_reset", reset), now)
            room = min(room, target - used)
            # Orca reconstructs Claude reset epochs with sub-second jitter.
            tolerance = 2 if host == "claude" and row["source"] == "Orca account" else 0
            same_window = (
                past.get("source") == row["source"]
                and past.get("reset") is not None
                and abs(past["reset"] - reset) <= tolerance
            )
            # Workers start and finish between checks, so use the mean count.
            workers = ((past.get("active") or 0) + active) / 2
            if (
                same_window
                and past.get("active") is not None
                and workers > 0
                and past.get("used") is not None
            ):
                elapsed = row["stamp"] - past["stamp"]
                if 0 < elapsed <= 1800 and used > past["used"]:
                    rate = (used - past["used"]) * 60 / (elapsed * workers)
                    measured = row["stamp"]
            if not rate and same_window and now - past.get("measured", 0) <= 3600:
                rate = past.get("rate")
                measured = past.get("measured", 0)
            if not rate:
                rate = FIELD_RATE.get((host, name))
            if (
                rate
                and not row["reason"]
                and 0 <= now - row["stamp"] <= 900
                and reset - now > 300
            ):
                spent_since_sample = active * rate * (now - row["stamp"]) / 60
                if used >= NEAR_LIMIT:
                    budget = handoff_room(
                        used + spent_since_sample, rate, active, reset - now
                    )
                else:
                    budget = max(
                        0,
                        math.floor((target - used - spent_since_sample) / (rate * 15))
                        - active,
                    )
        if name == "5-hour":
            limits["5-hour cap"] = (
                budget
                if used is not None and used >= NEAR_LIMIT
                else max(0, math.floor((NEAR_LIMIT - used) / (rate * 15)) - active)
                if rate and used is not None
                else 0
            )
        limits["usage:" + name] = budget
        row.update(target=target, rate=rate, active=active, measured=measured)
    return limits, room
