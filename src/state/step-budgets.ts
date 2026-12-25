import { isRoleId, ROLE_BY_ID, ROLE_IDS, type RoleId, type StepsSource } from "../roles";

export const STEP_BUDGET_WARNING_THRESHOLD = 0.8;

export interface StepBudgetSeed {
  readonly role: RoleId;
  readonly steps?: number;
  readonly stepsSource: StepsSource;
}

export interface StepBudgetRouteLike {
  readonly role: string;
  readonly steps?: unknown;
  readonly stepsSource?: unknown;
  readonly params?: Readonly<Record<string, unknown>>;
}

export interface StepMessageLike {
  readonly session_id?: string | null;
  readonly agent?: string | null;
}

export interface StepSessionLike {
  readonly id: string;
  readonly agent?: string | null;
}

export interface StepBudgetObservationInput {
  readonly messages?: readonly StepMessageLike[];
  readonly sessions?: readonly StepSessionLike[];
}

export interface SessionStepObservation {
  readonly session_id: string;
  readonly role: RoleId | null;
  readonly observed: number;
}

export interface RoleStepBudget {
  readonly role: RoleId;
  readonly steps?: number;
  readonly stepsSource: StepsSource;
  readonly observed: number;
  readonly warning: boolean;
}

export interface StepBudgetWarning {
  readonly role: RoleId;
  readonly steps: number;
  readonly observed: number;
  readonly threshold: number;
  readonly percent: number;
  readonly message: string;
}

export interface StepBudgetSummary {
  readonly threshold: number;
  readonly roles: Readonly<Partial<Record<RoleId, RoleStepBudget>>>;
  readonly sessions: readonly SessionStepObservation[];
  readonly warnings: readonly StepBudgetWarning[];
}

export function isStepsSource(value: unknown): value is StepsSource {
  return value === "default" || value === "config" || value === "unlimited";
}

/**
 * Build step-budget seeds from resolved model routes (with `steps` and
 * `stepsSource`) or persisted `run_models` rows (params carry the effective
 * `maxSteps` and, for new snapshots, `stepsSource`). Missing fields are
 * best-effort inferred from role defaults; invalid roles are ignored.
 */
export function stepBudgetsFromRoutes(
  routes: readonly StepBudgetRouteLike[] | undefined,
): StepBudgetSeed[] {
  if (!Array.isArray(routes)) return [];
  const byRole = new Map<RoleId, StepBudgetSeed>();
  for (const route of routes) {
    if (!route || typeof route !== "object") continue;
    const roleValue: unknown = route.role;
    if (!isRoleId(roleValue)) continue;
    const role = roleValue;
    const params = isRecord(route.params) ? route.params : {};
    const routeSteps = positiveNumber(route.steps);
    const paramSteps = positiveNumber(params.maxSteps);
    const roleDefault = ROLE_BY_ID[role].maxSteps;
    const steps = routeSteps ?? paramSteps ?? roleDefault;
    const declared = route.stepsSource ?? params.stepsSource;
    const inferred: StepsSource = steps === undefined
      ? "unlimited"
      : roleDefault !== undefined && steps === roleDefault
        ? "default"
        : "config";
    let stepsSource: StepsSource = isStepsSource(declared) ? declared : inferred;
    if (steps === undefined) stepsSource = "unlimited";
    else if (stepsSource === "unlimited") stepsSource = "config";
    const entry: StepBudgetSeed = {
      role,
      stepsSource,
      ...(steps !== undefined ? { steps } : {}),
    };
    byRole.set(role, entry);
  }
  return ROLE_IDS
    .map((role) => byRole.get(role))
    .filter((entry): entry is StepBudgetSeed => entry !== undefined);
}

export function defaultStepBudgets(): StepBudgetSeed[] {
  return ROLE_IDS.map((role): StepBudgetSeed => {
    const steps = ROLE_BY_ID[role].maxSteps;
    return steps === undefined
      ? { role, stepsSource: "unlimited" }
      : { role, steps, stepsSource: "default" };
  });
}

