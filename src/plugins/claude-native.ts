/**
 * Native Claude Code output (issue #208, step 8).
 *
 * Each active plugin becomes a Claude Code plugin in a local marketplace at
 * `~/.local/share/agentbrew/claude-marketplace`. User settings get the
 * marketplace in `extraKnownMarketplaces` and the plugins in
 * `enabledPlugins`. This runs side by side with file rendering: skills and
 * commands still deploy as files, while the native plugin carries the
 * plugin's hooks and a SessionStart hook that loads repo-scoped rules via
 * `agentbrew plugin rules`. agentbrew never writes system policy; `plugin
 * policy` prints a managed-settings fragment for admins.
 */
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { sync as writeFileSync } from "write-file-atomic";
import { hasRecordedEmptyPluginInventory, readLock, readStoredLock } from "../lock.js";
import {
  certifyFullNativeOutput,
  type NativeFacet,
  nativePluginEntry,
  planNativeSettingsCheck,
  publishSelectedNativePlugins,
  verifyFullNativeHookCopyMask,
  withNativeFullSignerFence,
  withPinnedManifest,
} from "./claude-native-selected.js";
import { type ActivePlugin, activePlugins } from "./contributions.js";
import { launcherPath, readPluginMcpServers, renderLauncher } from "./mcp-launcher.js";
import { withNativePublicationLock } from "./native-publication-lock.js";

export const MARKETPLACE_NAME = "agentbrew-plugins";

export function marketplaceDir(): string {
  return join(homedir(), ".local", "share", "agentbrew", "claude-marketplace");
}

function claudeSettingsPath(): string {
  return join(homedir(), ".claude", "settings.json");
}

const RULES_HOOK = {
  hooks: [{ type: "command", command: 'agentbrew plugin rules --agent claude-code --cwd "$CLAUDE_PROJECT_DIR"' }],
};

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** Copy the plugin's hooks folder and add the rules SessionStart hook. */
function emitHooks(plugin: ActivePlugin, root: string): void {
  const rel = plugin.manifest.contributes?.hooks;
  let hooks: Record<string, unknown[]> = {};
  if (typeof rel === "string" && existsSync(join(plugin.dir, rel))) {
    cpSync(dirname(join(plugin.dir, rel)), join(root, "hooks"), { recursive: true });
    hooks =
      (JSON.parse(readFileSync(join(plugin.dir, rel), "utf-8")) as { hooks?: Record<string, unknown[]> }).hooks ?? {};
  }
  hooks.SessionStart = [...(hooks.SessionStart ?? []), RULES_HOOK];
  writeJson(join(root, "hooks", "hooks.json"), { hooks });
}

/** Launchers for the plugin's MCP servers, named in `.mcp.json` (no secret values). */
function emitMcp(plugin: ActivePlugin, root: string, hadMcp: boolean): void {
  const servers = readPluginMcpServers(plugin.dir, plugin.manifest);
  if (servers.length === 0) return;
  const mcpServers: Record<string, { command: string; args: string[] }> = {};
  for (const server of servers) {
    const missing = hadMcp && !existsSync(launcherPath(plugin.entry.name, server.name));
    mcpServers[server.name] = { command: renderLauncher(plugin.entry.name, server), args: [] };
    if (missing) console.log(`Restored the ${server.name} launcher.`);
  }
  writeJson(join(root, ".mcp.json"), { mcpServers });
}

/** Drop launchers of plugins or servers that are gone. */
function pruneLaunchers(keep: Set<string>): void {
  const dir = dirname(launcherPath("x", "y"));
  if (!existsSync(dir)) return;
  for (const file of readdirSync(dir)) if (!keep.has(join(dir, file))) rmSync(join(dir, file), { force: true });
}

