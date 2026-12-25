import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runTeamCli } from "../../src/cli/team";
import { openDatabase } from "../../src/state/db";
import { LessonsRepository, type LessonRole } from "../../src/state/lessons";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function tempProject(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "delivery-team-lesson-cli-"));
  directories.push(directory);
  return directory;
}

interface CliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  json(): any;
}

async function cli(cwd: string, argv: readonly string[]): Promise<CliResult> {
  let stdout = "";
  let stderr = "";
  const code = await runTeamCli(argv, {
    cwd,
    stdout: (text) => { stdout += text; },
    stderr: (text) => { stderr += text; },
  });
  return { code, stdout, stderr, json: () => JSON.parse(stdout || stderr) };
}

interface Seed {
  readonly ids: {
    readonly proposedDev: number;
    readonly approvedDev: number;
    readonly wildcardStale: number;
    readonly qaLowHit: number;
    readonly rejectedDocs: number;
    readonly proposedRetire: number;
  };
  readonly texts: {
    readonly proposedDev: string;
    readonly approvedDev: string;
    readonly wildcardStale: string;
    readonly qaLowHit: string;
    readonly rejectedDocs: string;
    readonly proposedRetire: string;
  };
}

async function insertLesson(
  rootDir: string,
  input: {
    readonly role: LessonRole;
    readonly text: string;
    readonly sourceRun?: string;
  },
): Promise<number> {
  const { db } = await openDatabase(path.join(rootDir, "team.db"));
  try {
    return new LessonsRepository(db).insert({
      role: input.role,
      text: input.text,
      stackTag: "*",
      ...(input.sourceRun ? { sourceRun: input.sourceRun } : {}),
    });
  } finally {
    db.close();
  }
}

async function seed(rootDir: string): Promise<Seed> {
  const texts = {
    proposedDev: "Run the documented migration checks before merging the schema change.",
    approvedDev: "Use the Stack Profile test command before marking the task complete.",
    wildcardStale: "Keep the release notes current for every shipped change.",
    qaLowHit: "Verify the release candidate with the documented acceptance checklist.",
    rejectedDocs: "Update the changelog after every documentation review.",
    proposedRetire: "Record the verification evidence beside each completed change.",
  };
  const { db } = await openDatabase(path.join(rootDir, "team.db"));
  try {
    const now = "2026-01-01T00:00:00.000Z";
    const lessons = new LessonsRepository(db, () => now);
    const add = (
      role: LessonRole,
      text: string,
      status: "proposed" | "approved" | "rejected",
      evidence?: string,
      hitCount = 0,
    ): number => {
      const id = lessons.insert({
        role,
        text,
        stackTag: "*",
        ...(evidence === undefined ? {} : { evidence }),
      });
      if (status !== "proposed") lessons.setStatus(id, status, now);
      if (hitCount > 0) db.run("UPDATE lessons SET hit_count = ? WHERE id = ?", [hitCount, id]);
      return id;
    };

    return {
      ids: {
        proposedDev: add("developer", texts.proposedDev, "proposed"),
        approvedDev: add("developer", texts.approvedDev, "approved", "implement-report.md"),
        wildcardStale: add("*", texts.wildcardStale, "approved", undefined, 5),
        qaLowHit: add("qa", texts.qaLowHit, "approved", undefined, 1),
        rejectedDocs: add("docs", texts.rejectedDocs, "rejected"),
        proposedRetire: add("tester", texts.proposedRetire, "proposed"),
      },
      texts,
    };
  } finally {
    db.close();
  }
}

