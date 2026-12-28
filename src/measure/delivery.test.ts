import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { registerOpsCommands } from "../commands/cli-ops.js";

function measure() {
  const program = new Command();
  registerOpsCommands(program);
  return program.commands.find((command) => command.name() === "measure")!;
}

it("exposes changes, imports and weekly delivery under measure", () => {
  expect(measure().commands.map((command) => command.name())).toEqual(
    expect.arrayContaining(["change", "pr-sync", "week"]),
  );
});

let root: string;
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (root) rmSync(root, { recursive: true, force: true });
});

function scratch() {
  root = mkdtempSync(join(tmpdir(), "delivery-"));
  vi.stubEnv("XDG_STATE_HOME", root);
  vi.stubEnv("PATH", `${root}:${process.env.PATH}`);
  vi.stubEnv("BASH_ENV", undefined);
  vi.stubEnv("ENV", undefined);
  return join(root, "agentbrew", "telemetry");
}

function run(...args: string[]) {
  return measure().parseAsync(args, { from: "user" });
}

it("imports once across pages and retries, keeping only owner-filterable facts", async () => {
  const dir = scratch();
  const pr = {
    id: "first",
    createdAt: "2026-01-02T23:00:00Z",
    mergedAt: "2026-01-03T01:30:00Z",
    updatedAt: "2026-01-03T01:30:00Z",
    additions: 12,
    deletions: 8,
    repository: { owner: { login: "Example" } },
    title: "discard UTF-8",
    headRefName: "discard",
    commits: { nodes: [{ commit: { message: "discard PROJ-123" } }] },
  };
  const other = { ...pr, id: "second", repository: { owner: { login: "other" } }, commits: { nodes: [] } };
  const older = {
    ...other,
    id: "old",
    updatedAt: "2026-01-03T00:00:00Z",
    mergedAt: "2026-01-03T00:00:00Z",
    repository: { owner: { login: "third" } },
  };
  function page(nodes: (typeof pr)[], hasNextPage: boolean) {
    return JSON.stringify({
      data: {
        viewer: { login: "viewer", pullRequests: { nodes, pageInfo: { hasNextPage, endCursor: "next-page" } } },
      },
    });
  }
  writeFileSync(
    join(root, "gh"),
    `#!/bin/sh
echo "$1 $2 $3 $4" >> "$XDG_STATE_HOME/calls"
case "$*" in
  *next-page*) echo '${page([older], false)}';;
  *graphql*) echo '${page([{ ...pr, updatedAt: "2026-01-04T00:00:00Z" }, other], true)}';;
  *) exit 1;;
esac
`,
    { mode: 0o700 },
  );
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  await run("change", "example/tools", "short note");
  await run("pr-sync", "--host", "github.example.com");
  await run("pr-sync", "--host", "github.example.com");
  const calls = readFileSync(join(root, "calls"), "utf8").trim().split("\n");
  expect(calls).toHaveLength(3);
  expect(calls[0]).toContain("github.example.com");
  expect(output).toHaveBeenCalledWith("New merged PRs: 3");
  expect(output).toHaveBeenLastCalledWith("New merged PRs: 0");
  const mergedAt = "2026-01-05T00:00:00Z";
  const fresh = { ...pr, id: "fourth", mergedAt, updatedAt: mergedAt, repository: { owner: { login: "fourth" } } };
  writeFileSync(join(root, "gh"), `#!/bin/sh\necho '${page([fresh, pr], false)}'\n`);
  await run("pr-sync", "--host", "github.example.com");
  expect(output).toHaveBeenLastCalledWith("New merged PRs: 1");
  await run("pr-sync", "--host", "github.example.com");
  expect(output).toHaveBeenLastCalledWith("New merged PRs: 0");
  const ledger = readdirSync(dir).find((name) => name.startsWith("prs-"));
  if (!ledger) throw new Error("No saved PR cursor");
  const saved = readFileSync(join(dir, ledger), "utf8");
  expect(JSON.parse(saved).cursor).toBe(mergedAt);
  expect(Date.parse(JSON.parse(saved).importedAt)).toBeGreaterThan(0);
  writeFileSync(join(root, "gh"), "#!/bin/sh\necho discard >&2\nexit 1\n");
  await expect(run("pr-sync", "--host", "github.example.com")).rejects.toThrow("PR import failed");
  expect(readFileSync(join(dir, ledger), "utf8")).toBe(saved);
  output.mockClear();
  await run("week", "--owner", "EXAMPLE");
  expect(output.mock.calls.flat().join("\n")).toContain("2025-12-29 | 1 | 1 | 20 | 2.50");
  expect(output.mock.calls.flat().join("\n")).toContain("short note");
  output.mockClear();
  await run("week", "--owner", "other");
  expect(output.mock.calls.flat().join("\n")).toContain("2025-12-29 | 1 | 0 | 20 | 2.50");
  expect(output.mock.calls.flat().join("\n")).not.toContain("short note");
  output.mockClear();
  await run("week", "--owner", "third");
  expect(output.mock.calls.flat().join("\n")).toContain("2025-12-29 | 1 | 0 | 20 | 1.00");
  for (const file of readdirSync(dir)) {
    const path = join(dir, file);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, "utf8")).not.toMatch(/discard|PROJ-123/);
  }
});

