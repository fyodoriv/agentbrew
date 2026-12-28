// Run the trusted skill against a clean head worktree. Never load PR modules.
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, matchesGlob } from "node:path";

const base = process.argv[2];
if (!base || base.startsWith("-")) throw new Error("Pass the merge base SHA");
const globs = (process.env.REVIEW_PR_COMPONENT_GLOBS || "*.tsx,*.jsx").split(",").map((s) => s.trim());
const test = /(^|\/)(__tests__|tests?)\/|\.(test|spec)\.[cm]?[jt]sx?$/;
const paths = (...args) =>
  execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 << 20 })
    .split("\0")
    .filter(Boolean);
const changed = paths("diff", "--name-only", "-z", "--diff-filter=ACMR", base, "--").filter(
  (file) => !test.test(file) && globs.some((g) => matchesGlob(g.includes("/") ? file : basename(file), g)),
);
if (!changed.length) process.exit(0);

let ts;
try {
  ts = createRequire(import.meta.url)("typescript");
} catch {
  console.error("Cannot load TypeScript. Install it with the trusted review skill or set NODE_PATH.");
  process.exit(2);
}
const files = paths("ls-files", "-z").filter(
  (f) => /\.[cm]?[jt]sx?$/.test(f) && lstatSync(f, { throwIfNoEntry: false })?.isFile(),
);
const parse = (file) => ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
const components = new Map();
for (const file of changed) {
  if (!files.includes(file)) continue;
  const source = parse(file);
  const helpers = new Map();
  function add(name) {
    if (!name || !ts.isIdentifier(name) || !/^[a-z_]/.test(name.text)) return;
    const { line } = source.getLineAndCharacterOfPosition(name.getStart(source));
    helpers.set(name.text, { line: line + 1 });
  }
  for (const node of source.statements) {
    if (
      ts.isExportDeclaration(node) &&
      !node.moduleSpecifier &&
      !node.isTypeOnly &&
      node.exportClause &&
      ts.isNamedExports(node.exportClause)
    ) {
      for (const item of node.exportClause.elements) if (!item.isTypeOnly) add(item.name);
    }
    if (
      !node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ||
      node.modifiers.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)
    )
      continue;
    if (ts.isFunctionDeclaration(node)) add(node.name);
    if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) add(decl.name);
    }
  }
  if (helpers.size) components.set(file, helpers);
}

if (!components.size) process.exit(0);
const tracked = new Set(files);
for (const file of files) {
  for (const node of parse(file).statements) {
    if (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) continue;
    const spec = node.moduleSpecifier?.text;
    if (!spec?.startsWith(".")) continue;
    const path = join(dirname(file), spec);
    const stem = path.replace(/\.jsx?$/, "");
    const target = tracked.has(path)
      ? path
      : ["", "/index"]
          .flatMap((s) => [".ts", ".tsx", ".js", ".jsx"].map((ext) => stem + s + ext))
          .find((p) => tracked.has(p));
    const helpers = components.get(target);
    if (!helpers) continue;
    const bindings = node.importClause?.namedBindings ?? node.exportClause;
    if (!bindings?.elements) {
      if (!test.test(file) && (bindings || ts.isExportDeclaration(node))) helpers.clear();
      continue;
    }
    for (const item of bindings.elements) {
      const name = (item.propertyName ?? item.name).text;
      if (!test.test(file)) helpers.delete(name);
      else if (helpers.has(name)) helpers.get(name).consumer = file;
    }
  }
}
for (const [file, helpers] of components) {
  for (const [name, { line, consumer }] of helpers) {
    if (!consumer) continue;
    console.log(`${file}:${line} Move ${name} to its own module. Only tests import it (see ${consumer}).`);
    process.exitCode = 1;
  }
}
