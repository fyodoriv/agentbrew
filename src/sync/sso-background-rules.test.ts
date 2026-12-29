import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { lintMdcBloat } from "../agent-bloat-lint.js";

const REPO_ROOT = join(import.meta.dirname, "..", "..");
const WATCH_RUN_TIMEOUT_MS = 15_000;
const WATCH_TEST_TIMEOUT_MS = 20_000;

describe("templates/rules — SSO background parallel work", () => {
  const ssoBackground = readFileSync(join(REPO_ROOT, "templates/rules/sso-background-work.mdc"), "utf-8");
  const browserTasks = readFileSync(join(REPO_ROOT, "templates/rules/browser-tasks.mdc"), "utf-8");
  const sharedRules = readFileSync(join(REPO_ROOT, "docs/shared-rules.md"), "utf-8");

  const target = "https://app.example.com/home";
  it.each([
    { replies: ["about:blank", "", "error", "failed", "https://accounts.google.com", target], polls: 6, status: 0 },
    { replies: ["signs in after 30 minutes"], polls: 153, status: 0 },
    { replies: ["quoted marker"], polls: 1, status: 0 },
    { replies: ["about:blank"], polls: 992, status: 1 },
    { replies: ["https://app.example.com.invalid/?next=app.example.com"], polls: 992, status: 1 },
    { replies: ["empty-page", "login", "eval-error", "no-marker", "error-text", target], polls: 6, status: 0 },
    { replies: ["login"], polls: 992, status: 1 },
  ])(
    "runs the watcher on $replies",
    ({ replies, polls, status }) => {
      const script = ssoBackground.split("```bash\n")[1].split("```")[0];
      const browser = `
      replies=("$@")
      node() { "$NODE" "$@"; }
      PATH=/missing
      unset SECONDS
      SECONDS=0
      i=0
      sleep() {
        (( $1 == (SECONDS < 120 ? 3 : 15) )) || exit 98
        (( SECONDS += $1, ++i, SECONDS <= 14400 )) || exit 99
      }
      agent-browser() {
        local reply=\${replies[i]:-}
        if (( i >= \${#replies[@]} )); then reply=\${replies[0]}; fi
        if [[ $reply == "signs in after 30 minutes" ]]; then
          reply=https://accounts.google.com
          (( SECONDS >= 1800 )) && reply=$TARGET_URL
        fi
        case "$*" in
          *connect*) return 0 ;;
          *"get url") echo "$TARGET_URL"; echo separate-read >&3; return ;;
          *eval*) echo poll >&3 ;;
          *) return 1 ;;
        esac
        local url=$TARGET_URL html='<main data-testid="app-shell">Approve Login history</main>'
        case "$reply" in
          failed|eval-error) echo true; return 1 ;;
          error|error-text) echo 'browser error'; return ;;
          empty-page|"") return ;;
          login) html='<input type="password">' ;;
          no-marker) html='<main>Loading</main>' ;;
          about:*|https:*) url=$reply ;;
        esac
        # Reuse identical evaluations across simulated hours.
        local key="$url $html \${!#}" cached
        if [[ -f result ]] && read -r cached < key && [[ $cached == "$key" ]]; then
          echo "$(<result)"
          return
        fi
        node -e '
          const [url, outerHTML, expression] = process.argv.slice(1);
          const location = new URL(url);
          const document = {readyState: "complete", documentElement: {outerHTML}};
          const value = require("node:vm").runInNewContext(expression, {location, document});
          console.log(JSON.stringify(value));
        ' "$url" "$html" "\${!#}" > result || return 1
        echo "$key" > key
        echo "$(<result)"
      }
      exec 3>&2
    `;
      const cwd = mkdtempSync(join(tmpdir(), "sso-watch-"));
      onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
      const result = spawnSync("bash", ["-c", browser + script, "watch", ...replies], {
        cwd,
        env: {
          HOME: cwd,
          NODE: process.execPath,
          PORT: "9333",
          SESSION: "test-watch",
          PATH: process.env.PATH,
          TARGET_URL: target,
          TARGET_ORIGIN: new URL(target).origin,
          APP_MARKER: 'data-testid="app-shell"',
        },
        encoding: "utf8",
        timeout: WATCH_RUN_TIMEOUT_MS,
      });
      expect(result.error).toBeUndefined();
      expect(result.stdout).toBe(status === 0 ? "SSO_AUTH_COMPLETE\n" : "");
      const timeout = status === 1 ? "SSO watcher timed out after 4 hours. Check the sign-in tab.\n" : "";
      expect(result.stderr).toBe("poll\n".repeat(polls) + timeout);
      expect(result.status).toBe(status);
    },
    WATCH_TEST_TIMEOUT_MS,
  );

  it("sso-background-work.mdc requires background + parallel work, not idle polling", () => {
    expect(ssoBackground).toMatch(/do not sit idle/i);
    expect(ssoBackground).toMatch(/3 seconds/i);
    expect(ssoBackground).toMatch(/9223/);
    expect(ssoBackground).toMatch(/page-zero-errors/);
  });

  it("asks the user to sign in without taking app focus (#312)", () => {
    expect(ssoBackground).toMatch(/tell the user exactly what is needed/i);
    expect(ssoBackground).toMatch(/prompt \+ background listener/i);
    expect(ssoBackground).toMatch(/Never raise, activate, or `open -a` a browser window/i);
    expect(ssoBackground).toMatch(/background tabs only/i);
    expect(ssoBackground).toMatch(/which page needs sign-in and which browser/i);
    expect(ssoBackground).toMatch(/user switches to it/i);
    expect(ssoBackground).toMatch(/expected auth URL\/title/i);
    expect(ssoBackground).toMatch(/browser-content screenshot/i);
  });

  it("never tells agents to raise windows or prove a frontmost window (#312)", () => {
    for (const text of [ssoBackground, browserTasks, sharedRules]) {
      expect(text).not.toMatch(/bring (it|its window) forward/i);
      expect(text).not.toMatch(/raise it frontmost/i);
      expect(text).not.toMatch(/activate the headed browser/i);
      expect(text).not.toMatch(/full[- ]desktop screenshot/i);
      expect(text).not.toMatch(/move its window onto the active display/i);
    }
  });

  it("listens to headed page HTML and resumes immediately after auth", () => {
    expect(ssoBackground).toMatch(/background auth listener/i);
    expect(ssoBackground).toMatch(/document\.documentElement\.outerHTML/);
    expect(ssoBackground).toMatch(/then every 15 seconds/);
    expect(ssoBackground).toMatch(/SSO_AUTH_COMPLETE/);
    expect(ssoBackground).toMatch(/do not wait for another user message/i);
    expect(ssoBackground).not.toMatch(/every 30–60 seconds/i);
  });

  it("pins every watcher agent-browser call to one session and tab", () => {
    const calls = ssoBackground.split("\n").filter((line) => line.includes("agent-browser "));
    expect(calls.length).toBeGreaterThan(0);
    for (const line of calls.filter((l) => /agent-browser (connect|get|eval|--session)/.test(l))) {
      expect(line, line).toContain('--session "$SESSION"');
    }
    expect(ssoBackground).toContain('agent-browser --session "$SESSION" --pin-tab connect "$PORT"');
  });

  it("diagnoses and fixes unexpected states discovered during auth waits", () => {
    expect(ssoBackground).toMatch(/unexpected state/i);
    expect(ssoBackground).toMatch(/diagnose it immediately/i);
    expect(ssoBackground).toMatch(/403|wrong account|missing role/i);
    expect(ssoBackground).toMatch(/fix the problem in the same session/i);
    expect(ssoBackground).toMatch(/do not keep waiting/i);
    expect(ssoBackground).toMatch(/definitive authorization/i);
  });

  it("sso-background-work.mdc uses narrow glob when always applied", () => {
    expect(ssoBackground).toMatch(/globs:\s*\["\*\*\/TASKS\.md"\]/);
    expect(ssoBackground).not.toMatch(/\*\*\/\*\.md/);
    const findings = lintMdcBloat(ssoBackground, "templates/rules/sso-background-work.mdc");
    expect(findings.some((f) => f.ruleId === "mdc-always-apply-broad" && f.severity === "error")).toBe(false);
  });

  it("browser-tasks.mdc references sso-background-work after initial poll", () => {
    expect(browserTasks).toMatch(/sso-background-work/);
    expect(browserTasks).toMatch(/background \+ parallel work/i);
    expect(browserTasks).toMatch(/DO NOT.*mark it as "requires human action" and move on permanently/);
  });

  it("browser-tasks.mdc uses narrow TASKS.md glob only", () => {
    expect(browserTasks).toMatch(/globs:\s*\["\*\*\/TASKS\.md"\]/);
    expect(browserTasks).not.toMatch(/\*\*\/\*\.md/);
    const findings = lintMdcBloat(browserTasks, "templates/rules/browser-tasks.mdc");
    expect(findings.some((f) => f.ruleId === "mdc-broad-glob")).toBe(false);
    expect(findings.some((f) => f.ruleId === "mdc-always-apply-broad" && f.severity === "error")).toBe(false);
  });

  it("browser-tasks.mdc enforces attach-first to the shared agents Chrome", () => {
    expect(browserTasks).toMatch(/9223/);
    expect(browserTasks).toMatch(/agent-browser connect/i);
    expect(browserTasks).not.toMatch(/never attach.*9223/i);
    expect(browserTasks).not.toMatch(/do not attach.*9223/i);
    expect(browserTasks).not.toMatch(/agent-browser --session <unique/i);
    expect(browserTasks).toMatch(/timestamp-unique SSO session names/);
  });

  it("pins each Mode 1 session to its own tab", () => {
    const sharedRules = readFileSync(join(REPO_ROOT, "docs/shared-rules.md"), "utf-8");
    expect(browserTasks).toMatch(/agent-browser --session "\$SESSION" --pin-tab connect "\$PORT"/);
    expect(browserTasks).toMatch(/agent-browser --session "\$SESSION" tab new/);
    expect(browserTasks).toMatch(/agent-browser --session "\$SESSION" open "\$URL"/);
    expect(browserTasks).not.toMatch(/^agent-browser (connect|tab new|open) /m);
    expect(sharedRules).toMatch(/--pin-tab connect <port>/);
  });
});
