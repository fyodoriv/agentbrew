import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { parse } from "@iarna/toml";
import { describe, expect, it, vi } from "vitest";
import { sweepOneTomlConfigForCatalogPins } from "../mcp/catalog-pin-sweep.js";
import { doctorCodexSkills, measureCodexSkills } from "../measure/codex-skills.js";
import { syncBoardSandbox } from "./board-sandbox.js";
import { discoveryHome } from "./codex-discovery.js";
import { planCodexBudget, previousSettings } from "./codex-skill-budget.js";
import { applyCodexBudget, codexHome } from "./codex-skill-inventory.js";
import { buildDeployTargets } from "./skills-sync.js";

describe("Codex startup", () => {
  it("budgets shared, native and plugin skills together and keeps pins and manual settings", () => {
    const skills = Array.from({ length: 90 }, (_, i) => ({
      name: i === 1 ? "demo0" : `demo${i}`,
      path: `/fixture/${["shared", "native", "plugin"][i % 3]}/demo${i}/SKILL.md`,
      description: "description ".repeat(60),
      enabled: true,
      scope: "user",
      pluginId: i % 3 === 2 ? "example@demo" : null,
    }));
    const original = `[features]
plugins = true # keep
[[skills.config]]
path = "${skills[87].path}"
enabled = true
`;
    const plan = planCodexBudget(original, skills, ["demo89"]);
    expect(plan.text).toContain("plugins = true # keep");
    expect(parse(plan.text).features).toMatchObject({ omit_skill_descriptions: false });
    const visible = skills.filter((s) => !plan.hidden.includes(s.path));
    expect(visible.map((s) => s.name)).toEqual(expect.arrayContaining(["demo87", "demo89", "demo0"]));
    expect(new Set(visible.map((s) => s.name)).size).toBe(visible.length);
    expect(JSON.stringify(visible).length).toBeLessThanOrEqual(12000);
    expect(plan.hidden).toContain(skills[86].path);
    const next = skills.map((s) => ({ ...s, enabled: !plan.hidden.includes(s.path) }));
    expect(planCodexBudget(plan.text, next, ["demo89"]).text).toBe(plan.text);
  });

  it("preserves owner exclusions and reconsiders generated ones when a pin changes", () => {
    const skills = ["one", "two", "three"].map((name) => ({
      name,
      path: `/fixture/${name}/SKILL.md`,
      description: "a".repeat(6000),
      enabled: name !== "three",
      scope: "user",
    }));
    const manual = '[[skills.config]]\npath = "/fixture/three/SKILL.md"\nenabled = false\n';
    const first = planCodexBudget(manual, skills, ["one"]);
    expect(first.hidden).toEqual([skills[1].path]);
    const next = planCodexBudget(
      first.text,
      skills.map((s) => ({ ...s, enabled: s.name === "one" })),
      ["two", "three"],
    );
    expect(next.hidden).toEqual([skills[0].path]);
    expect(next.text).toContain(manual);
    expect(next.text).not.toContain(skills[1].path);
  });

  it("keeps an explicit feature choice and reports the conflict", () => {
    const text = "[features]\nomit_skill_descriptions = true # intentional\n";
    expect(planCodexBudget(text, [], [])).toMatchObject({ text, conflict: true });
  });

  it("checks actual prompt rows independently of installed totals", () => {
    const report = (rows: string) =>
      measureCodexSkills(`### Available skills\n${rows}\n</skills_instructions>`, [], "/fixture");
    const good = "- petal:rose: Plant a rose (file: r0/rose/SKILL.md)";
    expect(report(good).ok).toBe(true);
    expect(report(`${good}\n${good}`).message).toContain("1 duplicates");
    expect(report("- rose: (file: r0/rose/SKILL.md)").message).toContain("Run agentbrew sync");
    expect(report(good.repeat(300)).ok).toBe(false);
  });
});

const WRITER_TEST_TIMEOUT_MS = 10_000;

