import { spawnSync } from "node:child_process";
import { lstatSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

const GIT_TIMEOUT_MS = 30_000;
const GIT_PROBE_TIMEOUT_MS = 5_000;
const GIT_MAX_BUFFER = 1_000_000;
const UNMERGED_STATUSES = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

export const DEFAULT_DOCS_COMMIT_MESSAGE = "docs: update documentation";

export interface DocsPathValidationOptions {
  readonly projectDir: string;
  readonly rootDir: string;
  readonly docsGlobs: readonly string[];
}

export interface CommitDocsOptions extends DocsPathValidationOptions {
  readonly message: string;
  /** Optional subset of documentation paths; omit to commit every changed documentation file. */
  readonly paths?: readonly string[];
}

export interface CommitDocsResult {
  readonly changed: boolean;
  readonly commit?: string;
  readonly paths: readonly string[];
  readonly message: string;
}

export interface ValidatedDocsPath {
  /** Path relative to the project directory in POSIX form. */
  readonly relative: string;
  /** Canonical absolute path (existing symlinks resolved). */
  readonly absolute: string;
}

export class DocsCommitError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "DocsCommitError";
  }
}

interface DirContext {
  readonly projectLexical: string;
  readonly projectReal: string;
  readonly rootLexical: string;
  readonly rootReal: string;
  readonly docsGlobs: readonly string[];
}

interface StatusEntry {
  readonly status: string;
  readonly path: string;
}

interface CanonicalTarget {
  readonly absolute: string;
  readonly symbolicLink: boolean;
}

interface GitInvocation {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: NodeJS.ErrnoException;
  readonly timedOut: boolean;
}

/**
 * Validate one documentation path without touching the repository. Symlinks and
 * symlinked parent directories are resolved with realpath before the path is
 * compared against the project root, the excluded run root, and docs globs.
 */
export function validateDocsPath(
  rawPath: string,
  options: DocsPathValidationOptions,
): ValidatedDocsPath {
  return validateDocsPathWithContext(rawPath, createDirContext(options));
}

/**
 * Commit validated documentation changes with argv-array Git commands only.
 * Unrelated staged or unstaged files are left untouched: the commit uses an
 * explicit pathspec containing only the validated documentation paths.
 */
export function commitDocs(options: CommitDocsOptions): CommitDocsResult {
  const message = normalizeMessage(options.message);
  const context = createDirContext(options);
  const repoRoot = resolveRepoRoot(context.projectReal);

  const statusResult = runGit(
    context.projectReal,
    ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"],
    GIT_TIMEOUT_MS,
  );
  const statusOutput = requireGitOutput(statusResult, "inspect repository status");
  const statusEntries = parseStatusEntries(statusOutput);
  const conflict = statusEntries.find((entry) => UNMERGED_STATUSES.has(entry.status));
  if (conflict) {
    throw new DocsCommitError(
      `The repository has unresolved conflicts (${conflict.path}); resolve them before committing documentation. No commit was created.`,
      "repository_conflict",
      { path: conflict.path },
    );
  }

  const targets = options.paths !== undefined
    ? validateExplicitPaths(options.paths, context)
    : discoverDocsTargets(statusEntries, context, repoRoot);
  if (targets.length === 0) {
    return { changed: false, paths: [], message };
  }

  assertGitIdentity(context.projectReal);
  const relativePaths = targets.map((target) => target.relative);

  const addResult = runGit(context.projectReal, ["add", "--", ...relativePaths], GIT_TIMEOUT_MS);
  requireGitOutput(addResult, "stage documentation paths with git add");

  const diffResult = runGit(
    context.projectReal,
    ["diff", "--cached", "--quiet", "--", ...relativePaths],
    GIT_TIMEOUT_MS,
  );
  if (diffResult.error) throw gitExecutionError(diffResult, "inspect staged documentation changes");
  if (diffResult.status === 0) {
    return { changed: false, paths: [], message };
  }
  if (diffResult.status !== 1) {
    const detail = gitDetail(diffResult);
    throw new DocsCommitError(
      `Could not inspect staged documentation changes: ${detail} No commit was created.`,
      "git_failed",
      { paths: relativePaths },
    );
  }

  const commitResult = runGit(
    context.projectReal,
    ["commit", "-m", message, "--", ...relativePaths],
    GIT_TIMEOUT_MS,
  );
  if (commitResult.error) {
    if (commitResult.error.code === "ENOENT") throw gitUnavailableError();
    const reason = commitResult.timedOut ? "git commit timed out" : commitResult.error.message;
    throw new DocsCommitError(
      `Could not commit documentation paths: ${reason}. No commit was created.`,
      "git_failed",
      { paths: relativePaths },
    );
  }
  if (commitResult.status !== 0) {
    const detail = gitDetail(commitResult);
    if (isIdentityFailure(detail)) throw missingIdentityError(detail);
    if (/nothing to commit|no changes added to commit/i.test(detail)) {
      return { changed: false, paths: [], message };
    }
    if (/cannot do a partial commit during a merge|you are in the middle of a (?:merge|rebase|cherry-pick)|unmerged files|fix them up in the work tree/i.test(detail)) {
      throw new DocsCommitError(
        `The repository has an in-progress Git operation or unresolved changes that prevent a partial documentation commit: ${detail} Finish or abort that operation, then retry. No commit was created.`,
        "repository_conflict",
        { paths: relativePaths },
      );
    }
    throw new DocsCommitError(
      `Could not commit documentation paths: ${detail} No commit was created.`,
      "git_failed",
      { paths: relativePaths },
    );
  }

  const commit = gitCommitSha(context.projectReal, commitResult.stdout);
  return {
    changed: true,
    ...(commit ? { commit } : {}),
    paths: relativePaths,
    message,
  };
}

