import { describe, expect, test } from "bun:test";
import { DEFAULT_PROMPTS, getDefaultPrompt } from "../../src/prompts";
import {
  REVIEW_WAVE_GUIDANCE,
  REVIEW_WAVE_HEADING,
  withReviewWaveGuidance,
} from "../../src/prompts/review-wave";
import { ROLE_BY_ID, ROLE_IDS } from "../../src/roles";

const STACK_DENYLIST = [
  /\bnpm\s+/i,
  /\bpytest\b/i,
  /\bgo\s+test\b/i,
  /\bcargo\b/i,
  /\bmvn\b/i,
  /\bgradle\b/i,
  /\bdotnet\b/i,
];

describe("built-in role prompts", () => {
  test("provides a single stack-neutral prompt for each role", () => {
    expect(Object.keys(DEFAULT_PROMPTS).sort()).toEqual([...ROLE_IDS].sort());
    for (const prompt of Object.values(DEFAULT_PROMPTS)) {
      expect(prompt).toContain("team_note");
      expect(prompt).toContain("team_loop");
      expect(prompt.toLowerCase()).toContain("pass paths, not content");
      expect(prompt.toLowerCase()).toContain("stay within your scope");
      expect(prompt).toContain("Stack Profile");
    }
  });

  test("names the role artifact and required footer for gated artifacts", () => {
    expect(DEFAULT_PROMPTS.researcher).toContain("brainstorm.md");
    expect(DEFAULT_PROMPTS.spec).toContain("spec.md");
    expect(DEFAULT_PROMPTS.spec).toContain("plan.md");
    expect(DEFAULT_PROMPTS.spec).toContain("Create both artifacts early");
    expect(DEFAULT_PROMPTS.spec).toContain("Do not spend the full step budget");
    expect(DEFAULT_PROMPTS.spec).toContain("STATUS: DRAFT");
    expect(DEFAULT_PROMPTS.developer).toContain("impl-notes.md");
    expect(DEFAULT_PROMPTS.tester).toContain("test-report.md");
    expect(DEFAULT_PROMPTS.tester).toContain("RESULT: PASS");
    expect(DEFAULT_PROMPTS.tester).toContain("COMMAND: <exact command from the Stack Profile>");
    expect(DEFAULT_PROMPTS.tester).toContain("EXIT: 0");
    expect(DEFAULT_PROMPTS["team-lead"]).toContain("COMMAND: <exact command from the Stack Profile>");
    expect(DEFAULT_PROMPTS.qa).toContain("VERDICT: PASS");
    expect(DEFAULT_PROMPTS.qa).toContain("GENERATION: <n>");
    expect(DEFAULT_PROMPTS.qa).toContain("review_wave.generation");
    expect(DEFAULT_PROMPTS.qa).toContain("gate.freshness.expected");
    expect(DEFAULT_PROMPTS.adversary).toContain("BLOCKERS: 0");
    expect(DEFAULT_PROMPTS.adversary).toContain("GENERATION: <n>");
    expect(DEFAULT_PROMPTS.adversary).toContain("review_wave.generation");
    expect(DEFAULT_PROMPTS["team-lead"]).toContain("GENERATION: <n>");
    expect(DEFAULT_PROMPTS.docs).toContain("docs.md");
    expect(DEFAULT_PROMPTS.docs).toContain("Create it early");
    expect(DEFAULT_PROMPTS.docs).toContain("Do not generate a patch through a script");
    expect(DEFAULT_PROMPTS.retro).toContain("retro.md");
    expect(DEFAULT_PROMPTS.retro).toContain("team_lesson_propose");
    expect(DEFAULT_PROMPTS.retro).toContain("proposals/<role>.<timestamp>.md");
    expect(DEFAULT_PROMPTS.retro).not.toContain("Do not propose");
    expect(DEFAULT_PROMPTS.retro).toContain("newly proposed lesson IDs");
    expect(DEFAULT_PROMPTS.retro).toContain("pending count");
    expect(DEFAULT_PROMPTS.retro).toContain("team lessons review");
    expect(DEFAULT_PROMPTS.retro).toContain("team lessons approve <id...>");
    expect(DEFAULT_PROMPTS.retro).toContain("team lessons reject <id...>");
    expect(DEFAULT_PROMPTS["team-lead"]).toContain("brainstorm -> spec -> plan -> implement -> test -> qa -> adversary -> docs -> retro -> done");
    expect(DEFAULT_PROMPTS["team-lead"]).toContain("ask the human");
    expect(DEFAULT_PROMPTS["team-lead"]).toContain("team_worktree");
    for (const prompt of [DEFAULT_PROMPTS["team-lead"], DEFAULT_PROMPTS.developer]) {
      expect(prompt).toContain("always registered");
      expect(prompt).toContain("isolated parallel task");
      expect(prompt).toContain("worktrees_disabled");
      expect(prompt).toContain("not_git_repository");
      expect(prompt).toContain("git_unavailable");
      expect(prompt).toContain("main checkout");
      expect(prompt).toContain("do not retry");
    }
    expect(DEFAULT_PROMPTS["team-lead"]).toContain("exact `artifact_dir`");
    expect(DEFAULT_PROMPTS["team-lead"]).toContain("never ask a different role to persist another role's artifact");
    expect(DEFAULT_PROMPTS["team-lead"]).toContain("If a subagent reaches its step limit");
    expect(DEFAULT_PROMPTS["team-lead"]).toContain("a deterministic script, or a patch generator as a scribe");
    expect(DEFAULT_PROMPTS["team-lead"]).toContain("Step budgets");
    expect(DEFAULT_PROMPTS["team-lead"]).toContain("team_status.step_budgets");
    expect(DEFAULT_PROMPTS["team-lead"]).toContain("stepsSource");
    expect(DEFAULT_PROMPTS["team-lead"]).toContain("80%");
    expect(DEFAULT_PROMPTS["team-lead"]).toContain("no runtime step-budget extension tool");
    expect(DEFAULT_PROMPTS["team-lead"]).toContain("focused re-dispatch");
    expect(DEFAULT_PROMPTS["team-lead"]).toContain("models.params.<role>.maxSteps");
    expect(DEFAULT_PROMPTS["team-lead"]).toContain("The lead never commits");
    expect(DEFAULT_PROMPTS["team-lead"]).toContain("Commit the existing verified tree now");
    expect(DEFAULT_PROMPTS["team-lead"]).toContain("spec and plan -> spec");
    expect(DEFAULT_PROMPTS["team-lead"]).toContain("built-in read-only plan agent");
    expect(DEFAULT_PROMPTS["team-lead"]).toContain("The plan phase is verification-only");
    expect(DEFAULT_PROMPTS["team-lead"]).toContain("never compile a draft");
    expect(DEFAULT_PROMPTS.spec).toContain("You own both the spec and plan phases");
    expect(DEFAULT_PROMPTS.developer).toContain("unique short name");
    expect(DEFAULT_PROMPTS.developer).toContain("For a sequential task in the main checkout");
    expect(DEFAULT_PROMPTS.developer).toContain("never leave verified work uncommitted");
    expect(DEFAULT_PROMPTS.developer).toContain("or ask the lead to commit");
  });

  test("names the full test-gate schema and prohibits background verification commands", () => {
    expect(DEFAULT_PROMPTS["team-lead"]).toContain("Test gate errors always include the full footer schema");
    for (const role of ["team-lead", "tester"] as const) {
      const prompt = DEFAULT_PROMPTS[role];
      expect(prompt).toContain("COMMAND");
      expect(prompt).toContain("RESULT");
      expect(prompt).toContain("EXIT");
      expect(prompt.toLowerCase()).toContain("never background");
      expect(prompt).toContain("foreground");
      expect(prompt).toContain("pending_background_jobs");
    }
    expect(DEFAULT_PROMPTS["team-lead"]).toContain("team_status.pending_jobs");
    expect(DEFAULT_PROMPTS.tester).toContain("team_status.pending_jobs");
  });

  test("keeps cross-role mechanics coherent for reviews, docs, budgets, retries, and background jobs", () => {
    for (const role of ["qa", "adversary"] as const) {
      const prompt = DEFAULT_PROMPTS[role];
      expect(prompt).toContain("GENERATION: <n>");
      expect(prompt).toContain("team_status.review_wave.generation");
      expect(prompt).toContain("team_status.gate.freshness.expected");
      expect(prompt).toContain("stale_review_artifact");
    }
    const lead = DEFAULT_PROMPTS["team-lead"];
    expect(lead).toContain("stale_review_artifact");
    expect(lead).toContain("<run>/archive/<stem>.g<old>.md");
    expect(lead).toContain('failure_kind="infrastructure"');
    expect(lead).toContain("maxInfraRetries");
    expect(lead).toContain("fresh, unconsumed corroborating event");
    expect(lead).toContain("workflow loop counter");
    expect(lead).toContain("team_commit_docs");
    expect(lead).toContain("no shell");
    expect(lead).toContain("no config knob");
    expect(lead).toContain("verification-only");

    const docs = DEFAULT_PROMPTS.docs;
    expect(docs).toContain("team_commit_docs");
    expect(docs).toContain("verification-only");
    expect(docs).toMatch(/no shell/i);
    expect(docs).toContain("no config knob");
    expect(docs).toContain("changed: false");
    expect(docs).toContain("no remote or repository-management actions");
    expect(ROLE_BY_ID.docs.toolNeeds).toContain("team_commit_docs");
    for (const role of ROLE_IDS.filter((id) => id !== "docs")) {
      expect(ROLE_BY_ID[role].toolNeeds).not.toContain("team_commit_docs");
    }

    expect(DEFAULT_PROMPTS.retro).toContain("newly proposed lesson IDs");
    expect(DEFAULT_PROMPTS.retro).toContain("pending count");
    expect(DEFAULT_PROMPTS.retro).toContain("team lessons review");

    for (const role of ["team-lead", "tester"] as const) {
      const prompt = DEFAULT_PROMPTS[role];
      expect(prompt).toContain("pending_background_jobs");
      expect(prompt).toContain("team_status.pending_jobs");
      expect(prompt).toContain("RESULT");
      expect(prompt).toContain("COMMAND");
      expect(prompt).toContain("EXIT");
    }

    const all = Object.values(DEFAULT_PROMPTS).join("\n");
    expect(all).not.toMatch(/\bdeveloper\b[^\n]{0,30}\b80\b/);
    expect(all).not.toMatch(/\badversary\b[^\n]{0,30}\b60\b/);
    expect(all).not.toContain("does not delete, move, archive, or freshness-check");
  });

  test("adds Code Mode and artifact-path guidance to every effective prompt", () => {
    for (const role of ROLE_IDS) {
      expect(getDefaultPrompt(role)).toContain("## Code Mode runtime");
      expect(getDefaultPrompt(role)).toContain("tools.team_*");
      expect(getDefaultPrompt(role)).toContain("Do not use `import()`");
      expect(getDefaultPrompt(role)).toContain("## Artifact paths");
      expect(getDefaultPrompt(role)).toContain("<artifact_dir>/brainstorm.md");
      expect(getDefaultPrompt(role)).toContain("Create the required artifact early");
    }
  });

  test("adds parallel review wave guidance only when enabled for the four wave roles", () => {
    const waveRoles = ["team-lead", "qa", "adversary", "docs"] as const;
    for (const prompt of Object.values(DEFAULT_PROMPTS)) {
      expect(prompt).not.toContain(REVIEW_WAVE_HEADING);
    }
    for (const role of ROLE_IDS) {
      expect(getDefaultPrompt(role, { reviewWave: false })).toBe(getDefaultPrompt(role));
      expect(getDefaultPrompt(role)).not.toContain(REVIEW_WAVE_HEADING);
    }
    for (const role of waveRoles) {
      const enabled = getDefaultPrompt(role, { reviewWave: true });
      expect(enabled).toBe(`${getDefaultPrompt(role)}\n\n${REVIEW_WAVE_HEADING}\n${REVIEW_WAVE_GUIDANCE[role]!}`);
      expect(enabled).toContain(REVIEW_WAVE_HEADING);
      expect(withReviewWaveGuidance(enabled, role, true)).toBe(enabled);
      expect(withReviewWaveGuidance(enabled, role, false)).toBe(enabled);
    }
    for (const role of ROLE_IDS.filter((id) => !(waveRoles as readonly string[]).includes(id))) {
      expect(getDefaultPrompt(role, { reviewWave: true })).toBe(getDefaultPrompt(role));
    }

    expect(getDefaultPrompt("team-lead", { reviewWave: true })).toContain("same turn");
    expect(getDefaultPrompt("team-lead", { reviewWave: true })).toContain("review_wave.ready");
    expect(getDefaultPrompt("team-lead", { reviewWave: true })).toContain("qa -> docs");
    expect(getDefaultPrompt("team-lead", { reviewWave: true })).toContain("never rewind to `adversary`");
    expect(getDefaultPrompt("team-lead", { reviewWave: true })).toContain("stale_review_artifact");
    expect(getDefaultPrompt("qa", { reviewWave: true })).toContain("You own only `qa.md`");
    expect(getDefaultPrompt("qa", { reviewWave: true })).toContain("GENERATION: <n>");
    expect(getDefaultPrompt("adversary", { reviewWave: true })).toContain("BLOCKERS: 0");
    expect(getDefaultPrompt("adversary", { reviewWave: true })).toContain("GENERATION: <n>");
    expect(getDefaultPrompt("docs", { reviewWave: true })).toContain("after the review barrier passes");
  });

  test("keeps enabled wave guidance stack-neutral and free of model ids", () => {
    const enabledText = (["team-lead", "qa", "adversary", "docs"] as const)
      .map((role) => getDefaultPrompt(role, { reviewWave: true }))
      .join("\n");
    for (const pattern of STACK_DENYLIST) expect(enabledText).not.toMatch(pattern);
    expect(enabledText).not.toMatch(/\b(?:gpt|claude|gemini|deepseek|llama|mistral)\b/i);
  });

  test("contains no unlabeled stack-specific command examples", () => {
    const promptText = Object.values(DEFAULT_PROMPTS)
      .map(removeLabeledExampleBlocks)
      .join("\n");
    for (const pattern of STACK_DENYLIST) expect(promptText).not.toMatch(pattern);
  });
});

function removeLabeledExampleBlocks(prompt: string): string {
  return prompt.replace(/```([^\n]*)\n[\s\S]*?```/g, (block, header: string) => (
    /example/i.test(header) ? "" : block
  ));
}
