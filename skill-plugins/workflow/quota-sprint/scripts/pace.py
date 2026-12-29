"""One coordinator per private sprint directory. Every create has a durable reservation."""

import argparse
import contextlib
import fcntl
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from xml.sax.saxutils import escape

import next_reset
from capacity import (
    NEAR_LIMIT,
    NEAR_SHARE,
    command,
    hard_stop,
    line,
    machine,
    near_limit,
    plan,
    work,
)
from macos_ci import mac_queue, jobs_per_push
from models import read_settings
from usage import orca_accounts, read, WINDOWS

SCRIPT = Path(__file__).resolve().with_name("sprint.sh")
STATE = Path(
    os.environ.get("SPRINT_DIR", Path.home() / ".local/state/agentbrew/quota-sprint")
).absolute()
DEFAULTS = dict(
    repos=["fyodoriv/agentbrew", "fyodoriv/dotfiles"],
    ci=3,
    review=10,
    host_cap=6,
    draft_workflows={
        "fyodoriv/agentbrew": "bb85edf5f0c809cd8d0eaa215c6a3ef76112ce7b",
        "fyodoriv/dotfiles": "0a2042015bf609f7eab2019d5bc03db7a2f38593",
        "fyodoriv/careerbrew": "02811d2c27ebc11eb85f9febb1beba6cc01d4f2e",
        "fyodoriv/cashcast": "fc1b7fa949db3e1a18a6d4830a538a549fcb0799",
    },
)
MAX_WATCH_MINUTES = 1440


