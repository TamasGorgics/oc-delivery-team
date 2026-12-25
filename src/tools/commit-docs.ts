import { resolveScopeGlobs } from "../stack/profile";
import { StackService } from "../stack/service";
import {
  commitDocs,
  DEFAULT_DOCS_COMMIT_MESSAGE,
  DocsCommitError,
  type CommitDocsResult,
} from "../state/docs-commit";
import {
  defineTeamTool,
  failure,
  hasExplicitInputKeys,
  objectSchema,
  ok,
  readOptionalString,
  readToolInput,
  requireServices,
  resolveRun,
  toolIdentity,
  touchSession,
  type ToolRuntime,
} from "./runtime";

interface CommitDocsInput {
  readonly run?: string;
  readonly message?: string;
  readonly paths?: readonly string[];
}

export function createCommitDocsTool(runtime: ToolRuntime) {
  return defineTeamTool<CommitDocsInput>(runtime, {
    name: "team_commit_docs",
    description:
      "Commit validated documentation changes during the docs phase using argv-array Git. Available only to the docs agent. Commits only documentation paths via an explicit pathspec, leaves unrelated changes untouched, returns changed:false when nothing changed, and performs no remote or repository-management operations.",
    input: objectSchema({
      run: { type: "string", description: "Optional run id; defaults to the current session's run." },
      message: {
        type: "string",
        description: `Optional commit message; defaults to '${DEFAULT_DOCS_COMMIT_MESSAGE}'.`,
        maxLength: 2_000,
      },
      paths: {
        type: "array",
        items: { type: "string" },
        description:
          "Optional subset of documentation file paths (relative to the project or absolute inside it). Defaults to every changed documentation path validated against the run's Stack Profile docs globs.",
      },
    }),
    execute: async (raw, context) => {
      const input = readToolInput(raw);
      const identity = toolIdentity(context);

      if (identity.agent !== "docs") {
        return failure(
          `team_commit_docs is only available to the docs agent during the docs phase; caller agent '${identity.agent}' is not allowed. No commit was created.`,
          "docs_role_required",
        );
      }

      hasExplicitInputKeys(input, ["run", "message", "paths"]);
      const runId = readOptionalString(input, "run");
      const message = readOptionalString(input, "message", { max: 2_000 }) ?? DEFAULT_DOCS_COMMIT_MESSAGE;
      let paths: string[] | undefined;
      if (input.paths !== undefined) {
        if (!Array.isArray(input.paths)) {
          return failure("paths must be an array of strings.", "invalid_input");
        }
        if (input.paths.length > 200) {
          return failure("paths must contain at most 200 entries.", "invalid_input");
        }
        const parsed: string[] = [];
        for (const value of input.paths) {
          if (typeof value !== "string") {
            return failure("paths must be an array of strings.", "invalid_input");
          }
          parsed.push(value);
        }
        paths = parsed;
      }

      requireServices(runtime);
      touchSession(runtime, context);
      const resolved = resolveRun(runtime, runId, identity.sessionId);
      if (!resolved.ok) return failure(resolved.message, resolved.code);
      const run = resolved.run;
      touchSession(runtime, context, run.id);

      if (run.phase !== "docs") {
        return failure(
          `team_commit_docs is only available during the docs phase; run ${run.id} is in '${run.phase}'. No commit was created.`,
          "docs_phase_required",
          { run: run.id, phase: run.phase },
        );
      }
      if (run.status !== "open") {
        return failure(
          `Run ${run.id} is ${run.status}; only an open run in the docs phase can commit documentation. No commit was created.`,
          "run_not_open",
          { run: run.id, phase: run.phase },
        );
      }

      const service = new StackService({
        rootDir: runtime.config.rootDir,
        projectDir: runtime.config.projectDir,
        config: runtime.config.stack,
        runs: runtime.runs,
      });
      const docsGlobs = resolveScopeGlobs(service.resolveForRun(run, false).profile).docs;
      const traceIdentity = {
        runId: run.id,
        sessionId: identity.sessionId,
        agent: identity.agent,
        toolCallId: identity.toolCallId,
        phase: run.phase,
      };

      let result: CommitDocsResult;
      try {
        result = commitDocs({
          projectDir: runtime.config.projectDir,
          rootDir: runtime.config.rootDir,
          docsGlobs,
          message,
          ...(paths !== undefined ? { paths } : {}),
        });
      } catch (error) {
        if (error instanceof DocsCommitError) {
          runtime.trace.event(
            "docs.commit_failed",
            { code: error.code, message: error.message, paths: paths ?? null },
            traceIdentity,
          );
          return failure(error.message, error.code, {
            run: run.id,
            phase: run.phase,
            ...error.details,
          });
        }
        throw error;
      }

      runtime.trace.event(
        "docs.commit",
        {
          changed: result.changed,
          commit: result.commit ?? null,
          paths: result.paths,
          message: result.message,
          docs_globs: docsGlobs,
        },
        traceIdentity,
      );

      if (!result.changed) {
        return ok(
          {
            run: run.id,
            phase: run.phase,
            changed: false,
            paths: [],
            message: result.message,
          },
          `Nothing to commit for run ${run.id}: no documentation changes were found. No commit was created.`,
        );
      }

      return ok(
        {
          run: run.id,
          phase: run.phase,
          changed: true,
          ...(result.commit ? { commit: result.commit } : {}),
          message: result.message,
          paths: result.paths,
        },
        `Committed documentation changes for run ${run.id} in ${result.commit ?? "a new commit"}: ${result.paths.join(", ")}.`,
      );
    },
  });
}
