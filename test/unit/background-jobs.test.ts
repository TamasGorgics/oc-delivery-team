import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import deliveryTeam from "../../src/index";
import {
  BACKGROUND_JOB_EXPIRY_MS,
  commandMatchesTestCommand,
  derivePendingBackgroundJobs,
  normalizeCommandTokens,
} from "../../src/state/background-jobs";
import { openDatabase } from "../../src/state/db";
import { createFakeContext, type FakeContextHarness } from "../fakes/ctx";

interface Harness {
  readonly fake: FakeContextHarness;
  readonly projectDir: string;
  readonly rootDir: string;
}

type ToolOutput = Record<string, any>;

const directories: string[] = [];
const cleanups: Array<() => void | Promise<void>> = [];
const BASE_TIME = Date.now();
let tick = 0;

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup();
    } catch {
      // Best-effort cleanup for deliberately broken setups.
    }
  }
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function nextTime(): number {
  tick += 1;
  return BASE_TIME + tick * 1_000;
}

async function setup(options: { readonly config?: unknown } = {}): Promise<Harness> {
  const projectDir = mkdtempSync(path.join(os.tmpdir(), "delivery-team-background-jobs-"));
  directories.push(projectDir);
  const fake = createFakeContext({
    projectDirectory: projectDir,
    ...(options.config === undefined ? {} : { options: options.config }),
  });
  const cleanup = await deliveryTeam.setup(fake.context);
  if (typeof cleanup !== "function") throw new Error("Plugin setup did not return a cleanup function.");
  cleanups.push(cleanup);
  return { fake, projectDir, rootDir: path.join(projectDir, ".team") };
}

async function call(
  harness: Harness,
  name: string,
  input: unknown = {},
  context: { readonly sessionID?: string; readonly agent?: string; readonly id?: string } = {},
): Promise<ToolOutput> {
  const result = await harness.fake.invokeTool(name, input, context);
  return (result.output ?? {}) as ToolOutput;
}

function writeArtifact(harness: Harness, runId: string, artifact: string, contents: string): string {
  const directory = path.join(harness.rootDir, "runs", runId);
  mkdirSync(directory, { recursive: true });
  const file = path.join(directory, artifact);
  writeFileSync(file, contents, "utf8");
  return file;
}

function footer(lines: readonly string[]): string {
  return `# Artifact\n\n<!-- team-footer -->\n${lines.join("\n")}\n<!-- /team-footer -->\n`;
}

async function driveToTest(harness: Harness, run: string): Promise<void> {
  writeArtifact(harness, run, "brainstorm.md", "# Brainstorm\n");
  expect(await call(harness, "team_advance", { run })).toMatchObject({ ok: true, to: "spec" });
  writeArtifact(harness, run, "spec.md", footer(["STATUS: APPROVED"]));
  await call(harness, "team_note", { run, kind: "decision", text: "human_approval: approved" });
  expect(await call(harness, "team_advance", { run })).toMatchObject({ ok: true, to: "plan" });
  writeArtifact(harness, run, "plan.md", "# Plan\n");
  expect(await call(harness, "team_advance", { run })).toMatchObject({ ok: true, to: "implement" });
  writeArtifact(harness, run, "impl-notes.md", "# Implementation\n");
  expect(await call(harness, "team_advance", { run })).toMatchObject({ ok: true, to: "test" });
}

async function createSession(
  harness: Harness,
  sessionID: string,
  agent: string,
  parentID?: string,
): Promise<void> {
  await harness.fake.emit("session.created", {
    created: nextTime(),
    data: {
      sessionID,
      ...(parentID ? { parentID } : {}),
      location: { directory: harness.projectDir },
      agent,
    },
  });
}

async function shellStarted(
  harness: Harness,
  sessionID: string,
  shellId: string,
  command: string,
  created = nextTime(),
): Promise<void> {
  const started = created;
  await harness.fake.emit("session.shell.started", {
    created: started,
    data: {
      sessionID,
      shell: {
        id: shellId,
        status: "running",
        command,
        cwd: harness.projectDir,
        shell: "/bin/zsh",
        file: "",
        metadata: {},
        time: { started },
      },
    },
  });
}

