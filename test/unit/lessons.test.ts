import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import deliveryTeam from "../../src/index";
import { openDatabase } from "../../src/state/db";
import {
  CONTAINMENT_SIMILARITY_THRESHOLD,
  DUPLICATE_SIMILARITY_THRESHOLD,
  LessonsRepository,
  MAX_LESSONS_PER_RUN,
  NEAR_MATCH_SIMILARITY_THRESHOLD,
  assessLessonSimilarity,
  lessonContainment,
  lessonSimilarity,
  normalizeLessonStack,
  validateLessonText,
} from "../../src/state/lessons";
import { RunRepository } from "../../src/state/runs";
import { createFakeContext, type FakeContextHarness } from "../fakes/ctx";

interface Harness {
  readonly fake: FakeContextHarness;
  readonly projectDir: string;
  readonly rootDir: string;
}

type ToolOutput = Record<string, any>;

const directories: string[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup();
    } catch {
      // Best-effort cleanup for deliberately broken fixtures.
    }
  }
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function tempProject(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "delivery-team-lessons-"));
  directories.push(directory);
  return directory;
}

async function setup(): Promise<Harness> {
  const projectDir = tempProject();
  const fake = createFakeContext({ projectDirectory: projectDir });
  const cleanup = await deliveryTeam.setup(fake.context);
  if (typeof cleanup !== "function") throw new Error("Plugin setup did not return a cleanup function.");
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
  context: { sessionID?: string; agent?: string; id?: string } = {},
): Promise<ToolOutput> {
  return output(await harness.fake.invokeTool(name, input, context));
}

async function withLessons<T>(
  harness: Harness,
  fn: (lessons: LessonsRepository, db: Awaited<ReturnType<typeof openDatabase>>["db"]) => T,
): Promise<T> {
  const { db } = await openDatabase(path.join(harness.rootDir, "team.db"));
  try {
    return fn(new LessonsRepository(db), db);
  } finally {
    db.close();
  }
}

describe("lesson validation", () => {
  test("accepts short imperative sentences and normalizes whitespace", () => {
    expect(validateLessonText("  Use   the Stack Profile commands before running tests.  ")).toEqual({
      ok: true,
      text: "Use the Stack Profile commands before running tests.",
    });
    expect(validateLessonText("Do not run commands without checking the exit code."))
      .toMatchObject({ ok: true });
    expect(validateLessonText("Don't skip the gate check before advancing the phase."))
      .toMatchObject({ ok: true });
    expect(validateLessonText("Don’t skip the gate check before advancing the phase."))
      .toMatchObject({ ok: true });
  });

  test("rejects short, long, multi-line, declarative, and question text", () => {
    expect(validateLessonText("Use the profile.")).toMatchObject({ ok: false });
    expect(validateLessonText(`Use ${"x".repeat(300)}`)).toMatchObject({ ok: false });
    expect(validateLessonText("Use the profile.\nRun the tests.")).toMatchObject({ ok: false });
    expect(validateLessonText("The team should use the Stack Profile before running tests.")).toMatchObject({
      ok: false,
      message: expect.stringContaining("imperative verb"),
    });
    expect(validateLessonText("Should the team use the Stack Profile before running tests?")).toMatchObject({
      ok: false,
    });
  });

  test("normalizes stack tags and rejects malformed tags", () => {
    expect(normalizeLessonStack(undefined)).toBe("*");
    expect(normalizeLessonStack(" TypeScript ")).toBe("typescript");
    expect(normalizeLessonStack("c++")).toBe("c++");
    expect(normalizeLessonStack("not a tag!")).toBeUndefined();
    expect(normalizeLessonStack("-leading")).toBeUndefined();
  });

  test("scores near-identical lessons above the duplicate threshold", () => {
    const score = lessonSimilarity(
      "Use the Stack Profile commands before running tests.",
      "Use Stack Profile commands before running the tests.",
    );
    expect(score).toBeGreaterThanOrEqual(DUPLICATE_SIMILARITY_THRESHOLD);
    expect(lessonSimilarity(
      "Use the Stack Profile commands before running tests.",
      "Record a decision note after the human approves the specification.",
    )).toBeLessThan(DUPLICATE_SIMILARITY_THRESHOLD);
  });

  test("applies Jaccard 0.8 boundary and containment rule separately", () => {
    const longLesson = "Use the Stack Profile commands before running tests and record exit codes.";
    const shortLesson = "Use the Stack Profile commands before running tests.";

    // Exact Jaccard 0.8 boundary (4 shared tokens, union of 5).
    expect(lessonSimilarity("alpha beta gamma delta epsilon", "alpha beta gamma delta")).toBeCloseTo(0.8, 10);
    expect(assessLessonSimilarity("alpha beta gamma delta epsilon", "alpha beta gamma delta")).toMatchObject({
      duplicate: true,
      reason: "jaccard",
    });

    // Jaccard drops below 0.8 once the existing guidance is extended, while
    // containment stays at 1.0 and still rejects the proposal.
    expect(lessonSimilarity(longLesson, shortLesson)).toBeLessThan(DUPLICATE_SIMILARITY_THRESHOLD);
    expect(lessonContainment(longLesson, shortLesson)).toBeGreaterThanOrEqual(
      CONTAINMENT_SIMILARITY_THRESHOLD,
    );
    expect(assessLessonSimilarity(longLesson, shortLesson)).toMatchObject({
      duplicate: true,
      reason: "containment",
    });

    const unrelated = assessLessonSimilarity(
      "alpha beta gamma delta epsilon zeta",
      "alpha beta gamma theta iota kappa",
    );
    expect(unrelated.duplicate).toBe(false);
    expect(unrelated.jaccard).toBeLessThan(DUPLICATE_SIMILARITY_THRESHOLD);
    expect(unrelated.containment).toBeLessThan(CONTAINMENT_SIMILARITY_THRESHOLD);
  });
});

