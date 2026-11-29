import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, relative, resolve } from "node:path";

type Diagnostic = { file: string; line: number; rule: string; message: string };
type ShellReport = { comments: { file: string; line: number; code: number; message: string }[] };
type PyrightReport = {
  generalDiagnostics: { file: string; range: { start: { line: number } }; rule?: string; message: string }[];
  summary: { filesAnalyzed: number };
};
type LintReport = { filePath: string; messages: { line?: number; ruleId?: string; message: string }[] }[];
type Event = { before?: string; pull_request?: { base: { sha: string } } };

const root = process.cwd();
const js = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx"]);
const py = new Set([".py", ".pyi"]);
const sh = new Set([".sh", ".bash"]);
const sql = new Set([".sql"]);
const powershell = new Set([".ps1", ".psm1", ".psd1"]);
const strictRules = ["argument", "assignment", "call", "member-access", "return"];

function run(cwd: string, command: string, args: string[], allowed = [0]): string {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", maxBuffer: 128 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status === null || !allowed.includes(result.status)) {
    throw new Error([command, result.status ?? result.signal, result.stdout, result.stderr].join("\n").slice(0, 6000));
  }
  return result.stdout;
}

function files(names: string, directory: string): string[] {
  return [...new Set(names.split("\0").filter(Boolean))]
    .filter(name => existsSync(join(directory, name)) && statSync(join(directory, name)).isFile()).sort();
}

function choose(paths: string[], extensions: Set<string>): string[] {
  return paths.filter(path => extensions.has(extname(path)));
}

function shellFiles(directory: string, paths: string[]): string[] {
  return paths.filter(path => {
    if (sh.has(extname(path))) return true;
    const file = join(directory, path);
    return extname(path) === "" && Boolean(statSync(file).mode & 0o111) &&
      /^#![^\\n]*[\\s/](?:ba|da|a|k)?sh(?:\\s|$)/.test(readFileSync(file, "utf8").split("\\n", 1)[0] ?? "");
  });
}

function jsonFile(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value), { encoding: "utf8" });
}

function download(directory: string, name: string, url: string, sha256: string): string {
  const path = join(directory, name);
  if (!existsSync(path)) {
    run(directory, "curl", ["--proto", "=https", "--fail", "--silent", "--show-error", "--location",
      "--retry", "2", "--output", path, url]);
  }
  if (createHash("sha256").update(readFileSync(path)).digest("hex") !== sha256) {
    throw new Error("Checksum mismatch for " + name);
  }
  return path;
}

function shellTool(tools: string): string {
  const binary = join(tools, "shellcheck-v0.11.0/shellcheck");
  if (!existsSync(binary)) {
    const archive = download(tools, "shellcheck.tar.xz",
      "https://github.com/koalaman/shellcheck/releases/download/v0.11.0/shellcheck-v0.11.0.linux.x86_64.tar.xz",
      "8c3be12b05d5c177a04c29e3c78ce89ac86f1595681cab149b65b97c4e227198");
    run(tools, "tar", ["-xJf", archive]);
  }
  return binary;
}

function powerShellTool(tools: string): string {
  const directory = join(tools, "powershell");
  const binary = join(directory, "pwsh");
  if (!existsSync(binary)) {
    mkdirSync(directory, { recursive: true });
    const archive = download(tools, "powershell.tar.gz",
      "https://github.com/PowerShell/PowerShell/releases/download/v7.6.9/powershell-7.6.9-linux-x64.tar.gz",
      "1da6d6d6035d651f20e70ddee7c4c15ac6ab8b9fb40ee92240d91263f28a884b");
    run(directory, "tar", ["-xzf", archive]);
  }
  return binary;
}

function powerShellAnalyzer(tools: string): string {
  const module = join(tools, "psscriptanalyzer/PSScriptAnalyzer.psd1");
  if (!existsSync(module)) {
    const archive = download(tools, "psscriptanalyzer.nupkg",
      "https://www.powershellgallery.com/api/v2/package/PSScriptAnalyzer/1.24.0",
      "e86c97d44bb1bc8a1de35e753b85ea1d938f6f9f881639a181507e079bca4556");
    run(tools, "python3", ["-m", "zipfile", "-e", archive, dirname(module)]);
  }
  return module;
}

