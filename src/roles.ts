import path from "node:path";

export const ROLE_IDS = [
  "team-lead",
  "researcher",
  "spec",
  "developer",
  "tester",
  "qa",
  "adversary",
  "docs",
  "retro",
] as const;

export type RoleId = (typeof ROLE_IDS)[number];

export const ROLE_COLORS: Readonly<Record<RoleId, string>> = {
  "team-lead": "#8B5CF6",
  researcher: "#0EA5E9",
  spec: "#2563EB",
  developer: "#16A34A",
  tester: "#CA8A04",
  qa: "#DB2777",
  adversary: "#DC2626",
  docs: "#0D9488",
  retro: "#EA580C",
};

export const MODEL_TIERS = ["reasoning", "coding", "fast"] as const;

export type ModelTier = (typeof MODEL_TIERS)[number];

export type RoleMode = "primary" | "subagent";

export type WriteScope = "none" | "root" | "source" | "tests" | "docs";

/** Where the effective step budget came from: role default, configured maxSteps, or no limit. */
export type StepsSource = "default" | "config" | "unlimited";

export interface PermissionRule {
  readonly action: string;
  readonly resource: string;
  readonly effect: "allow" | "deny" | "ask";
}

export interface RoleDefinition {
  readonly id: RoleId;
  readonly name: string;
  readonly description: string;
  readonly color: string;
  readonly mode: RoleMode;
  readonly tier: ModelTier;
  /** Undefined means no step limit. */
  readonly maxSteps?: number;
  readonly artifacts: readonly string[];
  readonly promptId: RoleId;
  readonly readOnly: boolean;
  readonly writesSource: boolean;
  readonly writeScope: WriteScope;
  readonly shell: "deny" | "allow";
  readonly toolNeeds: readonly string[];
}

const COMMON_TOOLS = ["read", "glob", "grep", "team_status", "team_note", "team_loop"] as const;

export const ROLES: readonly RoleDefinition[] = [
  {
    id: "team-lead",
    name: "Team Lead",
    description: "Orchestrates the delivery pipeline, enforces phase gates, and never writes code.",
    color: ROLE_COLORS["team-lead"],
    mode: "primary",
    tier: "reasoning",
    artifacts: [],
    promptId: "team-lead",
    readOnly: true,
    writesSource: false,
    writeScope: "none",
    shell: "deny",
    toolNeeds: [
      ...COMMON_TOOLS,
      "subagent",
      "question",
      "team_start",
      "team_advance",
      "team_rewind",
      "team_stack",
      "team_worktree",
    ],
  },
  {
    id: "researcher",
    name: "Researcher",
    description: "Explores options, prior art, constraints, and risks without changing the project.",
    color: ROLE_COLORS.researcher,
    mode: "subagent",
    tier: "fast",
    maxSteps: 40,
    artifacts: ["brainstorm.md"],
    promptId: "researcher",
    readOnly: false,
    writesSource: false,
    writeScope: "root",
    shell: "deny",
    toolNeeds: [
      ...COMMON_TOOLS,
      "edit",
      "write",
      "patch",
      "webfetch",
      "websearch",
      "team_stack",
      "team_stack_update",
    ],
  },
  {
    id: "spec",
    name: "Spec",
    description: "Turns the brainstorm into a specification and implementation plan.",
    color: ROLE_COLORS.spec,
    mode: "subagent",
    tier: "reasoning",
    maxSteps: 40,
    artifacts: ["spec.md", "plan.md"],
    promptId: "spec",
    readOnly: false,
    writesSource: false,
    writeScope: "root",
    shell: "deny",
    toolNeeds: [...COMMON_TOOLS, "edit", "write", "patch", "team_stack"],
  },
  {
    id: "developer",
    name: "Developer",
    description: "Implements the approved plan and records implementation notes.",
    color: ROLE_COLORS.developer,
    mode: "subagent",
    tier: "coding",
    maxSteps: 100,
    artifacts: ["impl-notes.md"],
    promptId: "developer",
    readOnly: false,
    writesSource: true,
    writeScope: "source",
    shell: "allow",
    toolNeeds: [...COMMON_TOOLS, "edit", "write", "patch", "shell", "team_stack", "team_worktree"],
  },
  {
    id: "tester",
    name: "Tester",
    description: "Writes and runs tests from the acceptance criteria without changing source.",
    color: ROLE_COLORS.tester,
    mode: "subagent",
    tier: "coding",
    maxSteps: 50,
    artifacts: ["test-report.md"],
    promptId: "tester",
    readOnly: false,
    writesSource: false,
    writeScope: "tests",
    shell: "allow",
    toolNeeds: [...COMMON_TOOLS, "edit", "write", "patch", "shell", "team_stack"],
  },
  {
    id: "qa",
    name: "Quality Assurance",
    description: "Verifies behavior against the specification and records a verdict.",
    color: ROLE_COLORS.qa,
    mode: "subagent",
    tier: "coding",
    maxSteps: 40,
    artifacts: ["qa.md"],
    promptId: "qa",
    readOnly: false,
    writesSource: false,
    writeScope: "root",
    shell: "allow",
    toolNeeds: [...COMMON_TOOLS, "edit", "write", "patch", "shell", "team_stack"],
  },
  {
    id: "adversary",
    name: "Adversary",
    description: "Tries to break the implementation: bugs, edge cases, security, and spec gaps.",
    color: ROLE_COLORS.adversary,
    mode: "subagent",
    tier: "reasoning",
    maxSteps: 80,
    artifacts: ["adversary.md"],
    promptId: "adversary",
    readOnly: false,
    writesSource: false,
    writeScope: "root",
    shell: "allow",
    toolNeeds: [...COMMON_TOOLS, "edit", "write", "patch", "shell", "team_stack"],
  },
  {
    id: "docs",
    name: "Docs",
    description: "Updates user-facing documentation to match the delivered behavior.",
    color: ROLE_COLORS.docs,
    mode: "subagent",
    tier: "fast",
    maxSteps: 40,
    artifacts: ["docs.md"],
    promptId: "docs",
    readOnly: false,
    writesSource: false,
    writeScope: "docs",
    shell: "deny",
    toolNeeds: [...COMMON_TOOLS, "edit", "write", "patch", "team_stack", "team_commit_docs"],
  },
  {
    id: "retro",
    name: "Retrospective",
    description: "Reviews the completed run and records process improvements.",
    color: ROLE_COLORS.retro,
    mode: "subagent",
    tier: "reasoning",
    maxSteps: 40,
    artifacts: ["retro.md"],
    promptId: "retro",
    readOnly: false,
    writesSource: false,
    writeScope: "root",
    shell: "deny",
    toolNeeds: [
      ...COMMON_TOOLS,
      "edit",
      "write",
      "patch",
      "team_stack",
      "team_lesson_propose",
    ],
  },
];

