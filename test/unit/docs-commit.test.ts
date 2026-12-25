import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { GateDenial } from "../../src/hooks/gate";
import deliveryTeam from "../../src/index";
import { DEFAULT_PROMPTS } from "../../src/prompts";
import { ROLE_BY_ID, ROLE_IDS, rolePermissionRules } from "../../src/roles";
import { createFakeContext, type FakeContextHarness } from "../fakes/ctx";

interface Harness {
  readonly fake: FakeContextHarness;
  readonly projectDir: string;
  readonly rootDir: string;
}

type ToolOutput = Record<string, any>;
type ToolCallContext = { readonly sessionID?: string; readonly agent?: string; readonly id?: string };

const directories: string[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup();
    } catch {
      // Teardown is best-effort; tests may leave broken temporary repositories.
    }
  }
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function tempDirectory(prefix = "delivery-team-docs-commit-"): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

function git(cwd: string, args: readonly string[]): string {
  const result = spawnSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) throw new Error(result.stderr || `git ${args[0]} failed`);
  return result.stdout.trim();
}

function gitMaybe(cwd: string, args: readonly string[]): void {
  spawnSync("git", [...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function gitRaw(cwd: string, args: readonly string[]): string {
  const result = spawnSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) throw new Error(result.stderr || `git ${args[0]} failed`);
  return result.stdout.replace(/\r?\n$/, "");
}

function createProject(): string {
  const projectDir = tempDirectory();
  mkdirSync(path.join(projectDir, "docs"), { recursive: true });
  mkdirSync(path.join(projectDir, "src"), { recursive: true });
  git(projectDir, ["init", "-q"]);
  git(projectDir, ["config", "user.name", "Delivery Team Test"]);
  git(projectDir, ["config", "user.email", "delivery-team-test@example.invalid"]);
  git(projectDir, ["config", "commit.gpgsign", "false"]);
  writeFileSync(path.join(projectDir, "README.md"), "# Readme\n", "utf8");
  writeFileSync(path.join(projectDir, "docs", "guide.md"), "# Guide\n", "utf8");
  writeFileSync(path.join(projectDir, "docs", "old.md"), "# Old\n", "utf8");
  writeFileSync(path.join(projectDir, "src", "app.ts"), "export const value = 1;\n", "utf8");
  git(projectDir, ["add", "."]);
  git(projectDir, ["commit", "-q", "-m", "baseline"]);
  return projectDir;
}

async function setup(projectDir: string): Promise<Harness> {
  const fake = createFakeContext({ projectDirectory: projectDir });
  const cleanup = await deliveryTeam.setup(fake.context);
  if (typeof cleanup !== "function") throw new Error("Expected plugin setup to return a cleanup function.");
  cleanups.push(cleanup);
  return { fake, projectDir, rootDir: path.join(projectDir, ".team") };
}

function output(result: { output?: unknown }): ToolOutput {
  return (result.output ?? {}) as ToolOutput;
}

async function call(
  harness: Harness,
  name: string,
  input: unknown = {},
  context: ToolCallContext = {},
): Promise<ToolOutput> {
  return output(await harness.fake.invokeTool(name, input, context));
}

function footer(keys: readonly string[]): string {
  return `# Artifact\n\n<!-- team-footer -->\n${keys.join("\n")}\n<!-- /team-footer -->\n`;
}

function writeArtifact(harness: Harness, runId: string, artifact: string, contents: string): void {
  const directory = path.join(harness.rootDir, "runs", runId);
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, artifact), contents, "utf8");
}