def write(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        f.write(data)
    os.replace(f.name, path)


HISTORY_DAYS = 35


def record(readings, now):
    """Append each known meter reading to usage-history.tsv; drop lines past 35 days."""
    path = STATE / "usage-history.tsv"
    cutoff = now - HISTORY_DAYS * 86400
    lines = []
    if path.exists():
        for old in path.read_text().splitlines():
            epoch = old.split("\t", 1)[0]
            if epoch.isdigit() and int(epoch) >= cutoff:
                lines.append(old)
    seen = set(lines)
    for host, rows in readings.items():
        for r in rows:
            if r["used"] is None:
                continue
            new = f"{r['stamp'] or now}\t{host}\t{r['window']}\t{r['used']}\t{r['reset']}"
            if new not in seen:
                seen.add(new)
                lines.append(new)
    write(path, "".join(f"{x}\n" for x in lines).encode())


def lifecycle(run, action, timeout=180, grace=10):
    """Run one sprint.sh action. A timeout sends SIGTERM first so its EXIT trap frees lock/."""
    args = ["bash", str(SCRIPT), action]
    proc = subprocess.Popen(
        args,
        env=dict(os.environ, SPRINT_DIR=str(run), MAX_WORKERS="1"),
        start_new_session=True,
    )
    try:
        code = proc.wait(timeout)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
            proc.wait(grace)
        except ProcessLookupError:
            pass
        except subprocess.TimeoutExpired:
            # SIGKILL skips the trap. This call held the lock, so clear what it left.
            with contextlib.suppress(ProcessLookupError):
                os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()
            with contextlib.suppress(OSError):
                (Path(run) / "lock").rmdir()
        raise
    if code:
        raise subprocess.CalledProcessError(code, args)


def contain(runs_, action, failed):
    """Run an action for each run. One failing run is recorded and does not stop the rest."""
    for run in runs_:
        try:
            lifecycle(run, action)
        except (OSError, subprocess.SubprocessError) as error:
            print(f"{action} failed for {run.name}: {error}")
            failed.append(run.name)


def pause_remaining_runs():
    pending = runs()
    failed = []
    for run in pending:
        try:
            lifecycle(run, "pause")
        except (OSError, subprocess.SubprocessError):
            failed.append(run.name)
    if pending:
        print("Verify worker stop receipts for: " + ", ".join(run.name for run in pending))
    if failed:
        raise RuntimeError("Review checkpoint failures for: " + ", ".join(failed))


def legacy_plist():
    return Path.home() / "Library/LaunchAgents/com.agentbrew.quota-sprint.plist"


def legacy_schedule_loaded():
    if sys.platform != "darwin":
        return False
    result = subprocess.run(
        ["launchctl", "print", f"gui/{os.getuid()}/com.agentbrew.quota-sprint"],
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )
    if result.returncode not in (0, 113):
        raise RuntimeError(
            f"Could not inspect the legacy quota job: {result.stderr.strip() or result.returncode}"
        )
    return result.returncode == 0


def legacy_schedule_present():
    return (STATE / "enabled").exists() or legacy_plist().exists() or legacy_schedule_loaded()


def schedule_off():
    marker = STATE / "enabled"
    plist = legacy_plist()
    if not legacy_schedule_present():
        return
    if plist.exists() and f"<key>SPRINT_DIR</key><string>{escape(str(STATE))}</string>" not in plist.read_text():
        raise RuntimeError("A different sprint directory owns the schedule")
    if not plist.exists() and legacy_schedule_loaded():
        raise RuntimeError("The loaded quota schedule has no ownership plist. Confirm its owner before manual bootout.")

    backup_root = Path.home() / ".local/state/agentbrew/backups"
    backup_root.mkdir(mode=0o700, parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
    backup = Path(tempfile.mkdtemp(prefix=f"{stamp}-quota-sprint-", dir=backup_root))
    backup.chmod(0o700)
    had_plist = plist.exists()
    had_marker = marker.exists()
    # An older installed CLI may remove the plist without making its own backup.
    if had_plist:
        shutil.copyfile(plist, backup / plist.name)
        (backup / plist.name).chmod(0o600)
        print(f"Backed up legacy plist to {backup / plist.name}")
    if had_marker:
        shutil.copyfile(marker, backup / marker.name)
        (backup / marker.name).chmod(0o600)
        marker.unlink()
        print(f"Removed enabled marker. Backup: {backup / marker.name}")

    checkpoint_error = None
    try:
        pause_remaining_runs()
    except RuntimeError as error:
        checkpoint_error = error
        raise
    finally:
        try:
            # Allow for both launchd probe retries and the bootout.
            output = command("agentbrew", "auto-sync", "quota-sprint", "off", str(STATE), timeout=100)
            print(output, end="")
            if plist.exists() or legacy_schedule_loaded():
                raise RuntimeError("The legacy quota plist or loaded job still exists")
            if had_plist and "Removed legacy quota plist." not in output:
                print(f"Removed legacy quota plist. Backup: {backup / plist.name}")
            print("No legacy quota job is loaded.")
        except (RuntimeError, OSError, subprocess.SubprocessError) as error:
            detail = getattr(error, "stderr", None)
            if isinstance(detail, bytes):
                detail = detail.decode(errors="replace")
            message = f"Could not remove the legacy quota schedule: {(detail or '').strip() or error}"
            if checkpoint_error:
                message = f"{checkpoint_error}\n{message}"
            raise RuntimeError(message) from error


def watch(max_minutes=None):
    if legacy_schedule_present():
        sys.exit("Legacy quota schedule detected. Run schedule off with its original SPRINT_DIR first.")
    stopping = False
    started = time.monotonic()
    retrying = False

    def request_stop(_signum, _frame):
        nonlocal stopping
        stopping = True

    def stop_requested():
        return stopping or (max_minutes is not None and (time.monotonic() - started) / 60 >= max_minutes)

    signals = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)
    handlers = [(sig, signal.signal(sig, request_stop)) for sig in signals]
    try:
        duration = "in this terminal" if max_minutes is None else f"for up to {max_minutes} min"
        print(f"Quota sprint is watching {duration}. Press Ctrl-C to checkpoint and stop.", flush=True)
        while not stop_requested():
            next_check = time.monotonic() + 60
            try:
                pace(False, True, stop_requested)
            except (OSError, KeyError, TypeError, ValueError, subprocess.SubprocessError) as error:
                if stop_requested():
                    break
                if retrying:
                    raise RuntimeError(f"Quota check failed after one retry: {error}") from error
                print(f"Quota check failed. Retrying in 5 seconds: {error}", file=sys.stderr)
                retrying = True
                next_check = time.monotonic() + 5
            else:
                retrying = False
            while not stop_requested() and time.monotonic() < next_check:
                time.sleep(min(1, max(0, next_check - time.monotonic())))
    finally:
        try:
            pause_remaining_runs()
        finally:
            for sig, handler in handlers:
                signal.signal(sig, handler)


def task_run(repo, number):
    return STATE / "runs" / f"{repo.replace('/', '@')}-{number}"


def runs():
    dirs = sorted((STATE / "runs").glob("*/reset"))
    if (STATE / "reset").is_file():
        dirs.append(STATE / "reset")
    return [
        p.parent
        for p in dirs
        if not all((w / "reaped").exists() for w in (p.parent / "workers").glob("*"))
    ]


def pace(dry, scheduled, stop_requested=None):
    failed = []
    pace_runs(dry, scheduled, failed, stop_requested)
    if failed:
        raise subprocess.SubprocessError(f"sprint call failed for {', '.join(failed)}")


def pace_runs(dry, scheduled, failed, stop_requested=None):
    enabled = stop_requested is not None or (STATE / "enabled").is_file()
    now = int(time.time())
    if not dry and not enabled:
        print("Schedule off. Launched 0 workers.")
        return
    previous = (
        json.loads((STATE / "samples.json").read_text())
        if (STATE / "samples.json").exists()
        else {}
    )
    existing = runs()
    if not dry:
        contain(
            [r for r in existing if now >= int((r / "reset").read_text()) - 300],
            "pause",
            failed,
        )
        if scheduled and now - previous.get("checked", 0) < 900:
            return
        contain(existing, "reap", failed)
    config = DEFAULTS.copy()
    if (STATE / "settings.json").is_file():
        config.update(json.loads((STATE / "settings.json").read_text()))
    model_settings, note = read_settings(command)
    if note:
        print(note)
    if "hosts" not in config:
        config["hosts"] = []
        for agent in model_settings["implementerAgents"].split(","):
            if agent in WINDOWS:
                config["hosts"].append(agent)
            else:
                print(f"{agent} skipped: quota-sprint has no usage reader for it")
    hosts = config["hosts"]
    if not hosts or len(set(hosts)) != len(hosts) or set(hosts) - WINDOWS.keys():
        raise ValueError("invalid hosts")
    for key in ("ci", "review", "host_cap"):
        if type(config[key]) is not int or config[key] < 0:
            raise ValueError("invalid capacity setting")
    accounts = orca_accounts()
    readings = {host: read(host, accounts, now) for host in hosts}
    if not dry:
        record(readings, now)
    claude_model = None
    claude_ids = []
    fable = []
    if "claude" in hosts:
        try:
            models = json.loads(
                command("orca", "agent", "models", "--agent", "claude", "--json")
            )["result"]["models"]
            claude_ids = [m["id"] for m in models]
        except (OSError, KeyError, TypeError, ValueError, subprocess.SubprocessError):
            pass
        fable = [r for r in readings["claude"] if r["window"] == "Fable weekly"]
        for row in fable:
            print(
                f"claude Fable weekly used={row['used']}% reset={row['reset']} source=Orca account"
            )
        readings["claude"] = [
            r for r in readings["claude"] if r["window"] != "Fable weekly"
        ]
    if not dry:
        unsafe_runs = []
        for run in existing:
            runhost = (
                (run / "host").read_text().strip()
                if (run / "host").exists()
                else "codex"
            )
            rows = readings.get(runhost)
            if not rows or any(
                r["reason"]
                or r["used"] is None
                or hard_stop(r, 0, now)
                or not (0 <= now - r["stamp"] <= 900)
                for r in rows
            ):
                unsafe_runs.append(run)
        contain(unsafe_runs, "pause", failed)
    if "codex" in readings:
        rows = readings["codex"]
        weekly = next((r for r in rows if r["window"] == "weekly"), None)
        if weekly:
            weekly.pop("pace_reset", None)
        # Optional estimates must never interrupt the remaining safety checks.
        try:
            notice = next_reset.check(rows, now, dry=dry)
            message = next_reset.line(notice)
            if message:
                print(message)
            if weekly and weekly["reset"] and notice.get("target"):
                weekly["pace_reset"] = min(weekly["reset"], notice["target"])
        except Exception:
            print("Codex reset estimate unavailable. Use the weekly date.")
    ci_capacity = 0
    try:
        backlog = work(config["repos"], config["draft_workflows"])
    except (OSError, KeyError, TypeError, ValueError, subprocess.SubprocessError):
        backlog = None
    tasks, waiting, green = backlog if backlog is not None else ([], 0, 0)
    if backlog is not None:
        try:
            queued, running = mac_queue()
            print(
                f"Hosted macOS jobs running={running}/5 queued={queued} threshold={config['ci']}"
            )
            for repo in config["repos"]:
                jobs = jobs_per_push(repo)
                print(
                    f"{repo} macOS jobs on latest PR push={jobs if jobs is not None else 'unknown'}"
                )
            ci_capacity = config["host_cap"] if queued < config["ci"] else 0
        except (ValueError, KeyError, OSError, subprocess.SubprocessError):
            print("Hosted macOS queue or push cost unknown. CI admission closed.")
    agents = json.loads(command("orca", "agent", "list", "--json"))["result"]
    if agents["truncated"]:
        raise ValueError("incomplete Orca agent list")
    reserved = set()
    pending = 0
    by_host = dict.fromkeys(hosts, 0)
    for run in runs():
        runhost = (
            (run / "host").read_text().strip() if (run / "host").exists() else "codex"
        )
        for line in (run / "queue").read_text().splitlines():
            repo, _, number = line.split("\t")
            worker = run / "workers" / (repo.replace("/", "@") + "-" + number)
            if worker.is_dir() and not (worker / "reaped").exists():
                reserved.add((repo, number))
                pending += 1
                if runhost in by_host:
                    by_host[runhost] += 1
    eligible = []
    for repo, selector, number in tasks:
        if (repo, str(number)) in reserved:
            continue
        run = task_run(repo, number)
        if (run / "lock").exists() or any((run / "workers").glob("*")):
            print(f"Skipping {repo}#{number}: sprint run already exists")
            continue
        eligible.append((repo, selector, number))
    tasks = eligible
    system = machine()
    now = int(time.time())
    print(
        f"Memory free={system['available'] // 1048576} MiB, reserve=25%, pressure={system['pressure']}, load={system['load']:.2f}/{system['cores']} CPUs"
    )
    if backlog is not None:
        print(
            f"Worker PRs waiting={waiting}, green={green}/{config['review']}, outstanding reservations={pending}"
        )
    all_limits = {}
    samples = {"checked": now, "admitted": previous.get("admitted", 0)}
    ranking = {}
    deadlines = {}
    for host in hosts:
        active = sum(
            a["agent"] == host and a["state"] == "working" for a in agents["agents"]
        )
        rows = readings[host]
        limits, room = plan(
            host,
            rows,
            previous.get(host, {}),
            active,
            now,
            system,
            ci_capacity,
            config["review"] - green,
            len(tasks),
            config["host_cap"],
        )
        if 0 <= now - previous.get("admitted", 0) < 900:
            limits["previous admission"] = 0
        limits["host"] = max(0, config["host_cap"] - max(active, by_host[host]))
        skipped = skip_reason(host, rows)
        if skipped:
            print(f"{host} skipped: {skipped}")
            limits["installed and signed in"] = 0
        elif host == "claude":
            wanted = model_settings["implementerModel"]
            claude_model = choose_claude(claude_ids, wanted)
            print(
                f"claude model={wanted} effort={model_settings['implementerEffort']}"
                + ("" if claude_model else " (not listed by Orca)")
            )
            if not claude_model:
                limits["verified Claude model"] = 0
        all_limits[host] = limits
        samples[host] = {r["window"]: r for r in rows}
        ranking[host] = room
        deadlines[host] = min((r["reset"] for r in rows if r["reset"]), default=0)
        for row in rows:
            target = row["target"]
            print(
                f"{host} {row['window']} used={row['used'] if row['used'] is not None else 'unknown'}% "
                f"target={round(target, 2) if target is not None else 'unknown'}% reset={row['reset'] or 'unknown'} "
                f"source={row['source']} rate={row['rate'] or 'unknown'} pts/worker/min {row['reason'] or ''}"
            )
        if not dry:
            for run in existing:
                runhost = (
                    (run / "host").read_text().strip()
                    if (run / "host").exists()
                    else "codex"
                )
                if runhost != host:
                    continue
                unsafe = any(
                    r["reason"]
                    or r["used"] is None
                    or not (0 <= now - r["stamp"] <= 900)
                    or hard_stop(r, active, now)
                    for r in rows
                )
                contain(
                    [run],
                    "pause"
                    if unsafe or now >= int((run / "reset").read_text()) - 300
                    else "tick",
                    failed,
                )
    if not dry:
        write(STATE / "samples.json", json.dumps(samples).encode())
    if backlog is None:
        print("Backlog unavailable. Launched 0 workers.")
        return
    assignments = allocate(
        all_limits, samples, system, ranking, len(tasks), config["review"] - green
    )
    near = [h for h in hosts if near_limit(samples[h].values())]
    if near:
        print(
            f"handoff {','.join(near)}>={NEAR_LIMIT}: "
            + " ".join(f"{h}={assignments.count(h)}" for h in hosts)
        )
    for host in hosts:
        limits = all_limits[host]
        count = assignments.count(host)
        tightest = min(limits.values())
        binding = ",".join(k for k, v in limits.items() if v == tightest)
        if count < tightest:
            binding = "shared capacity or host fit"
        print(
            f"{host} RSS={system['cost'].get(host, 0) // 1048576} MiB "
            + " ".join(f"{k}={v}" for k, v in limits.items())
            + f" binding={binding} workers={count}"
        )
    if dry:
        return
    slots = iter(assignments)
    host = next(slots, None)
    for repo, selector, number in tasks:
        while host is not None and time.time() >= deadlines[host] - 300:
            host = next(slots, None)
        admission_closed = stop_requested() if stop_requested is not None else not (STATE / "enabled").exists()
        if host is None or admission_closed:
            break
        run = task_run(repo, number)
        (run / "workers").mkdir(parents=True, exist_ok=True)
        (run / "answers").mkdir(exist_ok=True)
        (run / "queue").write_text(f"{repo}\t{selector}\t{number}\n")
        (run / "host").write_text(host)
        if host == "claude":
            (run / "model").write_text(claude_model)
            (run / "effort").write_text(model_settings["implementerEffort"])
        else:
            (run / "model").unlink(missing_ok=True)
            (run / "effort").unlink(missing_ok=True)
        (run / "reset").write_text(str(deadlines[host]))
        try:
            lifecycle(run, "launch")
        finally:
            # A skipped issue leaves no reservation. An uncertain create keeps one.
            if (run / "workers" / run.name).is_dir():
                samples["admitted"] = now
                write(STATE / "samples.json", json.dumps(samples).encode())
                host = next(slots, None)


def choose_claude(ids, model):
    """The configured implementer model, when Orca lists it."""
    return model if model in ids else None


def skip_reason(host, rows):
    """Why this host can take no new worker, or None."""
    if not shutil.which(host):
        return "not installed"
    if all(r["used"] is None for r in rows):
        return f"not signed in or usage unreadable ({rows[0]['reason']})"
    return None


def allocate(limits, samples, machine_data, ranking, backlog, review):
    counts = dict.fromkeys(limits, 0)
    result = []
    memory = machine_data["available"] - machine_data["total"] // 4
    cpu_slots = int(machine_data["cores"] * 0.8 - machine_data["load"])
    near = {h for h in counts if near_limit(samples[h].values())}
    for _ in range(max(0, min(backlog, review, cpu_slots))):
        choices = [
            h
            for h in counts
            if counts[h] < min(limits[h].values())
            and 0 < machine_data["cost"].get(h, 0) <= memory
        ]
        # Near-limit hosts keep at most NEAR_SHARE% of launches, rounded down.
        share = (len(result) + 1) * NEAR_SHARE // 100
        handoff = [h for h in choices if h in near]
        if sum(counts[h] for h in near) >= share:
            handoff = []
        choices = handoff or [h for h in choices if h not in near]
        if not choices:
            break
        host = max(choices, key=ranking.get)
        result.append(host)
        counts[host] += 1
        memory -= machine_data["cost"][host]
        ranking[host] = min(
            r["target"] - r["used"] - counts[host] * r["rate"] * 15
            for r in samples[host].values()
        )
    return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["pace", "watch", "schedule"])
    parser.add_argument("mode", nargs="?", choices=["on", "off"])
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--scheduled", action="store_true")
    parser.add_argument("--max-minutes", type=int, metavar="N")
    args = parser.parse_args()
    os.umask(0o077)
    if args.action == "schedule" and (args.mode != "off" or args.dry_run or args.scheduled):
        parser.error("only schedule off is supported; use watch for foreground pacing")
    if args.action == "watch" and (args.mode or args.dry_run or args.scheduled):
        parser.error("watch accepts only --max-minutes N; use pace --dry-run to preview")
    if args.max_minutes is not None and (args.action != "watch" or not 1 <= args.max_minutes <= MAX_WATCH_MINUTES):
        parser.error(f"--max-minutes requires watch and 1 to {MAX_WATCH_MINUTES} minutes")
    if args.action == "watch" and args.max_minutes is None:
        try:
            foreground = sys.stdin.isatty() and os.tcgetpgrp(sys.stdin.fileno()) == os.getpgrp()
        except OSError:
            foreground = False
        if not foreground:
            parser.error("watch requires a foreground terminal or --max-minutes N")
    if args.dry_run:
        pace(True, False)
        return
    if args.action == "pace" and not (STATE / "enabled").exists():
        pace(False, False)
        return
    if args.action == "schedule" and not legacy_schedule_present():
        return
    STATE.mkdir(parents=True, exist_ok=True)
    with (STATE / "pace.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            sys.exit("Another pace check is active")
        if args.action == "schedule":
            schedule_off()
        elif args.action == "watch":
            watch(args.max_minutes)
        else:
            pace(False, args.scheduled)


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, OSError, ValueError, subprocess.SubprocessError) as error:
        sys.exit(str(error))
