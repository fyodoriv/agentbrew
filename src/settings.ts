import { existsSync, readFileSync } from "node:fs";
import { loadAgentDefinitions } from "./core/agents.js";
import { PUBLISH_CONFIG_PATH as publishConfig } from "./paths.js";
import { defaultState, getStatePath, invalidateState, loadState, saveState } from "./state.js";
import type { AgentBrewState } from "./types.js";

/** One machine-local setting: its key in state.yaml, default, allowed values, and effect. */
interface Setting {
  key: keyof AgentBrewState;
  default: string;
  allowed: readonly string[];
  /** Free-text settings only (`allowed` is empty): the check a value must pass, and one valid example. */
  accepts?: (value: string) => boolean;
  example?: string;
  /** What each value does, in one line. */
  help: string;
  /** When a new value takes effect. */
  appliesOn: string;
}

/** A provider model id. It reaches a command line, so it never starts with `-`. */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,79}$/;
const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const NEXT_WORKER = "the next worker a skill or script starts";

/** Orca's id for an agent is its agents.yaml name without the `-code` or `-cli` suffix. */
function isAgentList(value: string): boolean {
  const known = new Set(loadAgentDefinitions().map((agent) => agent.name.replace(/-(code|cli)$/, "")));
  const ids = value.split(",");
  return new Set(ids).size === ids.length && ids.every((id) => known.has(id));
}

function isWatchLimit(key: string): boolean {
  return key === "stuckWorkingMinutes" || key === "stuckBackgroundMinutes";
}

function stuckSetting(
  key: "stuckWorkingMinutes" | "stuckBackgroundMinutes" | "stuckQueuedMinutes" | "stuckMaxAgeDays",
  value: string,
  help: string,
): Setting {
  const watch = isWatchLimit(key);
  const accepts = (input: string) =>
    /^[1-9][0-9]{0,3}$/.test(input) && (!watch || (Number(input) >= 5 && Number(input) <= 720));
  return {
    key,
    default: value,
    allowed: [],
    accepts,
    example: value,
    help,
    appliesOn: watch ? "the next watch or stuck list" : "the next stuck list",
  };
}

function modelSetting(key: "plannerModel" | "implementerModel", model: string, help: string): Setting {
  const accepts = (value: string) => MODEL_ID.test(value);
  return { key, default: model, allowed: [], accepts, example: model, help, appliesOn: NEXT_WORKER };
}

/**
 * Settings that people and agents can change. Each value lives in
 * `~/.config/agentbrew/state.yaml`; a key absent there uses its default.
 * `agentbrew config` prints this table with each value's source, and
 * `agentbrew config set <key> <value>` validates and saves one value, so
 * people and agents never edit state.yaml by hand.
 */