describe("Codex configuration ownership", () => {
  it("isolates native refresh from the installed built-ins", () => {
    const root = mkdtempSync(join(tmpdir(), "codex-discovery-"));
    try {
      const source = join(root, "fixture");
      const system = join(source, "skills", ".system");
      mkdirSync(system, { recursive: true });
      mkdirSync(join(source, "skills", "demo"));
      writeFileSync(join(source, "skills", "demo", "SKILL.md"), "demo");
      writeFileSync(join(system, "SKILL.md"), "original");
      const disabled = join(source, "skills", "demo", "SKILL.md");
      const probe = discoveryHome(
        source,
        root,
        `[[skills.config]]\npath = ${JSON.stringify(disabled)}\nenabled = false\n`,
      );
      expect(parse(readFileSync(join(probe, "config.toml"), "utf8")).skills).toMatchObject({
        config: [{ path: join(probe, "skills", "demo", "SKILL.md"), enabled: false }],
      });
      expect(existsSync(join(probe, "skills", ".system"))).toBe(false);
      expect(realpathSync(join(probe, "skills", "demo"))).not.toBe(realpathSync(join(source, "skills", "demo")));
      mkdirSync(join(probe, "skills", ".system"));
      writeFileSync(join(probe, "skills", ".system", "SKILL.md"), "refreshed");
      expect(readFileSync(join(system, "SKILL.md"), "utf8")).toBe("original");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    'model = "demo"\n# keep\n[other]\nx = 1\n',
    "[features]\nplugins = true # keep\n",
  ])("preserves the existing config prefix %s", (text) => {
    expect(planCodexBudget(text, [], []).text.startsWith(text)).toBe(true);
  });

  it("keeps dotted features after the original opening lines and before tables", () => {
    const prefix = '# keep\r\nmodel = "demo"\r\nfeatures.plugins = true # keep\r\n';
    const tail = "[other]\r\nx = 1\r\n";
    const { text } = planCodexBudget(prefix + tail, [], []);
    expect(text.startsWith(prefix)).toBe(true);
    expect(text.endsWith(tail)).toBe(true);
    expect(parse(text).features).toMatchObject({ plugins: true, omit_skill_descriptions: false });
    expect(planCodexBudget(text, [], []).text).toBe(text);
  });

  it("only finds a generated built-in after it exists in the actual installation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-fresh-"));
    try {
      fakeDiscovery(
        dir,
        `
        const path = root + "/skills/.system/sample/SKILL.md";
        fs.mkdirSync(dirname(path),{recursive:true});
        fs.writeFileSync(path,"generated");
        console.log(JSON.stringify({id:1,result:{data:[{skills:[{name:"sample",path,scope:"system",enabled:true}]}]}}));
      `,
      );
      const path = join(dir, "skills", ".system", "sample", "SKILL.md");
      expect(await doctorCodexSkills("sample")).toEqual({ ok: false, message: "No matching skill." });
      expect(existsSync(path)).toBe(false);
      mkdirSync(join(dir, "skills", ".system", "sample"), { recursive: true });
      writeFileSync(path, "installed");
      expect(await doctorCodexSkills("sample")).toEqual({ ok: true, message: path });
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves installed skills and plugin metadata intact when discovery stops midway", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-interrupted-"));
    try {
      const paths = ["skills/demo/SKILL.md", "plugins/cache/example/demo/1/.codex-plugin/plugin.json"];
      for (const path of paths) {
        mkdirSync(join(dir, path, ".."), { recursive: true });
        writeFileSync(join(dir, path), "original");
      }
      const marker = join(dir, "interrupted");
      fakeDiscovery(
        dir,
        `
        for(const file of ${JSON.stringify(paths)}) fs.writeFileSync(root+"/"+file,"changed");
        fs.writeFileSync(${JSON.stringify(marker)},root);
        process.exit(1);
      `,
      );
      expect((await doctorCodexSkills("demo")).ok).toBe(false);
      expect(existsSync(readFileSync(marker, "utf8"))).toBe(false);
      for (const path of paths) expect(readFileSync(join(dir, path), "utf8")).toBe("original");
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The exact finder text that releases wrote before the "On no match" line.
  const earlierFinder = `---
name: agentbrew-find-skill
description: Find and use an installed skill by exact name when it is missing from the startup list.
---
Run agentbrew doctor --find <name> with the exact requested name as a single quoted argument.
Read only the returned SKILL.md for that request. If several paths match, ask which to use.
Do not enable plugins or change settings.
`;
  const newLine = "Codex lists no enabled skill by that name";

  // Runs sync on a home whose finder folder is prepared by the test.
  function withFinder(test: (at: { home: string; folder: string; path: string; apply: () => void }) => void) {
    const home = mkdtempSync(join(tmpdir(), "codex-finder-"));
    const folder = join(home, "skills", "agentbrew-find-skill");
    const large = {
      name: "large",
      path: "/fixture/large/SKILL.md",
      description: "a".repeat(12000),
      scope: "user",
      enabled: true,
    };
    try {
      mkdirSync(join(home, "skills"), { recursive: true });
      const apply = () => void applyCodexBudget(home, [large], [], false, () => {});
      test({ home, folder, path: join(folder, "SKILL.md"), apply });
    } finally {
      if (existsSync(folder)) chmodSync(folder, 0o755);
      rmSync(home, { recursive: true, force: true });
    }
  }

  it("rewrites the finder text that an earlier release wrote", () => {
    withFinder(({ folder, path, apply }) => {
      mkdirSync(folder);
      writeFileSync(path, earlierFinder);
      apply();
      expect(readFileSync(path, "utf8")).toContain(newLine);
      expect(apply).not.toThrow();
    });
  });

  it("keeps a finder that someone edited", () => {
    withFinder(({ folder, path, apply }) => {
      mkdirSync(folder);
      writeFileSync(path, `${earlierFinder}Owner line.\n`);
      expect(apply).toThrow("Finder already exists");
      expect(readFileSync(path, "utf8")).toBe(`${earlierFinder}Owner line.\n`);
    });
  });

  it("keeps the file mode when it rewrites the earlier finder", () => {
    withFinder(({ folder, path, apply }) => {
      mkdirSync(folder);
      writeFileSync(path, earlierFinder);
      chmodSync(path, 0o600);
      apply();
      expect(readFileSync(path, "utf8")).toContain(newLine);
      expect(statSync(path).mode & 0o777).toBe(0o600);
    });
  });

  it.each(["SKILL.md", "folder"])("does not write through a symlinked finder %s", (linked) => {
    withFinder(({ home, folder, path, apply }) => {
      const owner = join(home, "owner");
      mkdirSync(owner);
      writeFileSync(join(owner, "SKILL.md"), earlierFinder);
      if (linked === "folder") symlinkSync(owner, folder);
      else {
        mkdirSync(folder);
        symlinkSync(join(owner, "SKILL.md"), path);
      }
      expect(apply).toThrow("Finder already exists");
      expect(lstatSync(linked === "folder" ? folder : path).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(owner, "SKILL.md"), "utf8")).toBe(earlierFinder);
    });
  });

  it("leaves the earlier finder in a read-only folder", () => {
    withFinder(({ folder, path, apply }) => {
      mkdirSync(folder);
      writeFileSync(path, earlierFinder);
      chmodSync(folder, 0o555);
      expect(apply).not.toThrow();
      expect(readFileSync(path, "utf8")).toBe(earlierFinder);
    });
  });

  it("keeps a path edited under the original generated marker", () => {
    const skill = {
      name: "large",
      path: "/fixture/large/SKILL.md",
      description: "a".repeat(12000),
      scope: "user",
      enabled: true,
    };
    const generated = planCodexBudget("", [skill], []).text;
    const edited = generated.replace('path = "/fixture/large/', 'path = "/fixture/manual/');
    expect(edited).not.toBe(generated);
    expect(previousSettings(edited).owned.size).toBe(0);
    expect(planCodexBudget(edited, [], []).text).toBe(edited);
  });

  it("includes the doctor's custom directory once even through an alias", () => {
    const root = mkdtempSync(join(tmpdir(), "codex-targets-"));
    try {
      const active = join(root, "active");
      mkdirSync(active);
      const alias = join(root, "alias");
      symlinkSync(active, alias, "dir");
      vi.stubEnv("CODEX_HOME", active);
      const target = { name: "codex", skillsDir: join(root, "default", "skills") };
      const dirs = buildDeployTargets([target], false).map((t) => t.skillsDir);
      expect(dirs).toContain(join(codexHome(), "skills"));
      expect(dirs).toContain(target.skillsDir);
      const same = buildDeployTargets([{ ...target, skillsDir: join(alias, "skills") }], false);
      expect(same.filter((t) => realpathSync(join(t.skillsDir, "..")) === realpathSync(active))).toHaveLength(1);
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["skills", "board", "catalog"])(
    "%s preserves a concurrent config edit from another process",
    async (writerKind) => {
      const root = mkdtempSync(join(tmpdir(), "codex-writers-"));
      const config = join(root, "config.toml");
      writeFileSync(config, "# initial\n");
      const writer = spawn(
        process.execPath,
        [
          "--import",
          "tsx",
          "--input-type=module",
          "-e",
          `
      import { withCodexConfigLock } from "./src/core/codex-config-lock.ts";
      import { writeFileSync } from "node:fs";
      withCodexConfigLock(process.argv[1],()=>{
        process.stdout.write("locked");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,300);
        writeFileSync(process.argv[1],[
          'model = "demo" # concurrent edit',
          '[mcp_servers.tasks-mcp]',
          'command = "npx"',
          'args = ["-y", "tasks-mcp@0.5.0"]',
          ""
        ].join("\\n"));
      });
    `,
          config,
        ],
        { timeout: 5000 },
      );
      try {
        const done = once(writer, "close");
        await Promise.race([once(writer.stdout, "data"), done]);
        if (writerKind === "skills") applyCodexBudget(root, [], [], false, () => {});
        if (writerKind === "board") {
          syncBoardSandbox({
            targets: [{ kind: "codex", path: config }],
            manifest: { hashes: {} },
            active: true,
            dryRun: false,
            folder: "/fixture/board",
          });
        }
        if (writerKind === "catalog") sweepOneTomlConfigForCatalogPins(config, "mcp_servers", false);
        expect((await done)[0]).toBe(0);
        const text = readFileSync(config, "utf8");
        expect(text).toContain('model = "demo" # concurrent edit');
        if (writerKind === "skills") expect(text).toContain("omit_skill_descriptions = false");
        if (writerKind === "board") expect(text).toContain('writable_roots = ["/fixture/board"]');
        if (writerKind === "catalog") {
          expect(text).toContain("tasks-mcp@");
          expect(text).not.toContain("tasks-mcp@0.5.0");
        }
        expect(text).not.toContain("# initial");
      } finally {
        writer.kill();
        rmSync(root, { recursive: true, force: true });
      }
    },
    WRITER_TEST_TIMEOUT_MS,
  );
});

function fakeDiscovery(dir: string, body: string) {
  writeFileSync(
    join(dir, "codex"),
    `#!/usr/bin/env node
const fs=require("node:fs");
const {dirname}=require("node:path");
const root=process.env.CODEX_HOME;
process.stdin.once("data",()=>{ ${body} });
`,
    { mode: 0o755 },
  );
  vi.stubEnv("CODEX_HOME", dir);
  vi.stubEnv("PATH", `${dir}${delimiter}${process.env.PATH}`);
}