function validateExplicitPaths(
  rawPaths: readonly string[],
  context: DirContext,
): ValidatedDocsPath[] {
  const targets: ValidatedDocsPath[] = [];
  const seen = new Set<string>();
  for (const rawPath of rawPaths) {
    const entry = validateDocsPathWithContext(rawPath, context);
    if (seen.has(entry.relative)) continue;
    seen.add(entry.relative);
    targets.push(entry);
  }
  return targets;
}

function discoverDocsTargets(
  entries: readonly StatusEntry[],
  context: DirContext,
  repoRoot: string,
): ValidatedDocsPath[] {
  const targets: ValidatedDocsPath[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const absolute = path.resolve(repoRoot, entry.path);
    if (!isWithin(context.projectReal, absolute)) continue;
    if (isWithin(context.rootReal, absolute) || isWithin(context.rootLexical, absolute)) continue;
    const relative = relativePosix(context.projectReal, absolute);
    if (!relative || relative === "." || relative.startsWith("../") || path.isAbsolute(relative)) continue;
    if (relative.split("/").includes(".team")) continue;
    if (!context.docsGlobs.some((glob) => matchesGlob(relative, glob))) continue;
    const validated = validateDocsPathWithContext(relative, context);
    if (seen.has(validated.relative)) continue;
    seen.add(validated.relative);
    targets.push(validated);
  }
  return targets;
}

function validateDocsPathWithContext(rawPath: string, context: DirContext): ValidatedDocsPath {
  if (typeof rawPath !== "string") {
    throw invalidPath("Documentation path must be a string.", String(rawPath));
  }
  const raw = rawPath.trim();
  if (!raw) throw invalidPath("Documentation path must be a non-empty string.", rawPath);
  if (raw.includes("\0") || raw.includes("\n") || raw.includes("\r")) {
    throw invalidPath("Documentation paths must not contain control characters.", raw);
  }
  if (raw.startsWith(":")) {
    throw invalidPath(`Pathspec magic is rejected for documentation commits: '${raw}'. Pass a literal documentation file path.`, raw);
  }
  if (/[*?\[\]]/.test(raw)) {
    throw invalidPath(`Pathspec glob characters are rejected for documentation commits: '${raw}'. Pass exact file paths instead.`, raw);
  }
  if (hasTraversalSegment(raw)) {
    throw invalidPath(`Path traversal ('..') is rejected for documentation commits: '${raw}'.`, raw);
  }

  const candidate = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(context.projectLexical, raw);
  const target = canonicalizeTarget(candidate, raw);

  if (!isWithin(context.projectReal, target.absolute)) {
    throw invalidPath(
      target.symbolicLink
        ? `Symlink '${raw}' resolves outside the project root and escapes the allowed documentation root; it cannot be committed.`
        : `Path '${raw}' resolves outside the project root (${context.projectReal}) and is rejected.`,
      raw,
    );
  }

  if (isWithin(context.rootReal, target.absolute) || isWithin(context.rootLexical, candidate)) {
    throw invalidPath(`Path '${raw}' resolves into the excluded run root (.team) and is rejected.`, raw);
  }

  const relative = relativePosix(context.projectReal, target.absolute);
  if (!relative || relative === "." || relative.startsWith("../") || path.isAbsolute(relative)) {
    throw invalidPath(`Path '${raw}' does not resolve to a documentation file inside the project.`, raw);
  }
  if (relative.split("/").includes(".team")) {
    throw invalidPath(`The .team directory is excluded from documentation commits: '${raw}'.`, raw);
  }

  if (!context.docsGlobs.some((glob) => matchesGlob(relative, glob))) {
    throw invalidPath(
      target.symbolicLink
        ? `Symlink '${raw}' resolves to '${relative}', which is not a documentation path allowed by the run's docs globs (${formatGlobs(context.docsGlobs)}).`
        : `'${raw}' is not a documentation path allowed by the run's docs globs (${formatGlobs(context.docsGlobs)}).`,
      raw,
    );
  }
  if (target.symbolicLink) {
    throw invalidPath(
      `Symlink '${raw}' points to '${relative}'; symlink documentation paths are rejected. Pass the allowed documentation target path directly.`,
      raw,
    );
  }

  return { relative, absolute: target.absolute };
}

