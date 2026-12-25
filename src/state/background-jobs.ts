import type { StackProfile } from "../stack/profile";
import { parseJsonRecord, type EventRow, type RunRepository } from "./runs";

export const BACKGROUND_JOB_STARTED_EVENT = "background_job.started";
export const BACKGROUND_JOB_ENDED_EVENT = "background_job.ended";
export const BACKGROUND_JOB_CLEARED_EVENT = "background_job.cleared";

/**
 * Bound on how long a tracked background job can block the test gate when no
 * matching end, session deletion, or run completion is observed. Measured from
 * the job's `started_at` timestamp.
 */
export const BACKGROUND_JOB_EXPIRY_MS = 60 * 60 * 1000;

export const BACKGROUND_JOB_EVENT_KINDS = [
  BACKGROUND_JOB_STARTED_EVENT,
  BACKGROUND_JOB_ENDED_EVENT,
  BACKGROUND_JOB_CLEARED_EVENT,
] as const;

export interface BackgroundJob {
  readonly shell_id: string;
  readonly session_id: string;
  readonly command: string;
  readonly agent: string | null;
  readonly started_at: string;
}

export type BackgroundJobEvent = Pick<EventRow, "kind" | "at" | "data_json">;

/** Test commands declared by every component in the Stack Profile. */
export function stackTestCommands(profile: StackProfile): string[] {
  return profile.components.flatMap((component) => {
    const command = component.commands.test;
    return typeof command === "string" && command.trim().length > 0 ? [command] : [];
  });
}

/**
 * Normalize a shell command into lower-case tokens. Whitespace, line
 * continuations, common shell control operators, and surrounding quotes are
 * ignored so `bun   test` and `bun test --watch` compare by their command
 * tokens rather than raw strings.
 */
export function normalizeCommandTokens(command: string): string[] {
  return command
    .replace(/\\\r?\n/g, " ")
    .replace(/(?:&&|\|\||[;|&<>])/g, " ")
    .split(/\s+/)
    .map((token) => token.replace(/^['"]+|['"]+$/g, "").toLowerCase())
    .filter((token) => token.length > 0);
}

/**
 * A command matches when the normalized Stack Profile test command tokens
 * appear contiguously in the shell command's normalized tokens. Tokenizing
 * avoids substring false positives such as `bun test:unit` matching `bun test`.
 */
export function commandMatchesTestCommand(
  command: string,
  testCommands: readonly string[],
): boolean {
  const tokens = normalizeCommandTokens(command);
  if (tokens.length === 0) return false;

  for (const candidate of testCommands) {
    const expected = normalizeCommandTokens(candidate);
    if (expected.length === 0 || expected.length > tokens.length) continue;
    const limit = tokens.length - expected.length;
    for (let start = 0; start <= limit; start += 1) {
      if (expected.every((token, offset) => tokens[start + offset] === token)) return true;
    }
  }
  return false;
}

/**
 * Replay append-only background job events to derive still-open jobs. Ended
 * and cleared events remove jobs; jobs whose session has already ended are
 * ignored even when a matching ended/clear event was never observed. When
 * `nowMs` and `expiryMs` are supplied, jobs whose `started_at` is older than
 * the bounded expiry are ignored as well.
 */
export function derivePendingBackgroundJobs(
  events: readonly BackgroundJobEvent[],
  options: {
    readonly endedSessionIds?: ReadonlySet<string>;
    readonly nowMs?: number;
    readonly expiryMs?: number;
  } = {},
): BackgroundJob[] {
  const open = new Map<string, BackgroundJob>();

  for (const event of events) {
    const data = parseJsonRecord(event.data_json);
    if (event.kind === BACKGROUND_JOB_STARTED_EVENT) {
      const sessionId = stringField(data.session_id);
      const shellId = stringField(data.shell_id);
      const command = stringField(data.command);
      if (!sessionId || !shellId || !command) continue;
      open.set(jobKey(sessionId, shellId), {
        shell_id: shellId,
        session_id: sessionId,
        command,
        agent: stringField(data.agent) ?? null,
        started_at: stringField(data.started_at) ?? event.at,
      });
      continue;
    }

    if (event.kind === BACKGROUND_JOB_ENDED_EVENT) {
      const shellId = stringField(data.shell_id);
      if (!shellId) continue;
      const sessionId = stringField(data.session_id);
      if (sessionId) {
        open.delete(jobKey(sessionId, shellId));
      } else {
        for (const [key, job] of open) {
          if (job.shell_id === shellId) open.delete(key);
        }
      }
      continue;
    }

    if (event.kind === BACKGROUND_JOB_CLEARED_EVENT) {
      const sessionId = stringField(data.session_id);
      const shellId = stringField(data.shell_id);
      const scope = stringField(data.scope) ?? (sessionId ? "session" : "run");
      if (shellId) {
        if (sessionId) {
          open.delete(jobKey(sessionId, shellId));
        } else {
          for (const [key, job] of open) {
            if (job.shell_id === shellId) open.delete(key);
          }
        }
        continue;
      }
      if (scope === "run") {
        open.clear();
        continue;
      }
      if (sessionId) {
        for (const [key, job] of open) {
          if (job.session_id === sessionId) open.delete(key);
        }
      }
    }
  }

  const endedSessionIds = options.endedSessionIds;
  let jobs = [...open.values()];
  if (endedSessionIds && endedSessionIds.size > 0) {
    jobs = jobs.filter((job) => !endedSessionIds.has(job.session_id));
  }

  const nowMs = options.nowMs;
  const expiryMs = options.expiryMs;
  if (
    typeof nowMs === "number"
    && Number.isFinite(nowMs)
    && typeof expiryMs === "number"
    && Number.isFinite(expiryMs)
    && expiryMs >= 0
  ) {
    jobs = jobs.filter((job) => !isExpired(job, nowMs, expiryMs));
  }
  return jobs;
}

export interface PendingBackgroundJobsOptions {
  readonly nowMs?: number;
  readonly expiryMs?: number;
}

/** Read persisted background job events for a run and derive open jobs. */
export function listPendingBackgroundJobs(
  runs: RunRepository,
  runId: string,
  options: PendingBackgroundJobsOptions = {},
): BackgroundJob[] {
  const events = runs.listBackgroundJobEvents(runId);
  const endedSessionIds = new Set<string>();
  for (const session of runs.listSessionsForRun(runId)) {
    if (session.ended_at) endedSessionIds.add(session.id);
  }
  return derivePendingBackgroundJobs(events, {
    endedSessionIds,
    nowMs: options.nowMs ?? Date.now(),
    expiryMs: options.expiryMs ?? BACKGROUND_JOB_EXPIRY_MS,
  });
}

function isExpired(job: BackgroundJob, nowMs: number, expiryMs: number): boolean {
  const startedMs = Date.parse(job.started_at);
  if (!Number.isFinite(startedMs)) return false;
  return nowMs - startedMs > expiryMs;
}

function jobKey(sessionId: string, shellId: string): string {
  return `${sessionId}\u0000${shellId}`;
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}