async function driveToDocs(harness: Harness, run: string): Promise<void> {
  writeArtifact(harness, run, "brainstorm.md", "# Brainstorm\n");
  expect(await call(harness, "team_advance", { run })).toMatchObject({ ok: true, to: "spec" });
  writeArtifact(harness, run, "spec.md", footer(["STATUS: APPROVED"]));
  expect(await call(harness, "team_note", { run, kind: "decision", text: "human_approval: approved" }))
    .toMatchObject({ ok: true });
  expect(await call(harness, "team_advance", { run })).toMatchObject({ ok: true, to: "plan" });
  writeArtifact(harness, run, "plan.md", "# Plan\n");
  expect(await call(harness, "team_advance", { run })).toMatchObject({ ok: true, to: "implement" });
  writeArtifact(harness, run, "impl-notes.md", "# Implementation\n");
  expect(await call(harness, "team_advance", { run })).toMatchObject({ ok: true, to: "test" });
  writeArtifact(harness, run, "test-report.md", footer(["RESULT: PASS", "COMMAND: bun test", "EXIT: 0"]));
  expect(await call(harness, "team_advance", { run })).toMatchObject({ ok: true, to: "qa" });
  writeArtifact(harness, run, "qa.md", footer(["VERDICT: PASS"]));
  writeArtifact(harness, run, "adversary.md", footer(["BLOCKERS: 0"]));
  expect(await call(harness, "team_advance", { run })).toMatchObject({ ok: true, from: "qa", to: "docs" });
}

async function startDocsRun(harness: Harness, title = "Docs handoff"): Promise<string> {
  const started = await call(harness, "team_start", { title });
  const run = started.run as string;
  await driveToDocs(harness, run);
  return run;
}

function headSha(projectDir: string): string {
  return git(projectDir, ["rev-parse", "HEAD"]);
}

function commitCount(projectDir: string): number {
  return Number(git(projectDir, ["rev-list", "--count", "HEAD"]));
}

function headNames(projectDir: string): string[] {
  return git(projectDir, ["show", "--name-only", "--format=", "HEAD"])
    .split(/\r?\n/)
    .filter(Boolean)
    .sort();
}

function cachedNames(projectDir: string): string[] {
  return git(projectDir, ["diff", "--cached", "--name-only"])
    .split(/\r?\n/)
    .filter(Boolean)
    .sort();
}

function findExecutable(name: string): string {
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.join(directory, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Try the next PATH entry.
    }
  }
  throw new Error(`${name} was not found on PATH.`);
}

async function withEnv<T>(
  updates: Record<string, string | undefined>,
  fn: () => Promise<T>,
): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(updates)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function parseGitLog(text: string): string[][] {
  const calls: string[][] = [];
  let current: string[] | null = null;
  for (const line of text.split("\n")) {
    if (line === "CALL") {
      current = [];
      calls.push(current);
      continue;
    }
    if (line.startsWith("ARG:") && current) current.push(line.slice(4));
  }
  return calls;
}

describe("team_commit_docs availability and gating (AC-2a)", () => {
  test("allows only the docs agent in the docs phase and rejects other roles and phases", async () => {
    const projectDir = createProject();
    const harness = await setup(projectDir);
    const run = (await call(harness, "team_start", { title: "Docs gating" })).run as string;

    const wrongPhase = await call(harness, "team_commit_docs", { run }, { agent: "docs" });
    expect(wrongPhase).toMatchObject({ ok: false, code: "docs_phase_required" });
    expect(wrongPhase.error).toContain("docs phase");
    expect(wrongPhase.error).toContain("brainstorm");
    expect(wrongPhase.error).toContain("No commit was created");

    await driveToDocs(harness, run);
    const allowed = await call(harness, "team_commit_docs", { run }, { agent: "docs" });
    expect(allowed).toMatchObject({ ok: true, changed: false });

    for (const role of ROLE_IDS.filter((id) => id !== "docs")) {
      const denied = await call(harness, "team_commit_docs", { run }, { agent: role });
      expect(denied).toMatchObject({ ok: false, code: "docs_role_required" });
      expect(denied.error).toContain("docs agent");
      expect(denied.error).toContain(role);
    }

    let gateError: unknown;
    try {
      await harness.fake.invokeToolBefore({
        tool: "team_commit_docs",
        sessionID: "session-1",
        agent: "developer",
        input: { run },
      });
    } catch (error) {
      gateError = error;
    }
    expect(gateError).toBeInstanceOf(GateDenial);
    expect((gateError as GateDenial).code).toBe("docs_commit_blocked");

    await harness.fake.invokeToolBefore({
      tool: "team_commit_docs",
      sessionID: "session-1",
      agent: "docs",
      input: { run },
    });
  });

  test("keeps docs shell denied, grants the tool permission only to docs, and updates prompts/toolNeeds", () => {
    expect(ROLE_BY_ID.docs.shell).toBe("deny");
    expect(ROLE_BY_ID.docs.toolNeeds).toContain("team_commit_docs");
    for (const role of ROLE_IDS) {
      const rules = rolePermissionRules(ROLE_BY_ID[role], "/project/.team");
      expect(rules).toContainEqual({
        action: "team_commit_docs",
        resource: "*",
        effect: role === "docs" ? "allow" : "deny",
      });
      if (role !== "docs") expect(ROLE_BY_ID[role].toolNeeds).not.toContain("team_commit_docs");
    }
    expect(DEFAULT_PROMPTS.docs).toContain("team_commit_docs");
    expect(DEFAULT_PROMPTS.docs).toContain("verification-only");
    expect(DEFAULT_PROMPTS.docs).toMatch(/no shell/i);
    expect(DEFAULT_PROMPTS.docs).toContain("no config knob");
    expect(DEFAULT_PROMPTS["team-lead"]).toContain("team_commit_docs");
    expect(DEFAULT_PROMPTS["team-lead"]).toContain("verification-only");
  });
});

