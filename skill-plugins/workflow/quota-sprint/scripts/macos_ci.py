"""Measure hosted macOS jobs across the signed-in GitHub owner's repositories."""

from concurrent.futures import ThreadPoolExecutor
import json

from capacity import command


def pages(endpoint, collection):
    data = json.loads(command("gh", "api", "--paginate", "--slurp", endpoint))
    rows = [item for page in data for item in page[collection]]
    if data and len(rows) < data[0]["total_count"]:
        raise ValueError("incomplete Actions inventory")
    return rows


def hosted_mac(job):
    labels = {label.lower() for label in job["labels"]}
    if not labels and job["status"] == "queued":
        raise ValueError("unknown queued runner")
    return "self-hosted" not in labels and any(
        label.startswith("macos") for label in labels
    )


def mac_jobs(repo, runs):
    jobs = {}
    for run in runs:
        rows = pages(f"repos/{repo}/actions/runs/{run}/jobs?per_page=100", "jobs")
        jobs.update((j["id"], j) for j in rows if hosted_mac(j))
    return jobs.values()


def repo_counts(repo):
    prefix = f"repos/{repo}/actions/runs"
    first = json.loads(
        command(
            "gh",
            "api",
            f"{prefix}?per_page=100",
            "--jq",
            "{total_count, workflow_runs:[.workflow_runs[]|{id,status}]}",
        )
    )
    if first["total_count"] <= len(first["workflow_runs"]):
        active = {r["id"] for r in first["workflow_runs"] if r["status"] != "completed"}
        return count_jobs(mac_jobs(repo, active))
    active = set()
    for status in ("queued", "in_progress", "waiting", "requested", "pending"):
        rows = pages(f"{prefix}?status={status}&per_page=100", "workflow_runs")
        active.update(r["id"] for r in rows)
    return count_jobs(mac_jobs(repo, active))


def count_jobs(jobs):
    return sum(j["status"] == "queued" for j in jobs), sum(
        j["status"] == "in_progress" for j in jobs
    )


def mac_queue():
    repos = json.loads(
        command(
            "gh",
            "api",
            "--paginate",
            "--slurp",
            "user/repos?affiliation=owner&per_page=100",
        )
    )
    names = [
        r["full_name"]
        for page in repos
        for r in page
        if not r["archived"] and not r["disabled"]
    ]
    with ThreadPoolExecutor(max_workers=4) as workers:
        counts = list(workers.map(repo_counts, names))
    return sum(q for q, _ in counts), sum(r for _, r in counts)


def jobs_per_push(repo):
    prefix = f"repos/{repo}/actions/runs"
    recent = json.loads(
        command("gh", "api", prefix + "?event=pull_request&per_page=1")
    )["workflow_runs"]
    if not recent:
        return None
    runs = pages(
        prefix + "?head_sha=" + recent[0]["head_sha"] + "&per_page=100", "workflow_runs"
    )
    return sum(
        j["conclusion"] != "skipped"
        for j in mac_jobs(
            repo, [r["id"] for r in runs if r["event"] in ("pull_request", "push")]
        )
    )