it("resumes an interrupted first import without reporting incomplete totals", async () => {
  const dir = scratch();
  const page = (endCursor: string, hasNextPage: boolean) =>
    JSON.stringify({
      data: {
        viewer: {
          login: "viewer",
          pullRequests: {
            pageInfo: { endCursor, hasNextPage },
            nodes: [
              {
                id: endCursor,
                createdAt: "2026-01-02T00:00:00Z",
                mergedAt: "2026-01-03T00:00:00Z",
                updatedAt: "2026-01-03T00:00:00Z",
                repository: { owner: { login: "example" } },
                additions: 2,
                deletions: 1,
                title: "update",
                headRefName: "demo",
                commits: { nodes: [] },
              },
            ],
          },
        },
      },
    });
  writeFileSync(
    join(root, "gh"),
    `#!/bin/sh
case "$*" in
  *after=page-b*) test -e "$XDG_STATE_HOME/retry" || exit 1; echo '${page("page-c", false)}';;
  *after=page-a*) test ! -e "$XDG_STATE_HOME/retry" || exit 1; echo '${page("page-b", true)}';;
  *) echo '${page("page-a", true)}';;
esac
`,
    { mode: 0o700 },
  );
  const { weeklyDelivery } = await import("./delivery.js");
  await expect(run("pr-sync")).rejects.toThrow("PR import failed");
  expect(weeklyDelivery()).not.toContain("2025-12-29");
  expect(readdirSync(dir).length).toBeGreaterThan(0);
  writeFileSync(join(root, "retry"), "");
  await run("pr-sync");
  expect(weeklyDelivery()).toContain("2025-12-29 | 3 | 0 | 9 | 24.00");
});

it("ignores encoding and digest names while keeping real ticket references", async () => {
  const { hasTicket } = await import("./delivery-pr.js");
  expect(hasTicket("UTF-8 UTF-16 SHA-256 RFC-3339 ISO-8601 AES-256")).toBe(false);
  expect(hasTicket("fix/PROJ-123-summary")).toBe(true);
  expect(hasTicket("OTHER-42", ["PROJ"])).toBe(false);
  expect(hasTicket("OTHER-42 PROJ-123", ["PROJ"])).toBe(true);
});