describe("lesson repository", () => {
  test("inserts, lists, counts per run, updates status, and detects duplicates through FTS", async () => {
    const harness = await setup();
    const started = await call(harness, "team_start", { title: "Lesson repository" });
    const runId = started.run as string;
    const text = "Use the Stack Profile commands before running tests.";

    const repository = await withLessons(harness, (lessons) => {
      const id = lessons.insert({ role: "*", text, sourceRun: runId, stackTag: "typescript" });
      return { id, duplicate: lessons.findDuplicate("*", text)?.id, count: lessons.countForRun(runId) };
    });

    expect(repository).toEqual({ id: 1, duplicate: 1, count: 1 });
    const updated = await withLessons(harness, (lessons) => lessons.setStatus(1, "approved"));
    expect(updated).toMatchObject({ id: 1, status: "approved", decided_at: expect.any(String) });
    expect(await withLessons(harness, (lessons) => lessons.list({ status: "proposed" }))).toEqual([]);
    expect(await withLessons(harness, (lessons) => lessons.list({ status: "approved", role: "*" })))
      .toMatchObject([{ id: 1, stack_tag: "typescript" }]);
  });

  test("ignores rejected lessons when detecting duplicates", async () => {
    const harness = await setup();
    const text = "Record evidence paths for every recurring delivery failure.";

    const result = await withLessons(harness, (lessons) => {
      const id = lessons.insert({ role: "*", text, stackTag: "*" });
      lessons.setStatus(id, "rejected");
      return { id, duplicate: lessons.findDuplicate("*", text) };
    });

    expect(result).toEqual({ id: 1, duplicate: undefined });
  });

  test("scopes duplicate candidates to the same role plus wildcard lessons", async () => {
    const harness = await setup();
    const developerText = "Use the Stack Profile commands before running tests.";
    const wildcardText = "Record evidence paths for every recurring delivery failure.";
    const qaText = "Verify the release candidate with the documented acceptance checklist.";

    const result = await withLessons(harness, (lessons) => {
      const developerId = lessons.insert({ role: "developer", text: developerText, stackTag: "*" });
      const wildcardId = lessons.insert({ role: "*", text: wildcardText, stackTag: "*" });
      const qaId = lessons.insert({ role: "qa", text: qaText, stackTag: "*" });
      return {
        developerId,
        wildcardId,
        qaId,
        sameRole: lessons.findDuplicate("developer", developerText)?.id,
        crossRole: lessons.findDuplicate("qa", developerText)?.id,
        wildcardForDeveloper: lessons.findDuplicate("developer", wildcardText)?.id,
        wildcardForQa: lessons.findDuplicate("qa", wildcardText)?.id,
        qaForDeveloper: lessons.findDuplicate("developer", qaText)?.id,
      };
    });

    expect(result).toEqual({
      developerId: 1,
      wildcardId: 2,
      qaId: 3,
      sameRole: 1,
      crossRole: undefined,
      wildcardForDeveloper: 2,
      wildcardForQa: 2,
      qaForDeveloper: undefined,
    });
  });

  test("expands candidate scanning across non-rejected statuses and beyond small FTS windows", async () => {
    const harness = await setup();
    const targetText = "Run the release verification checklist before merging each change.";
    const wildcardText = "Keep the deployment notes current for every release change.";

    const result = await withLessons(harness, (lessons) => {
      for (let index = 0; index < 35; index += 1) {
        const id = lessons.insert({
          role: "developer",
          text: `Run filler ${index} checks before merging change ${index}.`,
          stackTag: "*",
        });
        lessons.setStatus(id, index % 2 === 0 ? "approved" : "retired");
      }
      const matchingId = lessons.insert({ role: "developer", text: targetText, stackTag: "*" });
      lessons.setStatus(matchingId, "retired");
      const wildcardId = lessons.insert({ role: "*", text: wildcardText, stackTag: "*" });
      lessons.setStatus(wildcardId, "approved");
      return {
        matchingId,
        wildcardId,
        retiredDuplicate: lessons.findDuplicate("developer", targetText)?.id,
        approvedWildcardDuplicate: lessons.findDuplicate("developer", wildcardText)?.id,
      };
    });

    expect(result).toEqual({
      matchingId: 36,
      wildcardId: 37,
      retiredDuplicate: 36,
      approvedWildcardDuplicate: 37,
    });
  });

  test("ranks approved lessons by FTS, then fills with the role and stack scoped fallback", async () => {
    const harness = await setup();
    await call(harness, "team_start", { title: "SQLite migration rollout" });

    const ids = await withLessons(harness, (lessons, db) => {
      const add = (role: "developer" | "*" | "qa", text: string, stackTag: string, status = "approved") => {
        const id = lessons.insert({ role, text, stackTag });
        if (status !== "proposed") lessons.setStatus(id, status as "approved" | "rejected");
        return id;
      };

      const ranked = add(
        "developer",
        "Run the sqlite migration verification before committing the database change.",
        "typescript",
      );
      const fallback = add(
        "developer",
        "Keep the release notes current for every shipped change.",
        "*",
      );
      const wildcard = add(
        "*",
        "Record evidence paths for every recurring delivery failure.",
        "typescript",
      );
      add("developer", "Run pytest for the Python package before packaging.", "python");
      add("qa", "Verify the release candidate with the documented acceptance checklist.", "typescript");
      add(
        "developer",
        "Use the sqlite migration verification for a proposed lesson.",
        "typescript",
        "proposed",
      );
      add(
        "developer",
        "Use the sqlite migration verification after a rejection.",
        "typescript",
        "rejected",
      );
      db.run("UPDATE lessons SET created_at = '2026-01-01T00:00:00.000Z'");
      return { ranked, fallback, wildcard };
    });

    const selected = await withLessons(harness, (lessons) => lessons.rankApproved({
      role: "developer",
      languages: ["typescript"],
      query: "sqlite migration verification",
      topN: 8,
    }));

    expect(selected.map((lesson) => lesson.id)).toEqual([ids.ranked, ids.fallback, ids.wildcard]);
  });

  test("falls back to hit count, recency, and id when there is no FTS query", async () => {
    const harness = await setup();
    await call(harness, "team_start", { title: "Fallback ranking" });

    const ids = await withLessons(harness, (lessons, db) => {
      const add = (text: string) => {
        const id = lessons.insert({ role: "*", text, stackTag: "*" });
        lessons.setStatus(id, "approved");
        return id;
      };
      const older = add("Use the first fallback lesson for deterministic ordering checks.");
      const newer = add("Use the second fallback lesson for deterministic ordering checks.");
      const lowHit = add("Use the third fallback lesson for deterministic ordering checks.");
      const sameTime = add("Use the fourth fallback lesson for deterministic ordering checks.");

      db.run("UPDATE lessons SET hit_count = 5, created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?", [older]);
      db.run("UPDATE lessons SET hit_count = 5, created_at = '2026-02-01T00:00:00.000Z' WHERE id = ?", [newer]);
      db.run("UPDATE lessons SET hit_count = 2, created_at = '2026-03-01T00:00:00.000Z' WHERE id = ?", [lowHit]);
      db.run("UPDATE lessons SET hit_count = 5, created_at = '2026-02-01T00:00:00.000Z' WHERE id = ?", [sameTime]);
      return { older, newer, lowHit, sameTime };
    });

    const selected = await withLessons(harness, (lessons) => lessons.rankApproved({
      languages: [],
      topN: 8,
    }));

    expect(selected.map((lesson) => lesson.id)).toEqual([
      ids.newer,
      ids.sameTime,
      ids.older,
      ids.lowHit,
    ]);
  });

  test("limits ranking to topN and increments each selected lesson once", async () => {
    const harness = await setup();
    await call(harness, "team_start", { title: "Top N" });

    const ids = await withLessons(harness, (lessons, db) => {
      const inserted = [1, 2, 3].map((index) => {
        const id = lessons.insert({
          role: "*",
          text: `Use approved lesson ${index} to keep the delivery process predictable.`,
          stackTag: "*",
        });
        lessons.setStatus(id, "approved");
        return id;
      });
      db.run(
        `UPDATE lessons SET created_at = '2026-01-01T00:00:00.000Z' WHERE id IN (${inserted.map(() => "?").join(", ")})`,
        inserted,
      );
      return inserted;
    });

    const selected = await withLessons(harness, (lessons) => lessons.rankApproved({
      languages: [],
      query: "",
      topN: 2,
    }));
    expect(selected.map((lesson) => lesson.id)).toEqual(ids.slice(0, 2));

    await withLessons(harness, (lessons) => lessons.recordHits([ids[0] as number, ids[0] as number, -1, 0]));
    const hitCounts = await withLessons(harness, (lessons) => lessons.list().map((lesson) => lesson.hit_count));
    expect(hitCounts).toEqual([1, 0, 0]);
  });
});