async function shellEnded(
  harness: Harness,
  sessionID: string,
  shellId: string,
  command: string,
  exit = 0,
): Promise<void> {
  const completed = nextTime();
  const started = completed - 500;
  await harness.fake.emit("session.shell.ended", {
    created: completed,
    data: {
      sessionID,
      shell: {
        id: shellId,
        status: exit === 0 ? "exited" : "timeout",
        command,
        cwd: harness.projectDir,
        shell: "/bin/zsh",
        file: "",
        exit,
        metadata: {},
        time: { started, completed },
      },
      output: { output: "", cursor: 0, size: 0, truncated: false },
    },
  });
}

async function runEvents(
  harness: Harness,
  runId: string,
): Promise<Array<{ kind: string; data: Record<string, any> }>> {
  const { db } = await openDatabase(path.join(harness.rootDir, "team.db"));
  try {
    return db
      .all<{ kind: string; data_json: string | null }>(
        "SELECT kind, data_json FROM events WHERE run_id = ? ORDER BY id",
        [runId],
      )
      .map((row) => ({ kind: row.kind, data: JSON.parse(row.data_json ?? "{}") }));
  } finally {
    db.close();
  }
}

describe("background job command matching and event replay", () => {
  test("matches Stack Profile test commands by normalized tokens, not substrings", () => {
    expect(normalizeCommandTokens("  BUN   run\\\n test --watch ")).toEqual([
      "bun",
      "run",
      "test",
      "--watch",
    ]);
    expect(commandMatchesTestCommand("bun run test", ["bun run test"])).toBe(true);
    expect(commandMatchesTestCommand("BUN   RUN TEST --watch", ["bun run test"])).toBe(true);
    expect(commandMatchesTestCommand("cd app && bun run test -- --filter x", ["bun run test"])).toBe(true);
    expect(commandMatchesTestCommand("bun run test:unit", ["bun run test"])).toBe(false);
    expect(commandMatchesTestCommand("bun run lint", ["bun run test"])).toBe(false);
    expect(commandMatchesTestCommand("bun test", [])).toBe(false);
  });

  test("tracks started jobs, clears them on ended/clear events, and filters ended sessions", () => {
    const started = (sessionId: string, shellId: string, command: string, at: string) => ({
      kind: "background_job.started",
      at,
      data_json: JSON.stringify({
        session_id: sessionId,
        shell_id: shellId,
        command,
        agent: "tester",
        started_at: at,
      }),
    });
    const events = [
      started("session-a", "sh_a", "bun test", "2026-01-01T10:00:00.000Z"),
      started("session-b", "sh_b", "bun test --watch", "2026-01-01T10:00:01.000Z"),
      {
        kind: "background_job.ended",
        at: "2026-01-01T10:00:02.000Z",
        data_json: JSON.stringify({ session_id: "session-a", shell_id: "sh_a" }),
      },
    ];

    expect(derivePendingBackgroundJobs(events)).toEqual([{
      shell_id: "sh_b",
      session_id: "session-b",
      command: "bun test --watch",
      agent: "tester",
      started_at: "2026-01-01T10:00:01.000Z",
    }]);
    expect(derivePendingBackgroundJobs(events, {
      endedSessionIds: new Set(["session-b"]),
    })).toEqual([]);
    expect(derivePendingBackgroundJobs([
      ...events,
      {
        kind: "background_job.cleared",
        at: "2026-01-01T10:00:03.000Z",
        data_json: JSON.stringify({ scope: "run" }),
      },
    ])).toEqual([]);

    const sessionBStartedAt = Date.parse("2026-01-01T10:00:01.000Z");
    expect(derivePendingBackgroundJobs(events, {
      nowMs: sessionBStartedAt + BACKGROUND_JOB_EXPIRY_MS,
      expiryMs: BACKGROUND_JOB_EXPIRY_MS,
    })).toEqual([expect.objectContaining({ shell_id: "sh_b" })]);
    expect(derivePendingBackgroundJobs(events, {
      nowMs: sessionBStartedAt + BACKGROUND_JOB_EXPIRY_MS + 1,
      expiryMs: BACKGROUND_JOB_EXPIRY_MS,
    })).toEqual([]);
  });
});