export const SETTINGS: readonly Setting[] = [
  {
    key: "scheduledRepairQueue",
    default: "direct",
    allowed: ["direct", "heavy-run"],
    help: "macOS repair: direct runs immediately; heavy-run waits for the active Dotfiles machine queue.",
    appliesOn: "the next auto-sync install or repair of the macOS job",
  },
  {
    key: "claudePermissions",
    default: "manage",
    allowed: ["manage", "keep"],
    help: "manage: sync turns Claude Code permission prompts off. keep: sync leaves your permission settings alone.",
    appliesOn: "the next `agentbrew sync` (keep does not undo what an earlier sync wrote)",
  },
  {
    key: "skillInstallMode",
    default: "auto",
    allowed: ["auto", "delegate", "native"],
    help: "How remote skill sources install. native skips the skills CLI (offline, or a proxy blocks it).",
    appliesOn: "the next `agentbrew install <source>`",
  },
  {
    key: "workMachinePickup",
    default: "off",
    allowed: ["off", "on"],
    help: "on: the scheduled repair starts one Orca worker for each new from-work-machine issue you filed. Never on a corporate machine.",
    appliesOn: "the next scheduled repair (needs the auto-sync job and the quota-sprint skill)",
  },
  {
    key: "workMachinePickupWorkers",
    default: "2",
    allowed: ["1", "2", "3", "4", "5", "6"],
    help: "How many work-machine pickup workers run at a time.",
    appliesOn: "the next scheduled repair",
  },
  {
    key: "autoRepair",
    default: "on",
    allowed: ["on", "off"],
    help: "on: init installs the drift-repair job and agentbrew proposes it when missing. off: neither does.",
    appliesOn: "the next `agentbrew` and `agentbrew init` (off does not remove a job: agentbrew auto-sync uninstall)",
  },
  {
    key: "builtinCommands",
    default: "on",
    allowed: ["on", "off"],
    help: "on: sync deploys agentbrew's own commands (/agentbrew). off: sync removes the copies it deployed.",
    appliesOn: "the next `agentbrew sync`",
  },
  {
    key: "agentBoard",
    default: "on",
    allowed: ["on", "off"],
    help: "on: sync installs the local agent message board and shows it at session start. off: sync removes its hooks.",
    appliesOn: "the next `agentbrew sync`",
  },
  {
    key: "agentBoardPrivateDirs",
    default: "none",
    allowed: [],
    accepts: (value) => value === "none" || value.split(",").every((dir) => /^(~\/|\/)[^,\n]+$/.test(dir.trim())),
    example: "~/apps/finance,~/apps/stories",
    help: "Folders whose sessions read the agent board but cannot post to it.",
    appliesOn: "the next `agentbrew sync`",
  },
  {
    key: "hookDispatcher",
    default: "on",
    allowed: ["on", "off"],
    help: "on: sync writes one Claude Code hook command per event and matcher; it runs all that group's checks in one process. off: one command per check.",
    appliesOn: "the next `agentbrew sync`",
  },
  stuckSetting("stuckWorkingMinutes", "15", "Watch and list: minutes without output for ordinary work."),
  stuckSetting(
    "stuckBackgroundMinutes",
    "180",
    "Watch and list: minutes without output with a running background task.",
  ),
  stuckSetting("stuckQueuedMinutes", "60", "Stuck list: minutes in the heavy-run queue before a check shows."),
  stuckSetting("stuckMaxAgeDays", "7", "Stuck list: days with no update before an agent is left out."),
  modelSetting("plannerModel", "claude-opus-5-6", "Claude model for workers that plan, review and merge."),
  {
    key: "plannerEffort",
    default: "xhigh",
    allowed: EFFORTS,
    help: "Reasoning effort for plannerModel.",
    appliesOn: NEXT_WORKER,
  },
  modelSetting("implementerModel", "claude-sonnet-5-6", "Claude model for workers that write code."),
  {
    key: "implementerEffort",
    default: "medium",
    allowed: EFFORTS,
    help: "Reasoning effort for implementerModel.",
    appliesOn: NEXT_WORKER,
  },
  {
    key: "implementerAgents",
    default: "claude,kimi,codex",
    allowed: [],
    accepts: isAgentList,
    example: "claude,kimi,codex",
    help: "Agents that write code, in order. Kimi and Codex keep the model from their own config.",
    appliesOn: NEXT_WORKER,
  },
];

/** True when the user turned agentbrew's built-in commands off (`builtinCommands: off`). */
export function builtinCommandsOff(state: AgentBrewState | undefined = loadState()): boolean {
  return state?.builtinCommands === "off";
}

const repairAnswers = new Map<string, "on" | "off">([
  ["on", "on"],
  ["true", "on"],
  ["yes", "on"],
  ["off", "off"],
  ["false", "off"],
  ["no", "off"],
]);

// Module scope spans one CLI run, including any reloads of the settings file.
let warnedUnknownRepair = false;

/** The installer reads this same choice through config --json. */
function savedAutoRepair(value: unknown): "on" | "off" | undefined {
  if (value == null) return undefined;
  if (typeof value === "string" || typeof value === "boolean") {
    const answer = String(value).trim().toLowerCase();
    if (!answer) return undefined;
    const choice = repairAnswers.get(answer);
    if (choice) return choice;
  }
  if (!warnedUnknownRepair) {
    warnedUnknownRepair = true;
    const label = typeof value === "object" ? "non-scalar value" : JSON.stringify(value);
    console.error(`Unknown autoRepair value ${label}. Using off. To save it, run agentbrew config set autoRepair off.`);
  }
  return "off";
}

export function autoRepairOptedOut(state: AgentBrewState | undefined = loadState()): boolean {
  return process.env.AGENTBREW_NO_AUTO_SYNC === "1" || savedAutoRepair(state?.autoRepair) === "off";
}

/** One row of `agentbrew config`: the value in effect and where it came from. */
export interface SettingRow {
  key: string;
  value: string;
  source: "default" | "state.yaml" | "publish.conf";
  default: string;
  allowed: readonly string[];
  /** Set for free-text settings, where `allowed` is empty. */
  example?: string;
  help: string;
}

