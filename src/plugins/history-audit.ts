import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readOssReadinessEnv, requireOssPattern } from "../oss/oss-readiness-env.js";

const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const limit = 128 * 1024 * 1024;

function privatePatterns(file: string) {
  try {
    const config = readOssReadinessEnv(file);
    const internal = requireOssPattern(config, "OSS_READINESS_INTERNAL_PATTERN", file);
    const email = config?.OSS_READINESS_PRIVATE_EMAIL_PATTERN;
    return [internal, ...(email ? [email] : [])].map(value => new RegExp(value, "i"));
  } catch {
    throw new Error("Configure OSS_READINESS_INTERNAL_PATTERN in oss-readiness.env");
  }
}

/** Only fixed labels and verified object IDs may leave the private workspace. */
export function auditHistory(
  repo: string,
  fresh = false,
  file = join(homedir(), ".config", "oss-readiness", "oss-readiness.env"),
  path = process.env.PATH,
): string[] {
  const patterns = privatePatterns(file);
  const root = mkdtempSync(join(tmpdir(), "history-audit-"));
  const mirror = join(root, "mirror.git");
  const env = {
    PATH: path, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "file", LC_ALL: "C",
  };
  const deadline = Date.now() + 120_000;
  function run(cmd: string, args: string[], leaks = false) {
    const timeout = deadline - Date.now();
    if (timeout <= 0) throw new Error();
    const result = spawnSync(cmd, args, {cwd:root, env, timeout, killSignal:"SIGKILL", maxBuffer:limit, encoding:"utf8"});
    if (result.error || result.signal || (result.status !== 0 && !(leaks && result.status === 42))) throw new Error();
    return result;
  }
  const git = (...args: string[]) => run("git", ["-C",mirror,...args]).stdout;
  const findings = new Set<string>();
  function check(id: string, place: string, text: string) {
    if (!oid.test(id) || text === undefined) throw new Error();
    if (patterns.some(pattern => pattern.test(text))) findings.add(`${id} ${place}: private pattern`);
  }
  let failure = "Install gitleaks 8.30.1 or later on PATH";
  try {
    run("gitleaks", ["version"]);
    failure = "Cannot read complete Git history. Use a full local clone and check Git and audit limits.";
    const source = resolve(repo);
    const refs = ["for-each-ref", "--format=%(objectname) %(refname)"];
    const expected = run("git", ["-C", source, ...refs]).stdout;
    run("git", ["clone","--mirror","--no-local","--reject-shallow","--",source,mirror]);
    if (!expected || expected !== git(...refs)) throw new Error();
    if (fresh && !/^[a-f0-9]+ refs\/heads\/main\n$/.test(expected)) findings.add("fresh: expected only refs/heads/main");
    const tags = git("for-each-ref","--format=%(objectname)%00%(refname)%00%(taggername)%00%(taggeremail)%00%(contents)%00");
    const fields = tags.split("\0");
    for (let i=0; i<fields.length-1; i+=5) {
      const id = fields[i].trim();
      const ref = fields[i+1];
      check(id, ref.startsWith("refs/tags/") ? "tag name" : ref.startsWith("refs/heads/") ? "branch" : "ref", ref);
      if (fields[i+2]) {
        check(id, "tagger name", fields[i+2]);
        check(id, "tagger email", fields[i+3]);
        check(id, "tag message", fields[i+4]);
      }
    }
    const commits = git("log","--all","-z","--format=%H%x00%an%x00%ae%x00%cn%x00%ce%x00%B").split("\0");
    if (commits.pop() !== "" || !commits.length || commits.length % 6) throw new Error();
    if (fresh && commits.length !== 6) findings.add("fresh: expected one commit");
    for (let i=0; i<commits.length; i+=6) {
      const id = commits[i];
      check(id,"author name",commits[i+1]);
      check(id,"author email",commits[i+2]);
      check(id,"committer name",commits[i+3]);
      check(id,"committer email",commits[i+4]);
      check(id,"commit message",commits[i+5]);
    }
    const history = ["--all","--full-history","-m","--root","--no-renames","--no-ext-diff","--no-textconv"];
    let current = "";
    for (const part of git("log",...history,"-z","--name-only","--format=%x00%H").split("\0")) {
      if (!part) current = "";
      else if (!current) current = part;
      else check(current,"path",part.replace(/^\n/,""));
    }
    // Check private patterns even in files skipped by the scanner's built-in rules.
    let hunk = false;
    for (const line of git("log",...history,"--format=%H","--text","-p","-U0").split("\n")) {
      if (oid.test(line)) current = line;
      else if (line.startsWith("diff --git ")) hunk = false;
      else if (line.startsWith("@@ ")) hunk = true;
      else if (hunk && line.startsWith("+")) check(current,"added line",line.slice(1));
    }
    failure = "Gitleaks audit incomplete. Check gitleaks 8.30.1 or later and audit limits.";
    const config = join(root,"audit.toml");
    const ignore = join(root,"empty.ignore");
    const report = join(root,"report.json");
    writeFileSync(config, '[extend]\nuseDefault = true\n', {mode:0o600});
    writeFileSync(ignore,"",{mode:0o600});
    const scan = run("gitleaks",["git",mirror,"--config",config,"--gitleaks-ignore-path",ignore,"--ignore-gitleaks-allow","--redact=100","--no-banner","--log-level","error","--log-opts",history.join(" "),"--exit-code","42","--report-path",report],true);
    if (scan.stderr || statSync(report).size > limit) throw new Error();
    const hits = JSON.parse(readFileSync(report,"utf8"));
    if (!Array.isArray(hits) || (hits.length > 0) !== (scan.status === 42)) throw new Error();
    for (const hit of hits) {
      if (!oid.test(hit.Commit)) throw new Error();
      findings.add(`${hit.Commit} added line: secret`);
    }
    return [...findings];
  } catch {
    throw new Error(failure);
  } finally {
    rmSync(root,{recursive:true,force:true});
  }
}
