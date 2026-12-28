import { readFileSync, rmSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./types.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./types.js")>()),
  loadCatalog: () => ({
    skills: [],
    mcp_servers: [],
    rules: [{ name: "new-machine-rule", description: "A rule", content: "Keep it short.", recommended: true }],
    cli_tools: [],
  }),
}));

import { saveState } from "../state.js";
import { getSharedRulesPath } from "../sync/rules-sync.js";
import { expandHome } from "../utils.js";
import { install } from "./install.js";

// The scratch HOME of the test setup is a new machine: no shared-rules.md.
describe("recommended rules on a new machine", () => {
  let printed: () => string;

  beforeEach(() => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    printed = () => log.mock.calls.flat().join("\n");
    rmSync(getSharedRulesPath(), { force: true });
    saveState({ agents: [], sources: [], mcpServers: [], catalogVersion: "0.1.0" });
  });

  it("creates shared-rules.md and installs them", async () => {
    await install(undefined, { recommended: true });
    expect(readFileSync(expandHome(getSharedRulesPath()), "utf-8")).toContain("<!-- rule: new-machine-rule -->");
    expect(printed()).not.toContain("no shared-rules.md");
  });
});
