import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { parseConfig } from "../../src/config";
import { resolveModels } from "../../src/models";
import {
  STEP_BUDGET_WARNING_THRESHOLD,
  computeStepBudgets,
  defaultStepBudgets,
  reachedWarningThreshold,
  stepBudgetsFromRoutes,
  type StepBudgetSeed,
} from "../../src/state/step-budgets";
import type { CatalogModel, ModelCatalog } from "../../src/compat";

describe("step budget derivation", () => {
  test("extracts default, config, and unlimited sources from routes and persisted rows", () => {
    const budgets = stepBudgetsFromRoutes([
      { role: "team-lead", stepsSource: "unlimited", params: { stepsSource: "unlimited" } },
      { role: "developer", steps: 12, stepsSource: "config", params: { maxSteps: 12, stepsSource: "config" } },
      { role: "adversary", steps: 80, stepsSource: "default", params: { maxSteps: 80, stepsSource: "default" } },
      // Legacy stored rows without an explicit stepsSource fall back best-effort.
      { role: "tester", params: { maxSteps: 50 } },
      { role: "qa", params: { maxSteps: 9 } },
      { role: "not-a-role", steps: 10, stepsSource: "config" },
    ]);

    expect(budgets).toEqual([
      { role: "team-lead", stepsSource: "unlimited" },
      { role: "developer", steps: 12, stepsSource: "config" },
      { role: "tester", steps: 50, stepsSource: "default" },
      { role: "qa", steps: 9, stepsSource: "config" },
      { role: "adversary", steps: 80, stepsSource: "default" },
    ]);
  });

  test("derives stepsSource directly from model resolution and uses the raised defaults", () => {
    const config = parseConfig({
      models: { params: { developer: { maxSteps: 12 } } },
    }, "/project").models;
    const resolution = resolveModels(config, catalog());

    expect(resolution.routes["team-lead"]).toMatchObject({ stepsSource: "unlimited" });
    expect(resolution.routes["team-lead"]?.steps).toBeUndefined();
    expect(resolution.routes.developer).toMatchObject({ steps: 12, stepsSource: "config" });
    expect(resolution.routes.developer?.params).toMatchObject({ maxSteps: 12, stepsSource: "config" });
    expect(resolution.routes.adversary).toMatchObject({ steps: 80, stepsSource: "default" });
    expect(resolution.routes.adversary?.params).toMatchObject({ maxSteps: 80, stepsSource: "default" });

    const budgets = stepBudgetsFromRoutes(Object.values(resolution.routes)
      .filter((route): route is NonNullable<typeof route> => route !== undefined));
    expect(budgets.find((budget) => budget.role === "developer")).toEqual({
      role: "developer",
      steps: 12,
      stepsSource: "config",
    });
    expect(budgets.find((budget) => budget.role === "team-lead")).toEqual({
      role: "team-lead",
      stepsSource: "unlimited",
    });
  });

  test("explicit config matching the role default still reports config source", () => {
    const config = parseConfig({
      models: { params: { developer: { maxSteps: 100 } } },
    }, "/project").models;
    const route = resolveModels(config, catalog()).routes.developer;
    expect(route?.steps).toBe(100);
    expect(route?.stepsSource).toBe("config");
  });

  test("defaultStepBudgets covers every role with raised developer and adversary defaults", () => {
    const budgets = defaultStepBudgets();
    expect(budgets.find((budget) => budget.role === "team-lead")).toEqual({
      role: "team-lead",
      stepsSource: "unlimited",
    });
    expect(budgets.find((budget) => budget.role === "developer")).toEqual({
      role: "developer",
      steps: 100,
      stepsSource: "default",
    });
    expect(budgets.find((budget) => budget.role === "adversary")).toEqual({
      role: "adversary",
      steps: 80,
      stepsSource: "default",
    });
    expect(budgets.every((budget) => budget.stepsSource !== "unlimited" || budget.steps === undefined)).toBe(true);
  });
});

