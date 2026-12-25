import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  PHASE_ARTIFACTS,
  artifactNameForPhase,
  needsFooter,
  parseFooter,
  parseInteger,
  validatePhaseGate,
  type GateCode,
} from "../../src/state/artifacts";
import { PHASES, type Phase } from "../../src/state/phases";
import { parseStackProfile, type StackProfile } from "../../src/stack/profile";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const noTestProfile: StackProfile = parseStackProfile({ components: [] }).profile as StackProfile;
const testCommandProfile: StackProfile = parseStackProfile({
  components: [{ name: "root", commands: { test: "bun test" } }],
}).profile as StackProfile;

function tempRoot(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "delivery-team-gate-"));
  roots.push(root);
  return root;
}

function writeArtifact(root: string, run: string, artifact: string, contents: string): void {
  const directory = path.join(root, "runs", run);
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, artifact), contents, "utf8");
}

function footer(lines: readonly string[], trailing = "\n"): string {
  return `# Artifact\n\n<!-- team-footer -->\n${lines.join("\n")}\n<!-- /team-footer -->${trailing}`;
}

function gate(
  phase: Phase,
  contents: string | undefined,
  options: {
    readonly profile?: StackProfile;
    readonly notes?: readonly { kind: string; text: string }[];
    readonly artifact?: string;
    readonly reviewGeneration?: number;
    readonly pendingBackgroundJobs?: readonly {
      readonly shell_id: string;
      readonly session_id: string;
      readonly command: string;
      readonly agent: string | null;
      readonly started_at: string;
    }[];
  } = {},
) {
  const root = tempRoot();
  const run = "run-1";
  const artifact = options.artifact ?? artifactNameForPhase(phase);
  if (artifact && contents !== undefined) writeArtifact(root, run, artifact, contents);
  return validatePhaseGate({
    phase,
    rootDir: root,
    runId: run,
    profile: options.profile ?? noTestProfile,
    notes: options.notes ?? [],
    ...(options.reviewGeneration === undefined ? {} : { reviewGeneration: options.reviewGeneration }),
    ...(options.pendingBackgroundJobs === undefined ? {} : { pendingBackgroundJobs: options.pendingBackgroundJobs }),
  });
}

function expectGate(
  result: ReturnType<typeof gate>,
  ok: boolean,
  code: GateCode,
): void {
  expect(result.ok).toBe(ok);
  expect(result.code).toBe(code);
}

describe("machine-readable footers", () => {
  test("parses a trailing footer, trims values, and keeps the last duplicate key", () => {
    const parsed = parseFooter(footer(["RESULT: FAIL", "RESULT: PASS", "EXIT:  0  "]));
    expect(parsed.present).toBe(true);
    expect(parsed.atEnd).toBe(true);
    expect(parsed.errors).toEqual([]);
    expect(parsed.values).toEqual({ RESULT: "PASS", EXIT: "0" });
  });

  test("reports a missing footer and an unclosed footer", () => {
    expect(parseFooter("# no footer\n")).toMatchObject({ present: false, atEnd: false, errors: [] });
    expect(parseFooter("<!-- team-footer -->\nRESULT: PASS\n")).toMatchObject({
      present: false,
      errors: ["Unclosed team-footer block."],
    });
  });

  test("requires the footer to be the last content and rejects malformed lines and keys", () => {
    const beforeContent = parseFooter(`${footer(["STATUS: APPROVED"])}\ntrailing text\n`);
    expect(beforeContent.present).toBe(true);
    expect(beforeContent.atEnd).toBe(false);

    const malformed = parseFooter(footer(["STATUS: APPROVED", "not a key"]));
    expect(malformed.errors).toEqual(["Unrecognized footer line: not a key"]);

    const wrongCase = parseFooter(footer(["status: approved"]));
    expect(wrongCase.present).toBe(true);
    expect(wrongCase.values).toEqual({});
    expect(wrongCase.errors[0]).toContain("Unrecognized footer line");
  });

  test("uses the last footer block and its keys are case-sensitive", () => {
    const parsed = parseFooter([
      "<!-- team-footer -->",
      "STATUS: REJECTED",
      "<!-- /team-footer -->",
      "more prose",
      "<!-- team-footer -->",
      "STATUS: APPROVED",
      "<!-- /team-footer -->",
    ].join("\n"));
    expect(parsed.present).toBe(true);
    expect(parsed.atEnd).toBe(true);
    expect(parsed.values.STATUS).toBe("APPROVED");
  });

  test("parses only safe integer values", () => {
    expect(parseInteger("0")).toBe(0);
    expect(parseInteger(" 12 ")).toBe(12);
    expect(parseInteger("-3")).toBe(-3);
    expect(parseInteger("1.5")).toBeUndefined();
    expect(parseInteger("abc")).toBeUndefined();
    expect(parseInteger("999999999999999999999999")).toBeUndefined();
    expect(parseInteger(undefined)).toBeUndefined();
  });
});