export type SetSettingResult =
  | { ok: true; row: SettingRow; appliesOn: string; path: string }
  | { ok: false; error: string; hint: string };

function watchValue(setting: Setting, value: unknown): string {
  if ((typeof value === "string" || typeof value === "number") && setting.accepts?.(String(value)))
    return String(value);
  console.error(`${setting.key} must be 5 to 720 minutes. Using the default of ${setting.default} minutes.`);
  return setting.default;
}

function rowFor(setting: Setting, state: AgentBrewState | undefined): SettingRow {
  const stored = setting.key === "autoRepair" ? savedAutoRepair(state?.autoRepair) : state?.[setting.key];
  const value = isWatchLimit(setting.key) ? watchValue(setting, stored) : stored;
  const isSet = typeof value === "string" && value === String(stored);
  return {
    key: setting.key,
    value: isSet ? value : setting.default,
    source: isSet ? "state.yaml" : "default",
    default: setting.default,
    allowed: setting.allowed,
    example: setting.example,
    help: setting.help,
  };
}

// Machine policy is read-only here. An agent can write state.yaml and run config set.
const publishKeys = {
  issueOnly: "Hosts or owners that allow only issue creation and comments.",
  askFirst: "Repositories that need approval once per session.",
};

function publishSettings(contents: string): SettingRow[] {
  return Object.entries(publishKeys).map(([key, description]) => {
    const values = contents
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith(`${key}=`))
      .flatMap((line) => line.slice(key.length + 1).split(","))
      .map((value) => value.trim())
      .filter(Boolean);
    return {
      key,
      value: values.join(",") || "none",
      source: values.length ? "publish.conf" : "default",
      default: "none",
      allowed: ["administrator only"],
      help: `${description} An administrator edits ${publishConfig}.`,
    };
  });
}

/** Every setting with the value in effect and its source. */
export function listSettings(state: AgentBrewState | undefined = loadState()): SettingRow[] {
  let policy = "";
  try {
    policy = readFileSync(publishConfig, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(`Cannot read ${publishConfig}. Ask the administrator to check the file and its permissions.`);
      process.exitCode = 1;
      return [];
    }
  }
  return [...SETTINGS.map((setting) => rowFor(setting, state)), ...publishSettings(policy)];
}

/**
 * Validate one setting and save it to state.yaml. Refuses an unknown key, a
 * value the setting does not accept, and a state.yaml that exists but cannot be
 * read (saving over it would lose the rest of the file).
 */
export function setSetting(key: string, input: string | undefined): SetSettingResult {
  if (Object.hasOwn(publishKeys, key) || key === "approve") {
    return { ok: false, error: "Only an administrator can change publish settings.", hint: publishConfig };
  }
  const setting = SETTINGS.find((s) => s.key === key);
  if (!setting) {
    return {
      ok: false,
      error: `Unknown setting: ${key}`,
      hint: `Settings: ${SETTINGS.map((s) => s.key).join(", ")}. See them with \`agentbrew config\`.`,
    };
  }
  const value = isWatchLimit(key) ? watchValue(setting, input) : input;
  if (value === undefined || !(setting.accepts?.(value) ?? setting.allowed.includes(value))) {
    const expected = setting.example
      ? `Expected a value like ${setting.example}`
      : `Allowed values: ${setting.allowed.join(", ")}`;
    return {
      ok: false,
      error: `Invalid value for ${key}: ${value}`,
      hint: `${expected} (default: ${setting.default}).`,
    };
  }
  const path = getStatePath();
  const state = loadState();
  if (!state && existsSync(path)) {
    return {
      ok: false,
      error: `Cannot read ${path}, so the setting was not saved.`,
      hint: "Fix the file, or run `agentbrew init --force` to reset it.",
    };
  }
  // A missing state.yaml gets a default one; `agentbrew init` keeps the setting later.
  saveState({ ...(state ?? defaultState()), [setting.key]: value } as AgentBrewState);
  // Read the file back: saveState reports a failed write but does not throw.
  invalidateState();
  const saved = loadState();
  if (saved?.[setting.key] !== value) {
    return { ok: false, error: `Could not save ${key} to ${path}.`, hint: "Check disk space and file permissions." };
  }
  return { ok: true, row: rowFor(setting, saved), appliesOn: setting.appliesOn, path };
}