describe("team_lesson_propose", () => {
  test("stores a proposal with run, role, stack, and trace identity", async () => {
    const harness = await setup();
    const started = await call(harness, "team_start", { title: "Proposal run" });
    const runId = started.run as string;

    const result = await call(harness, "team_lesson_propose", {
      role: "developer",
      text: "Use the Stack Profile commands before running tests.",
      evidence: "test-report.md",
      stack: "TypeScript",
    }, { sessionID: "session-1", agent: "retro", id: "call-propose" });

    expect(result.review_hint).toContain("human");
    expect(result.review_hint).toContain("team lessons review");
    expect(result).toMatchObject({
      ok: true,
      run: runId,
      lesson_id: 1,
      role: "developer",
      stack_tag: "typescript",
      status: "proposed",
    });

    const { db } = await openDatabase(path.join(harness.rootDir, "team.db"));
    try {
      const lessons = new LessonsRepository(db);
      expect(lessons.get(1)).toMatchObject({
        role: "developer",
        text: "Use the Stack Profile commands before running tests.",
        evidence: "test-report.md",
        source_run: runId,
        stack_tag: "typescript",
        status: "proposed",
        hit_count: 0,
      });
      const event = db.get<{ data_json: string }>(
        "SELECT data_json FROM events WHERE kind = 'lesson.proposed'",
      );
      expect(JSON.parse(event?.data_json ?? "{}")).toMatchObject({
        lesson_id: 1,
        role: "developer",
        stack_tag: "typescript",
        proposal_count: 1,
      });
    } finally {
      db.close();
    }
  });

  test("returns the existing id for a near-duplicate instead of inserting it", async () => {
    const harness = await setup();
    await call(harness, "team_start", { title: "Duplicate run" });
    const first = await call(harness, "team_lesson_propose", {
      role: "*",
      text: "Use the Stack Profile commands before running tests.",
    });
    expect(first).toMatchObject({ ok: true, stack_tag: "*", status: "proposed" });

    const duplicate = await call(harness, "team_lesson_propose", {
      role: "*",
      text: "Use Stack Profile commands before running the tests.",
    });
    expect(duplicate).toMatchObject({
      ok: false,
      code: "duplicate_lesson",
      existing_id: first.lesson_id,
      existing_status: "proposed",
      matched_lesson_id: first.lesson_id,
      matched_lesson_status: "proposed",
      matched_lesson_role: "*",
      reason: "jaccard",
      similarity_threshold: DUPLICATE_SIMILARITY_THRESHOLD,
    });
    expect(duplicate.score).toBeGreaterThanOrEqual(DUPLICATE_SIMILARITY_THRESHOLD);
    expect(await withLessons(harness, (lessons) => lessons.list())).toHaveLength(1);
  });

  test("detects containment duplicates and returns rich duplicate_lesson details", async () => {
    const harness = await setup();
    await call(harness, "team_start", { title: "Containment duplicate run" });
    const longText = "Use the Stack Profile commands before running tests and record exit codes.";
    const shortText = "Use the Stack Profile commands before running tests.";
    const first = await call(harness, "team_lesson_propose", {
      role: "developer",
      text: longText,
    });
    expect(first).toMatchObject({ ok: true, status: "proposed" });

    const duplicate = await call(harness, "team_lesson_propose", {
      role: "developer",
      text: shortText,
    });
    expect(duplicate).toMatchObject({
      ok: false,
      code: "duplicate_lesson",
      existing_id: first.lesson_id,
      existing_status: "proposed",
      matched_lesson_id: first.lesson_id,
      matched_lesson_status: "proposed",
      matched_lesson_role: "developer",
      reason: "containment",
      similarity_threshold: DUPLICATE_SIMILARITY_THRESHOLD,
    });
    expect(duplicate.score).toBeGreaterThanOrEqual(CONTAINMENT_SIMILARITY_THRESHOLD);
    expect(duplicate.jaccard).toBeLessThan(DUPLICATE_SIMILARITY_THRESHOLD);
    expect(duplicate.containment).toBeGreaterThanOrEqual(CONTAINMENT_SIMILARITY_THRESHOLD);
    expect(duplicate.error).toContain("containment");
    expect(await withLessons(harness, (lessons) => lessons.list())).toHaveLength(1);
  });

  test("detects duplicates against wildcard lessons when proposing for a role", async () => {
    const harness = await setup();
    await call(harness, "team_start", { title: "Wildcard duplicate run" });
    const wildcardText = "Record evidence paths for every recurring delivery failure.";
    const first = await call(harness, "team_lesson_propose", {
      role: "*",
      text: wildcardText,
    });
    expect(first).toMatchObject({ ok: true, status: "proposed" });

    const duplicate = await call(harness, "team_lesson_propose", {
      role: "qa",
      text: wildcardText,
    });
    expect(duplicate).toMatchObject({
      ok: false,
      code: "duplicate_lesson",
      existing_id: first.lesson_id,
      matched_lesson_id: first.lesson_id,
      matched_lesson_role: "*",
    });
  });

  test("returns non-blocking near-match hints in the propose response", async () => {
    const harness = await setup();
    await call(harness, "team_start", { title: "Near match run" });
    const existingText = "Use the Stack Profile commands before running tests and record exit codes.";
    const existing = await call(harness, "team_lesson_propose", {
      role: "developer",
      text: existingText,
    });
    expect(existing).toMatchObject({ ok: true, status: "proposed" });
    expect(existing.near_matches).toEqual([]);

    const relatedText = "Use the Stack Profile commands after updating stack docs.";
    const related = await call(harness, "team_lesson_propose", {
      role: "developer",
      text: relatedText,
    });
    expect(related.ok).toBe(true);
    expect(related.status).toBe("proposed");
    expect(related.near_matches).toHaveLength(1);
    expect(related.near_matches[0]).toMatchObject({
      id: existing.lesson_id,
      lesson_id: existing.lesson_id,
      role: "developer",
      status: "proposed",
      text: existingText,
    });
    expect(related.near_matches[0].score).toBeGreaterThanOrEqual(NEAR_MATCH_SIMILARITY_THRESHOLD);
    expect(await withLessons(harness, (lessons) => lessons.list())).toHaveLength(2);
  });

  test("enforces the per-run proposal cap", async () => {
    const harness = await setup();
    const started = await call(harness, "team_start", { title: "Cap run" });
    const runId = started.run as string;

    await withLessons(harness, (lessons) => {
      for (let index = 0; index < MAX_LESSONS_PER_RUN; index += 1) {
        lessons.insert({
          role: "*",
          text: `Use unique lesson ${index} to keep the process predictable.`,
          sourceRun: runId,
          stackTag: "*",
        });
      }
    });

    const capped = await call(harness, "team_lesson_propose", {
      role: "developer",
      text: "Record evidence paths for every recurring delivery failure.",
    });
    expect(capped).toMatchObject({
      ok: false,
      code: "proposal_cap_reached",
      run: runId,
      cap: MAX_LESSONS_PER_RUN,
    });
    expect(await withLessons(harness, (lessons) => lessons.countForRun(runId))).toBe(MAX_LESSONS_PER_RUN);
  });

  test("rejects invalid roles, text, and stack tags without writing rows", async () => {
    const harness = await setup();
    await call(harness, "team_start", { title: "Invalid proposals" });

    expect(await call(harness, "team_lesson_propose", {
      role: "hacker",
      text: "Use the Stack Profile commands before running tests.",
    })).toMatchObject({ ok: false, code: "invalid_input" });
    expect(await call(harness, "team_lesson_propose", {
      role: "*",
      text: "Too short.",
    })).toMatchObject({ ok: false, code: "invalid_lesson" });
    expect(await call(harness, "team_lesson_propose", {
      role: "*",
      text: "Use the Stack Profile commands before running tests.",
      stack: "not a tag!",
    })).toMatchObject({ ok: false, code: "invalid_input" });

    expect(await withLessons(harness, (lessons) => lessons.list())).toEqual([]);
  });

  test("stays unavailable for approval; the tool list only exposes propose", async () => {
    const harness = await setup();
    const names = [...harness.fake.state.tools.keys()];
    expect(names).toContain("team_lesson_propose");
    expect(names.filter((name) => /lesson/.test(name))).toEqual(["team_lesson_propose"]);
    expect(names.filter((name) => /approve|reject|retire|review/.test(name))).toEqual([]);
  });

  test("includes the human-review hint in the propose response content", async () => {
    const harness = await setup();
    await call(harness, "team_start", { title: "Review hint run" });
    const raw = await harness.fake.invokeTool("team_lesson_propose", {
      role: "*",
      text: "Use the Stack Profile commands before running tests.",
    }, { sessionID: "session-1", agent: "retro", id: "call-hint" });
    const text = Array.isArray(raw.content)
      ? raw.content
        .filter((part): part is { type: "text"; text: string } =>
          typeof part === "object" && part !== null && (part as any).type === "text")
        .map((part) => part.text)
        .join("\n")
      : "";
    expect(text).toContain("human must review");
    expect(text).toContain("team lessons review");
    expect(text).toContain("team lessons approve");
  });

  test("refreshes report.md pending lesson approvals when the run reaches retro and done", async () => {
    const harness = await setup();
    const runId = "run-report-lessons";
    const { db } = await openDatabase(path.join(harness.rootDir, "team.db"));
    try {
      const runs = new RunRepository(db);
      runs.createRun({
        id: runId,
        title: "Report lesson approvals",
        sessionId: "session-1",
        projectDir: harness.projectDir,
        phase: "docs",
      });
      runs.bindSession("session-1", runId, "team-lead");
    } finally {
      db.close();
    }

    const runDirectory = path.join(harness.rootDir, "runs", runId);
    mkdirSync(runDirectory, { recursive: true });
    writeFileSync(path.join(runDirectory, "docs.md"), "# Docs\n", "utf8");

    const toRetro = await call(harness, "team_advance", {}, { sessionID: "session-1", agent: "team-lead" });
    expect(toRetro).toMatchObject({ ok: true, from: "docs", to: "retro" });
    expect(toRetro.report_path).toBe(path.join(runDirectory, "report.md"));
    const retroReport = readFileSync(path.join(runDirectory, "report.md"), "utf8");
    expect(retroReport).toContain("## Pending Lesson Approvals");
    expect(retroReport).toContain("Pending approvals: 0.");

    const proposed = await call(harness, "team_lesson_propose", {
      role: "developer",
      text: "Record verification evidence before closing each delivery run.",
    }, { sessionID: "session-1", agent: "retro", id: "call-propose" });
    expect(proposed.ok).toBe(true);
    const lessonId = proposed.lesson_id as number;

    writeFileSync(path.join(runDirectory, "retro.md"), "# Retro\n", "utf8");
    const done = await call(harness, "team_advance", {}, { sessionID: "session-1", agent: "team-lead" });
    expect(done).toMatchObject({ ok: true, from: "retro", to: "done", terminal: true });
    expect(done.report_path).toBe(path.join(runDirectory, "report.md"));
    const finalReport = readFileSync(path.join(runDirectory, "report.md"), "utf8");
    expect(finalReport).toContain("## Pending Lesson Approvals");
    expect(finalReport).toContain(`Pending approvals: 1 (IDs: ${lessonId}).`);
    expect(finalReport).toContain(`- #${lessonId} [developer] Record verification evidence before closing each delivery run.`);
  });
});