function canonicalizeTarget(candidate: string, raw: string): CanonicalTarget {
  let info;
  try {
    info = lstatSync(candidate);
  } catch (error) {
    if (isMissingError(error)) {
      return { absolute: resolveThroughExistingParent(candidate, raw), symbolicLink: false };
    }
    throw invalidPath(`Could not read '${raw}': ${errorMessage(error)}`, raw);
  }

  if (info.isDirectory()) {
    throw invalidPath(`'${raw}' is a directory; pass documentation file paths, not directories.`, raw);
  }

  if (info.isSymbolicLink()) {
    let resolved: string;
    try {
      resolved = realpathSync(candidate);
    } catch (error) {
      throw invalidPath(`Symlink '${raw}' cannot be resolved safely: ${errorMessage(error)}`, raw);
    }
    assertRegularTarget(resolved, raw);
    return { absolute: resolved, symbolicLink: true };
  }

  if (!info.isFile()) {
    throw invalidPath(`'${raw}' is not a regular file.`, raw);
  }

  let resolved: string;
  try {
    resolved = realpathSync(candidate);
  } catch (error) {
    throw invalidPath(`Could not resolve '${raw}': ${errorMessage(error)}`, raw);
  }
  return { absolute: resolved, symbolicLink: false };
}

function assertRegularTarget(resolved: string, raw: string): void {
  let info;
  try {
    info = statSync(resolved);
  } catch (error) {
    throw invalidPath(`Symlink '${raw}' target cannot be read: ${errorMessage(error)}`, raw);
  }
  if (info.isDirectory()) {
    throw invalidPath(`Symlink '${raw}' points to a directory; pass a documentation file path.`, raw);
  }
  if (!info.isFile()) {
    throw invalidPath(`Symlink '${raw}' does not point to a regular file.`, raw);
  }
}

function createDirContext(options: DocsPathValidationOptions): DirContext {
  const projectLexical = path.resolve(options.projectDir);
  const rootLexical = path.resolve(options.rootDir);
  return {
    projectLexical,
    projectReal: canonicalDirectory(projectLexical),
    rootLexical,
    rootReal: canonicalDirectory(rootLexical),
    docsGlobs: [...options.docsGlobs],
  };
}

function canonicalDirectory(value: string): string {
  try {
    return realpathSync(value);
  } catch {
    return resolveThroughExistingParent(value, value);
  }
}

