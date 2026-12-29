import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", () => ({
  existsSync: vi.fn(),
  readFileSync: vi.fn(),
}));

vi.mock("write-file-atomic", () => ({
  sync: vi.fn(),
}));

vi.mock("./agentfile.js", () => ({
  loadAgentfile: vi.fn(),
  loadAgentfileFromPath: vi.fn(),
  resolveAgentfileMcp: vi.fn(() => []),
  validateAgentfileMcp: vi.fn(() => []),
  getStateServers: vi.fn(),
  getStateSources: vi.fn(),
}));

vi.mock("./catalog/types.js", () => ({
  loadCatalog: vi.fn(() => ({ skills: [], mcp_servers: [], rule_sets: [] })),
}));

vi.mock("./state.js", () => ({
  loadState: vi.fn(),
  saveState: vi.fn(),
}));

vi.mock("./paths.js", () => ({
  SHARED_RULES_PATH: "~/.config/agentbrew/shared-rules.md",
}));

vi.mock("./ui/output.js", () => ({
  ICON_SUCCESS: "✓",
}));

vi.mock("./utils.js", () => ({
  expandHome: vi.fn((p: string) => p.replace("~", "/home/test")),
}));

vi.mock("./add-source.js", () => ({
  detectSourceType: vi.fn((url: string) => {
    if (url.startsWith("./") || url.startsWith("/") || url.startsWith("~")) return "local";
    if (url.startsWith("http://") || url.startsWith("https://") || url.startsWith("git@")) return "url";
    return "github";
  }),
}));

import { existsSync, readFileSync } from "node:fs";
import { sync as writeFileAtomicSync } from "write-file-atomic";
import {
  getStateServers,
  getStateSources,
  loadAgentfile,
  loadAgentfileFromPath,
  resolveAgentfileMcp,
} from "./agentfile.js";
import { applyAgentfile, mergeRulesIntoSharedContent } from "./agentfile-apply.js";
import { loadCatalog } from "./catalog/types.js";
import { MEMORY_MANAGED_SERVER_NAME, MEMORY_MANAGED_SOURCE, MEMORY_MCP_URL } from "./memory/constants.js";
import { dedupeSharedRulesContent } from "./rules-hygiene.js";
import { loadState, saveState } from "./state.js";
import type { AgentBrewState, McpServer, Source } from "./types.js";

const mockExistsSync = vi.mocked(existsSync);
const mockReadFileSync = vi.mocked(readFileSync);
const mockWriteFileSync = vi.mocked(writeFileAtomicSync);
const mockLoadAgentfile = vi.mocked(loadAgentfile);
const mockLoadAgentfileFromPath = vi.mocked(loadAgentfileFromPath);
const mockResolveAgentfileMcp = vi.mocked(resolveAgentfileMcp);
const mockGetStateServers = vi.mocked(getStateServers);
const mockGetStateSources = vi.mocked(getStateSources);
const mockLoadState = vi.mocked(loadState);
const mockSaveState = vi.mocked(saveState);
const mockLoadCatalog = vi.mocked(loadCatalog);

function makeState(overrides?: Partial<AgentBrewState>): AgentBrewState {
  return {
    mcpServers: [],
    sources: [],
    commandSourceDirs: [],
    agentSourceDirs: [],
    hooks: [],
    ...overrides,
  } as AgentBrewState;
}

function makeServer(name: string): McpServer {
  return { name, command: "npx", args: [name], env: {} } as McpServer;
}

