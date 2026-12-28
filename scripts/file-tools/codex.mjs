import { tasks } from "./tasks.mjs";

const arms = ["default", "no-mcp", "minimal"];
export const codexPlan = [1, 2, 3].flatMap((repeat) =>
  tasks.flatMap(([task], i) => arms.map((_, j) => ({ task, tools: arms[(i + j + repeat - 1) % arms.length], repeat }))),
);

export function codexArgs(tools) {
  if (!arms.includes(tools)) throw Error("Unknown Codex arm");
  const args = [
    "exec",
    "--ephemeral",
    "--json",
    "-s",
    "workspace-write",
    "-m",
    "gpt-6.3-astra",
    "-c",
    "model_reasoning_effort=medium",
    "--disable",
    "hooks",
    "--disable",
    "memories",
    "--enable",
    "skip_host_skill_discovery",
    "-c",
    "project_doc_max_bytes=0",
  ];
  if (tools !== "default") args.push("--ignore-user-config", "--disable", "apps", "--disable", "plugins");
  if (tools === "minimal") {
    args.push("-c", 'web_search="disabled"', "-c", "skills.bundled.enabled=false");
    for (const key of ["view_image", "image_generation", "multi_agent", "multi_agent_v2", "sleep_tool", "tool_suggest"])
      args.push("--disable", key);
  }
  return args;
}

export function codexUsage(usage, steps) {
  const { input_tokens: input, cached_input_tokens: cacheReads, output_tokens: output } = usage ?? {};
  if (![input, cacheReads, output, steps].every((n) => Number.isSafeInteger(n) && n >= 0) || cacheReads > input)
    throw Error("Invalid Codex usage");
  return { input, cacheReads, output, steps };
}

function acceptEvent(state, event) {
  switch (event.type) {
    case "thread.started":
      if (state.session || !event.thread_id) throw Error("Invalid Codex thread");
      state.session = event.thread_id;
      break;
    case "turn.started":
      if (!state.session || state.started) throw Error("Unexpected Codex turn");
      state.started = true;
      break;
    case "item.completed":
      // The CLI reports feature warnings before the turn starts.
      if (!state.started) break;
      if (event.item.type === "error") throw Error("Codex item failed");
      if (event.item.type !== "reasoning") state.steps++;
      break;
    case "turn.completed":
      if (!state.steps) throw Error("Incomplete Codex turn");
      state.result = { session_id: state.session, ...codexUsage(event.usage, state.steps) };
      break;
    case "turn.failed":
    case "error":
      throw Error("Codex turn failed");
  }
}

export async function parseCodex(lines) {
  const state = { steps: 0 };
  for await (const line of lines) {
    if (state.result) throw Error("Unexpected event after Codex turn");
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      throw Error("Invalid Codex stream");
    }
    acceptEvent(state, event);
  }
  if (!state.result) throw Error("Missing Codex result");
  return state.result;
}
