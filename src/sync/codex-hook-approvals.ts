import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

function advisory(count: number | null, names: string[], detail: string) {
  return { name: "codex_hook_approvals", severity: "advisory", ok: count === 0, count, names, detail };
}

function unavailable(reason: string) {
  return advisory(null, [], `Codex hooks not checked: ${reason}.`);
}

// Only display a script basename. Commands can contain paths, arguments and shell code.
function scriptName(command: unknown): string {
  if (typeof command !== "string") return "unnamed hook";
  const script = command.match(/(?:^|[\s/"'])([\w.-]+\.(?:sh|bash|zsh|py|js|mjs|ts|rb))(?=["'\s;]|$)/u);
  return script?.[1] ?? "unnamed hook";
}

function summarize(data: unknown, cwd: string) {
  if (!Array.isArray(data) || data.length !== 1 || data[0]?.cwd !== cwd || !Array.isArray(data[0].hooks))
    return unavailable("invalid hooks/list response");
  const { hooks, errors } = data[0];
  if (!Array.isArray(errors) || errors.length) return unavailable("Codex could not load hooks");
  const names: string[] = [];
  for (const hook of hooks) {
    if (typeof hook?.enabled !== "boolean") return unavailable("missing hook status");
    if (!hook.enabled) continue;
    if (typeof hook.trustStatus !== "string") return unavailable("missing trust status");
    if (hook.trustStatus !== "trusted" && hook.trustStatus !== "managed") names.push(scriptName(hook.command));
  }
  const detail = names.length
    ? `Codex hooks awaiting review: ${names.length} (${names.join(", ")}). Open codex, type /hooks and choose "Review hooks".`
    : "Codex hooks awaiting review: 0.";
  return advisory(names.length, names, detail);
}

function requestFailure(code: unknown) {
  return unavailable(code === -32601 ? "method unsupported" : "Codex request failed");
}

function parseReply(line: string) {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

function startServer(executable: string, detached: boolean) {
  try {
    return spawn(executable, ["app-server"], { detached, stdio: ["pipe", "pipe", "ignore"] });
  } catch {
    return undefined;
  }
}

/** One read-only request per invocation. Wait for close even when startup fails. */
export async function checkCodexHookApprovals(
  executable = process.env.VITEST ? "" : "codex",
  timeoutMs = 3000,
): Promise<ReturnType<typeof advisory>> {
  if (!executable) return unavailable("no test executable");
  const cwd = process.cwd();
  const grouped = process.platform !== "win32";
  const child = startServer(executable, grouped);
  if (!child) return unavailable("cannot start Codex");
  return new Promise((resolve) => {
    const lines = child.stdout ? createInterface({ input: child.stdout }) : undefined;
    let outcome: ReturnType<typeof advisory> | undefined;
    const timer = setTimeout(() => finish(unavailable("timed out")), timeoutMs);
    const finish = (result: ReturnType<typeof advisory>) => {
      if (outcome) return;
      outcome = result;
      lines?.off("line", handleLine);
      lines?.close();
      // A failed spawn can leave no PID. Never signal the caller's process group.
      if (!child.pid) return;
      if (grouped) {
        try {
          process.kill(-child.pid, "SIGKILL");
          return;
        } catch {
          // The launcher may already have exited.
        }
      }
      child.kill("SIGKILL");
    };
    child.on("close", () => {
      clearTimeout(timer);
      resolve(outcome ?? unavailable("Codex exited before replying"));
    });
    child.on("error", (error: NodeJS.ErrnoException) =>
      finish(unavailable(error.code === "ENOENT" ? "codex not found" : "cannot start Codex")),
    );
    if (!lines) return finish(unavailable(child.pid ? "Codex stdout unavailable" : "cannot start Codex"));
    child.stdin.on("error", () => finish(unavailable("Codex closed its input")));
    const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
    let id = 1;
    function handleLine(line: string) {
      const reply = parseReply(line);
      if (!reply) return finish(unavailable("invalid Codex reply"));
      if (reply.id !== id) return;
      if (reply.error) return finish(requestFailure(reply.error.code));
      if (!reply.result) return finish(unavailable("missing Codex result"));
      if (id === 2) return finish(summarize(reply.result.data, cwd));

      send({ method: "initialized" });
      id = 2;
      send({ id, method: "hooks/list", params: { cwds: [cwd] } });
    }
    lines.on("line", handleLine);
    send({
      id,
      method: "initialize",
      params: { clientInfo: { name: "agentbrew", version: "1" }, capabilities: { experimentalApi: true } },
    });
  });
}