beforeEach(() => {
  vi.clearAllMocks();
  // Mirror the real getters: initialize the state list, then return a shallow copy.
  // A stub that returns one fixed array hides apply bugs that mutate the copy
  // and never assign it back. Override only where a test needs divergence.
  mockGetStateServers.mockImplementation((s) => {
    if (!s.mcpServers) s.mcpServers = [];
    return [...s.mcpServers];
  });
  mockGetStateSources.mockImplementation((s) => {
    if (!s.sources) s.sources = [];
    return [...s.sources];
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("applyAgentfile", () => {
  describe("loading", () => {
    it("returns undefined when no Agentfile found", () => {
      mockLoadAgentfile.mockReturnValue(undefined);
      expect(applyAgentfile("/project")).toBeUndefined();
    });

    it("returns undefined when state is not initialized", () => {
      mockLoadAgentfile.mockReturnValue({ mcp: [] });
      mockLoadState.mockReturnValue(undefined as unknown as ReturnType<typeof loadState>);
      expect(applyAgentfile("/project")).toBeUndefined();
    });

    it("loads from path when .yaml extension is provided", () => {
      mockLoadAgentfileFromPath.mockReturnValue({ mcp: [] });
      mockLoadState.mockReturnValue(makeState());
      mockResolveAgentfileMcp.mockReturnValue([]);

      applyAgentfile("/project/Agentfile.yaml");
      expect(mockLoadAgentfileFromPath).toHaveBeenCalledWith("/project/Agentfile.yaml");
    });

    it("loads from directory when no extension", () => {
      mockLoadAgentfile.mockReturnValue({ mcp: [] });
      mockLoadState.mockReturnValue(makeState());
      mockResolveAgentfileMcp.mockReturnValue([]);

      applyAgentfile("/project");
      expect(mockLoadAgentfile).toHaveBeenCalledWith("/project");
    });
  });

  describe("MCP servers the user removed (declinedMcpServers)", () => {
    it("honors global declarations without pruning dropped sources or skills", () => {
      const source: Source = {
        url: "https://example.com/skills",
        type: "url",
        skillsInstalled: ["review"],
        availableItems: [],
        addedAt: "2026-01-01",
        origin: "agentfile",
      };
      const state = makeState({ declinedMcpServers: ["fixture"], sources: [source], agentfileSkills: ["review"] });
      const skillsOff = { lint: "disabled for this machine" };
      mockLoadState.mockReturnValue(state);
      mockLoadAgentfile.mockReturnValue({ mcp: ["fixture"], skillsOff, skills: [], sources: [] });
      mockResolveAgentfileMcp.mockReturnValue([makeServer("fixture")]);

      const result = applyAgentfile("/fixture", { authoritative: true, pruneOwnedDirs: false, quiet: true });

      expect(result?.serversAdded).toEqual(["fixture"]);
      expect(state.skillsOff).toEqual(skillsOff);
      expect(state.agentfileSkills).toEqual(["review"]);
      expect(state.sources).toEqual([{ ...source, skillsInstalled: ["review"] }]);
    });

    it("a project Agentfile does not add back a server the user removed", () => {
      const state = makeState({ declinedMcpServers: ["context7"] });
      mockLoadAgentfile.mockReturnValue({ mcp: ["context7", "playwright"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([makeServer("context7"), makeServer("playwright")]);

      const result = applyAgentfile("/project", { authoritative: false, quiet: true });

      expect(result?.serversAdded).toEqual(["playwright"]);
      expect(state.mcpServers?.map((s) => s.name)).toEqual(["playwright"]);
      expect(state.declinedMcpServers).toEqual(["context7"]);
    });

    it("names the skipped server when not quiet", () => {
      const state = makeState({ declinedMcpServers: ["context7"] });
      mockLoadAgentfile.mockReturnValue({ mcp: ["context7"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([makeServer("context7")]);

      applyAgentfile("/project", { authoritative: false, quiet: false });

      const printed = vi.mocked(console.log).mock.calls.flat().join(" ");
      expect(printed).toMatch(/Skipped MCP server\(s\) you removed: context7/);
      expect(printed).toMatch(/agentbrew install <name>/);
    });

    it("keeps removed Playwright off across manifest refreshes until install clears the decline", () => {
      const state = makeState({ declinedMcpServers: ["playwright"] });
      mockLoadState.mockReturnValue(state);
      mockLoadAgentfile.mockReturnValue({ mcp: ["playwright", "context7"] });
      mockResolveAgentfileMcp.mockImplementation(({ mcp }) => (mcp ?? []).map((entry) => makeServer(String(entry))));
      const refresh = () => applyAgentfile("/fixture", { authoritative: true, quiet: true });

      expect(refresh()?.serversAdded).toEqual(["context7"]);
      expect(refresh()?.serversAdded).toEqual([]);
      expect(state.mcpServers?.map((server) => server.name)).toEqual(["context7"]);

      state.declinedMcpServers = [];
      expect(refresh()?.serversAdded).toEqual(["playwright"]);
    });

    it("keeps a custom server with the same name under manifest control", () => {
      mockLoadState.mockReturnValue(makeState({ declinedMcpServers: ["playwright"] }));
      mockLoadAgentfile.mockReturnValue({ mcp: [{ name: "playwright", command: "custom" }] });
      mockResolveAgentfileMcp.mockReturnValue([{ ...makeServer("playwright"), command: "custom" }]);

      expect(applyAgentfile("/fixture", { authoritative: true })?.serversAdded).toEqual(["playwright"]);
    });

    it("the authoritative Agentfile still adds a server the user lists there", () => {
      const state = makeState({ declinedMcpServers: ["context7"] });
      mockLoadAgentfile.mockReturnValue({ mcp: ["context7"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([makeServer("context7")]);

      const result = applyAgentfile("/home/test/.config/agentbrew", { authoritative: true, quiet: true });

      expect(result?.serversAdded).toEqual(["context7"]);
    });
  });

  describe("MCP server merging", () => {
    it("adds new MCP servers from Agentfile", () => {
      const state = makeState();
      const newServer = makeServer("new-server");
      mockLoadAgentfile.mockReturnValue({ mcp: ["new-server"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([newServer]);

      const result = applyAgentfile("/project");
      expect(result?.serversAdded).toContain("new-server");
      expect(mockSaveState).toHaveBeenCalled();
    });

    it("skips already-present MCP servers", () => {
      const existingServer = makeServer("existing");
      const state = makeState({ mcpServers: [existingServer] });
      mockLoadAgentfile.mockReturnValue({ mcp: ["existing"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([existingServer]);

      const result = applyAgentfile("/project");
      expect(result?.serversAdded).toHaveLength(0);
    });

    it("repairs a missing managed memory server even when memory is already enabled", () => {
      const state = makeState({ memory: { enabled: true }, mcpServers: [] });
      mockLoadAgentfile.mockReturnValue({ memory: { enabled: true } });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);

      applyAgentfile("/project", { quiet: true });

      expect(state.mcpServers).toHaveLength(1);
      expect(state.mcpServers?.[0]).toMatchObject({
        name: MEMORY_MANAGED_SERVER_NAME,
        source: MEMORY_MANAGED_SOURCE,
        url: MEMORY_MCP_URL,
      });
      expect(mockSaveState).toHaveBeenCalled();
    });

    it("repairs malformed memory registration and is a no-op on repeat", () => {
      const malformed = {
        name: MEMORY_MANAGED_SERVER_NAME,
        command: "node",
        args: ["broken.js"],
        env: { BROKEN: "1" },
        source: "agentfile",
        url: "http://127.0.0.1:9999/mcp",
        headers: { Authorization: "stale" },
        addedAt: "2026-01-01T00:00:00.000Z",
      };
      const state = makeState({ memory: { enabled: true }, mcpServers: [malformed] });
      mockLoadAgentfile.mockReturnValue({ memory: { enabled: true } });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);

      applyAgentfile("/project", { quiet: true });
      expect(state.mcpServers?.[0]).toEqual({
        name: MEMORY_MANAGED_SERVER_NAME,
        command: "",
        args: [],
        env: {},
        source: MEMORY_MANAGED_SOURCE,
        url: MEMORY_MCP_URL,
        addedAt: "2026-01-01T00:00:00.000Z",
      });

      mockSaveState.mockClear();
      applyAgentfile("/project", { quiet: true });
      expect(mockSaveState).not.toHaveBeenCalled();
    });

    it("updates existing MCP server when command changes in Agentfile", () => {
      const existingServer = {
        name: "my-server",
        command: "npx",
        args: ["old-pkg"],
        env: {},
        source: "agentfile" as const,
      };
      const updatedServer = {
        name: "my-server",
        command: "npx",
        args: ["new-pkg"],
        env: {},
        source: "agentfile" as const,
      };
      const state = makeState({ mcpServers: [existingServer] });
      mockLoadAgentfile.mockReturnValue({ mcp: ["my-server"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([updatedServer]);

      const result = applyAgentfile("/project");
      expect(result?.serversUpdated).toContain("my-server");
      expect(state.mcpServers?.[0].args).toEqual(["new-pkg"]);
      expect(mockSaveState).toHaveBeenCalled();
    });

    it("updates existing MCP server when env changes in Agentfile", () => {
      const existingServer = {
        name: "env-srv",
        command: "node",
        args: ["srv.js"],
        env: { KEY: "old" },
        source: "agentfile" as const,
      };
      const updatedServer = {
        name: "env-srv",
        command: "node",
        args: ["srv.js"],
        env: { KEY: "new" },
        source: "agentfile" as const,
      };
      const state = makeState({ mcpServers: [existingServer] });
      mockLoadAgentfile.mockReturnValue({ mcp: ["env-srv"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([updatedServer]);

      const result = applyAgentfile("/project");
      expect(result?.serversUpdated).toContain("env-srv");
      expect(state.mcpServers?.[0].env).toEqual({ KEY: "new" });
    });

    it("does not update when server config is identical", () => {
      const server = { name: "same", command: "npx", args: ["pkg"], env: { A: "1" }, source: "agentfile" as const };
      const state = makeState({ mcpServers: [server] });
      mockLoadAgentfile.mockReturnValue({ mcp: ["same"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([{ ...server }]);

      const result = applyAgentfile("/project");
      expect(result?.serversUpdated).toHaveLength(0);
      expect(result?.serversAdded).toHaveLength(0);
    });

    it("removes servers not in Agentfile when authoritative", () => {
      const kept = makeServer("kept");
      const removed = makeServer("removed");
      const state = makeState({ mcpServers: [kept, removed] });
      mockLoadAgentfile.mockReturnValue({ mcp: ["kept"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([kept]);

      const result = applyAgentfile("/project", { authoritative: true });
      expect(result?.serversRemoved).toContain("removed");
    });

    it("keeps servers init discovered in agent configs during authoritative apply", () => {
      const catalog = makeServer("context7");
      const own = { ...makeServer("my-own-server"), source: "discovered" };
      const state = makeState({ mcpServers: [catalog, own] });
      mockLoadAgentfile.mockReturnValue({ mcp: ["context7"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([catalog]);

      const result = applyAgentfile("/project", { authoritative: true, quiet: true });

      expect(result?.serversRemoved ?? []).not.toContain("my-own-server");
      expect(state.mcpServers?.map((s) => s.name)).toEqual(["context7", "my-own-server"]);
    });

    it("lets the Agentfile adopt a discovered server it lists, so dropping it later prunes it", () => {
      const discovered = { ...makeServer("playwright"), source: "discovered" };
      const state = makeState({ mcpServers: [discovered] });
      mockLoadState.mockReturnValue(state);

      mockLoadAgentfile.mockReturnValue({ mcp: ["playwright"] });
      mockResolveAgentfileMcp.mockReturnValue([{ ...makeServer("playwright"), source: "agentfile" }]);
      applyAgentfile("/project", { authoritative: true, quiet: true });
      expect(mockSaveState).toHaveBeenCalled();

      mockLoadAgentfile.mockReturnValue({ mcp: [] });
      mockResolveAgentfileMcp.mockReturnValue([]);
      const result = applyAgentfile("/project", { authoritative: true, quiet: true });

      expect(result?.serversRemoved).toContain("playwright");
      expect(state.mcpServers).toEqual([]);
    });

    it("preserves enabled managed memory during authoritative apply", () => {
      const memoryServer = {
        name: MEMORY_MANAGED_SERVER_NAME,
        command: "",
        args: [],
        env: {},
        source: MEMORY_MANAGED_SOURCE,
        url: MEMORY_MCP_URL,
        addedAt: "2026-01-01T00:00:00.000Z",
      };
      const state = makeState({ memory: { enabled: true }, mcpServers: [memoryServer] });
      mockLoadAgentfile.mockReturnValue({ memory: { enabled: true } });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);

      const result = applyAgentfile("/project", { authoritative: true, quiet: true });

      expect(result?.serversRemoved).not.toContain(MEMORY_MANAGED_SERVER_NAME);
      expect(state.mcpServers).toEqual([memoryServer]);
    });

    it("does not remove slack-work when it is present in the Agentfile and authoritative sync runs", () => {
      // Regression: slack-work was previously lost on every authoritative sync
      // because it was added as source:user rather than via the Agentfile.
      // Having it in the Agentfile must be sufficient to survive authoritative sync.
      const slackServer = makeServer("slack-work");
      const otherServer = makeServer("context7");
      const state = makeState({ mcpServers: [slackServer, otherServer] });
      mockLoadAgentfile.mockReturnValue({ mcp: ["slack-work", "context7"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([slackServer, otherServer]);

      const result = applyAgentfile("/project", { authoritative: true });
      expect(result?.serversRemoved).not.toContain("slack-work");
      expect(result?.serversRemoved).toHaveLength(0);
    });

    it("removes slack-work when it is missing from the Agentfile and authoritative sync runs", () => {
      // Confirms the authoritative behaviour still works in the other direction:
      // if the user deliberately removes slack-work from the Agentfile it should go.
      const slackServer = makeServer("slack-work");
      const otherServer = makeServer("context7");
      const state = makeState({ mcpServers: [slackServer, otherServer] });
      mockLoadAgentfile.mockReturnValue({ mcp: ["context7"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([otherServer]);

      const result = applyAgentfile("/project", { authoritative: true });
      expect(result?.serversRemoved).toContain("slack-work");
    });
  });

  describe("sources merging", () => {
    it("adds new sources from Agentfile", () => {
      const state = makeState({ sources: [] });
      mockLoadAgentfile.mockReturnValue({ sources: ["https://example.com/skills"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);

      const result = applyAgentfile("/project");
      expect(result?.sourcesAdded).toContain("https://example.com/skills");
    });

    it("skips already-present sources", () => {
      const existingSource = { url: "https://example.com/skills" } as Source;
      const state = makeState({ sources: [existingSource] });
      mockLoadAgentfile.mockReturnValue({ sources: ["https://example.com/skills"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);

      const result = applyAgentfile("/project");
      expect(result?.sourcesAdded).toHaveLength(0);
    });

    it("resolves relative path sources against the Agentfile directory", () => {
      const state = makeState({ sources: [] });
      mockLoadAgentfile.mockReturnValue({ sources: ["./.claude/skills"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);

      applyAgentfile("/project");

      const added = state.sources?.find((s) => s.url === "/project/.claude/skills");
      expect(added?.type).toBe("local");
    });

    it("skips existing sources after relative path normalization", () => {
      const existingSource = { url: "/project/.claude/skills" } as Source;
      const state = makeState({ sources: [existingSource] });
      mockLoadAgentfile.mockReturnValue({ sources: ["./.claude/skills"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);

      const result = applyAgentfile("/project");

      expect(result?.sourcesAdded).toHaveLength(0);
      expect(state.sources).toHaveLength(1);
    });

    it("assigns type: local for absolute path sources", () => {
      const state = makeState({ sources: [] });
      mockLoadAgentfile.mockReturnValue({ sources: ["/Users/me/my-skills"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);

      applyAgentfile("/project");

      const added = state.sources?.find((s) => s.url === "/Users/me/my-skills");
      expect(added?.type).toBe("local");
    });

    it("assigns type: local for tilde path sources", () => {
      const state = makeState({ sources: [] });
      mockLoadAgentfile.mockReturnValue({ sources: ["~/my-skills"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);

      applyAgentfile("/project");

      const added = state.sources?.find((s) => s.url === "~/my-skills");
      expect(added?.type).toBe("local");
    });

    it("assigns type: github for user/repo shorthand sources", () => {
      const state = makeState({ sources: [] });
      mockLoadAgentfile.mockReturnValue({ sources: ["user/custom-skills"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);

      applyAgentfile("/project");

      const added = state.sources?.find((s) => s.url === "user/custom-skills");
      expect(added?.type).toBe("github");
    });

    it("assigns type: url for https sources", () => {
      const state = makeState({ sources: [] });
      mockLoadAgentfile.mockReturnValue({ sources: ["https://example.com/skills"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);

      applyAgentfile("/project");

      const added = state.sources?.find((s) => s.url === "https://example.com/skills");
      expect(added?.type).toBe("url");
    });

    it("preserves team-origin sources during authoritative sync", () => {
      // Regression: `agentbrew sync` was silently dropping team-origin sources
      // (team-skills, example-app) on every cycle because the authoritative
      // reconcile compared state.sources against the Agentfile-declared list
      // and pruned anything missing — but team-overlay sources are owned by
      // `agentbrew team set|unset`, not by the global Agentfile being applied.
      // Effect on user host: 0 team-skills surfaced to any agent until the
      // workaround "add team-skills to global Agentfile" was applied.
      const teamSource = {
        url: "git@github.example.com:your-org/team-skills.git",
        type: "github",
        skillsInstalled: [],
        availableItems: [],
        addedAt: "2026-05-25T00:00:00Z",
        origin: "team:organization Engineering",
      } as Source;
      const userSource = {
        url: "https://example.com/user-skills",
        type: "url",
        skillsInstalled: [],
        availableItems: [],
        addedAt: "2026-05-25T00:00:00Z",
        origin: "agentfile",
      } as Source;
      const state = makeState({ sources: [teamSource, userSource] });
      // Agentfile declares ONLY user-skills — team source is not in it
      // because the team owns its own Agentfile.yaml overlay.
      mockLoadAgentfile.mockReturnValue({ sources: ["https://example.com/user-skills"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);

      applyAgentfile("/project", { authoritative: true });

      // Both must remain — the team source because it's team-owned, the user
      // source because the Agentfile still declares it.
      const remainingUrls = new Set(state.sources?.map((s) => s.url));
      expect(remainingUrls).toContain("git@github.example.com:your-org/team-skills.git");
      expect(remainingUrls).toContain("https://example.com/user-skills");
    });

    it("still removes non-team sources missing from authoritative Agentfile", () => {
      // Confirms the prune still works in the intended direction: when the
      // user removes a source from the Agentfile, it should be pruned from
      // state. Only team-origined entries are protected.
      const staleSource = {
        url: "https://example.com/stale",
        type: "url",
        skillsInstalled: [],
        availableItems: [],
        addedAt: "2026-05-25T00:00:00Z",
        origin: "agentfile",
      } as Source;
      const keptSource = {
        url: "https://example.com/kept",
        type: "url",
        skillsInstalled: [],
        availableItems: [],
        addedAt: "2026-05-25T00:00:00Z",
        origin: "agentfile",
      } as Source;
      const state = makeState({ sources: [staleSource, keptSource] });
      mockLoadAgentfile.mockReturnValue({ sources: ["https://example.com/kept"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);

      applyAgentfile("/project", { authoritative: true });

      const remainingUrls = new Set(state.sources?.map((s) => s.url));
      expect(remainingUrls).not.toContain("https://example.com/stale");
      expect(remainingUrls).toContain("https://example.com/kept");
    });

    it("keeps a source that backs a skill the authoritative Agentfile lists", () => {
      // Regression: catalog installs add a source that the Agentfile `sources:`
      // list never names. The authoritative apply dropped it, and the skill with it.
      const catalogSource = {
        url: "https://example.com/catalog-skills",
        type: "url",
        skillsInstalled: ["wanted-skill"],
        availableItems: [],
        addedAt: "2026-05-25T00:00:00Z",
      } as Source;
      const state = makeState({ sources: [catalogSource], agentfileSkills: ["wanted-skill"] });
      mockLoadAgentfile.mockReturnValue({ sources: ["https://example.com/kept"], skills: ["wanted-skill"] });
      mockLoadState.mockReturnValue(state);

      applyAgentfile("/project", { authoritative: true, quiet: true });

      const kept = state.sources?.find((s) => s.url === "https://example.com/catalog-skills");
      expect(kept?.skillsInstalled).toEqual(["wanted-skill"]);
    });

    it("still prunes a source whose skills the authoritative Agentfile does not list", () => {
      const otherSource = {
        url: "https://example.com/other-skills",
        type: "url",
        skillsInstalled: ["unlisted-skill"],
        availableItems: [],
        addedAt: "2026-05-25T00:00:00Z",
      } as Source;
      const state = makeState({ sources: [otherSource] });
      mockLoadAgentfile.mockReturnValue({ sources: [], skills: ["wanted-skill"] });
      mockLoadState.mockReturnValue(state);

      applyAgentfile("/project", { authoritative: true, quiet: true });

      expect(state.sources?.map((s) => s.url)).not.toContain("https://example.com/other-skills");
    });
  });

  describe("authoritative apply keeps entries added in the same apply", () => {
    // The default getter mocks return shallow copies, like the real getters,
    // so these tests fail when the apply writes back a copy taken before the additions.
    it("keeps an added MCP server when a stale server is pruned", () => {
      const stale = makeServer("stale");
      const fresh = makeServer("fresh");
      const state = makeState({ mcpServers: [stale] });
      mockLoadAgentfile.mockReturnValue({ mcp: ["fresh"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([fresh]);

      const result = applyAgentfile("/project", { authoritative: true, quiet: true });

      expect(result?.serversAdded).toEqual(["fresh"]);
      expect(result?.serversRemoved).toEqual(["stale"]);
      expect(state.mcpServers?.map((s) => s.name)).toEqual(["fresh"]);
      expect(mockSaveState).toHaveBeenCalledWith(
        expect.objectContaining({ mcpServers: [{ ...fresh, declaredBy: ["/project/Agentfile.yaml"] }] }),
      );
    });

    it("keeps an added source when a stale source is pruned", () => {
      const stale = {
        url: "https://example.com/stale",
        type: "url",
        skillsInstalled: [],
        availableItems: [],
        addedAt: "2026-05-25T00:00:00Z",
        origin: "agentfile",
      } as Source;
      const state = makeState({ sources: [stale] });
      mockLoadAgentfile.mockReturnValue({ sources: ["https://example.com/fresh"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);

      const result = applyAgentfile("/project", { authoritative: true, quiet: true });

      expect(result?.sourcesAdded).toEqual(["https://example.com/fresh"]);
      expect(state.sources?.map((s) => s.url)).toEqual(["https://example.com/fresh"]);
    });

    it("keeps added command and agent dirs when stale owned dirs are pruned", () => {
      const state = makeState({
        commandSourceDirs: [
          { label: "project", path: "/project/old-cmds", origin: "agentfile", agentfile: "/project" },
        ],
        agentSourceDirs: [
          { label: "project", path: "/project/old-agents", origin: "agentfile", agentfile: "/project" },
        ],
      });
      mockLoadAgentfile.mockReturnValue({ commands: ["./new-cmds"], agents: ["./new-agents"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);

      applyAgentfile("/project", { authoritative: true, quiet: true });

      expect(state.commandSourceDirs?.map((d) => d.path)).toEqual(["/project/new-cmds"]);
      expect(state.agentSourceDirs?.map((d) => d.path)).toEqual(["/project/new-agents"]);
    });

    it("keeps added entries and stale ones when the apply is not authoritative", () => {
      const stale = makeServer("stale");
      const fresh = makeServer("fresh");
      const state = makeState({ mcpServers: [stale] });
      mockLoadAgentfile.mockReturnValue({ mcp: ["fresh"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([fresh]);

      applyAgentfile("/project", { authoritative: false, quiet: true });

      expect(state.mcpServers?.map((s) => s.name)).toEqual(["stale", "fresh"]);
    });
  });

  describe("skills collection", () => {
    it("collects catalog skills from Agentfile", () => {
      const state = makeState();
      mockLoadAgentfile.mockReturnValue({ skills: ["known-skill"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);
      mockLoadCatalog.mockReturnValue({
        skills: [{ name: "known-skill" }],
        mcp_servers: [],
        rules: [],
      } as unknown as ReturnType<typeof loadCatalog>);

      const result = applyAgentfile("/project");
      expect(result?.skillsToInstall).toContain("known-skill");
    });

    it("warns about unknown skills", () => {
      const state = makeState();
      mockLoadAgentfile.mockReturnValue({ skills: ["unknown-skill"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);
      mockLoadCatalog.mockReturnValue({
        skills: [],
        mcp_servers: [],
        rules: [],
      } as unknown as ReturnType<typeof loadCatalog>);

      applyAgentfile("/project");
      expect(console.warn).toHaveBeenCalled();
    });

    it("prints the install plan with BOTH count and named skills so they can be cross-referenced", () => {
      // Regression guard for `status-numbers-self-consistent`: a bare "N skill(s)
      // to install" line was previously ambiguous when installRecommended
      // printed a separate named list right after, users read them as the same
      // list. Naming the Agentfile skills inline makes the two blocks distinct.
      const state = makeState();
      mockLoadAgentfile.mockReturnValue({ skills: ["debug", "plan", "review"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);
      mockLoadCatalog.mockReturnValue({
        skills: [{ name: "debug" }, { name: "plan" }, { name: "review" }],
        mcp_servers: [],
        rules: [],
      } as unknown as ReturnType<typeof loadCatalog>);

      applyAgentfile("/project");

      const output = vi.mocked(console.log).mock.calls.flat().join("\n");
      // Count and names in the same line — no more count-vs-list ambiguity.
      expect(output).toContain("3 skill(s) from Agentfile to install: debug, plan, review");
    });

    it("suppresses the install-plan line in quiet mode", () => {
      const state = makeState();
      mockLoadAgentfile.mockReturnValue({ skills: ["debug"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);
      mockLoadCatalog.mockReturnValue({
        skills: [{ name: "debug" }],
        mcp_servers: [],
        rules: [],
      } as unknown as ReturnType<typeof loadCatalog>);

      applyAgentfile("/project", { quiet: true });

      const output = vi.mocked(console.log).mock.calls.flat().join("\n");
      expect(output).not.toContain("from Agentfile to install");
    });
  });

  describe("rules merging", () => {
    const MARKED_BLOCK = [
      "<!-- agentfile-rules: project -->",
      "My custom rules",
      "<!-- /agentfile-rules: project -->",
    ].join("\n");

    it("writes new rules wrapped in agentfile-rules markers", () => {
      const state = makeState();
      mockLoadAgentfile.mockReturnValue({ rules: "My custom rules" });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);
      mockExistsSync.mockReturnValue(false);

      const result = applyAgentfile("/project");
      expect(result?.rulesUpdated).toBe(true);
      const written = mockWriteFileSync.mock.calls[0]?.[1] as string;
      expect(written).toContain("<!-- agentfile-rules: project -->");
      expect(written).toContain("My custom rules");
      expect(written).toContain("<!-- /agentfile-rules: project -->");
    });

    it("re-apply with unchanged content is a no-op", () => {
      const state = makeState();
      mockLoadAgentfile.mockReturnValue({ rules: "My custom rules" });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);
      mockExistsSync.mockReturnValue(true);
      mockReadFileSync.mockReturnValue(`# Core\n\n${MARKED_BLOCK}\n` as unknown as ReturnType<typeof readFileSync>);

      const result = applyAgentfile("/project");
      expect(result?.rulesUpdated).toBe(false);
      expect(mockWriteFileSync).not.toHaveBeenCalled();
    });

    it("re-apply with changed content REPLACES the marked block instead of appending", () => {
      const state = makeState();
      mockLoadAgentfile.mockReturnValue({ rules: "New wording v2" });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);
      mockExistsSync.mockReturnValue(true);
      mockReadFileSync.mockReturnValue(
        `# Core stays\n\n${MARKED_BLOCK.replace("My custom rules", "Old wording v1")}\n\n## Tail stays\n` as unknown as ReturnType<
          typeof readFileSync
        >,
      );

      const result = applyAgentfile("/project");
      expect(result?.rulesUpdated).toBe(true);
      const written = mockWriteFileSync.mock.calls[0]?.[1] as string;
      expect(written).toContain("New wording v2");
      expect(written).not.toContain("Old wording v1");
      expect(written).toContain("# Core stays");
      expect(written).toContain("## Tail stays");
      expect(written.match(/<!-- agentfile-rules: project -->/g)).toHaveLength(1);
    });

    it("adopts a legacy unmarked copy by wrapping it in markers in place", () => {
      const state = makeState();
      mockLoadAgentfile.mockReturnValue({ rules: "My custom rules" });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);
      mockExistsSync.mockReturnValue(true);
      mockReadFileSync.mockReturnValue(
        "# Core\n\nMy custom rules\n\n## Tail\n" as unknown as ReturnType<typeof readFileSync>,
      );

      const result = applyAgentfile("/project");
      expect(result?.rulesUpdated).toBe(true);
      const written = mockWriteFileSync.mock.calls[0]?.[1] as string;
      expect(written.match(/My custom rules/g)).toHaveLength(1);
      expect(written.indexOf("<!-- agentfile-rules: project -->")).toBeLessThan(written.indexOf("My custom rules"));
      expect(written.indexOf("<!-- /agentfile-rules: project -->")).toBeGreaterThan(written.indexOf("My custom rules"));
      expect(written).toContain("## Tail");
    });

    it("does not adopt content owned by another Agentfile's marked block", () => {
      const state = makeState();
      mockLoadAgentfile.mockReturnValue({ rules: "Shared body" });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);
      mockExistsSync.mockReturnValue(true);
      mockReadFileSync.mockReturnValue(
        "<!-- agentfile-rules: other -->\nShared body\n<!-- /agentfile-rules: other -->\n" as unknown as ReturnType<
          typeof readFileSync
        >,
      );

      const result = applyAgentfile("/project");
      expect(result?.rulesUpdated).toBe(true);
      const written = mockWriteFileSync.mock.calls[0]?.[1] as string;
      expect(written).toContain("<!-- agentfile-rules: other -->");
      expect(written.match(/<!-- agentfile-rules: project -->/g)).toHaveLength(1);
      expect(written.match(/Shared body/g)).toHaveLength(2);
    });

    it("updates the existing block after a fenced list item without appending another", () => {
      const existing = [
        "1. ```bash",
        "   echo example",
        "   ```",
        "<!-- agentfile-rules: example -->",
        "old rule",
        "<!-- /agentfile-rules: example -->",
      ].join("\n");
      const updated = mergeRulesIntoSharedContent(existing, "new rule", "example");
      expect(updated.content).toBe(existing.replace("old rule", "new rule"));
      expect(mergeRulesIntoSharedContent(updated.content, "new rule", "example").changed).toBe(false);
    });

    it("strips duplicate subsections already present in shared-rules before merge", () => {
      const divider = "─".repeat(20);
      const duplicate = `── Tooling/oncall repo delivery mandate ${divider}\nduplicate body`;
      const unique = `── Fresh Agentfile-only rule ${divider}\nkeep me`;
      const incoming = [duplicate, "", unique].join("\n");
      const existing = `# Core\n\n${duplicate}\n`;

      const { content, changed } = mergeRulesIntoSharedContent(existing, incoming, "dotfiles");
      expect(changed).toBe(true);
      expect(content.match(/duplicate body/g)).toHaveLength(1);
      expect(content).toContain("keep me");
      expect(content).toContain("<!-- agentfile-rules: dotfiles -->");
    });

    it("adds no empty block when the Agentfile has no rules", () => {
      const existing = "Keep TASKS.md tidy.\nRun tests first.\n";
      const { content, changed } = mergeRulesIntoSharedContent(existing, "", "dotfiles");
      expect(changed).toBe(false);
      expect(content).toBe(existing);
    });

    it("removes an emptied block and keeps the next line on its own line", () => {
      const existing =
        "<!-- agentfile-rules: dotfiles -->\n\n<!-- /agentfile-rules: dotfiles -->git push is fine.\nMore.\n";
      const { content, changed } = mergeRulesIntoSharedContent(existing, "", "dotfiles");
      expect(changed).toBe(true);
      expect(content).toBe("git push is fine.\nMore.\n");
    });

    it("resolves relative rules file path", () => {
      const state = makeState();
      mockLoadAgentfile.mockReturnValue({ rules: "./rules.md" });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);
      mockExistsSync.mockImplementation((p) => {
        if (typeof p === "string" && p === "/project/rules.md") return true;
        return false;
      });
      mockReadFileSync.mockImplementation((p) => {
        if (typeof p === "string" && p === "/project/rules.md")
          return "File-based rules" as unknown as ReturnType<typeof readFileSync>;
        return "" as unknown as ReturnType<typeof readFileSync>;
      });

      const result = applyAgentfile("/project");
      expect(result?.rulesUpdated).toBe(true);
      const written = mockWriteFileSync.mock.calls[0]?.[1] as string;
      expect(written).toContain("File-based rules");
      expect(written).toContain("<!-- agentfile-rules: project -->");
    });
  });

  describe("commands and agents merging", () => {
    it("adds command source dirs from Agentfile", () => {
      const state = makeState({ commandSourceDirs: [] });
      mockLoadAgentfile.mockReturnValue({ commands: ["./commands"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);

      const result = applyAgentfile("/project");
      expect(result?.commandDirsAdded).toHaveLength(1);
      expect(result?.commandDirsAdded[0]).toContain("commands");
    });

    it("adds agent source dirs from Agentfile", () => {
      const state = makeState({ agentSourceDirs: [] });
      mockLoadAgentfile.mockReturnValue({ agents: ["./agents"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);

      const result = applyAgentfile("/project");
      expect(result?.agentDirsAdded).toHaveLength(1);
      expect(result?.agentDirsAdded[0]).toContain("agents");
    });
  });

  describe("stale command and agent source dirs", () => {
    function applyWith(
      agentfile: { commands?: string[]; agents?: string[] },
      state: AgentBrewState,
      options?: { authoritative?: boolean; pruneOwnedDirs?: boolean },
    ) {
      mockLoadAgentfile.mockReturnValue(agentfile);
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);
      return applyAgentfile("/project", { quiet: true, ...options });
    }

    it("records the owning Agentfile on each agentfile entry", () => {
      const state = makeState();
      applyWith({ commands: ["./commands"], agents: ["./agents"] }, state);
      expect(state.commandSourceDirs?.[0]).toMatchObject({ origin: "agentfile", agentfile: "/project" });
      expect(state.agentSourceDirs?.[0]).toMatchObject({ origin: "agentfile", agentfile: "/project" });
    });

    it("removes a moved commands: path owned by the same Agentfile", () => {
      const state = makeState();
      applyWith({ commands: ["./old-commands"] }, state, { authoritative: true });
      applyWith({ commands: ["./new-commands"] }, state, { authoritative: true });
      expect(state.commandSourceDirs?.map((d) => d.path)).toEqual(["/project/new-commands"]);
    });

    it("removes a dropped agents: path owned by the same Agentfile", () => {
      const state = makeState();
      applyWith({ agents: ["./agents"] }, state, { authoritative: true });
      applyWith({}, state, { authoritative: true });
      expect(state.agentSourceDirs).toEqual([]);
    });

    it("never removes entries owned by another Agentfile or added by the user", () => {
      const state = makeState({
        commandSourceDirs: [
          { label: "other", path: "/other/commands", origin: "agentfile", agentfile: "/other" },
          { label: "mine", path: "/home/me/commands", origin: "user" },
          { label: "manual", path: "/home/me/legacy" },
        ],
      });
      applyWith({ commands: ["./commands"] }, state, { authoritative: true });
      expect(state.commandSourceDirs?.map((d) => d.path)).toEqual([
        "/other/commands",
        "/home/me/commands",
        "/home/me/legacy",
        "/project/commands",
      ]);
    });

    it("keeps entries without an owner (pre-ownership state) but claims them when still declared", () => {
      const state = makeState({
        commandSourceDirs: [
          { label: "project", path: "/project/commands", origin: "agentfile" },
          { label: "project", path: "/project/dropped", origin: "agentfile" },
        ],
      });
      applyWith({ commands: ["./commands"] }, state, { authoritative: true });
      expect(state.commandSourceDirs).toEqual([
        { label: "project", path: "/project/commands", origin: "agentfile", agentfile: "/project" },
        { label: "project", path: "/project/dropped", origin: "agentfile" },
      ]);
    });

    it("removes a moved commands: path in an additive project apply that prunes owned dirs", () => {
      const state = makeState({ mcpServers: [makeServer("user-server")] });
      applyWith({ commands: ["./old-commands"] }, state, { pruneOwnedDirs: true });
      applyWith({ commands: ["./new-commands"] }, state, { pruneOwnedDirs: true });
      expect(state.commandSourceDirs?.map((d) => d.path)).toEqual(["/project/new-commands"]);
      // Owned-dir pruning does not make the apply authoritative for other lists.
      expect(state.mcpServers?.map((s) => s.name)).toEqual(["user-server"]);
    });

    it("keeps stale entries when the apply is not authoritative (sync --no-prune)", () => {
      const state = makeState();
      applyWith({ commands: ["./old-commands"] }, state, { authoritative: true });
      applyWith({ commands: ["./new-commands"] }, state, { authoritative: false });
      expect(state.commandSourceDirs?.map((d) => d.path)).toEqual(["/project/old-commands", "/project/new-commands"]);
    });
  });

  describe("hooks merging", () => {
    it("keeps hook targeting and control fields in state", () => {
      const state = makeState({ hooks: [] });
      const entry = {
        event: "Stop",
        command: "verify",
        agents: ["claude-code"],
        async: true,
        asyncRewake: true,
        once: true,
        if: "Bash(git commit:*)",
        statusMessage: "Verifying",
      };
      mockLoadAgentfile.mockReturnValue({ hooks: [entry] });
      mockLoadState.mockReturnValue(state);

      applyAgentfile("/project", { quiet: true });

      expect(state.hooks).toEqual([
        { ...entry, type: "command", source: "agentfile", declaredBy: ["/project/Agentfile.yaml"] },
      ]);
    });

    it("updates state when only a hook control field changes", () => {
      const state = makeState({
        hooks: [{ event: "Stop", matcher: "*", type: "command", command: "verify", source: "agentfile" }],
      });
      mockLoadAgentfile.mockReturnValue({ hooks: [{ event: "Stop", command: "verify", asyncRewake: true }] });
      mockLoadState.mockReturnValue(state);

      const result = applyAgentfile("/project", { quiet: true });

      expect(result?.hooksUpdated).toBe(true);
      expect(state.hooks?.[0]?.asyncRewake).toBe(true);
    });

    it("updates state when only a hook command, prompt, or timeout changes", () => {
      const base = { event: "Stop", matcher: "*", source: "agentfile" as const };
      const cases = [
        { before: { type: "command" as const, command: "old" }, after: { command: "new" } },
        { before: { type: "prompt" as const, prompt: "old" }, after: { type: "prompt" as const, prompt: "new" } },
        { before: { type: "command" as const, command: "x", timeout: 5 }, after: { command: "x", timeout: 30 } },
      ];
      for (const { before, after } of cases) {
        const state = makeState({ hooks: [{ ...base, ...before }] });
        mockLoadAgentfile.mockReturnValue({ hooks: [{ event: "Stop", ...after }] });
        mockLoadState.mockReturnValue(state);

        const result = applyAgentfile("/project", { quiet: true });

        expect(result?.hooksUpdated).toBe(true);
        expect(state.hooks?.[0]).toMatchObject(after);
      }
    });

    it("adds hooks from Agentfile", () => {
      const state = makeState({ hooks: [] });
      mockLoadAgentfile.mockReturnValue({
        hooks: [{ event: "pre-commit", command: "lint" }],
      });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);

      const result = applyAgentfile("/project");
      expect(result?.hooksUpdated).toBe(true);
    });

    it("detects no change when hooks match", () => {
      const existingHooks = [
        {
          event: "pre-commit",
          matcher: "*",
          type: "command" as const,
          command: "lint",
          source: "agentfile" as const,
          declaredBy: ["/project/Agentfile.yaml"],
        },
      ];
      const state = makeState({ hooks: existingHooks });
      mockExistsSync.mockReturnValue(true);
      mockLoadAgentfile.mockReturnValue({
        hooks: [{ event: "pre-commit", command: "lint" }],
      });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);

      const result = applyAgentfile("/project");
      expect(result?.hooksUpdated).toBe(false);
    });
  });

  describe("recommended flag", () => {
    it("passes through recommended flag", () => {
      const state = makeState();
      mockLoadAgentfile.mockReturnValue({ recommended: true });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);

      const result = applyAgentfile("/project");
      expect(result?.recommendedRequested).toBe(true);
    });

    it("defaults recommended to false", () => {
      const state = makeState();
      mockLoadAgentfile.mockReturnValue({});
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);

      const result = applyAgentfile("/project");
      expect(result?.recommendedRequested).toBe(false);
    });
  });

  describe("state persistence", () => {
    it("does not save state when nothing changed", () => {
      const state = makeState();
      mockLoadAgentfile.mockReturnValue({});
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);

      applyAgentfile("/project");
      expect(mockSaveState).not.toHaveBeenCalled();
    });

    it("saves state when servers are added", () => {
      const state = makeState();
      mockLoadAgentfile.mockReturnValue({ mcp: ["server"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([makeServer("server")]);

      applyAgentfile("/project");
      expect(mockSaveState).toHaveBeenCalledWith(state);
    });

    it("dry-run previews state and rules changes without saving or writing", () => {
      const state = makeState({ sources: [], commandSourceDirs: [], agentSourceDirs: [], hooks: [] });
      mockLoadAgentfile.mockReturnValue({
        sources: ["./skills"],
        commands: ["./commands"],
        agents: ["./agents"],
        rules: "Project rules",
        hooks: [{ event: "PreToolUse", command: "echo hi" }],
      });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);
      mockExistsSync.mockReturnValue(false);

      const result = applyAgentfile("/project", { dryRun: true });

      expect(result?.sourcesAdded).toContain("/project/skills");
      expect(result?.commandDirsAdded).toHaveLength(1);
      expect(result?.agentDirsAdded).toHaveLength(1);
      expect(result?.rulesUpdated).toBe(true);
      expect(result?.hooksUpdated).toBe(true);
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining("Agentfile preview"));
      expect(mockSaveState).not.toHaveBeenCalled();
      expect(mockWriteFileSync).not.toHaveBeenCalled();
      expect(state.sources).toHaveLength(0);
      expect(state.commandSourceDirs).toHaveLength(0);
      expect(state.agentSourceDirs).toHaveLength(0);
      expect(state.hooks).toHaveLength(0);
    });

    it("dry-run previews existing server updates without mutating loaded state", () => {
      const existingServer = makeServer("srv");
      const state = makeState({ mcpServers: [existingServer] });
      mockLoadAgentfile.mockReturnValue({ mcp: ["srv"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([{ ...existingServer, args: ["new"] }]);

      const result = applyAgentfile("/project", { dryRun: true });

      expect(result?.serversUpdated).toContain("srv");
      expect(state.mcpServers?.[0].args).toEqual(["srv"]);
      expect(mockSaveState).not.toHaveBeenCalled();
    });

    it("dry-run can apply into a caller-provided virtual state", () => {
      const persistedState = makeState({ mcpServers: [] });
      const virtualState = makeState({ mcpServers: [] });
      mockLoadAgentfile.mockReturnValue({ mcp: ["virtual"] });
      mockLoadState.mockReturnValue(persistedState);
      mockResolveAgentfileMcp.mockReturnValue([makeServer("virtual")]);

      const result = applyAgentfile("/project", { dryRun: true, stateOverride: virtualState });

      expect(result?.serversAdded).toContain("virtual");
      expect(virtualState.mcpServers?.map((server) => server.name)).toContain("virtual");
      expect(persistedState.mcpServers).toEqual([]);
      expect(mockLoadState).not.toHaveBeenCalled();
      expect(mockSaveState).not.toHaveBeenCalled();
    });
  });

  describe("excludeAgents", () => {
    it("restores only previously detected agents when their last exclusion is removed", () => {
      const state = makeState({
        agents: [
          { name: "kimi-cli", detected: true, skillsDir: "kimi/skills" },
          { name: "kiro", detected: false, skillsDir: "kiro/skills" },
        ],
      });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);
      mockLoadAgentfile.mockReturnValue({ excludeAgents: ["kimi-cli", "kiro"] });
      applyAgentfile("/project");
      expect(state.agents[0].detected).toBe(false);
      const saved = structuredClone(state);
      mockExistsSync.mockImplementation((path) => path === "/project");
      mockLoadState.mockReturnValue(saved);
      mockLoadAgentfile.mockReturnValue({});
      applyAgentfile("/other");
      expect(saved.agents[0].detected).toBe(false);
      mockSaveState.mockClear();
      applyAgentfile("/project");
      expect(saved.agents.map((a) => a.detected)).toEqual([true, false]);
      expect(mockSaveState).toHaveBeenCalledWith(saved);
    });

    it("flips detected: false on state.agents whose name appears in excludeAgents", () => {
      const state = makeState({
        agents: [
          { name: "claude-code", detected: true, skillsDir: "~/.claude/skills" },
          { name: "augment", detected: true, skillsDir: "~/.augment/skills" },
          { name: "kiro", detected: true, skillsDir: "~/.kiro/skills" },
          { name: "codex", detected: true, skillsDir: "~/.codex/skills" },
        ] as AgentBrewState["agents"],
      });
      mockLoadAgentfile.mockReturnValue({ excludeAgents: ["augment", "kiro"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);

      const result = applyAgentfile("/project");

      expect(result?.excludedAgents).toEqual(["augment", "kiro"]);
      expect(state.agents.find((a) => a.name === "claude-code")?.detected).toBe(true);
      expect(state.agents.find((a) => a.name === "augment")?.detected).toBe(false);
      expect(state.agents.find((a) => a.name === "kiro")?.detected).toBe(false);
      expect(state.agents.find((a) => a.name === "codex")?.detected).toBe(true);
    });

    it("returns empty excludedAgents when none of the excludes were previously detected", () => {
      const state = makeState({
        agents: [
          { name: "claude-code", detected: true, skillsDir: "~/.claude/skills" },
          { name: "augment", detected: false, skillsDir: "~/.augment/skills" },
        ] as AgentBrewState["agents"],
      });
      mockLoadAgentfile.mockReturnValue({ excludeAgents: ["augment"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);

      const result = applyAgentfile("/project");

      // augment was already detected: false, so no flip happened
      expect(result?.excludedAgents).toEqual([]);
    });

    it("ignores excludeAgents names that don't exist in state.agents", () => {
      const state = makeState({
        agents: [{ name: "claude-code", detected: true, skillsDir: "~/.claude/skills" }] as AgentBrewState["agents"],
      });
      mockLoadAgentfile.mockReturnValue({ excludeAgents: ["nonexistent-agent"] });
      mockLoadState.mockReturnValue(state);
      mockResolveAgentfileMcp.mockReturnValue([]);

      const result = applyAgentfile("/project");

      expect(result?.excludedAgents).toEqual([]);
      expect(state.agents[0]?.detected).toBe(true);
    });
  });
});

describe("shared rule owners", () => {
  const shared = "Run tests first.";
  const first = "Check the diff.";
  const last = "Keep edits small.";
  const a = [first, shared].join("\n");
  const b = [shared, last].join("\n");

  function fixture(left = a, right = b) {
    let content = "";
    function sync(id: string, rules: string) {
      const merged = mergeRulesIntoSharedContent(content, rules, id);
      const clean = dedupeSharedRulesContent(merged.content);
      content = clean.content;
      return { content, changed: merged.changed || clean.removedCount > 0 };
    }
    sync("a", left);
    const initial = sync("b", right).content;
    return { initial, sync };
  }

  it("reports no change on repeat and keeps one copy within the original budget", () => {
    const { initial, sync } = fixture();
    const baseline = `<!-- agentfile-rules: a -->\n${a}\n<!-- /agentfile-rules: a -->\n\n<!-- agentfile-rules: b -->\n${last}\n<!-- /agentfile-rules: b -->\n`;
    process.stdout.write(
      `Shared rules bytes: ${Buffer.byteLength(baseline)} before, ${Buffer.byteLength(initial)} after\n`,
    );
    expect(Buffer.byteLength(initial)).toBeLessThanOrEqual(Buffer.byteLength(baseline));
    expect(initial.split(shared)).toHaveLength(2);
    expect(sync("b", b)).toEqual({ content: initial, changed: false });
    expect(sync("a", a)).toEqual({ content: initial, changed: false });
  });

  it("keeps an all-duplicate owner stable", () => {
    const { initial, sync } = fixture(a, shared);
    expect(sync("b", shared)).toEqual({ content: initial, changed: false });
  });

  it("is stable for every nonempty subset of a small rule list", () => {
    const list = (mask: number) => [first, shared, last].filter((_, i) => mask & (1 << i)).join("\n");
    for (let i = 1; i < 8; i++) {
      for (let j = 1; j < 8; j++) {
        const { initial, sync } = fixture(list(i), list(j));
        expect(sync("a", list(i))).toEqual({ content: initial, changed: false });
        expect(sync("b", list(j))).toEqual({ content: initial, changed: false });
      }
    }
  });
});