describe("background job ingestion and test gate", () => {
  test("tracks tester sessions and matching test commands, ignores unrelated jobs, and clears on ended", async () => {
    const harness = await setup();
    const started = await call(harness, "team_start", { title: "Tracked jobs" });
    const run = started.run as string;
    expect(await call(harness, "team_stack_update", {
      run,
      patch: { components: [{ name: "root", commands: { test: "bun test" } }] },
    })).toMatchObject({ ok: true });

    await createSession(harness, "tester-child", "tester", "session-1");
    await createSession(harness, "dev-child", "developer", "session-1");
    await createSession(harness, "other-session", "tester");

    await shellStarted(harness, "tester-child", "sh_tester", "ls");
    await shellStarted(harness, "dev-child", "sh_dev_test", "bun   test --watch");
    await shellStarted(harness, "dev-child", "sh_dev_unit", "bun test:unit");
    await shellStarted(harness, "dev-child", "sh_dev_lint", "bun run lint");
    await shellStarted(harness, "other-session", "sh_other", "bun test");

    const open = await call(harness, "team_status", { run });
    expect(open.pending_jobs).toMatchObject([
      {
        shell_id: "sh_tester",
        session_id: "tester-child",
        command: "ls",
        agent: "tester",
        started_at: expect.any(String),
      },
      {
        shell_id: "sh_dev_test",
        session_id: "dev-child",
        command: "bun   test --watch",
        agent: "developer",
        started_at: expect.any(String),
      },
    ]);
    expect(open.pending_jobs).toHaveLength(2);
    expect((await runEvents(harness, run)).filter((event) => event.kind === "background_job.started"))
      .toHaveLength(2);

    await shellEnded(harness, "tester-child", "sh_tester", "ls");
    expect((await call(harness, "team_status", { run })).pending_jobs.map((job: any) => job.shell_id))
      .toEqual(["sh_dev_test"]);

    await shellEnded(harness, "dev-child", "sh_dev_test", "bun   test --watch");
    const afterEnded = await call(harness, "team_status", { run });
    expect(afterEnded.pending_jobs).toEqual([]);
    expect((await runEvents(harness, run)).filter((event) => event.kind === "background_job.ended"))
      .toHaveLength(2);
  });

  test("blocks the test gate with pending_background_jobs, then surfaces jobs in status/report and clears on run done", async () => {
    const harness = await setup({ config: { roles: { disabled: ["qa", "adversary"] } } });
    const started = await call(harness, "team_start", { title: "Pending jobs gate" });
    const run = started.run as string;
    await driveToTest(harness, run);
    await createSession(harness, "tester-child", "tester", "session-1");
    writeArtifact(harness, run, "test-report.md", footer(["RESULT: PASS", "COMMAND: bun test", "EXIT: 0"]));

    await shellStarted(harness, "tester-child", "sh_gate", "bun test");
    const blockedStatus = await call(harness, "team_status", { run });
    expect(blockedStatus.gate).toMatchObject({
      ok: false,
      code: "pending_background_jobs",
      artifact: "test-report.md",
    });
    expect(blockedStatus.gate.message).toContain("pending background jobs");
    expect(blockedStatus.gate.message).toContain("RESULT");
    expect(blockedStatus.gate.message).toContain("COMMAND");
    expect(blockedStatus.gate.message).toContain("EXIT");
    expect(blockedStatus.pending_jobs).toMatchObject([{
      shell_id: "sh_gate",
      session_id: "tester-child",
      command: "bun test",
      agent: "tester",
    }]);
    const statusResponse = await harness.fake.invokeTool("team_status", { run });
    expect((statusResponse.content as Array<{ text: string }>)[0]!.text).toContain(
      "Pending background jobs: 1",
    );

    const blockedAdvance = await call(harness, "team_advance", { run });
    expect(blockedAdvance).toMatchObject({
      ok: false,
      code: "gate_denied",
      phase: "test",
      gate: { ok: false, code: "pending_background_jobs" },
    });
    expect(blockedAdvance.error).toContain("pending background jobs");
    expect((await call(harness, "team_status", { run })).phase).toBe("test");

    await shellEnded(harness, "tester-child", "sh_gate", "bun test");
    const unblockedStatus = await call(harness, "team_status", { run });
    expect(unblockedStatus.gate).toMatchObject({ ok: true, code: "ok" });
    expect(unblockedStatus.pending_jobs).toEqual([]);
    expect(await call(harness, "team_advance", { run })).toMatchObject({
      ok: true,
      from: "test",
      to: "docs",
    });

    await shellStarted(harness, "tester-child", "sh_report", "bun test --watch");
    expect((await call(harness, "team_status", { run })).pending_jobs).toMatchObject([{
      shell_id: "sh_report",
      command: "bun test --watch",
    }]);
    writeArtifact(harness, run, "docs.md", "# Docs\n");
    const toRetro = await call(harness, "team_advance", { run });
    expect(toRetro).toMatchObject({ ok: true, from: "docs", to: "retro" });
    const report = readFileSync(toRetro.report_path as string, "utf8");
    expect(report).toContain("## Pending background jobs");
    expect(report).toContain("Pending background jobs: 1.");
    expect(report).toContain("bun test --watch (session tester-child, shell sh_report)");

    writeArtifact(harness, run, "retro.md", "# Retro\n");
    expect(await call(harness, "team_advance", { run })).toMatchObject({
      ok: true,
      from: "retro",
      to: "done",
      terminal: true,
    });
    expect((await call(harness, "team_status", { run })).pending_jobs).toEqual([]);
    expect((await runEvents(harness, run)).find((event) =>
      event.kind === "background_job.cleared" && event.data.scope === "run"
    )?.data).toMatchObject({
      scope: "run",
      reason: "run_done",
      shell_ids: ["sh_report"],
    });
  });

  test("keeps pending jobs blocked across session.idle and clears on session.deleted so the test gate cannot deadlock", async () => {
    const harness = await setup({ config: { reviews: { parallel: false } } });
    const started = await call(harness, "team_start", { title: "Session end cleanup" });
    const run = started.run as string;
    await driveToTest(harness, run);
    await createSession(harness, "tester-child", "tester", "session-1");
    writeArtifact(harness, run, "test-report.md", footer(["RESULT: PASS", "COMMAND: bun test", "EXIT: 0"]));

    await shellStarted(harness, "tester-child", "sh_session_end", "bun test");
    const blocked = await call(harness, "team_status", { run });
    expect(blocked.gate).toMatchObject({ ok: false, code: "pending_background_jobs" });
    expect(blocked.pending_jobs).toHaveLength(1);

    // In OpenCode V2, session.idle is a per-turn idle boundary, not session
    // termination; an open background job must remain pending and block the gate.
    await harness.fake.emit("session.idle", {
      created: nextTime(),
      data: { sessionID: "tester-child" },
    });

    const stillBlocked = await call(harness, "team_status", { run });
    expect(stillBlocked.gate).toMatchObject({ ok: false, code: "pending_background_jobs" });
    expect(stillBlocked.pending_jobs).toMatchObject([{
      shell_id: "sh_session_end",
      session_id: "tester-child",
      command: "bun test",
    }]);
    expect(await call(harness, "team_advance", { run })).toMatchObject({
      ok: false,
      code: "gate_denied",
      gate: { ok: false, code: "pending_background_jobs" },
    });
    expect((await runEvents(harness, run)).find((event) =>
      event.kind === "background_job.cleared"
    )).toBeUndefined();

    await harness.fake.emit("session.deleted", {
      created: nextTime(),
      data: { sessionID: "tester-child" },
    });

    const cleared = await call(harness, "team_status", { run });
    expect(cleared.gate).toMatchObject({ ok: true, code: "ok" });
    expect(cleared.pending_jobs).toEqual([]);
    const events = await runEvents(harness, run);
    expect(events.find((event) => event.kind === "session.ended" && event.data.session_id === "tester-child"))
      .toBeDefined();
    expect(events.find((event) => event.kind === "background_job.cleared")?.data)
      .toMatchObject({
        scope: "session",
        session_id: "tester-child",
        reason: "session_ended",
        shell_ids: ["sh_session_end"],
      });
    expect(await call(harness, "team_advance", { run })).toMatchObject({
      ok: true,
      from: "test",
      to: "qa",
    });
  });

  test("expires stale open jobs after the bounded expiry so a missed end event cannot deadlock the gate", async () => {
    const harness = await setup({ config: { reviews: { parallel: false } } });
    const started = await call(harness, "team_start", { title: "Background job expiry" });
    const run = started.run as string;
    await driveToTest(harness, run);
    await createSession(harness, "tester-child", "tester", "session-1");
    writeArtifact(harness, run, "test-report.md", footer(["RESULT: PASS", "COMMAND: bun test", "EXIT: 0"]));

    const expiredAt = Date.now() - BACKGROUND_JOB_EXPIRY_MS - 60_000;
    await shellStarted(harness, "tester-child", "sh_expired", "bun test", expiredAt);

    const status = await call(harness, "team_status", { run });
    expect(status.pending_jobs).toEqual([]);
    expect(status.gate).toMatchObject({ ok: true, code: "ok" });
    expect(await call(harness, "team_advance", { run })).toMatchObject({
      ok: true,
      from: "test",
      to: "qa",
    });
  });
});
