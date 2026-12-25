import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import deliveryTeam, { getDeliveryTeamSnapshot } from "../../src/index";
import { runTeamCli } from "../../src/cli/team";
import { getDefaultPrompt, withRuntimeGuidance } from "../../src/prompts";
import { REVIEW_WAVE_GUIDANCE, REVIEW_WAVE_HEADING } from "../../src/prompts/review-wave";
import { promptProposalSha } from "../../src/prompts/proposals";
import { ROLE_COLORS, ROLE_IDS } from "../../src/roles";
import { openDatabase } from "../../src/state/db";
import { PromptRepository } from "../../src/state/prompts";
import { createFakeContext, fakeModel } from "../fakes/ctx";

const temporaryDirectories: string[] = [];

const EXPECTED_TOOL_NAMES = [
  "team_advance",
  "team_commit_docs",
  "team_lesson_propose",
  "team_loop",
  "team_note",
  "team_rewind",
  "team_stack",
  "team_stack_update",
  "team_start",
  "team_status",
  "team_worktree",
] as const;

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("delivery-team plugin registration", () => {
  test("exports the expected plugin id and registers all roles and commands", async () => {
    const fake = createFakeContext({ projectDirectory: tempProject() });
    const cleanup = await deliveryTeam.setup(fake.context);
    assertCleanup(cleanup);

    expect(deliveryTeam.id).toBe("delivery-team");
    expect([...fake.state.agents.keys()].sort()).toEqual([...ROLE_IDS].sort());
    expect(fake.state.agents.get("team-lead")?.mode).toBe("primary");
    expect([...fake.state.commands.keys()]).toEqual(["team", "team-status", "team-retro"]);
    expect(fake.state.reloadCount).toBe(1);
    expect(fake.state.commandReloadCount).toBe(1);
    expect(getDeliveryTeamSnapshot(fake.context)?.commands).toEqual(["team", "team-status", "team-retro"]);
    for (const id of ROLE_IDS) {
      expect(fake.state.agents.get(id)?.model).toBeUndefined();
      expect(fake.state.agents.get(id)?.color).toBe(ROLE_COLORS[id]);
    }

    const snapshot = getDeliveryTeamSnapshot(fake.context);
    expect(snapshot?.models.roles.developer?.source).toBe("inherit");
    expect(snapshot?.models.events.some((event) => event.type === "model.diversity_warning")).toBe(true);

    await cleanup();
    expect(fake.state.commands.size).toBe(0);
    expect(fake.state.agentTransforms).toHaveLength(0);
    expect(getDeliveryTeamSnapshot(fake.context)).toBeUndefined();
  });

  test("respects disabled roles and remains idempotent for repeated setup", async () => {
    const fake = createFakeContext({ projectDirectory: tempProject(), options: { roles: { disabled: ["docs", "qa"] } } });
    const [cleanupA, cleanupB] = await Promise.all([
      deliveryTeam.setup(fake.context),
      deliveryTeam.setup(fake.context),
    ]);
    assertCleanup(cleanupA);
    assertCleanup(cleanupB);

    expect(cleanupA).toBe(cleanupB);
    expect(fake.state.agents.has("docs")).toBe(false);
    expect(fake.state.agents.has("qa")).toBe(false);
    expect(fake.state.agents.size).toBe(7);
    expect(fake.state.agentTransforms).toHaveLength(1);
    expect(fake.state.commands.size).toBe(3);
    expect(getDeliveryTeamSnapshot(fake.context)?.models.roles.docs).toBeUndefined();

    await cleanupA();
    await cleanupB();
    expect(fake.state.agentTransforms).toHaveLength(0);
    expect(fake.state.commands.size).toBe(0);
  });

  test("applies default and overridden role colors to enabled agents only", async () => {
    const fake = createFakeContext({
      projectDirectory: tempProject(),
      options: {
        roles: {
          disabled: ["docs"],
          colors: { developer: "#123ABC", docs: "#FFFFFF" },
        },
      },
    });
    const cleanup = await deliveryTeam.setup(fake.context);
    assertCleanup(cleanup);

    for (const id of ROLE_IDS.filter((role) => role !== "docs")) {
      expect(fake.state.agents.get(id)?.color).toBe(
        id === "developer" ? "#123ABC" : ROLE_COLORS[id],
      );
    }
    expect(fake.state.agents.has("docs")).toBe(false);

    await cleanup();
  });

  test("adds review wave guidance by default and only omits it for explicit false", async () => {
    const waveRoles = ["team-lead", "qa", "adversary", "docs"] as const;
    const defaultFake = createFakeContext({ projectDirectory: tempProject() });
    const defaultCleanup = await deliveryTeam.setup(defaultFake.context);
    assertCleanup(defaultCleanup);

    expect(defaultFake.state.tools.has("team_worktree")).toBe(true);
    expect(defaultFake.state.tools.size).toBe(11);
    expect([...defaultFake.state.tools.keys()].sort()).toEqual([...EXPECTED_TOOL_NAMES]);
    for (const role of waveRoles) {
      expect(defaultFake.state.agents.get(role)?.system).toContain(REVIEW_WAVE_HEADING);
    }
    for (const role of ROLE_IDS.filter((id) => !(waveRoles as readonly string[]).includes(id))) {
      expect(defaultFake.state.agents.get(role)?.system).not.toContain(REVIEW_WAVE_HEADING);
    }
    await defaultCleanup();

    const enabledFake = createFakeContext({
      projectDirectory: tempProject(),
      options: { reviews: { parallel: true } },
    });
    const enabledCleanup = await deliveryTeam.setup(enabledFake.context);
    assertCleanup(enabledCleanup);

    expect([...enabledFake.state.tools.keys()].sort()).toEqual([...EXPECTED_TOOL_NAMES]);
    expect([...enabledFake.state.commands.keys()]).toEqual(["team", "team-status", "team-retro"]);
    for (const role of waveRoles) {
      expect(enabledFake.state.agents.get(role)?.system).toContain(REVIEW_WAVE_HEADING);
    }
    for (const role of ROLE_IDS.filter((id) => !(waveRoles as readonly string[]).includes(id))) {
      expect(enabledFake.state.agents.get(role)?.system).not.toContain(REVIEW_WAVE_HEADING);
    }
    await enabledCleanup();

    const disabledFake = createFakeContext({
      projectDirectory: tempProject(),
      options: { reviews: { parallel: false } },
    });
    const disabledCleanup = await deliveryTeam.setup(disabledFake.context);
    assertCleanup(disabledCleanup);
    expect(disabledFake.state.tools.has("team_worktree")).toBe(true);
    expect(disabledFake.state.tools.size).toBe(11);
    expect([...disabledFake.state.tools.keys()].sort()).toEqual([...EXPECTED_TOOL_NAMES]);
    expect([...disabledFake.state.commands.keys()]).toEqual(["team", "team-status", "team-retro"]);
    expect([...disabledFake.state.agents.keys()].sort()).toEqual([...ROLE_IDS].sort());
    const worktreeDescription = disabledFake.state.tools.get("team_worktree")?.description;
    expect(worktreeDescription).toContain("Always registered");
    expect(worktreeDescription).toContain("worktrees.enabled");
    expect(worktreeDescription).toContain("Git repository");
    for (const role of ROLE_IDS) {
      expect(disabledFake.state.agents.get(role)?.system).toBe(getDefaultPrompt(role));
      expect(disabledFake.state.agents.get(role)?.system).not.toContain(REVIEW_WAVE_HEADING);
    }
    await disabledCleanup();
  });

  test("appends wave guidance to an approved prompt override when enabled", async () => {
    const projectDirectory = mkdtempSync(path.join(os.tmpdir(), "delivery-team-plugin-"));
    temporaryDirectories.push(projectDirectory);
    const rootDir = path.join(projectDirectory, ".team");
    const promptDirectory = path.join(rootDir, "prompts");
    mkdirSync(promptDirectory, { recursive: true });
    const approvedText = "Human-approved team lead prompt.";
    writeFileSync(path.join(promptDirectory, "team-lead.md"), approvedText, "utf8");
    const { db } = await openDatabase(path.join(rootDir, "team.db"));
    try {
      const repository = new PromptRepository(db);
      const version = repository.recordProposal({
        role: "team-lead",
        sha: promptProposalSha(approvedText),
        path: "proposals/team-lead.20260101T000000Z.md",
      }).row;
      repository.setStatus(version.id, "approved", "2026-01-01T00:00:00.000Z");
    } finally {
      db.close();
    }

    const fake = createFakeContext({
      projectDirectory,
      options: { reviews: { parallel: true } },
    });
    const cleanup = await deliveryTeam.setup(fake.context);
    assertCleanup(cleanup);
    expect(fake.state.agents.get("team-lead")?.system).toBe(
      `${withRuntimeGuidance(approvedText)}\n\n${REVIEW_WAVE_HEADING}\n${REVIEW_WAVE_GUIDANCE["team-lead"]!}`,
    );
    await cleanup();
  });

  test("applies configured models, variants, steps, and context request parameters", async () => {
    const fake = createFakeContext({
      projectDirectory: tempProject(),
      options: {
        models: {
          roles: {
            developer: {
              model: "provider/coding",
              params: {
                reasoningEffort: "low",
                maxSteps: 7,
                temperature: 0.1,
                topP: 0.9,
                maxOutputTokens: 32,
              },
            },
          },
        },
      },
      models: [fakeModel("provider", "default"), fakeModel("provider", "coding")],
    });
    const cleanup = await deliveryTeam.setup(fake.context);
    assertCleanup(cleanup);

    const developer = fake.state.agents.get("developer");
    expect(developer?.model).toMatchObject({ id: "coding", providerID: "provider", variant: "low" });
    expect(developer?.steps).toBe(7);
    expect(getDeliveryTeamSnapshot(fake.context)?.models.roles.developer).toMatchObject({
      source: "role",
      model: "provider/coding#low",
      params: {
        temperature: 0.1,
        topP: 0.9,
        maxOutputTokens: 32,
        reasoningEffort: "low",
        maxSteps: 7,
      },
    });

    const event = await fake.invokeContextHook("developer", { existing: "kept" });
    expect(event.options).toEqual({ existing: "kept", temperature: 0.1, topP: 0.9, maxTokens: 32 });

    await cleanup();
    expect(fake.state.contextHook).toBeUndefined();
  });

  test("loads only approved prompt files and rereads them when the transform reloads", async () => {
    const projectDirectory = mkdtempSync(path.join(os.tmpdir(), "delivery-team-plugin-"));
    temporaryDirectories.push(projectDirectory);
    const rootDir = path.join(projectDirectory, ".team");
    const promptDirectory = path.join(rootDir, "prompts");
    mkdirSync(promptDirectory, { recursive: true });
    const promptPath = path.join(promptDirectory, "team-lead.md");
    const approvedText = "Human-approved team lead prompt.";
    writeFileSync(promptPath, approvedText, "utf8");
    const { db } = await openDatabase(path.join(rootDir, "team.db"));
    try {
      const repository = new PromptRepository(db);
      const version = repository.recordProposal({
        role: "team-lead",
        sha: promptProposalSha(approvedText),
        path: "proposals/team-lead.20260101T000000Z.md",
      }).row;
      repository.setStatus(version.id, "approved", "2026-01-01T00:00:00.000Z");
    } finally {
      db.close();
    }

    const fake = createFakeContext({
      projectDirectory,
      options: { reviews: { parallel: false } },
    });
    const cleanup = await deliveryTeam.setup(fake.context);
    assertCleanup(cleanup);
    expect(fake.state.agents.get("team-lead")?.system).toBe(withRuntimeGuidance(approvedText));

    writeFileSync(promptPath, "Unregistered prompt edit.", "utf8");
    fake.replayAgentTransforms();
    expect(fake.state.agents.get("team-lead")?.system).toBe(getDefaultPrompt("team-lead"));

    writeFileSync(promptPath, approvedText, "utf8");
    const proposalDirectory = path.join(rootDir, "proposals");
    mkdirSync(proposalDirectory, { recursive: true });
    const filename = "team-lead.20260101T000001Z.md";
    writeFileSync(path.join(proposalDirectory, filename), "Updated approved prompt.", "utf8");
    const output: string[] = [];
    const code = await runTeamCli(["prompts", "approve", filename, "--root", rootDir], {
      cwd: projectDirectory,
      stdout: (text) => output.push(text),
      stderr: (text) => output.push(text),
    });
    expect(code).toBe(0);
    fake.replayAgentTransforms();
    expect(fake.state.agents.get("team-lead")?.system).toBe(withRuntimeGuidance("Updated approved prompt."));
    await cleanup();
  });

  test("bad model references do not fail setup", async () => {
    const fake = createFakeContext({
      projectDirectory: tempProject(),
      options: { models: { roles: { developer: "not-a-model-reference" } } },
    });

    const cleanup = await deliveryTeam.setup(fake.context);
    assertCleanup(cleanup);
    expect(fake.state.agents.get("developer")?.model).toBeUndefined();
    expect(getDeliveryTeamSnapshot(fake.context)?.models.events.some(
      (event) => event.type === "model.fallback" && event.role === "developer",
    )).toBe(true);
    await cleanup();
  });
});

function tempProject(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "delivery-team-plugin-"));
  temporaryDirectories.push(directory);
  return directory;
}

function assertCleanup(value: unknown): asserts value is () => Promise<void> {
  if (typeof value !== "function") throw new Error("Expected plugin setup to return a cleanup function.");
}
