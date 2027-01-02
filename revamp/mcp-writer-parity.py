"""Compare the scratch Rust MCP writer with the TypeScript native adapter."""
import argparse
import ctypes
import json
import os
from pathlib import Path
import runpy
import shutil
import stat
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parent.parent
CHECK = ROOT / "revamp/applied_state_check.py"
PARSE = runpy.run_path(str(CHECK))["parse"]
MARKER = "M13 scratch fixture\n"
NAME = "fixture-remote"
URL = "https://mcp.example.com/fixture"
HEADERS = {"X-Fixture": "synthetic # //"}
OVERLAY = {"mcp": [{"name": NAME, "url": URL, "headers": HEADERS}]}

CASES = {
    "claude": (".claude.json", "mcpServers", {"type": "http", "url": URL, "headers": HEADERS},
               '{"theme":"dark","mcpServers":{"handmade":{"command":"echo","args":["keep"]}}}\n'),
    "codex": (".codex/config.toml", "mcp_servers", {"url": URL, "http_headers": HEADERS},
              '# Hand-tuned Codex settings\nmodel = "fixture" # Keep model\n\n'
              '[mcp_servers.handmade] # Keep this server\ncommand = "echo"\nargs = ["keep"]\n'),
    "opencode-json": (".config/opencode/opencode.json", "mcp", {"type": "remote", "url": URL, "headers": HEADERS},
                      '{"theme":"dark","mcp":{"handmade":{"type":"local","command":["echo","keep"]}}}\n'),
    "opencode-jsonc": (".config/opencode/opencode.jsonc", "mcp", {"type": "remote", "url": URL, "headers": HEADERS},
                       '// Hand-tuned OpenCode settings\n{\n  "theme": "dark", /* keep theme */\n  "mcp": {\n'
                       '    "handmade": {"type":"local","command":["echo","keep"]} // Keep this server\n  }\n}\n'),
}