describe("team_commit_docs path validation (AC-2b, AC-2e)", () => {
  test("rejects .team, non-docs, symlink escapes, traversal, and pathspec magic without staging", async () => {
    const projectDir = createProject();
    const harness = await setup(projectDir);
    const run = await startDocsRun(harness, "Docs path validation");

    // Dirty a source file so an escaping path would be detectable in the index.
    writeFileSync(path.join(projectDir, "src", "app.ts"), "export const value = 2;\n", "utf8");
    writeFileSync(path.join(projectDir, "docs", "guide.md"), "# Guide updated\n", "utf8");
    writeFileSync(path.join(harness.rootDir, "leak.md"), "# Leak\n", "utf8");

    const teamPath = await call(harness, "team_commit_docs", {
      run,
      paths: [".team/leak.md"],
    }, { agent: "docs" });
    expect(teamPath).toMatchObject({ ok: false, code: "invalid_docs_path" });
    expect(teamPath.error).toContain(".team");
    expect(cachedNames(projectDir)).toEqual([]);

    const nonDocs = await call(harness, "team_commit_docs", {
      run,
      paths: ["src/app.ts"],
    }, { agent: "docs" });
    expect(nonDocs).toMatchObject({ ok: false, code: "invalid_docs_path" });
    expect(nonDocs.error).toContain("not a documentation path");
    expect(cachedNames(projectDir)).toEqual([]);

    const traversal = await call(harness, "team_commit_docs", {
      run,
      paths: ["docs/../src/app.ts"],
    }, { agent: "docs" });
    expect(traversal).toMatchObject({ ok: false, code: "invalid_docs_path" });
    expect(traversal.error).toMatch(/traversal|\.\./);
    expect(cachedNames(projectDir)).toEqual([]);

    const batch = await call(harness, "team_commit_docs", {
      run,
      paths: ["docs/guide.md", "docs/../src/app.ts"],
    }, { agent: "docs" });
    expect(batch).toMatchObject({ ok: false, code: "invalid_docs_path" });
    expect(cachedNames(projectDir)).toEqual([]);

    const magic = await call(harness, "team_commit_docs", {
      run,
      paths: [":(top)docs/guide.md"],
    }, { agent: "docs" });
    expect(magic).toMatchObject({ ok: false, code: "invalid_docs_path" });
    expect(magic.error).toMatch(/pathspec magic/i);
    expect(cachedNames(projectDir)).toEqual([]);

    const glob = await call(harness, "team_commit_docs", {
      run,
      paths: ["docs/*"],
    }, { agent: "docs" });
    expect(glob).toMatchObject({ ok: false, code: "invalid_docs_path" });
    expect(glob.error).toMatch(/glob/i);
    expect(cachedNames(projectDir)).toEqual([]);

    const outsideDir = tempDirectory("delivery-team-docs-outside-");
    const outsideFile = path.join(outsideDir, "secret.md");
    writeFileSync(outsideFile, "# Secret\n", "utf8");
    symlinkSync(outsideFile, path.join(projectDir, "docs", "escape.md"));
    const symlinkEscape = await call(harness, "team_commit_docs", {
      run,
      paths: ["docs/escape.md"],
    }, { agent: "docs" });
    expect(symlinkEscape).toMatchObject({ ok: false, code: "invalid_docs_path" });
    expect(symlinkEscape.error).toMatch(/symlink/i);
    expect(symlinkEscape.error).toMatch(/escape|outside/i);
    expect(cachedNames(projectDir)).toEqual([]);
    expect(git(projectDir, ["status", "--porcelain", "--", "docs/escape.md"])).toMatch(/^\?\? /);

    const absoluteOutside = path.join(outsideDir, "outside.md");
    writeFileSync(absoluteOutside, "# Outside\n", "utf8");
    const outside = await call(harness, "team_commit_docs", {
      run,
      paths: [absoluteOutside],
    }, { agent: "docs" });
    expect(outside).toMatchObject({ ok: false, code: "invalid_docs_path" });
    expect(outside.error).toMatch(/outside the project root/i);
    expect(cachedNames(projectDir)).toEqual([]);

    // The source file remains unstaged and no docs file was staged by rejected calls.
    expect(gitRaw(projectDir, ["status", "--porcelain", "--", "src/app.ts"])).toBe(" M src/app.ts");
  });

  test("rejects parent-directory symlink escapes and symlinks into the run root", async () => {
    const projectDir = createProject();
    const harness = await setup(projectDir);
    const run = await startDocsRun(harness, "Docs parent symlink validation");

    const outsideDir = tempDirectory("delivery-team-docs-parent-outside-");
    writeFileSync(path.join(outsideDir, "secret.md"), "# Secret\n", "utf8");
    symlinkSync(outsideDir, path.join(projectDir, "docs", "outside-link"));
    const parentEscape = await call(harness, "team_commit_docs", {
      run,
      paths: ["docs/outside-link/secret.md"],
    }, { agent: "docs" });
    expect(parentEscape).toMatchObject({ ok: false, code: "invalid_docs_path" });
    expect(parentEscape.error).toMatch(/outside the project root|symlink/i);

    writeFileSync(path.join(harness.rootDir, "leak.md"), "# Leak\n", "utf8");
    symlinkSync(harness.rootDir, path.join(projectDir, "docs", "run-root-link"));
    const runRootEscape = await call(harness, "team_commit_docs", {
      run,
      paths: ["docs/run-root-link/leak.md"],
    }, { agent: "docs" });
    expect(runRootEscape).toMatchObject({ ok: false, code: "invalid_docs_path" });
    expect(runRootEscape.error).toMatch(/excluded run root|\.team/i);

    expect(cachedNames(projectDir)).toEqual([]);
  });

  test("rejects internal documentation symlinks instead of committing or dropping their targets", async () => {
    const projectDir = createProject();
    const harness = await setup(projectDir);
    const run = await startDocsRun(harness, "Docs internal symlink validation");
    const before = headSha(projectDir);

    writeFileSync(path.join(projectDir, "docs", "real.md"), "# Real\n", "utf8");
    symlinkSync("guide.md", path.join(projectDir, "docs", "link.md"));

    const explicit = await call(harness, "team_commit_docs", {
      run,
      paths: ["docs/link.md"],
    }, { agent: "docs" });
    expect(explicit).toMatchObject({ ok: false, code: "invalid_docs_path" });
    expect(explicit.error).toMatch(/symlink/i);
    expect(cachedNames(projectDir)).toEqual([]);
    expect(gitRaw(projectDir, ["status", "--porcelain", "--", "docs/link.md"])).toBe("?? docs/link.md");
    expect(gitRaw(projectDir, ["status", "--porcelain", "--", "docs/real.md"])).toBe("?? docs/real.md");

    const discovery = await call(harness, "team_commit_docs", { run }, { agent: "docs" });
    expect(discovery).toMatchObject({ ok: false, code: "invalid_docs_path" });
    expect(discovery.error).toMatch(/symlink/i);
    expect(cachedNames(projectDir)).toEqual([]);
    expect(headSha(projectDir)).toBe(before);
    expect(git(projectDir, ["show", "HEAD:docs/guide.md"])).toBe("# Guide");
  });

  test("commits accepted docs paths when no paths are given and ignores unrelated dirty files", async () => {
    const projectDir = createProject();
    const harness = await setup(projectDir);
    const run = await startDocsRun(harness, "Docs discovery");

    writeFileSync(path.join(projectDir, "README.md"), "# Readme updated\n", "utf8");
    writeFileSync(path.join(projectDir, "docs", "guide.md"), "# Guide updated\n", "utf8");
    writeFileSync(path.join(projectDir, "docs", "new.md"), "# New\n", "utf8");
    writeFileSync(path.join(projectDir, "src", "app.ts"), "export const value = 2;\n", "utf8");

    const result = await call(harness, "team_commit_docs", {
      run,
      message: "docs: refresh documentation",
    }, { agent: "docs" });
    expect(result).toMatchObject({ ok: true, changed: true });
    expect(result.commit).toBe(headSha(projectDir));
    expect(git(projectDir, ["log", "-1", "--format=%s"])).toBe("docs: refresh documentation");
    expect(headNames(projectDir)).toEqual(["README.md", "docs/guide.md", "docs/new.md"]);
    expect(cachedNames(projectDir)).toEqual([]);
    expect(gitRaw(projectDir, ["status", "--porcelain", "--", "src/app.ts"])).toBe(" M src/app.ts");
    expect(existsSync(path.join(projectDir, "docs", "escape.md"))).toBe(false);
    expect(git(projectDir, ["rev-parse", "--abbrev-ref", "HEAD"])).not.toBe("HEAD");
    expect(git(projectDir, ["remote"])).toBe("");
  });
});