it("distinguishes missing, partial and full weeks even with an empty import", async () => {
  const dir = scratch();
  const { weeklyDelivery } = await import("./delivery.js");
  mkdirSync(dir, { recursive: true });
  const notes = ["05", "12", "19"].map((day) =>
    JSON.stringify({
      at: `2026-01-${day}T00:00:00Z`,
      owner: "example",
      summary: "note",
    }),
  );
  writeFileSync(join(dir, "changes.jsonl"), notes.join("\n"));
  expect(weeklyDelivery()).toContain("2026-01-05 | - | - | - | -");
  writeFileSync(
    join(dir, "prs-sample.json"),
    JSON.stringify({
      cursor: "",
      importedAt: "2026-01-14T00:00:00Z",
      facts: {},
    }),
  );
  const view = weeklyDelivery();
  expect(view).toContain("2026-01-05 | 0 | 0 | 0 | -");
  expect(view).toMatch(/2026-01-12 .*partial/);
  expect(view).toContain("2026-01-19 | - | - | - | -");
});

it("records partial writes once and preserves the deployment error", async () => {
  const dir = scratch();
  mkdirSync(dir, { recursive: true });
  const { trackDeployment } = await import("./delivery-sync.js");
  const rulesFile = join(root, "rules.md");
  const targets = [{ name: "example", rulesFile, skillsDir: root }];
  const error = new Error("partial deployment");
  await expect(
    trackDeployment(
      "rules",
      {},
      async () => {
        writeFileSync(rulesFile, "changed");
        throw error;
      },
      targets,
      root,
    ),
  ).rejects.toBe(error);
  await trackDeployment("rules", {}, async () => {}, targets, root);
  expect(readFileSync(join(dir, "changes.jsonl"), "utf8").trim().split("\n")).toHaveLength(1);
});

it("keeps the weekly view offline and read-only when disabled", async () => {
  const dir = scratch();
  const { buildProgram } = await import("../cli.js");
  const telemetry = await import("../core/telemetry-auto.js");
  const send = vi.spyOn(telemetry, "startDailySend").mockReturnValue(false);
  vi.spyOn(console, "log").mockImplementation(() => {});
  await buildProgram().parseAsync(["measure", "week"], { from: "user" });
  expect(send).not.toHaveBeenCalled();
  expect(existsSync(dir)).toBe(false);
});

it("records only deployed changes and stops when the folder is deleted", async () => {
  const { trackDeployment } = await import("./delivery-sync.js");
  const dir = scratch();
  const rulesFile = join(root, "rules.md");
  const skillsDir = join(root, "skills");
  const hooksFile = join(root, "hooks.json");
  const targets = [{ name: "example", rulesFile, skillsDir, hooksFile }];
  const deploy = (kind: "rules" | "skills" | "hooks", action: () => void, dryRun = false) =>
    trackDeployment(kind, { dryRun }, async () => action(), targets, join(root, "scripts"));
  await deploy("rules", () => writeFileSync(rulesFile, "discard old"));
  expect(existsSync(dir)).toBe(false);
  mkdirSync(dir, { recursive: true });
  await deploy("rules", () => writeFileSync(rulesFile, "discard preview"), true);
  await deploy("rules", () => writeFileSync(rulesFile, "discard new"));
  await deploy("rules", () => writeFileSync(rulesFile, "discard new"));
  await deploy("skills", () => {
    mkdirSync(join(skillsDir, "example"), { recursive: true });
    writeFileSync(join(skillsDir, "example", "SKILL.md"), "discard skill");
  });
  await deploy("hooks", () => writeFileSync(hooksFile, JSON.stringify({ hooks: { Stop: ["discard hook"] } })));
  const changes = readFileSync(join(dir, "changes.jsonl"), "utf8");
  expect(changes.trim().split("\n")).toHaveLength(3);
  expect(changes).toMatch(/[a-f0-9]{64}/);
  expect(changes).toContain("skills:example");
  expect(changes).not.toContain("discard");
  expect(changes).not.toContain(root);
  rmSync(dir, { recursive: true });
  await deploy("rules", () => rmSync(rulesFile));
  expect(existsSync(dir)).toBe(false);
});