def require(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def seed(home, relative, content):
    home.mkdir(mode=0o700)
    config = home / relative
    config.parent.mkdir(parents=True, exist_ok=True)
    config.write_text(content, encoding="utf-8")
    config.chmod(0o640)
    # Real TS writes take this stable sibling lock. Model a home synced before.
    lock = config.with_name(config.name + ".agentbrew.lock")
    lock.touch(mode=0o600)
    (home / "notes.txt").write_text("hand-edited notes\n", encoding="utf-8")
    (home / "notes-link").symlink_to("notes.txt")
    (home / "Agentfile.yaml").write_text("mcp: []\n", encoding="utf-8")
    (home / "overlay.Agentfile.yaml").write_text(json.dumps(OVERLAY), encoding="utf-8")
    (home / ".mcp-writer-fixture").write_text(MARKER, encoding="utf-8")


def tree(home):
    """Record raw bytes, modes and literal links without following symlinks."""
    root_mode = home.lstat().st_mode
    require(stat.S_ISDIR(root_mode), "Fixture home root is not a real directory")
    entries = {".": (root_mode, None)}
    for folder, directories, files in os.walk(home):
        for name in directories + files:
            path = Path(folder) / name
            mode = path.lstat().st_mode
            if stat.S_ISLNK(mode):
                body = os.readlink(path)
            elif stat.S_ISREG(mode):
                body = path.read_bytes()
            else:
                require(stat.S_ISDIR(mode), "Unexpected file type in a fixture home")
                body = None
            entries[path.relative_to(home).as_posix()] = (mode, body)
    return entries


def metadata(info):
    # Reading a fixture can advance its access time.
    return (info.st_dev, info.st_ino, info.st_mode, info.st_nlink, info.st_uid, info.st_gid,
            info.st_mtime_ns, info.st_ctime_ns)


def peer_state(home):
    contents = tree(home)
    return contents, {path: metadata((home / path).lstat()) for path in contents}


def canary_state(canary):
    info = canary.lstat()
    require(stat.S_ISREG(info.st_mode), "Outside canary is not a regular file")
    return metadata(info), canary.read_bytes()


def check_outside(case, paths, canary, before):
    require(set(case.iterdir()) == paths, "A writer created or removed a path outside its home")
    require(canary_state(canary) == before, "Outside canary content or metadata changed")


def writer_env(home):
    return {
        "HOME": str(home),
        "PATH": os.defpath,
        "TMPDIR": str(home),
        "AGENTBREW_DIR": str(home / ".config/agentbrew"),
        "AGENTBREW_EVENTS": "0",
        "DO_NOT_TRACK": "1",
        "TSX_DISABLE_CACHE": "1",
    }


def linux_write_sandbox(home):
    """Limit file-content writes and directory entry changes with Landlock."""
    libc = ctypes.CDLL(None, use_errno=True)
    create_ruleset, add_rule, restrict_self = 444, 445, 446
    # Landlock ABI 3 covers file writes, removals, creation, moves and truncation.
    write_access = (1 << 1) | sum(1 << bit for bit in range(4, 15))

    def checked(result):
        if result < 0:
            error = ctypes.get_errno()
            raise OSError(error, os.strerror(error))
        return result

    class PathRule(ctypes.Structure):
        _pack_ = 1
        _fields_ = [("access", ctypes.c_uint64), ("directory", ctypes.c_int32)]

    abi = checked(libc.syscall(create_ruleset, None, 0, 1))
    require(abi >= 3, "Landlock ABI 3 is required for the scratch writer harness")
    rights = ctypes.c_uint64(write_access)
    ruleset = checked(libc.syscall(create_ruleset, ctypes.byref(rights), ctypes.sizeof(rights), 0))
    try:
        # The production lock helper uses /dev/null for ignored stdio.
        for path, access in ((home, write_access), (os.devnull, 1 << 1)):
            descriptor = os.open(path, os.O_PATH | os.O_CLOEXEC)
            try:
                rule = PathRule(access, descriptor)
                checked(libc.syscall(add_rule, ruleset, 1, ctypes.byref(rule), 0))
            finally:
                os.close(descriptor)
        checked(libc.prctl(38, 1, 0, 0, 0))  # PR_SET_NO_NEW_PRIVS
        checked(libc.syscall(restrict_self, ruleset, 0))
    finally:
        os.close(ruleset)


def run_writer(argv, home, stdin=None):
    if sys.platform == "darwin":
        profile = ('(version 1)(allow default)(deny file-write*)'
                   f'(allow file-write* (subpath {json.dumps(str(home))}) (literal "/dev/null"))')
        argv = ["/usr/bin/sandbox-exec", "-p", profile, *argv]
        configure_child = None
    else:
        require(sys.platform == "linux" and os.uname().machine in {"x86_64", "aarch64"},
                "The scratch harness requires macOS or Linux with Landlock support")
        configure_child = lambda: linux_write_sandbox(home)
    return subprocess.run(
        argv, cwd=home, env=writer_env(home), input=stdin, stdin=subprocess.DEVNULL if stdin is None else None,
        text=True, capture_output=True, timeout=20, check=False, preexec_fn=configure_child,
    )


def reference(node, client, home):
    return run_writer([
        node, "--import", str(ROOT / "node_modules/tsx/dist/loader.mjs"),
        str(ROOT / "src/revamp/mcp-writer-reference.ts"), client,
    ], home)


def native(writer, client, home):
    overlay = json.loads((home / "overlay.Agentfile.yaml").read_text(encoding="utf-8"))
    return run_writer([writer, client], home, json.dumps(overlay["mcp"][0]))


def expected_config(home, relative, before, key, server):
    expected, notes = PARSE(relative, before)
    expected[key][NAME] = server
    got = PARSE(relative, (home / relative).read_bytes())
    require(got[0] == expected, "Expected the complete seed config plus the exact HTTPS server")
    require(got[1] == notes, "Hand-written comments changed")


def check_output(home, relative, before, key, server):
    after = tree(home)
    require(set(after) == set(before), "Writer created or removed a fixture path")
    require(after["."] == before["."], "Fixture home root mode changed")
    require(after[relative][0] == before[relative][0], "Config mode or file type changed")
    require(
        all(after[path] == entry for path, entry in before.items() if path != relative),
        "Writer changed an unrelated fixture path",
    )
    expected_config(home, relative, before[relative][1], key, server)


def expect_rejection(check, reason):
    try:
        check()
    except RuntimeError as error:
        require(str(error) == reason, str(error))
    else:
        raise RuntimeError(f"Missing rejection: {reason}")


def metadata_controls(home, check_home, canary, check_canary):
    for path, check, reason in (
        (home, check_home, "Fixture home root mode changed"),
        (canary, check_canary, "Outside canary content or metadata changed"),
    ):
        mode = stat.S_IMODE(path.lstat().st_mode)
        try:
            path.chmod(mode ^ stat.S_IXGRP)
            expect_rejection(check, reason)
        finally:
            path.chmod(mode)


def compare(spec, left, right):
    return subprocess.run(
        [sys.executable, "-I", CHECK, "--seed-spec", spec, left, right],
        text=True, check=False, capture_output=True, timeout=20,
    )


def negatives(write_native, left, right, relative, before, key, server, spec, canary):
    # Both writers agree on this wrong value. The seed spec checks presence, and
    # the exact server assertion must catch the mismatch independently.
    for home in (left, right):
        config = home / relative
        config.write_bytes(config.read_bytes().replace(URL.encode(), b"https://wrong.example.com/fixture"))
    require(compare(spec, left, right).returncode == 0, "Wrong-value control broke writer-to-writer equality")
    for home in (left, right):
        expect_rejection(lambda: expected_config(home, relative, before[relative][1], key, server),
                         "Expected the complete seed config plus the exact HTTPS server")

    def refused(expected_error):
        baseline = tree(right)
        result = write_native()
        require(result.returncode == 1 and expected_error in result.stderr, f"Rust accepted {expected_error}")
        require(tree(right) == baseline, "Refusal modified the fixture home")

    refused("server already exists")
    target = right / relative
    target.write_text("{ deliberately broken", encoding="utf-8")
    refused("invalid config")
    target.unlink()
    target.symlink_to(canary)
    refused("not a regular file")
    if target.parent != right:
        target.unlink()
        parent = target.parent
        parent.rename(parent.with_name(parent.name + "-saved"))
        parent.symlink_to(canary.parent, target_is_directory=True)
        refused("not a real directory")


def run_case(root, client, node, writer):
    relative, key, server, content = CASES[client]
    case = root / client
    case.mkdir()
    left, right = case / "typescript", case / "rust"
    canary = case / Path(relative).name
    canary.write_bytes(content.encode())
    seed(left, relative, content)
    seed(right, relative, content)
    before = tree(left)
    notes = PARSE(relative, before[relative][1])[1]
    spec = case / "seed.tsv"
    rows = [f"{relative}\tkey\t{key}/handmade", f"{relative}\tkey\t{key}/{NAME}"]
    rows.extend(f"{relative}\tcomment\t{note}" for note in notes)
    spec.write_text("\n".join(rows) + "\n", encoding="utf-8")
    case_paths = set(case.iterdir())
    outside = canary_state(canary)

    def check_canary():
        check_outside(case, case_paths, canary, outside)

    def run_in_home(home, action):
        peer = right if home == left else left
        previous = peer_state(peer)
        try:
            return action()
        finally:
            require(peer_state(peer) == previous, "Writer changed the peer fixture home")
            check_canary()

    def check_reference():
        check_output(left, relative, before, key, server)

    def write_native():
        return run_in_home(right, lambda: native(writer, client, right))

    missing = compare(spec, left, right)
    missing_path = f"{relative}:{key}/{NAME}"
    require(missing.returncode == 1 and missing.stdout.splitlines() == [f"A {missing_path}", f"B {missing_path}"],
            "The applied-state gate must reject both writers skipping the overlay")
    for home, peer in ((left, right), (right, left)):
        for target in (canary, peer / relative):
            command = [sys.executable, "-I", "-c", "import pathlib,sys; pathlib.Path(sys.argv[1]).write_text('bad')",
                       str(target)]
            probe = run_in_home(home, lambda: run_writer(command, home))
            require(probe.returncode == 1 and "PermissionError" in probe.stderr,
                    "The writer sandbox must block a content write outside the fixture home")

        mode = stat.S_IMODE(peer.lstat().st_mode)
        try:
            expect_rejection(lambda: run_in_home(home, lambda: peer.chmod(mode ^ stat.S_IXGRP)),
                             "Writer changed the peer fixture home")
        finally:
            peer.chmod(mode)

    result = run_in_home(left, lambda: reference(node, client, left))
    require(result.returncode == 0, f"TypeScript writer failed\n{result.stderr}")
    check_reference()
    if writer is None:
        metadata_controls(left, check_reference, canary, check_canary)
        print(f"{client}: TypeScript preserved seed, comments, mode and link, and wrote exact server")
        return

    result = write_native()
    require(result.returncode == 0, f"Rust writer failed\n{result.stderr}")
    result = compare(spec, left, right)
    require(result.returncode == 0, f"Applied-state mismatch\n{result.stdout}{result.stderr}")

    def check_native():
        check_output(right, relative, before, key, server)

    check_native()
    # Run these after both writers, while both configs still hold the exact server.
    metadata_controls(right, check_native, canary, check_canary)
    outside = canary_state(canary)
    negatives(write_native, left, right, relative, before, key, server, spec, canary)
    print(f"{client}: {result.stdout.strip()}; exact server and mode verified; negative controls passed")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--writer", type=Path, default=ROOT / "rust/mcp-writer-fixture/target/debug/mcp-writer-fixture")
    mode.add_argument("--reference-only", action="store_true")
    args = parser.parse_args()
    node = shutil.which("node")
    writer = None if args.reference_only else args.writer.resolve()
    if not node or (writer and not writer.is_file()):
        parser.error("Need Node and the built scratch writer (or use --reference-only)")
    failed = False
    with tempfile.TemporaryDirectory(prefix="m13-mcp-") as tmp:
        for client in CASES:
            try:
                run_case(Path(tmp).resolve(), client, node, writer)
            except (RuntimeError, ValueError, OSError, subprocess.SubprocessError) as error:
                print(f"{client}: {error}", file=sys.stderr)
                failed = True
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())