function install(tools: string, paths: string[]): void {
  const nodeModules = join(tools, "node_modules");
  const packages = [
    ...(choose(paths, js).length ? [
      ["typescript", "5.9.3"], ["eslint", "10.12.0"], ["typescript-eslint", "8.71.2"], ["@types/node", "24.19.4"],
    ] : []),
    ...(choose(paths, sql).length ? [["pgsql-parser", "18.4.9"]] : []),
    ...(choose(paths, py).length ? [["pyright", "1.1.414"]] : []),
  ];
  if (packages.some(([name]) => name !== undefined && !existsSync(join(nodeModules, name, "package.json")))) {
    run(tools, "npm", ["install", "--prefix", tools, "--no-save", "--ignore-scripts", "--no-audit", "--no-fund",
      ...packages.map(([name, version]) => name + "@" + version)]);
  }
  if (choose(paths, powershell).length) powerShellTool(tools);
}

function typedJavaScript(
  directory: string, paths: string[], tools: string, scratch: string, browser = true,
): Diagnostic[] {
  const selected = choose(paths, js).map(path => join(directory, path));
  if (!selected.length) return [];
  const modules = join(tools, "node_modules");
  const project = join(scratch, "tsconfig.json");
  jsonFile(project, {
    files: selected,
    compilerOptions: {
      strict: true, allowJs: true, checkJs: true, noEmit: true, skipLibCheck: true,
      noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true, noImplicitReturns: true,
      noImplicitOverride: true, noFallthroughCasesInSwitch: true, noUnusedLocals: true, noUnusedParameters: true,
      experimentalDecorators: true, allowImportingTsExtensions: true, resolveJsonModule: true,
      target: "ES2022", module: "ESNext", moduleResolution: "Bundler", jsx: "react-jsx",
      lib: browser ? ["ES2022", "DOM", "DOM.Iterable"] : ["ES2022"], types: ["node"], typeRoots: [join(modules, "@types")],
    },
  });
  const compile = run(directory, process.execPath, [
    join(modules, "typescript/bin/tsc"), "--project", project, "--pretty", "false",
  ], [0, 2]);
  const compilerDiagnostics = compile.split("\n").filter(line => line.trim()).flatMap(line => {
    const match = /^(.+)\((\d+),\d+\): error (TS\d+): (.*)$/.exec(line);
    if (!match) {
      if (/^\s/.test(line)) return [];
      throw new Error("Unexpected TypeScript output: " + line);
    }
    const [, file = "", row = "1", rule = "tsc", message = ""] = match;
    return { file: relative(directory, resolve(directory, file)), line: Number(row), rule, message };
  });
  const lintConfig = join(scratch, "eslint.config.cjs");
  const options = {
    files: ["**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}"],
    rules: Object.fromEntries(strictRules.map(rule => ["@typescript-eslint/no-unsafe-" + rule, "error"])),
  };
  writeFileSync(lintConfig, [
    'const ts = require(require.resolve("typescript-eslint", {paths: [' + JSON.stringify(modules) + ']}));',
    "module.exports = [{..." + JSON.stringify(options) + ",",
    'plugins: {"@typescript-eslint": ts.plugin},',
    "languageOptions: {parser: ts.parser, parserOptions: " +
      JSON.stringify({ project, tsconfigRootDir: directory }) + "}}];",
  ].join("\n"));
  const lint = JSON.parse(run(directory, process.execPath, [
    join(modules, "eslint/bin/eslint.js"), "--config", lintConfig, "--no-inline-config", "--format", "json",
    "--", ...selected,
  ], [0, 1])) as LintReport;
  return compilerDiagnostics.concat(lint.flatMap(file => file.messages.map(item => ({
    file: relative(directory, file.filePath), line: item.line ?? 1, rule: item.ruleId ?? "eslint", message: item.message,
  }))));
}