function emitPlugin(plugin: ActivePlugin): { name: string; source: string; version: string; description: string } {
  const entry = nativePluginEntry(plugin);
  const { source, ...envelope } = entry;
  const root = join(marketplaceDir(), source);
  const hadMcp = existsSync(join(root, ".mcp.json"));
  rmSync(root, { recursive: true, force: true });
  writeJson(join(root, ".claude-plugin", "plugin.json"), envelope);
  emitHooks(plugin, root);
  emitMcp(plugin, root, hadMcp);
  return entry;
}

function readSettings(): Record<string, unknown> | undefined {
  const path = claudeSettingsPath();
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
}

/** Set our marketplace and enabled plugins; drop stale entries we own. Other keys stay. */
function updateSettings(names: string[], preserveDisabled = false): void {
  const current = readSettings();
  if (!current && names.length === 0) return;
  const settings = current ?? {};
  const markets = { ...((settings.extraKnownMarketplaces as Record<string, unknown>) ?? {}) };
  const previous = (settings.enabledPlugins as Record<string, boolean>) ?? {};
  const enabled = { ...previous };
  for (const key of Object.keys(enabled)) if (key.endsWith(`@${MARKETPLACE_NAME}`)) delete enabled[key];
  delete markets[MARKETPLACE_NAME];
  if (names.length > 0) {
    markets[MARKETPLACE_NAME] = { source: { source: "directory", path: marketplaceDir() } };
    for (const name of names) {
      const key = `${name}@${MARKETPLACE_NAME}`;
      enabled[key] = !preserveDisabled || previous[key] !== false;
    }
  }
  settings.extraKnownMarketplaces = markets;
  settings.enabledPlugins = enabled;
  if (Object.keys(markets).length === 0) delete settings.extraKnownMarketplaces;
  if (Object.keys(enabled).length === 0) delete settings.enabledPlugins;
  writeJson(claudeSettingsPath(), settings);
}

const supportsSignerFence = process.platform === "darwin" || process.platform === "linux";

/** Only a plugin without contributed hooks can leave linked settings untouched. */
function skipSettingsForRemoval(name: string): boolean {
  const entry = readLock().plugins?.find((plugin) => plugin.name === name);
  if (!entry) return false; // Let removePlugin report the missing registration.
  const path = claudeSettingsPath();
  try {
    planNativeSettingsCheck(path);
    return false;
  } catch {
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (file?.isSymbolicLink() || (file?.isFile() && file.nlink > 1)) {
      const [plugin] = activePlugins([entry]);
      if (plugin && !withPinnedManifest(plugin).manifest.contributes?.hooks) return true;
    }
    throw new Error(`Removal stopped before changing ${name}. Check the settings file.`);
  }
}

/** Keep the installed pin and its full publication under the same owner. */
export function publishPluginChange<T>(apply: () => T, options: { discard?: () => void; removing?: string } = {}): T {
  if (!supportsSignerFence) {
    const result = apply();
    publishNative(activePlugins());
    return result;
  }
  let admitted = false;
  try {
    return withNativePublicationLock((beginMutation) => {
      admitted = true;
      const skipSettings = options.removing !== undefined && skipSettingsForRemoval(options.removing);
      const result = apply();
      publishCertified(beginMutation, skipSettings);
      return result;
    });
  } finally {
    if (!admitted) options.discard?.();
  }
}

function publishCertified(beginMutation: () => void, skipSettings = false): void {
  const plugins = activePlugins();
  withNativeFullSignerFence(plugins, (assertLock) =>
    publishNative(plugins, { beginMutation, assertLock }, skipSettings),
  );
}