describe("team_commit_docs commit mechanics (AC-2c, AC-2d)", () => {
  test("uses argv-array git, commits only docs paths, leaves unrelated staged changes, and avoids shell interpolation", async () => {
    const projectDir = createProject();
    const harness = await setup(projectDir);
    const run = await startDocsRun(harness, "Docs argv commit");

    writeFileSync(path.join(projectDir, "src", "app.ts"), "export const value = 2;\n", "utf8");
    git(projectDir, ["add", "src/app.ts"]);
    expect(cachedNames(projectDir)).toEqual(["src/app.ts"]);

    const message = "docs: update guide $(touch pwned) ; echo done";
    const literalName = "docs/guide $(touch pwned).md";
    writeFileSync(path.join(projectDir, "docs", "guide.md"), "# Guide staged\n", "utf8");
    writeFileSync(path.join(projectDir, literalName), "# Literal name\n", "utf8");

    const realGit = findExecutable("git");
    const wrapperDir = tempDirectory("delivery-team-git-wrapper-");
    const wrapper = path.join(wrapperDir, "git");
    const logPath = path.join(wrapperDir, "git.log");
    writeFileSync(wrapper, [
      "#!/bin/sh",
      'log="$DOCS_COMMIT_GIT_LOG"',
      'printf "CALL\\n" >> "$log"',
      'for arg in "$@"; do printf "ARG:%s\\n" "$arg" >> "$log"; done',
      `exec "${realGit.replace(/"/g, '\\"')}" "$@"`,
      "",
    ].join("\n"), "utf8");
    chmodSync(wrapper, 0o755);

    const beforeBranches = git(projectDir, ["branch", "--format=%(refname:short)"]);
    const result = await withEnv({
      PATH: wrapperDir,
      DOCS_COMMIT_GIT_LOG: logPath,
    }, () => call(harness, "team_commit_docs", {
      run,
      message,
      paths: ["docs/guide.md", literalName],
    }, { agent: "docs" }));

    expect(result).toMatchObject({ ok: true, changed: true });
    expect(result.commit).toBe(headSha(projectDir));
    expect(git(projectDir, ["log", "-1", "--format=%s"])).toBe(message);
    expect(headNames(projectDir)).toEqual([literalName, "docs/guide.md"].sort());
    expect(cachedNames(projectDir)).toEqual(["src/app.ts"]);
    expect(git(projectDir, ["show", "HEAD:src/app.ts"])).toBe("export const value = 1;");
    expect(git(projectDir, ["show", `HEAD:${literalName}`])).toBe("# Literal name");
    expect(existsSync(path.join(projectDir, "pwned"))).toBe(false);
    expect(existsSync(path.join(wrapperDir, "pwned"))).toBe(false);
    expect(git(projectDir, ["branch", "--format=%(refname:short)"])).toBe(beforeBranches);
    expect(git(projectDir, ["remote"])).toBe("");

    const calls = parseGitLog(readFileSync(logPath, "utf8"));
    const allowedSubcommands = new Set(["rev-parse", "var", "status", "add", "diff", "commit"]);
    for (const args of calls) {
      expect(allowedSubcommands.has(args[0] ?? "")).toBe(true);
    }
    const addCall = calls.find((args) => args[0] === "add");
    expect(addCall).toEqual(["add", "--", "docs/guide.md", literalName]);
    const commitCall = calls.find((args) => args[0] === "commit");
    expect(commitCall).toEqual(["commit", "-m", message, "--", "docs/guide.md", literalName]);
  });

  test("is idempotent: nothing to commit returns changed:false and creates no commit", async () => {
    const projectDir = createProject();
    const harness = await setup(projectDir);
    const run = await startDocsRun(harness, "Docs no-op");

    const initialHead = headSha(projectDir);
    const initialCount = commitCount(projectDir);
    const noop = await call(harness, "team_commit_docs", {
      run,
      message: "docs: nothing changed",
    }, { agent: "docs" });
    expect(noop).toMatchObject({ ok: true, changed: false, paths: [] });
    expect(noop.commit).toBeUndefined();
    expect(headSha(projectDir)).toBe(initialHead);
    expect(commitCount(projectDir)).toBe(initialCount);
    expect(cachedNames(projectDir)).toEqual([]);

    writeFileSync(path.join(projectDir, "docs", "guide.md"), "# Guide changed\n", "utf8");
    const committed = await call(harness, "team_commit_docs", { run }, { agent: "docs" });
    expect(committed).toMatchObject({ ok: true, changed: true });
    const afterCommit = headSha(projectDir);
    expect(commitCount(projectDir)).toBe(initialCount + 1);

    const repeated = await call(harness, "team_commit_docs", { run }, { agent: "docs" });
    expect(repeated).toMatchObject({ ok: true, changed: false, paths: [] });
    expect(headSha(projectDir)).toBe(afterCommit);
    expect(commitCount(projectDir)).toBe(initialCount + 1);

    const unchangedSubset = await call(harness, "team_commit_docs", {
      run,
      paths: ["README.md"],
    }, { agent: "docs" });
    expect(unchangedSubset).toMatchObject({ ok: true, changed: false });
    expect(headSha(projectDir)).toBe(afterCommit);
    expect(commitCount(projectDir)).toBe(initialCount + 1);
  });
});