function resolveThroughExistingParent(value: string, raw: string): string {
  const missing: string[] = [];
  let current = path.resolve(value);
  for (;;) {
    try {
      const resolved = realpathSync(current);
      return path.join(resolved, ...missing.reverse());
    } catch (error) {
      if (!isMissingError(error)) {
        throw invalidPath(`Could not resolve '${raw}': ${errorMessage(error)}`, raw);
      }
      const parent = path.dirname(current);
      if (parent === current) {
        throw invalidPath(`Could not resolve '${raw}'.`, raw);
      }
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

function resolveRepoRoot(projectReal: string): string {
  const result = runGit(projectReal, ["rev-parse", "--show-toplevel"], GIT_PROBE_TIMEOUT_MS);
  if (result.error) {
    if (result.error.code === "ENOENT") throw gitUnavailableError();
    throw new DocsCommitError(
      `Could not check whether the project is a Git repository: ${result.error.message}. No commit was created.`,
      "git_failed",
    );
  }
  if (result.status !== 0) {
    const detail = gitDetail(result);
    throw new DocsCommitError(
      `The project directory is not a Git repository (${detail}). team_commit_docs requires a Git repository; ask the human or a developer to commit the documentation, or initialize Git and retry. No commit was created.`,
      "not_git_repository",
    );
  }
  const top = result.stdout.trim().split(/\r?\n/)[0] ?? "";
  if (!top) {
    throw new DocsCommitError(
      "Git did not report a repository root for the project directory. team_commit_docs requires a Git repository; no commit was created.",
      "not_git_repository",
    );
  }
  try {
    return realpathSync(path.resolve(top));
  } catch {
    return path.resolve(top);
  }
}

function assertGitIdentity(cwd: string): void {
  for (const variant of ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"] as const) {
    const result = runGit(cwd, ["var", variant], GIT_PROBE_TIMEOUT_MS);
    if (result.error) {
      if (result.error.code === "ENOENT") throw gitUnavailableError();
      // Let the commit invocation surface unusual Git errors; identity failures are handled below.
      continue;
    }
    if (result.status === 0) continue;
    const detail = gitDetail(result);
    if (isIdentityFailure(detail)) throw missingIdentityError(detail);
    // Older or wrapped Git builds may not support `git var <IDENT>`; the commit result is authoritative.
  }
}

function normalizeMessage(message: string): string {
  const trimmed = typeof message === "string" ? message.trim() : "";
  if (!trimmed) return DEFAULT_DOCS_COMMIT_MESSAGE;
  if (trimmed.includes("\0")) {
    throw new DocsCommitError("Commit message must not contain NUL characters.", "invalid_input");
  }
  return trimmed;
}

function parseStatusEntries(output: string): StatusEntry[] {
  const entries: StatusEntry[] = [];
  for (const token of output.split("\0")) {
    if (!token || token.length < 4) continue;
    entries.push({ status: token.slice(0, 2), path: token.slice(3) });
  }
  return entries;
}

function requireGitOutput(result: GitInvocation, action: string): string {
  if (result.error) throw gitExecutionError(result, action);
  if (result.status !== 0) {
    const detail = gitDetail(result);
    if (isIdentityFailure(detail)) throw missingIdentityError(detail);
    throw new DocsCommitError(
      `Could not ${action}: ${detail} No commit was created.`,
      "git_failed",
    );
  }
  return result.stdout;
}

function gitExecutionError(result: GitInvocation, action: string): DocsCommitError {
  if (result.error?.code === "ENOENT") return gitUnavailableError();
  const reason = result.timedOut
    ? `git timed out while trying to ${action}`
    : result.error?.message ?? "Git could not be started";
  return new DocsCommitError(
    `Could not ${action}: ${reason}. No commit was created.`,
    "git_failed",
  );
}

function gitUnavailableError(): DocsCommitError {
  return new DocsCommitError(
    "Git is unavailable: the git executable could not be found. Install Git or add it to PATH and retry. No commit was created.",
    "git_unavailable",
  );
}

function missingIdentityError(detail: string): DocsCommitError {
  return new DocsCommitError(
    `Git identity is not configured (${detail}). Configure user.name and user.email (for example, git config user.name "Your Name" and git config user.email "you@example.com", or set GIT_AUTHOR_NAME, GIT_AUTHOR_EMAIL, GIT_COMMITTER_NAME, and GIT_COMMITTER_EMAIL), then retry. No commit was created.`,
    "missing_git_identity",
  );
}

function isIdentityFailure(detail: string): boolean {
  return /author identity unknown|committer identity unknown|please tell me who you are|unable to auto-detect email address|no email was given|empty ident name|unable to auto-detect (?:author|committer)/i.test(detail);
}

function gitCommitSha(cwd: string, commitStdout: string): string | undefined {
  const head = runGit(cwd, ["rev-parse", "HEAD"], GIT_PROBE_TIMEOUT_MS);
  if (!head.error && head.status === 0) {
    const value = head.stdout.trim();
    if (value) return value;
  }
  const match = /\[[^\]]*?\b([0-9a-f]{7,40})\]/i.exec(commitStdout);
  return match?.[1];
}

function runGit(cwd: string, args: readonly string[], timeout: number): GitInvocation {
  const result = spawnSync("git", [...args], {
    cwd,
    encoding: "utf8",
    timeout,
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_LITERAL_PATHSPECS: "1",
    },
  });
  const error = result.error as NodeJS.ErrnoException | undefined;
  return {
    status: result.status,
    stdout: typeof result.stdout === "string" ? result.stdout : "",
    stderr: typeof result.stderr === "string" ? result.stderr : "",
    ...(error ? { error } : {}),
    timedOut: Boolean(error && error.code === "ETIMEDOUT"),
  };
}

function gitDetail(result: GitInvocation): string {
  const detail = (result.stderr || result.stdout || result.error?.message || "Git exited without a diagnostic.").trim();
  return detail.endsWith(".") ? detail : `${detail}.`;
}

function hasTraversalSegment(value: string): boolean {
  return value.split(/[\\/]+/).some((segment) => segment === "..");
}

function invalidPath(message: string, rawPath: string): DocsCommitError {
  return new DocsCommitError(message, "invalid_docs_path", { path: rawPath });
}

function formatGlobs(globs: readonly string[]): string {
  return globs.length > 0 ? globs.join(", ") : "none";
}

function matchesGlob(relative: string, glob: string): boolean {
  try {
    return path.matchesGlob(relative, glob);
  } catch {
    return false;
  }
}

function relativePosix(from: string, to: string): string {
  return path.relative(from, to).split(path.sep).join("/");
}

function isWithin(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function isMissingError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