describe("team lessons CLI", () => {
  test("lists lessons and filters by status", async () => {
    const projectDir = tempProject();
    const rootDir = path.join(projectDir, ".team");
    const seedData = await seed(rootDir);

    const all = await cli(projectDir, ["lessons", "--root", rootDir]);
    expect(all.code).toBe(0);
    expect(all.json()).toMatchObject({ ok: true, status: null, count: 6 });
    expect(all.json().lessons.map((lesson: any) => lesson.id)).toEqual([
      seedData.ids.proposedDev,
      seedData.ids.approvedDev,
      seedData.ids.wildcardStale,
      seedData.ids.qaLowHit,
      seedData.ids.rejectedDocs,
      seedData.ids.proposedRetire,
    ]);

    const proposed = await cli(projectDir, ["lessons", "--status", "proposed", "--root", rootDir]);
    expect(proposed.code).toBe(0);
    expect(proposed.json()).toMatchObject({ ok: true, status: "proposed", count: 2 });
    expect(proposed.json().lessons.map((lesson: any) => lesson.id)).toEqual([
      seedData.ids.proposedDev,
      seedData.ids.proposedRetire,
    ]);

    const explicit = await cli(projectDir, ["lessons", "list", "--status=approved", "--root", rootDir]);
    expect(explicit.code).toBe(0);
    expect(explicit.json()).toMatchObject({ status: "approved", count: 3 });

    const invalid = await cli(projectDir, ["lessons", "--status", "unknown", "--root", rootDir]);
    expect(invalid.code).toBe(2);
    expect(invalid.json()).toMatchObject({ ok: false, code: "usage" });
    expect(invalid.json().error).toContain("--status must be one of");

    expect((await cli(projectDir, ["lessons", "list", "extra", "--root", rootDir])).code).toBe(2);
    expect((await cli(projectDir, ["lessons", "nope", "--root", rootDir])).code).toBe(2);

    const help = await cli(projectDir, ["--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("team lessons [--status <status>]");
    expect(help.stdout).toContain("team lessons review");
    expect(help.stdout).toContain("team lessons approve|reject --run <run> [--yes]");
    expect(help.stdout).toContain("team lessons export");
    expect(help.stdout).toContain("team lessons stale");
    expect(help.stdout).toContain("--yes");
  });

  test("approves, rejects, retires, and reports idempotent decisions", async () => {
    const projectDir = tempProject();
    const rootDir = path.join(projectDir, ".team");
    const seedData = await seed(rootDir);

    const approved = await cli(projectDir, [
      "lessons", "approve", String(seedData.ids.proposedDev), "--root", rootDir,
    ]);
    expect(approved.code).toBe(0);
    expect(approved.json()).toMatchObject({
      ok: true,
      action: "approve",
      previous_status: "proposed",
      changed: true,
      lesson: { id: seedData.ids.proposedDev, status: "approved" },
    });
    expect(approved.json().lesson.decided_at).toEqual(expect.any(String));

    const again = await cli(projectDir, [
      "lessons", "approve", String(seedData.ids.proposedDev), "--root", rootDir,
    ]);
    expect(again.code).toBe(0);
    expect(again.json()).toMatchObject({
      ok: true,
      action: "approve",
      previous_status: "approved",
      changed: false,
      lesson: {
        id: seedData.ids.proposedDev,
        status: "approved",
        decided_at: approved.json().lesson.decided_at,
      },
    });

    const retired = await cli(projectDir, [
      "lessons", "retire", String(seedData.ids.proposedDev), "--root", rootDir,
    ]);
    expect(retired.code).toBe(0);
    expect(retired.json()).toMatchObject({
      action: "retire",
      previous_status: "approved",
      changed: true,
      lesson: { status: "retired" },
    });

    const rejected = await cli(projectDir, [
      "lessons", "reject", String(seedData.ids.approvedDev), "--root", rootDir,
    ]);
    expect(rejected.code).toBe(0);
    expect(rejected.json()).toMatchObject({
      action: "reject",
      previous_status: "approved",
      changed: true,
      lesson: { status: "rejected" },
    });

    const invalidRetire = await cli(projectDir, [
      "lessons", "retire", String(seedData.ids.proposedRetire), "--root", rootDir,
    ]);
    expect(invalidRetire.code).toBe(1);
    expect(invalidRetire.json()).toMatchObject({ ok: false, code: "invalid_transition" });
    expect(invalidRetire.json().error).toContain("Only approved lessons can be retired");

    const missing = await cli(projectDir, ["lessons", "approve", "999", "--root", rootDir]);
    expect(missing.code).toBe(1);
    expect(missing.json()).toMatchObject({ ok: false, code: "lesson_not_found" });

    expect((await cli(projectDir, ["lessons", "approve", "abc", "--root", rootDir])).code).toBe(2);
    expect((await cli(projectDir, ["lessons", "approve", "--root", rootDir])).code).toBe(2);
    expect((await cli(projectDir, [
      "lessons", "approve", String(seedData.ids.proposedRetire), "--status", "approved", "--root", rootDir,
    ])).code).toBe(2);
  });

  test("exports approved lessons by role and prunes obsolete role files", async () => {
    const projectDir = tempProject();
    const rootDir = path.join(projectDir, ".team");
    const seedData = await seed(rootDir);
    const exportDir = path.join(rootDir, "lessons-export");

    const exported = await cli(projectDir, ["lessons", "export", "--root", rootDir]);
    expect(exported.code).toBe(0);
    expect(exported.json()).toMatchObject({
      ok: true,
      directory: exportDir,
      count: 3,
      roles: ["*", "developer", "qa"],
      removed: [],
    });
    expect(exported.json().files).toHaveLength(3);

    const all = readFileSync(path.join(exportDir, "all.md"), "utf8");
    expect(all).toContain("# Approved lessons: all roles");
    expect(all).toContain(seedData.texts.wildcardStale);
    expect(all).not.toContain(seedData.texts.proposedDev);
    expect(all).not.toContain(seedData.texts.rejectedDocs);

    const developer = readFileSync(path.join(exportDir, "developer.md"), "utf8");
    expect(developer).toContain("# Approved lessons: developer");
    expect(developer).toContain(seedData.texts.approvedDev);
    expect(developer).not.toContain(seedData.texts.qaLowHit);
    expect(developer).not.toContain(seedData.texts.wildcardStale);
    expect(developer).not.toContain(seedData.texts.proposedDev);
    expect(developer).not.toContain(seedData.texts.rejectedDocs);

    const qa = readFileSync(path.join(exportDir, "qa.md"), "utf8");
    expect(qa).toContain(seedData.texts.qaLowHit);

    const retireDev = await cli(projectDir, [
      "lessons", "retire", String(seedData.ids.approvedDev), "--root", rootDir,
    ]);
    expect(retireDev.code).toBe(0);
    const rejectQa = await cli(projectDir, [
      "lessons", "reject", String(seedData.ids.qaLowHit), "--root", rootDir,
    ]);
    expect(rejectQa.code).toBe(0);

    const pruned = await cli(projectDir, ["lessons", "export", "--root", rootDir]);
    expect(pruned.code).toBe(0);
    expect(pruned.json()).toMatchObject({
      count: 1,
      roles: ["*"],
      removed: ["developer.md", "qa.md"],
    });
    expect(existsSync(path.join(exportDir, "developer.md"))).toBe(false);
    expect(existsSync(path.join(exportDir, "qa.md"))).toBe(false);
    expect(existsSync(path.join(exportDir, "all.md"))).toBe(true);

    const retireAll = await cli(projectDir, [
      "lessons", "retire", String(seedData.ids.wildcardStale), "--root", rootDir,
    ]);
    expect(retireAll.code).toBe(0);
    const empty = await cli(projectDir, ["lessons", "export", "--root", rootDir]);
    expect(empty.code).toBe(0);
    expect(empty.json()).toMatchObject({ count: 0, roles: [], files: [], removed: ["all.md"] });
    expect(readdirSync(exportDir)).toEqual([]);

    expect((await cli(projectDir, ["lessons", "export", "extra", "--root", rootDir])).code).toBe(2);
    expect((await cli(projectDir, ["lessons", "export", "--status", "approved", "--root", rootDir])).code)
      .toBe(2);
  });

  test("reports high-hit approved lessons without evidence and never mutates them", async () => {
    const projectDir = tempProject();
    const rootDir = path.join(projectDir, ".team");
    const seedData = await seed(rootDir);

    const { db } = await openDatabase(path.join(rootDir, "team.db"));
    try {
      const lessons = new LessonsRepository(db);
      const whitespaceEvidence = lessons.insert({
        role: "*",
        text: "Use a reviewed checklist before closing the delivery run.",
        evidence: "   ",
        stackTag: "typescript",
      });
      lessons.setStatus(whitespaceEvidence, "approved", "2025-12-01T00:00:00.000Z");
      db.run("UPDATE lessons SET hit_count = 6 WHERE id = ?", [whitespaceEvidence]);
      db.run("UPDATE lessons SET hit_count = 9 WHERE id = ?", [seedData.ids.approvedDev]);
      db.run("UPDATE lessons SET hit_count = 20 WHERE id = ?", [seedData.ids.proposedDev]);
      db.run("UPDATE lessons SET hit_count = 20 WHERE id = ?", [seedData.ids.rejectedDocs]);
    } finally {
      db.close();
    }

    const stale = await cli(projectDir, ["lessons", "stale", "--root", rootDir]);
    expect(stale.code).toBe(0);
    expect(stale.json()).toMatchObject({
      ok: true,
      report_only: true,
      criteria: {
        status: "approved",
        min_hit_count: 5,
        evidence: "missing",
      },
      count: 2,
    });
    expect(stale.json().lessons.map((lesson: any) => lesson.id)).toEqual([
      7,
      seedData.ids.wildcardStale,
    ]);
    expect(stale.json().lessons[0]).toMatchObject({
      reason: "high_hits_without_evidence",
      hit_count: 6,
      status: "approved",
      age_days: expect.any(Number),
    });

    const after = await cli(projectDir, ["lessons", "--root", rootDir]);
    expect(after.json().lessons.map((lesson: any) => lesson.status)).toEqual([
      "proposed",
      "approved",
      "approved",
      "approved",
      "rejected",
      "proposed",
      "approved",
    ]);

    const extra = await cli(projectDir, ["lessons", "stale", "extra", "--root", rootDir]);
    expect(extra.code).toBe(2);
  });

  test("reviews lessons as a plain-text table with run and status filters", async () => {
    const projectDir = tempProject();
    const rootDir = path.join(projectDir, ".team");
    const seedData = await seed(rootDir);

    const { db } = await openDatabase(path.join(rootDir, "team.db"));
    try {
      db.run(
        "UPDATE lessons SET source_run = ?, stack_tag = ?, hit_count = ? WHERE id = ?",
        ["run-alpha", "typescript", 3, seedData.ids.approvedDev],
      );
      db.run("UPDATE lessons SET source_run = ? WHERE id = ?", ["run-alpha", seedData.ids.proposedDev]);
      db.run("UPDATE lessons SET source_run = ? WHERE id = ?", ["run-beta", seedData.ids.wildcardStale]);
    } finally {
      db.close();
    }

    const all = await cli(projectDir, ["lessons", "review", "--root", rootDir]);
    expect(all.code).toBe(0);
    expect(all.stderr).toBe("");
    expect(() => JSON.parse(all.stdout)).toThrow();
    const lines = all.stdout.trimEnd().split("\n");
    expect(lines).toHaveLength(2 + 6);
    expect(lines[0]).toMatch(/^ID\s+ROLE\s+STACK\s+SOURCE RUN\s+STATUS\s+HITS\s+TEXT$/);
    for (const id of Object.values(seedData.ids)) {
      expect(lines.some((line) => new RegExp(`^${id}\\s+`).test(line))).toBe(true);
    }
    const approvedLine = lines.find((line) => line.startsWith(`${seedData.ids.approvedDev} `));
    expect(approvedLine).toContain("developer");
    expect(approvedLine).toContain("typescript");
    expect(approvedLine).toContain("run-alpha");
    expect(approvedLine).toContain("approved");
    expect(approvedLine).toContain(seedData.texts.approvedDev);
    expect(lines.find((line) => line.startsWith(`${seedData.ids.wildcardStale} `))).toContain("run-beta");
    expect(lines.find((line) => line.startsWith(`${seedData.ids.qaLowHit} `))).toMatch(/\s-\s/);

    const byRun = await cli(projectDir, ["lessons", "review", "--run", "run-alpha", "--root", rootDir]);
    expect(byRun.code).toBe(0);
    expect(byRun.stdout.trimEnd().split("\n")).toHaveLength(2 + 2);
    expect(byRun.stdout).toContain(seedData.texts.proposedDev);
    expect(byRun.stdout).toContain(seedData.texts.approvedDev);
    expect(byRun.stdout).not.toContain(seedData.texts.wildcardStale);

    const byStatus = await cli(projectDir, ["lessons", "review", "--status", "proposed", "--root", rootDir]);
    expect(byStatus.code).toBe(0);
    expect(byStatus.stdout).toContain(seedData.texts.proposedDev);
    expect(byStatus.stdout).toContain(seedData.texts.proposedRetire);
    expect(byStatus.stdout).not.toContain(seedData.texts.approvedDev);

    const combined = await cli(projectDir, [
      "lessons", "review", "--run", "run-alpha", "--status=approved", "--root", rootDir,
    ]);
    expect(combined.code).toBe(0);
    expect(combined.stdout).toContain(seedData.texts.approvedDev);
    expect(combined.stdout).not.toContain(seedData.texts.proposedDev);

    const empty = await cli(projectDir, ["lessons", "review", "--run", "run-missing", "--root", rootDir]);
    expect(empty.code).toBe(0);
    expect(empty.stdout.trimEnd().split("\n")).toHaveLength(2);

    const invalid = await cli(projectDir, ["lessons", "review", "--status", "bogus", "--root", rootDir]);
    expect(invalid.code).toBe(2);
    expect(invalid.json()).toMatchObject({ ok: false, code: "usage" });
    expect((await cli(projectDir, ["lessons", "review", "--yes", "--root", rootDir])).code).toBe(2);
    expect((await cli(projectDir, ["lessons", "review", "extra", "--root", rootDir])).code).toBe(2);

    const unchanged = await cli(projectDir, ["lessons", "--root", rootDir]);
    expect(unchanged.json().lessons.map((lesson: any) => lesson.status)).toEqual([
      "proposed",
      "approved",
      "approved",
      "approved",
      "rejected",
      "proposed",
    ]);
  });

  test("applies multi-ID decisions atomically and preserves single-ID JSON shape", async () => {
    const projectDir = tempProject();
    const rootDir = path.join(projectDir, ".team");
    const seedData = await seed(rootDir);

    const approved = await cli(projectDir, [
      "lessons", "approve", String(seedData.ids.proposedDev), "--root", rootDir,
    ]);
    expect(approved.code).toBe(0);
    expect(Object.keys(approved.json())).toEqual([
      "ok",
      "database",
      "action",
      "previous_status",
      "changed",
      "lesson",
    ]);
    expect(approved.json()).toMatchObject({
      ok: true,
      action: "approve",
      previous_status: "proposed",
      changed: true,
      lesson: { id: seedData.ids.proposedDev, status: "approved" },
    });
    expect(approved.json().results).toBeUndefined();

    const extraDeveloper = await insertLesson(rootDir, {
      role: "developer",
      text: "Use the documented release checklist before tagging the build.",
    });
    const extraQa = await insertLesson(rootDir, {
      role: "qa",
      text: "Check the release notes for every shipped behavior change.",
    });

    const batchApprove = await cli(projectDir, [
      "lessons",
      "approve",
      String(seedData.ids.proposedRetire),
      String(extraDeveloper),
      String(extraQa),
      "--root",
      rootDir,
    ]);
    expect(batchApprove.code).toBe(0);
    expect(batchApprove.json()).toMatchObject({
      ok: true,
      action: "approve",
      count: 3,
      changed_count: 3,
    });
    expect(batchApprove.json().results.map((result: any) => result.id)).toEqual([
      seedData.ids.proposedRetire,
      extraDeveloper,
      extraQa,
    ]);
    expect(batchApprove.json().results.map((result: any) => result.lesson.status)).toEqual([
      "approved",
      "approved",
      "approved",
    ]);
    expect(new Set(batchApprove.json().results.map((result: any) => result.lesson.decided_at)).size).toBe(1);

    const batchReject = await cli(projectDir, [
      "lessons", "reject", String(seedData.ids.approvedDev), String(seedData.ids.qaLowHit), "--root", rootDir,
    ]);
    expect(batchReject.code).toBe(0);
    expect(batchReject.json()).toMatchObject({
      ok: true,
      action: "reject",
      count: 2,
      changed_count: 2,
    });
    expect(batchReject.json().results.map((result: any) => result.lesson.status)).toEqual([
      "rejected",
      "rejected",
    ]);

    const batchRetire = await cli(projectDir, [
      "lessons", "retire", String(seedData.ids.wildcardStale), String(extraQa), "--root", rootDir,
    ]);
    expect(batchRetire.code).toBe(0);
    expect(batchRetire.json()).toMatchObject({
      ok: true,
      action: "retire",
      count: 2,
      changed_count: 2,
    });
    expect(batchRetire.json().results.map((result: any) => result.lesson.status)).toEqual([
      "retired",
      "retired",
    ]);

    const atomicPending = await insertLesson(rootDir, {
      role: "tester",
      text: "Run the acceptance suite against the packaged artifact before release.",
    });
    const missingBatch = await cli(projectDir, [
      "lessons", "approve", String(atomicPending), "999", "--root", rootDir,
    ]);
    expect(missingBatch.code).toBe(1);
    expect(missingBatch.json()).toMatchObject({ ok: false, code: "lesson_not_found" });
    expect(missingBatch.json().error).toContain("999");

    const malformedBatch = await cli(projectDir, [
      "lessons", "approve", String(atomicPending), "abc", "--root", rootDir,
    ]);
    expect(malformedBatch.code).toBe(2);
    expect(malformedBatch.json()).toMatchObject({ ok: false, code: "usage" });

    const invalidTransitionBatch = await cli(projectDir, [
      "lessons", "retire", String(seedData.ids.proposedDev), String(atomicPending), "--root", rootDir,
    ]);
    expect(invalidTransitionBatch.code).toBe(1);
    expect(invalidTransitionBatch.json()).toMatchObject({ ok: false, code: "invalid_transition" });
    expect(invalidTransitionBatch.json().error).toContain(`lesson ${atomicPending} is proposed`);

    const failedReject = await cli(projectDir, [
      "lessons", "reject", String(seedData.ids.proposedDev), "404", "--root", rootDir,
    ]);
    expect(failedReject.code).toBe(1);
    expect(failedReject.json()).toMatchObject({ ok: false, code: "lesson_not_found" });

    const after = await cli(projectDir, ["lessons", "--root", rootDir]);
    const statusById = new Map(after.json().lessons.map((lesson: any) => [lesson.id, lesson.status]));
    expect(statusById.get(atomicPending)).toBe("proposed");
    expect(statusById.get(seedData.ids.proposedDev)).toBe("approved");
    expect(statusById.get(seedData.ids.approvedDev)).toBe("rejected");
    expect(statusById.get(seedData.ids.wildcardStale)).toBe("retired");
  });

  test("previews --run approve/reject without --yes and applies only with --yes", async () => {
    const projectDir = tempProject();
    const rootDir = path.join(projectDir, ".team");
    const seedData = await seed(rootDir);

    const { db } = await openDatabase(path.join(rootDir, "team.db"));
    try {
      db.run(
        "UPDATE lessons SET source_run = ? WHERE id IN (?, ?)",
        ["run-x", seedData.ids.proposedDev, seedData.ids.proposedRetire],
      );
      db.run(
        "UPDATE lessons SET source_run = ? WHERE id IN (?, ?)",
        ["run-x", seedData.ids.approvedDev, seedData.ids.rejectedDocs],
      );
      db.run("UPDATE lessons SET source_run = ? WHERE id = ?", ["run-y", seedData.ids.qaLowHit]);
    } finally {
      db.close();
    }

    const initialStatuses = [
      "proposed",
      "approved",
      "approved",
      "approved",
      "rejected",
      "proposed",
    ];

    for (const action of ["approve", "reject"] as const) {
      const preview = await cli(projectDir, [
        "lessons", action, "--run", "run-x", "--root", rootDir,
      ]);
      expect(preview.code).toBe(0);
      expect(preview.json()).toMatchObject({
        ok: true,
        action,
        run: "run-x",
        preview: true,
        applied: false,
        count: 2,
        lesson_ids: [seedData.ids.proposedDev, seedData.ids.proposedRetire],
      });
      expect(preview.json().results).toBeUndefined();
      const unchanged = await cli(projectDir, ["lessons", "--root", rootDir]);
      expect(unchanged.json().lessons.map((lesson: any) => lesson.status)).toEqual(initialStatuses);
    }

    const appliedApprove = await cli(projectDir, [
      "lessons", "approve", "--run", "run-x", "--yes", "--root", rootDir,
    ]);
    expect(appliedApprove.code).toBe(0);
    expect(appliedApprove.json()).toMatchObject({
      ok: true,
      action: "approve",
      run: "run-x",
      preview: false,
      applied: true,
      count: 2,
      changed_count: 2,
      lesson_ids: [seedData.ids.proposedDev, seedData.ids.proposedRetire],
    });
    expect(appliedApprove.json().results.map((result: any) => result.lesson.status)).toEqual([
      "approved",
      "approved",
    ]);
    const afterApprove = await cli(projectDir, ["lessons", "--root", rootDir]);
    expect(afterApprove.json().lessons.map((lesson: any) => lesson.status)).toEqual([
      "approved",
      "approved",
      "approved",
      "approved",
      "rejected",
      "approved",
    ]);

    const extraDeveloper = await insertLesson(rootDir, {
      role: "developer",
      text: "Use the staged verification checklist before closing the release.",
      sourceRun: "run-x",
    });
    const extraQa = await insertLesson(rootDir, {
      role: "qa",
      text: "Check the release candidate against every acceptance criterion.",
      sourceRun: "run-x",
    });

    const appliedReject = await cli(projectDir, [
      "lessons", "reject", "--run=run-x", "--yes", "--root", rootDir,
    ]);
    expect(appliedReject.code).toBe(0);
    expect(appliedReject.json()).toMatchObject({
      ok: true,
      action: "reject",
      run: "run-x",
      applied: true,
      count: 2,
      changed_count: 2,
      lesson_ids: [extraDeveloper, extraQa],
    });
    const afterReject = await cli(projectDir, ["lessons", "--root", rootDir]);
    const statusById = new Map(afterReject.json().lessons.map((lesson: any) => [lesson.id, lesson.status]));
    expect(statusById.get(extraDeveloper)).toBe("rejected");
    expect(statusById.get(extraQa)).toBe("rejected");
    expect(statusById.get(seedData.ids.proposedDev)).toBe("approved");
    expect(statusById.get(seedData.ids.qaLowHit)).toBe("approved");

    const emptyPreview = await cli(projectDir, [
      "lessons", "approve", "--run", "run-missing", "--root", rootDir,
    ]);
    expect(emptyPreview.code).toBe(0);
    expect(emptyPreview.json()).toMatchObject({ preview: true, applied: false, count: 0, lesson_ids: [] });

    const singleId = await insertLesson(rootDir, {
      role: "docs",
      text: "Review the generated documentation against the changed behavior.",
      sourceRun: "run-single",
    });
    const singlePreview = await cli(projectDir, [
      "lessons", "approve", "--run", "run-single", "--root", rootDir,
    ]);
    expect(singlePreview.code).toBe(0);
    expect(singlePreview.json()).toMatchObject({
      preview: true,
      applied: false,
      count: 1,
      lesson_ids: [singleId],
    });
    const afterSinglePreview = await cli(projectDir, ["lessons", "--root", rootDir]);
    expect(afterSinglePreview.json().lessons.find((lesson: any) => lesson.id === singleId).status)
      .toBe("proposed");

    expect((await cli(projectDir, [
      "lessons", "retire", "--run", "run-x", "--root", rootDir,
    ])).code).toBe(2);
    expect((await cli(projectDir, [
      "lessons", "retire", "--run", "run-x", "--yes", "--root", rootDir,
    ])).code).toBe(2);
    expect((await cli(projectDir, [
      "lessons", "approve", String(seedData.ids.proposedDev), "--run", "run-x", "--root", rootDir,
    ])).code).toBe(2);
    expect((await cli(projectDir, [
      "lessons", "approve", String(seedData.ids.proposedDev), "--yes", "--root", rootDir,
    ])).code).toBe(2);
  });
});