describe("observed steps and warnings", () => {
  const budgets: StepBudgetSeed[] = [
    { role: "team-lead", stepsSource: "unlimited" },
    { role: "developer", steps: 10, stepsSource: "config" },
    { role: "adversary", steps: 80, stepsSource: "default" },
  ];

  test("sums messages rows per run session and attributes roles best-effort", () => {
    const summary = computeStepBudgets(budgets, {
      sessions: [
        { id: "session-dev-1", agent: "developer" },
        { id: "session-dev-2", agent: "developer" },
        { id: "session-lead", agent: "team-lead" },
      ],
      messages: [
        ...Array.from({ length: 7 }, (_, index) => ({
          session_id: "session-dev-1",
          agent: "developer",
          id: `m1-${index}`,
        })),
        ...Array.from({ length: 3 }, (_, index) => ({
          session_id: "session-dev-2",
          agent: null,
          id: `m2-${index}`,
        })),
        { session_id: "session-lead", agent: "team-lead" },
        // Orphan session rows still contribute through the message agent.
        { session_id: "session-orphan", agent: "adversary" },
      ],
    });

    expect(summary.roles.developer).toEqual({
      role: "developer",
      steps: 10,
      stepsSource: "config",
      observed: 10,
      warning: true,
    });
    expect(summary.roles.adversary).toMatchObject({ observed: 1, warning: false });
    expect(summary.roles["team-lead"]).toMatchObject({ observed: 1, warning: false });
    expect(summary.sessions).toEqual([
      { session_id: "session-dev-1", role: "developer", observed: 7 },
      { session_id: "session-dev-2", role: "developer", observed: 3 },
      { session_id: "session-lead", role: "team-lead", observed: 1 },
      { session_id: "session-orphan", role: "adversary", observed: 1 },
    ]);
  });

  test("treats missing rows and missing observations as zero without throwing", () => {
    const empty = computeStepBudgets(budgets);
    expect(empty.roles.developer).toMatchObject({ observed: 0, warning: false });
    expect(empty.roles["team-lead"]).toMatchObject({ observed: 0, warning: false });
    expect(empty.sessions).toEqual([]);
    expect(empty.warnings).toEqual([]);

    const malformed = computeStepBudgets(budgets, {
      messages: [null as never, {} as never],
      sessions: [null as never, { id: "" } as never],
    });
    expect(malformed.roles.developer).toMatchObject({ observed: 0, warning: false });
    expect(() => computeStepBudgets(undefined, undefined)).not.toThrow();
  });

  test("warns at 80% of the configured budget and not below it", () => {
    expect(STEP_BUDGET_WARNING_THRESHOLD).toBe(0.8);
    expect(reachedWarningThreshold(79, 100)).toBe(false);
    expect(reachedWarningThreshold(80, 100)).toBe(true);
    expect(reachedWarningThreshold(7, 10)).toBe(false);
    expect(reachedWarningThreshold(8, 10)).toBe(true);
    expect(reachedWarningThreshold(2, 3)).toBe(false);
    expect(reachedWarningThreshold(3, 3)).toBe(true);

    const below = computeStepBudgets(budgets, {
      sessions: [{ id: "dev", agent: "developer" }],
      messages: Array.from({ length: 7 }, () => ({ session_id: "dev", agent: "developer" })),
    });
    expect(below.roles.developer).toMatchObject({ observed: 7, warning: false });
    expect(below.warnings).toEqual([]);

    const atThreshold = computeStepBudgets(budgets, {
      sessions: [{ id: "dev", agent: "developer" }],
      messages: Array.from({ length: 8 }, () => ({ session_id: "dev", agent: "developer" })),
    });
    expect(atThreshold.roles.developer).toMatchObject({ observed: 8, warning: true });
    expect(atThreshold.warnings).toHaveLength(1);
    expect(atThreshold.warnings[0]).toMatchObject({
      role: "developer",
      steps: 10,
      observed: 8,
      threshold: 0.8,
      percent: 80,
    });
    expect(atThreshold.warnings[0]!.message).toContain("8/10");
    expect(atThreshold.warnings[0]!.message).toContain("80%");
  });

  test("never warns for an unlimited budget", () => {
    const summary = computeStepBudgets(budgets, {
      sessions: [{ id: "lead", agent: "team-lead" }],
      messages: Array.from({ length: 500 }, () => ({ session_id: "lead", agent: "team-lead" })),
    });
    expect(summary.roles["team-lead"]).toMatchObject({ observed: 500, warning: false });
    expect(summary.roles["team-lead"]?.steps).toBeUndefined();
    expect(summary.warnings).toEqual([]);
  });

  test("README documents visible budgets, warning meaning, and continuation", () => {
    const readme = readFileSync(path.resolve(import.meta.dir, "../../README.md"), "utf8");
    expect(readme).toContain("Step budgets and continuation");
    expect(readme).toContain("stepsSource");
    expect(readme).toContain("`default`, `config`, or `unlimited`");
    expect(readme).toContain("observed completed steps per run session");
    expect(readme).toContain("80%");
    expect(readme).toContain("team_loop");
    expect(readme).toContain("focused re-dispatch");
    expect(readme).toContain("models.params.<role>.maxSteps");
    expect(readme).toContain("no runtime step-budget extension tool");
    expect(readme).toContain("| `developer` | 100 |");
    expect(readme).toContain("| `adversary` | 80 |");
  });
});

function catalog(models: readonly CatalogModel[] = []): ModelCatalog {
  return {
    models: [...models],
    providers: [{ id: "provider", activation: "enabled" }],
    defaultModel: models[0],
    modelsAvailable: true,
    providersAvailable: true,
    defaultLookupSucceeded: true,
    warnings: [],
  };
}