describe("phase gate table", () => {
  test("artifact-only phases require their artifact and nothing else", () => {
    for (const phase of ["brainstorm", "plan", "implement", "docs", "retro"] as const) {
      expect(artifactNameForPhase(phase)).toBe(PHASE_ARTIFACTS[phase]);
      expect(needsFooter(phase)).toBe(false);
      expectGate(gate(phase, undefined), false, "missing_artifact");
      expectGate(gate(phase, "# done\n"), true, "ok");
    }
    expect(artifactNameForPhase("done")).toBeUndefined();
    expectGate(gate("done", undefined), true, "ok");
  });

  test("spec requires APPROVED and a human_approval decision note", () => {
    expectGate(gate("spec", undefined), false, "missing_artifact");
    expectGate(gate("spec", "# Spec\n"), false, "missing_footer");
    expectGate(gate("spec", `${footer(["STATUS: APPROVED"])}\ntrailing\n`), false, "footer_not_at_end");
    expectGate(gate("spec", footer(["status: APPROVED"])), false, "invalid_footer");
    expectGate(gate("spec", footer(["STATUS: PENDING"])), false, "status_not_approved");
    expectGate(gate("spec", footer(["STATUS: APPROVED"])), false, "missing_approval_note");
    expectGate(
      gate("spec", footer(["STATUS: APPROVED"]), {
        notes: [{ kind: "finding", text: "human_approval looks fine" }],
      }),
      false,
      "missing_approval_note",
    );
    expectGate(
      gate("spec", footer(["STATUS: APPROVED"]), {
        notes: [{ kind: "decision", text: "Approved by the team." }],
      }),
      false,
      "missing_approval_note",
    );
    expectGate(
      gate("spec", footer(["STATUS: APPROVED"]), {
        notes: [{ kind: "decision", text: "human approval: the human said yes" }],
      }),
      true,
      "ok",
    );
    expectGate(
      gate("spec", footer(["STATUS: APPROVED"]), {
        notes: [{ kind: "decision", text: "human-approval recorded" }],
      }),
      true,
      "ok",
    );
  });

  test("test report PASS requires COMMAND and EXIT: 0", () => {
    expectGate(gate("test", "# Tests\n"), false, "missing_footer");
    expectGate(gate("test", footer(["RESULT: PASS", "EXIT: 0"])), false, "invalid_footer");
    expectGate(gate("test", footer(["RESULT: PASS", "COMMAND: bun test"])), false, "invalid_footer");
    expectGate(gate("test", footer(["RESULT: PASS", "COMMAND: bun test", "EXIT: no"])), false, "invalid_footer");
    expectGate(gate("test", footer(["RESULT: PASS", "COMMAND: bun test", "EXIT: 1"])), false, "test_not_passed");
    expectGate(gate("test", footer(["RESULT: PASS", "COMMAND: bun test", "EXIT: 0"])), true, "ok");
  });

  test("test report SKIPPED needs no test command and a decision note", () => {
    expectGate(
      gate("test", footer(["RESULT: SKIPPED"]), { profile: testCommandProfile }),
      false,
      "test_skipped_with_test_command",
    );
    expectGate(gate("test", footer(["RESULT: SKIPPED"])), false, "test_skipped_needs_justification");
    expectGate(
      gate("test", footer(["RESULT: SKIPPED"]), {
        notes: [{ kind: "decision", text: "This repository is documentation-only." }],
      }),
      true,
      "ok",
    );
    expectGate(gate("test", footer(["RESULT: SKIPPED"])), false, "test_skipped_needs_justification");
    expectGate(
      gate("test", footer(["RESULT: SKIPPED"]), {
        profile: testCommandProfile,
        notes: [{ kind: "decision", text: "No tests exist yet." }],
      }),
      false,
      "test_skipped_with_test_command",
    );
  });

  test("test report FAIL, unknown results, and malformed footer fail", () => {
    expectGate(gate("test", footer(["RESULT: FAIL", "COMMAND: bun test", "EXIT: 1"])), false, "test_not_passed");
    expectGate(gate("test", footer(["RESULT: MAYBE", "EXIT: 0"])), false, "invalid_footer");
    expectGate(gate("test", footer(["RESULT: PASS", "COMMAND: bun test", "EXIT: 0", "broken"])), false, "invalid_footer");
  });

  test("test gate errors always include the full RESULT, COMMAND, EXIT schema", () => {
    const failing = [
      gate("test", undefined),
      gate("test", "# Tests\n"),
      gate("test", `${footer(["RESULT: PASS"])}\ntrailing\n`),
      gate("test", footer(["RESULT: PASS", "COMMAND: bun test", "EXIT: 0", "broken"])),
      gate("test", footer(["RESULT: PASS", "EXIT: 0"])),
      gate("test", footer(["RESULT: PASS", "COMMAND: bun test"])),
      gate("test", footer(["RESULT: PASS", "COMMAND: bun test", "EXIT: no"])),
      gate("test", footer(["RESULT: PASS", "COMMAND: bun test", "EXIT: 1"])),
      gate("test", footer(["RESULT: FAIL", "COMMAND: bun test", "EXIT: 1"])),
      gate("test", footer(["RESULT: MAYBE", "COMMAND: bun test", "EXIT: 0"])),
      gate("test", footer(["RESULT: SKIPPED"]), { profile: testCommandProfile }),
      gate("test", footer(["RESULT: SKIPPED"])),
      gate("test", footer(["RESULT: PASS", "COMMAND: bun test", "EXIT: 0"]), {
        pendingBackgroundJobs: [{
          shell_id: "sh_1",
          session_id: "tester-session",
          command: "bun test",
          agent: "tester",
          started_at: "2026-01-01T10:00:00.000Z",
        }],
      }),
    ];
    for (const result of failing) {
      expect(result.ok).toBe(false);
      expect(result.message).toContain("RESULT");
      expect(result.message).toContain("COMMAND");
      expect(result.message).toContain("EXIT");
    }

    const pending = failing[failing.length - 1]!;
    expect(pending.code).toBe("pending_background_jobs");
    expect(pending.message).toContain("bun test");
  });

  test("qa requires VERDICT: PASS", () => {
    expectGate(gate("qa", undefined), false, "missing_artifact");
    expectGate(gate("qa", footer(["VERDICT: FAIL"])), false, "verdict_not_pass");
    expectGate(gate("qa", footer(["VERDICT: pass"])), false, "verdict_not_pass");
    expectGate(gate("qa", footer(["VERDICT: PASS"])), true, "ok");
  });

  test("adversary requires an integer BLOCKERS count of zero", () => {
    expectGate(gate("adversary", footer(["BLOCKERS: many"])), false, "invalid_footer");
    expectGate(gate("adversary", footer(["BLOCKERS: 2"])), false, "blockers");
    expectGate(gate("adversary", footer(["BLOCKERS: 0"])), true, "ok");
  });

  test("review freshness accepts legacy unmarked generation 1 and enforces GENERATION from generation 2", () => {
    const cases = [
      { phase: "qa" as const, required: "VERDICT: PASS", artifact: "qa.md" },
      { phase: "adversary" as const, required: "BLOCKERS: 0", artifact: "adversary.md" },
    ];

    for (const { phase, required, artifact } of cases) {
      const legacy = gate(phase, footer([required]), { reviewGeneration: 1 });
      expect(legacy.ok).toBe(true);
      expect(legacy.freshness).toEqual({
        expected: 1,
        found: null,
        stale: false,
        accepted: true,
        reason: "legacy_unmarked",
      });

      const missingAtTwo = gate(phase, footer([required]), { reviewGeneration: 2 });
      expect(missingAtTwo.ok).toBe(false);
      expect(missingAtTwo.code).toBe("stale_review_artifact");
      expect(missingAtTwo.freshness).toEqual({
        expected: 2,
        found: null,
        stale: true,
        accepted: false,
        reason: "missing_generation",
      });
      expect(missingAtTwo.message).toContain(artifact);
      expect(missingAtTwo.message).toContain("expected GENERATION: 2");

      const mismatch = gate(phase, footer([required, "GENERATION: 1"]), { reviewGeneration: 2 });
      expect(mismatch.ok).toBe(false);
      expect(mismatch.code).toBe("stale_review_artifact");
      expect(mismatch.freshness).toEqual({
        expected: 2,
        found: 1,
        stale: true,
        accepted: false,
        reason: "generation_mismatch",
      });
      expect(mismatch.message).toContain("found GENERATION: 1");
      expect(mismatch.message).toContain("expected GENERATION: 2");

      const current = gate(phase, footer([required, "GENERATION: 2"]), { reviewGeneration: 2 });
      expect(current.ok).toBe(true);
      expect(current.code).toBe("ok");
      expect(current.freshness).toEqual({
        expected: 2,
        found: 2,
        stale: false,
        accepted: true,
        reason: "current",
      });

      const malformed = gate(phase, footer([required, "GENERATION: two"]), { reviewGeneration: 2 });
      expect(malformed.ok).toBe(false);
      expect(malformed.code).toBe("stale_review_artifact");
      expect(malformed.freshness).toMatchObject({ stale: true, reason: "invalid_generation" });
    }
  });

  test("a mismatched GENERATION marker is rejected even at generation 1", () => {
    const result = gate("qa", footer(["VERDICT: PASS", "GENERATION: 2"]), { reviewGeneration: 1 });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("stale_review_artifact");
    expect(result.freshness).toMatchObject({ expected: 1, found: 2, stale: true, reason: "generation_mismatch" });
  });

  test("covers every phase name exactly once in the artifact table", () => {
    const artifactPhases = Object.keys(PHASE_ARTIFACTS).sort();
    expect(artifactPhases).toEqual(PHASES.filter((phase) => phase !== "done").sort());
  });
});
