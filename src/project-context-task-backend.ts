import { isAbsolute } from "node:path";
import { declaredTaskBackend, resolveTaskBackend } from "./core/task-backend.js";

const repo = process.argv[2];
// `--declared` answers "none" for a repo without a declaration, instead of the default backend.
const declaredOnly = process.argv[3] === "--declared";
if (!repo || !isAbsolute(repo)) {
  process.exitCode = 2;
} else {
  try {
    const descriptor = declaredOnly ? declaredTaskBackend(repo) : resolveTaskBackend(repo);
    process.stdout.write(descriptor?.backend ?? "none");
  } catch (error) {
    process.stderr.write(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