export const ROLE_BY_ID: Readonly<Record<RoleId, RoleDefinition>> = Object.fromEntries(
  ROLES.map((role) => [role.id, role]),
) as Record<RoleId, RoleDefinition>;

export function isRoleId(value: unknown): value is RoleId {
  return typeof value === "string" && (ROLE_IDS as readonly string[]).includes(value);
}

export function isModelTier(value: unknown): value is ModelTier {
  return typeof value === "string" && (MODEL_TIERS as readonly string[]).includes(value);
}

export function enabledRoles(disabled: readonly RoleId[] = []): readonly RoleDefinition[] {
  const blocked = new Set(disabled);
  return ROLES.filter((role) => !blocked.has(role.id));
}

/**
 * Coarse permissions for M1. Narrow write scopes are enforced by prompts now and by
 * the Stack Profile plus gate hook in M2/M3.
 */
export function rolePermissionRules(
  role: RoleDefinition,
  rootDir: string,
  projectDir: string = path.dirname(rootDir),
): PermissionRule[] {
  const rules: PermissionRule[] = [];

  if (role.writeScope === "none") {
    rules.push({ action: "edit", resource: "*", effect: "deny" });
  } else if (role.writeScope === "root") {
    rules.push({ action: "edit", resource: "*", effect: "deny" });
    const rootPatterns = new Set([`${rootDir}/**`]);
    const relativeRoot = path.relative(projectDir, rootDir);
    if (relativeRoot && !relativeRoot.startsWith(`..${path.sep}`) && !path.isAbsolute(relativeRoot)) {
      rootPatterns.add(`${relativeRoot.split(path.sep).join("/")}/**`);
    }
    for (const resource of rootPatterns) {
      rules.push({ action: "edit", resource, effect: "allow" });
    }
  } else {
    // M2/M3 hooks and prompts narrow tester/docs scopes beyond this M1 allow rule.
    rules.push({ action: "edit", resource: "*", effect: "allow" });
  }

  if (role.shell === "deny") {
    rules.push({ action: "shell", resource: "*", effect: "deny" });
  } else {
    rules.push({ action: "shell", resource: "*", effect: "allow" });
  }

  // Documentation commits are mechanical and restricted to the docs agent; the
  // tool itself and the gate hook also require the run to be in the docs phase.
  rules.push({
    action: "team_commit_docs",
    resource: "*",
    effect: role.id === "docs" ? "allow" : "deny",
  });

  return rules;
}