function typedPython(directory: string, paths: string[], tools: string, scratch: string): Diagnostic[] {
  const selected = choose(paths, py).map(path => join(directory, path));
  if (!selected.length) return [];
  const project = join(scratch, "pyrightconfig.json");
  const extraPaths = [...new Set(selected.map(path => dirname(path)).filter(path => /\/src$/.test(path)))];
  jsonFile(project, {
    typeCheckingMode: "strict", enableTypeIgnoreComments: false,
    pythonVersion: process.env.STRICT_PYTHON_VERSION ?? "3.12", include: selected, extraPaths: [directory, ...extraPaths],
  });
  const report = JSON.parse(run(directory, process.execPath, [
    join(tools, "node_modules/pyright/index.js"), "--project", project, "--outputjson",
    "--pythonpath", process.env.STRICT_PYTHON ?? "python3", ...selected,
  ], [0, 1])) as PyrightReport;
  if (report.summary.filesAnalyzed < selected.length) throw new Error("Pyright skipped Python sources");
  return report.generalDiagnostics.map(item => ({
    file: relative(directory, item.file), line: item.range.start.line + 1, rule: item.rule ?? "pyright",
    message: item.message,
  }));
}

function checkedShell(directory: string, paths: string[], tools: string): Diagnostic[] {
  const selected = shellFiles(directory, paths);
  if (!selected.length) return [];
  const report = JSON.parse(run(directory, shellTool(tools), [
    "--norc", "--severity=style", "--format=json1", "--", ...selected.map(path => join(directory, path)),
  ], [0, 1])) as ShellReport;
  return report.comments.map(item => ({
    file: relative(directory, item.file), line: item.line, rule: "SC" + item.code, message: item.message,
  }));
}

function checkedPowerShell(directory: string, paths: string[], tools: string, scratch: string): Diagnostic[] {
  const selected = choose(paths, powershell).map(path => join(directory, path));
  if (!selected.length) return [];
  const list = join(scratch, "powershell.json");
  jsonFile(list, selected);
  const script = join(scratch, "check.ps1");
  writeFileSync(script, [
    "param([string]$Path, [string]$Analyzer)",
    "Import-Module -Name $Analyzer -ErrorAction Stop",
    "$ErrorActionPreference = 'Stop'",
    "$findings = foreach ($name in @(Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json)) {",
    "  $tokens = $null",
    "  $errors = $null",
    "  [void][System.Management.Automation.Language.Parser]::ParseFile($name, [ref]$tokens, [ref]$errors)",
    "  foreach ($item in $errors) {",
    "    @{ file = $name; line = $item.Extent.StartLineNumber; rule = $item.ErrorId; message = $item.Message }",
    "  }",
    "  if (!$errors) {",
    "    foreach ($item in (Invoke-ScriptAnalyzer -Path $name -Severity Error,Warning,Information -WarningAction SilentlyContinue)) {",
    "      @{ file = $name; line = $item.Line; rule = $item.RuleName; message = $item.Message }",
    "    }",
    "  }",
    "}",
    "ConvertTo-Json -InputObject @($findings) -Compress",
  ].join("\n"));
  const report = JSON.parse(run(directory, powerShellTool(tools), [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-File", script, "-Path", list,
    "-Analyzer", powerShellAnalyzer(tools),
  ])) as Diagnostic[];
  return report.map(item => ({ ...item, file: relative(directory, item.file) }));
}

function checkedSql(directory: string, paths: string[], tools: string, scratch: string): Diagnostic[] {
  const selected = choose(paths, sql);
  if (!selected.length) return [];
  const list = join(scratch, "sql.json");
  jsonFile(list, selected);
  const script = [
    'const { readFileSync } = require("node:fs");',
    'const { parse } = require(require.resolve("pgsql-parser", {paths: [process.argv[1]]}));',
    'const names = JSON.parse(readFileSync(process.argv[2], "utf8"));',
    'async function main() {',
    '  const findings = [];',
    '  for (const file of names) {',
    '    const source = readFileSync(file, "utf8");',
    '    try { await parse(source); }',
    '    catch (error) {',
    '      if (!error.sqlDetails) throw error;',
    '      const position = error.sqlDetails.cursorPosition ?? 0;',
    '      const line = source.slice(0, Math.max(0, position - 1)).split("\\n").length;',
    '      findings.push({ file, line, rule: "PostgreSQL syntax", message: error.message });',
    '    }',
    '  }',
    '  process.stdout.write(JSON.stringify(findings));',
    '}',
    'main().catch(error => { process.stderr.write(String(error)); process.exitCode = 2; });',
  ].join("\n");
  return JSON.parse(run(directory, process.execPath, [
    "--input-type=commonjs", "-e", script, join(tools, "node_modules"), list,
  ])) as Diagnostic[];
}