/**
 * Summarize configured budgets against observed completed steps. Observed
 * counts are best-effort: they come from existing `messages` rows grouped per
 * run session (and attributed to a role through the session agent or message
 * agent). Missing rows or malformed entries degrade to zero/empty, never throw.
 */
export function computeStepBudgets(
  budgets: readonly StepBudgetSeed[] | undefined,
  observations: StepBudgetObservationInput | undefined = {},
): StepBudgetSummary {
  const seeds = Array.isArray(budgets) ? budgets : [];
  const sessions = Array.isArray(observations?.sessions) ? observations.sessions : [];
  const messages = Array.isArray(observations?.messages) ? observations.messages : [];

  const sessionAgents = new Map<string, RoleId | null>();
  const sessionCounts = new Map<string, number>();
  const sessionRoles = new Map<string, { role: RoleId | null }>();

  for (const session of sessions) {
    if (!session || typeof session !== "object" || typeof session.id !== "string" || !session.id) continue;
    const role = isRoleId(session.agent) ? session.agent : null;
    sessionAgents.set(session.id, role);
    if (!sessionCounts.has(session.id)) sessionCounts.set(session.id, 0);
    sessionRoles.set(session.id, { role: sessionRoles.get(session.id)?.role ?? role });
  }

  const roleObserved = new Map<RoleId, number>();
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const sessionId = typeof message.session_id === "string" && message.session_id
      ? message.session_id
      : null;
    const sessionRole = sessionId ? sessionAgents.get(sessionId) ?? null : null;
    const messageRole = isRoleId(message.agent) ? message.agent : null;
    // Prefer the recorded message agent, then fall back to the session agent.
    const role = messageRole ?? sessionRole;
    if (role) roleObserved.set(role, (roleObserved.get(role) ?? 0) + 1);
    if (!sessionId) continue;
    sessionCounts.set(sessionId, (sessionCounts.get(sessionId) ?? 0) + 1);
    const existing = sessionRoles.get(sessionId);
    if (!existing) sessionRoles.set(sessionId, { role });
    else if (existing.role === null && role) existing.role = role;
  }

  const sessionObservations: SessionStepObservation[] = [...sessionCounts.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([session_id, observed]) => ({
      session_id,
      role: sessionRoles.get(session_id)?.role ?? null,
      observed,
    }));

  const seedByRole = new Map<RoleId, StepBudgetSeed>();
  for (const seed of seeds) {
    if (!seed || typeof seed !== "object" || !isRoleId(seed.role)) continue;
    seedByRole.set(seed.role, seed);
  }

  const roles: Partial<Record<RoleId, RoleStepBudget>> = {};
  const warnings: StepBudgetWarning[] = [];
  for (const role of ROLE_IDS) {
    const seed = seedByRole.get(role);
    if (!seed) continue;
    const steps = positiveNumber(seed.steps);
    const stepsSource: StepsSource = steps === undefined ? "unlimited" : seed.stepsSource;
    const observed = roleObserved.get(role) ?? 0;
    const warning = steps !== undefined && reachedWarningThreshold(observed, steps);
    const entry: RoleStepBudget = {
      role,
      stepsSource,
      observed,
      warning,
      ...(steps !== undefined ? { steps } : {}),
    };
    roles[role] = entry;
    if (warning && steps !== undefined) {
      const percent = Math.min(100, Math.floor((observed / steps) * 100));
      warnings.push({
        role,
        steps,
        observed,
        threshold: STEP_BUDGET_WARNING_THRESHOLD,
        percent,
        message: `${role} has used ${observed}/${steps} steps (${percent}% of configured budget; warning threshold ${Math.round(STEP_BUDGET_WARNING_THRESHOLD * 100)}%).`,
      });
    }
  }

  return {
    threshold: STEP_BUDGET_WARNING_THRESHOLD,
    roles,
    sessions: sessionObservations,
    warnings,
  };
}

/** Integer-safe 80% check: observed >= 0.8 * steps without floating point drift. */
export function reachedWarningThreshold(observed: number, steps: number): boolean {
  if (!Number.isFinite(observed) || !Number.isFinite(steps) || steps <= 0 || observed <= 0) return false;
  return observed * 5 >= steps * 4;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}