describe("team_commit_docs repository errors and edge cases (FR-2.3, FR-2.6)", () => {
  test("returns actionable errors for a non-Git project, missing identity, and unavailable git", async () => {
    const nonGitDir = tempDirectory("delivery-team-docs-nongit-");
    writeFileSync(path.join(nonGitDir, "README.md"), "# Readme\n", "utf8");
    const nonGit = await setup(nonGitDir);
    const nonGitRun = await startDocsRun(nonGit, "Docs non-git");
    const nonGitResult = await call(nonGit, "team_commit_docs", { run: nonGitRun }, { agent: "docs" });
    expect(nonGitResult).toMatchObject({ ok: false, code: "not_git_repository" });
    expect(nonGitResult.error).toContain("Git repository");
    expect(nonGitResult.error).toContain("No commit was created");
    expect(existsSync(path.join(nonGitDir, ".git"))).toBe(false);

    const projectDir = createProject();
    const harness = await setup(projectDir);
    const run = await startDocsRun(harness, "Docs identity");
    writeFileSync(path.join(projectDir, "docs", "guide.md"), "# Guide identity\n", "utf8");
    const headBefore = headSha(projectDir);
    gitMaybe(projectDir, ["config", "--unset", "user.name"]);
    gitMaybe(projectDir, ["config", "--unset", "user.email"]);
    const identity = await withEnv({
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "user.useConfigOnly",
      GIT_CONFIG_VALUE_0: "true",
      GIT_AUTHOR_NAME: undefined,
      GIT_AUTHOR_EMAIL: undefined,
      GIT_COMMITTER_NAME: undefined,
      GIT_COMMITTER_EMAIL: undefined,
      EMAIL: undefined,
    }, () => call(harness, "team_commit_docs", { run }, { agent: "docs" }));
    expect(identity).toMatchObject({ ok: false, code: "missing_git_identity" });
    expect(identity.error).toContain("identity");
    expect(identity.error).toContain("user.name");
    expect(identity.error).toContain("user.email");
    expect(identity.error).toContain("No commit was created");
    expect(headSha(projectDir)).toBe(headBefore);
    expect(cachedNames(projectDir)).toEqual([]);
    expect(gitRaw(projectDir, ["status", "--porcelain", "--", "docs/guide.md"])).toBe(" M docs/guide.md");

    const emptyBin = tempDirectory("delivery-team-empty-bin-");
    const unavailable = await withEnv({ PATH: emptyBin }, () =>
      call(harness, "team_commit_docs", { run }, { agent: "docs" }));
    expect(unavailable).toMatchObject({ ok: false, code: "git_unavailable" });
    expect(unavailable.error).toContain("Git is unavailable");
    expect(unavailable.error).toContain("No commit was created");
    expect(headSha(projectDir)).toBe(headBefore);
  });

  test("commits documentation deletions and rejects a docs symlink escape during discovery", async () => {
    const projectDir = createProject();
    const harness = await setup(projectDir);
    const run = await startDocsRun(harness, "Docs deletion");

    unlinkSync(path.join(projectDir, "docs", "old.md"));
    const deletion = await call(harness, "team_commit_docs", { run }, { agent: "docs" });
    expect(deletion).toMatchObject({ ok: true, changed: true });
    const nameStatus = git(projectDir, ["show", "--name-status", "--format=", "HEAD"]);
    expect(nameStatus).toContain("D\tdocs/old.md");

    const outsideDir = tempDirectory("delivery-team-docs-outside-");
    const outsideFile = path.join(outsideDir, "secret.md");
    writeFileSync(outsideFile, "# Secret\n", "utf8");
    symlinkSync(outsideFile, path.join(projectDir, "docs", "escape.md"));
    const discovery = await call(harness, "team_commit_docs", { run }, { agent: "docs" });
    expect(discovery).toMatchObject({ ok: false, code: "invalid_docs_path" });
    expect(discovery.error).toMatch(/symlink/i);
    expect(cachedNames(projectDir)).toEqual([]);
  });
});

describe("team_commit_docs static boundaries (AC-2f)", () => {
  test("contains no remote, repository-management, or shell code paths", () => {
    const repoRoot = path.resolve(import.meta.dir, "../..");
    const sources = [
      readFileSync(path.join(repoRoot, "src/state/docs-commit.ts"), "utf8"),
      readFileSync(path.join(repoRoot, "src/tools/commit-docs.ts"), "utf8"),
    ].join("\n");

    expect(sources).toContain('spawnSync("git"');
    expect(sources).not.toMatch(/shell\s*:\s*true/);
    expect(sources).not.toMatch(/\bexecSync\b|\bexecFileSync\b|\bexecFile\b/);
    expect(sources).not.toMatch(/(?<![.\w])spawn\(/);
    expect(sources).not.toMatch(/["'`](?:push|branch|gh|pr)["'`]/i);
    expect(sources).not.toMatch(/child_process[^"']*["'](?:sh|bash)["']/);
  });
});