function scan(directory: string, paths: string[], tools: string, scratch: string): Diagnostic[] {
  mkdirSync(scratch);
  const nodeScope = process.env.STRICT_NODE_TESTS;
  const nodeTests = nodeScope ? paths.filter(path => path.startsWith(nodeScope)) : [];
  const browserSources = nodeScope ? paths.filter(path => !path.startsWith(nodeScope)) : paths;
  const nodeScratch = join(scratch, "node-tests");
  if (nodeTests.length) mkdirSync(nodeScratch);
  return [
    ...typedJavaScript(directory, browserSources, tools, scratch),
    ...(nodeTests.length ? typedJavaScript(directory, nodeTests, tools, nodeScratch, false) : []),
    ...typedPython(directory, paths, tools, scratch),
    ...checkedShell(directory, paths, tools), ...checkedPowerShell(directory, paths, tools, scratch),
    ...checkedSql(directory, paths, tools, scratch),
  ];
}

function signatures(directory: string, diagnostics: Diagnostic[]): [Diagnostic, string][] {
  const source = new Map<string, string[]>();
  return diagnostics.map(item => {
    const key = join(directory, item.file);
    if (!source.has(key)) source.set(key, readFileSync(key, "utf8").split(/\r?\n/));
    const message = item.rule.startsWith("@typescript-eslint/no-unsafe-") ? "" :
      item.message.replaceAll(directory + "/", "").replaceAll(root + "/", "");
    const line = source.get(key)?.[item.line - 1]?.trim() ?? "";
    return [item, JSON.stringify([item.file, item.rule, message, line])];
  });
}

function compare(base: string, current: [Diagnostic, string][], previous: [Diagnostic, string][]): number {
  const counts = new Map<string, number>();
  for (const [, key] of previous) counts.set(key, (counts.get(key) ?? 0) + 1);
  const found = current.filter(([, key]) => {
    const available = counts.get(key) ?? 0;
    if (!available) return true;
    counts.set(key, available - 1);
    return false;
  });
  for (const [item] of found.slice(0, 100)) {
    process.stderr.write([item.file + ":" + item.line, item.rule, item.message].join(": ") + "\n");
  }
  process.stdout.write("Strict checks against " + base + ": " + (current.length - found.length) +
    " existing diagnostics, " + found.length + " new diagnostics\n");
  return Number(found.length > 0);
}

function baseCommit(): string {
  const file = process.env.GITHUB_EVENT_PATH;
  const event = file ? JSON.parse(readFileSync(file, "utf8")) as Event : {};
  const before = event.before && !/^0{40}$/.test(event.before) ? event.before : undefined;
  const argument = process.argv[2] === "--base-commit" ? undefined : process.argv[2];
  const selected = argument ?? event.pull_request?.base.sha ?? before ??
    run(root, "git", ["merge-base", "HEAD", "origin/main"]).trim();
  return run(root, "git", ["rev-parse", "--verify", "--end-of-options", selected + "^{commit}"]).trim();
}

function main(): number {
  const scratch = mkdtempSync(join(tmpdir(), "strict-type-checks-"));
  try {
    const base = baseCommit();
    const reference = join(scratch, "base");
    const tools = process.env.STRICT_TYPE_TOOLS ?? join(scratch, "tools");
    const archive = join(scratch, "base.tar");
    mkdirSync(reference);
    mkdirSync(tools, { recursive: true });
    run(root, "git", ["archive", "-o", archive, base]);
    run(reference, "tar", ["-xf", archive]);
    const current = files(run(root, "git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]), root);
    const previous = files(run(root, "git", ["ls-tree", "-r", "-z", "--name-only", base]), reference);
    for (const manifest of current.filter(path => path === "package.json" || path.endsWith("/package.json"))) {
      const project = dirname(manifest);
      const dependency = join(root, project, "node_modules");
      const target = join(reference, project);
      if (existsSync(dependency) && existsSync(target)) symlinkSync(dependency, join(target, "node_modules"), "dir");
    }
    install(tools, [...current, ...previous]);
    const actual = signatures(root, scan(root, current, tools, join(scratch, "current-projects")));
    const known = actual.length ?
      signatures(reference, scan(reference, previous, tools, join(scratch, "base-projects"))) : [];
    return compare(base, actual, known);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--base-commit") process.stdout.write(baseCommit() + "\n");
else process.exitCode = main();