/** Regenerate the local marketplace and settings from the active plugins. */
export function emitClaudeNative(options?: {
  modules?: readonly NativeFacet[];
  /** Refresh privacy patterns while plugin commands cannot change the pin. */
  prepare?: () => void;
  certifyFullOutput?: boolean;
  skipSettings?: boolean;
  skipEmptyPublication?: boolean;
}): void {
  const modules = options?.modules;
  if (!supportsSignerFence && (modules || options?.certifyFullOutput)) {
    options?.prepare?.();
    if (!modules) publishNative(activePlugins(), undefined, options.skipSettings);
    else if (activePlugins().length) throw new Error("Selected native plugin publication needs macOS or Linux.");
    return;
  }
  if (modules) {
    withNativePublicationLock((beginMutation) => {
      options?.prepare?.();
      publishSelectedNativePlugins(activePlugins(), modules, {
        marketplace: marketplaceDir(),
        name: MARKETPLACE_NAME,
        rulesHook: RULES_HOOK,
        beginMutation,
      });
    });
    return;
  }
  if (options?.certifyFullOutput) {
    withNativePublicationLock((beginMutation) => {
      options?.prepare?.();
      publishCertified(beginMutation, options.skipSettings);
    });
    return;
  }
  if (options?.skipEmptyPublication) {
    const lock = readStoredLock();
    if (hasRecordedEmptyPluginInventory(lock)) return;
    publishNative(activePlugins(lock?.plugins ?? []));
    return;
  }
  publishNative(activePlugins());
}

function publishNative(
  plugins: readonly ActivePlugin[],
  certification?: { beginMutation: () => void; assertLock: () => void },
  skipSettings = false,
): void {
  const checkSettings = certification && !skipSettings && planNativeSettingsCheck(claudeSettingsPath());
  const hookCopyMask = certification ? verifyFullNativeHookCopyMask(plugins) : 0;
  certification?.assertLock();
  certification?.beginMutation();
  const entries = plugins.map(emitPlugin);
  pruneLaunchers(
    new Set(
      plugins.flatMap((p) => readPluginMcpServers(p.dir, p.manifest).map((s) => launcherPath(p.entry.name, s.name))),
    ),
  );
  const pluginsDir = join(marketplaceDir(), "plugins");
  if (existsSync(pluginsDir)) {
    const keep = new Set(entries.map((e) => e.name));
    for (const dir of readdirSync(pluginsDir))
      if (!keep.has(dir)) rmSync(join(pluginsDir, dir), { recursive: true, force: true });
  }
  if (entries.length > 0) {
    writeJson(join(marketplaceDir(), ".claude-plugin", "marketplace.json"), {
      name: MARKETPLACE_NAME,
      owner: { name: "agentbrew" },
      plugins: entries,
    });
  } else {
    rmSync(marketplaceDir(), { recursive: true, force: true });
  }
  const names = entries.map((entry) => entry.name);
  if (certification) {
    certifyFullNativeOutput(
      plugins,
      { marketplace: marketplaceDir(), name: MARKETPLACE_NAME, rulesHook: RULES_HOOK, hookCopyMask },
      {
        assertLock: certification.assertLock,
        applySettings: () => {
          if (!checkSettings) return;
          checkSettings();
          updateSettings(names, true);
        },
      },
    );
    return;
  }
  if (!skipSettings) updateSettings(names);
}

export interface PolicyFragment {
  extraKnownMarketplaces: Record<string, { source: { source: string; path: string } }>;
  enabledPlugins: Record<string, boolean>;
  strictKnownMarketplaces: Array<{ source: string; path: string }>;
  strictPluginOnlyCustomization?: true;
}

/**
 * A managed-settings fragment for admins. It always allowlists the
 * marketplace; `strict` adds `strictPluginOnlyCustomization`, which Claude
 * Code only makes safe together with that allowlist.
 */
export function policyFragment(name: string, options: { strict: boolean }): PolicyFragment {
  if (!activePlugins().some((p) => p.entry.name === name)) throw new Error(`Plugin "${name}" is not installed.`);
  const source = { source: "directory", path: marketplaceDir() };
  return {
    extraKnownMarketplaces: { [MARKETPLACE_NAME]: { source } },
    enabledPlugins: { [`${name}@${MARKETPLACE_NAME}`]: true },
    strictKnownMarketplaces: [source],
    ...(options.strict ? { strictPluginOnlyCustomization: true as const } : {}),
  };
}
