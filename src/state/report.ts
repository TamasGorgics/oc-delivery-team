import { writeFileSync } from "node:fs";
import path from "node:path";
import type {
  EventRow,
  MessageRow,
  NoteRow,
  PhaseTransitionRow,
  RunRow,
  SessionRow,
  ToolCallRow,
} from "./runs";
import { parseJsonRecord } from "./runs";
import type { BackgroundJob } from "./background-jobs";
import type { LessonRow } from "./lessons";
import {
  computeStepBudgets,
  defaultStepBudgets,
  type StepBudgetSeed,
} from "./step-budgets";
import { ensureDirectory, runDirectory } from "./paths";

export interface ReportInput {
  readonly run: RunRow;
  readonly transitions: readonly PhaseTransitionRow[];
  readonly loops: readonly { readonly phase: string; readonly role?: string; readonly count: number }[];
  readonly notes: readonly NoteRow[];
  readonly events: readonly Pick<EventRow, "kind" | "at" | "data_json">[];
  readonly toolCalls?: readonly ToolCallRow[];
  readonly messages?: readonly MessageRow[];
  readonly sessions?: readonly SessionRow[];
  readonly stepBudgets?: readonly StepBudgetSeed[];
  readonly pendingLessons?: readonly LessonRow[];
  readonly pendingJobs?: readonly BackgroundJob[];
  readonly now?: string;
}

export function renderRunReport(input: ReportInput): string {
  const now = input.now ?? new Date().toISOString();
  const toolCalls = input.toolCalls ?? [];
  const messages = input.messages ?? [];
  const sessions = input.sessions ?? [];
  const lines: string[] = [];
  lines.push(`# Delivery run ${input.run.id}: ${input.run.title}`);
  lines.push("");
  lines.push(`- Status: ${input.run.status}`);
  lines.push(`- Phase: ${input.run.phase}`);
  lines.push(`- Created: ${input.run.created_at}`);
  if (input.run.closed_at) lines.push(`- Closed: ${input.run.closed_at}`);
  if (input.run.description) lines.push(`- Description: ${input.run.description}`);
  lines.push("");

  lines.push("## Phase durations");
  lines.push("");
  if (input.transitions.length === 0) {
    lines.push("_No transitions recorded._");
  } else {
    lines.push("| Phase | Started | Duration |");
    lines.push("|---|---|---|");
    input.transitions.forEach((transition, index) => {
      const next = input.transitions[index + 1];
      const end = next?.at ?? input.run.closed_at ?? now;
      lines.push(`| ${transition.to_phase} | ${transition.at} | ${formatDuration(parseTime(end) - parseTime(transition.at))} |`);
    });
  }
  lines.push("");

  lines.push("## Tool calls");
  lines.push("");
  if (toolCalls.length === 0) {
    lines.push("_No tool calls recorded._");
  } else {
    const failures = toolCalls.filter((row) => row.ok === 0).length;
    const duration = toolCalls.reduce((total, row) => total + number(row.duration_ms), 0);
    const outputBytes = toolCalls.reduce((total, row) => total + number(row.output_bytes), 0);
    lines.push(
      `${toolCalls.length} calls, ${failures} failed, ${formatDuration(duration)} total, ${outputBytes} output bytes.`,
    );
    lines.push("");
    lines.push("| Tool | Calls | Failures | Duration | Output bytes |");
    lines.push("|---|---:|---:|---:|---:|");
    for (const group of groupToolCalls(toolCalls, (row) => row.tool)) {
      lines.push(
        `| ${group.key} | ${group.calls} | ${group.failures} | ${formatDuration(group.duration)} | ${group.outputBytes} |`,
      );
    }
    const byAgent = groupToolCalls(toolCalls, (row) => row.agent ?? "unknown");
    lines.push("");
    lines.push("| Agent | Calls | Failures |");
    lines.push("|---|---:|---:|");
    for (const group of byAgent) {
      lines.push(`| ${group.key} | ${group.calls} | ${group.failures} |`);
    }
    const failed = toolCalls.filter((row) => row.ok === 0).slice(0, 20);
    if (failed.length > 0) {
      lines.push("");
      lines.push("### Failed tool calls");
      lines.push("");
      for (const row of failed) {
        lines.push(
          `- ${row.started_at ?? "unknown time"} [${row.tool}] ${row.agent ?? "unknown agent"} in ${row.phase ?? "unknown phase"}`,
        );
      }
    }
  }
  lines.push("");

  lines.push("## Messages");
  lines.push("");
  if (messages.length === 0) {
    lines.push("_No messages recorded. Event ingestion may be unavailable._");
  } else {
    const totals = messageTotals(messages);
    lines.push(
      `${totals.messages} messages, ${totals.tokensIn} input tokens, ${totals.tokensOut} output tokens, ${formatCost(totals.cost)} total cost.`,
    );
    lines.push("");
    lines.push("| Agent | Model | Messages | Tokens in | Tokens out | Cost |");
    lines.push("|---|---|---:|---:|---:|---:|");
    for (const group of groupMessages(messages)) {
      lines.push(
        `| ${group.agent} | ${group.model} | ${group.messages} | ${group.tokensIn} | ${group.tokensOut} | ${formatCost(group.cost)} |`,
      );
    }
    lines.push(
      `| **Total** | | **${totals.messages}** | **${totals.tokensIn}** | **${totals.tokensOut}** | **${formatCost(totals.cost)}** |`,
    );
  }
  lines.push("");
  const stepBudgets = computeStepBudgets(
    input.stepBudgets && input.stepBudgets.length > 0 ? input.stepBudgets : defaultStepBudgets(),
    { messages, sessions },
  );
  lines.push("## Step budgets");
  lines.push("");
  lines.push(
    `Warning threshold: ${Math.round(stepBudgets.threshold * 100)}% of configured budget. Observed steps are best-effort from recorded messages rows.`,
  );
  lines.push("");
  lines.push("| Role | Budget | Steps source | Observed | Warning |");
  lines.push("|---|---:|---|---:|---|");
  const budgetEntries = Object.values(stepBudgets.roles)
    .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);
  if (budgetEntries.length === 0) {
    lines.push("| _none_ | | | | |");
  } else {
    for (const entry of budgetEntries) {
      const budget = entry.steps === undefined ? "unlimited" : String(entry.steps);
      const observed = entry.steps === undefined ? String(entry.observed) : `${entry.observed}/${entry.steps}`;
      lines.push(
        `| ${entry.role} | ${budget} | ${entry.stepsSource} | ${observed} | ${entry.warning ? "yes" : "no"} |`,
      );
    }
  }
  if (stepBudgets.warnings.length > 0) {
    lines.push("");
    lines.push("Warnings:");
    for (const warning of stepBudgets.warnings) {
      lines.push(`- ${warning.message}`);
    }
  }
  lines.push("");
  lines.push(
    "Continue a near-budget role with `team_loop` plus a focused re-dispatch; budget changes require `models.params.<role>.maxSteps` config and reload (no runtime extension tool).",
  );
  lines.push("");

  lines.push("## Pending background jobs");
  lines.push("");
  const pendingJobs = input.pendingJobs ?? [];
  lines.push(`Pending background jobs: ${pendingJobs.length}.`);
  if (pendingJobs.length > 0) {
    lines.push("");
    for (const job of pendingJobs) {
      const agent = job.agent ?? "unknown";
      lines.push(
        `- ${job.started_at} [${agent}] ${job.command} (session ${job.session_id}, shell ${job.shell_id})`,
      );
    }
  }
  lines.push("");

  lines.push("## Sessions");
  lines.push("");
  if (sessions.length === 0) {
    lines.push("_No sessions recorded._");
  } else {
    lines.push("| Session | Parent | Agent | Started | Ended |");
    lines.push("|---|---|---|---|---|");
    for (const session of sessions) {
      lines.push(
        `| ${session.id} | ${session.parent_id ?? ""} | ${session.agent ?? ""} | ${session.started_at ?? ""} | ${session.ended_at ?? ""} |`,
      );
    }
  }
  lines.push("");

  lines.push("## Loops");
  lines.push("");
  if (input.loops.length === 0) {
    lines.push("_No loops used._");
  } else {
    for (const loop of input.loops) {
      lines.push(loop.role ? `- ${loop.phase} [${loop.role}]: ${loop.count}` : `- ${loop.phase}: ${loop.count}`);
    }
  }
  lines.push("");

  const waveEvents = input.events.filter((event) => event.kind.startsWith("review.wave."));
  if (waveEvents.length > 0) {
    lines.push("## Review wave");
    lines.push("");
    for (const event of waveEvents) {
      lines.push(renderWaveEvent(event));
    }
    lines.push("");
  }

  lines.push("## Gate denials");
  lines.push("");
  const denials = input.events.filter((event) => event.kind === "gate.denied");
  const unresolved = input.events.filter((event) => event.kind === "gate.unresolved").length;
  if (unresolved > 0) lines.push(`Unresolved gate evaluations: ${unresolved}.`);
  if (denials.length === 0) {
    lines.push("_No gate denials._");
  } else {
    for (const denial of denials) {
      const data = parseJsonRecord(denial.data_json);
      const phase = typeof data.phase === "string" ? data.phase : "unknown phase";
      const message = typeof data.message === "string" ? data.message : "denied";
      const code = typeof data.code === "string" ? `[${data.code}] ` : "";
      lines.push(`- ${denial.at} [${phase}] ${code}${message}`);
    }
  }
  lines.push("");

  lines.push("## Notes");
  lines.push("");
  if (input.notes.length === 0) {
    lines.push("_No notes recorded._");
  } else {
    for (const note of input.notes) {
      lines.push(`- ${note.at} [${note.kind}] ${note.text}`);
    }
  }
  lines.push("");

  lines.push("## Pending Lesson Approvals");
  lines.push("");
  const pendingLessons = input.pendingLessons ?? [];
  if (pendingLessons.length === 0) {
    lines.push("Pending approvals: 0.");
  } else {
    lines.push(
      `Pending approvals: ${pendingLessons.length} (IDs: ${pendingLessons.map((lesson) => lesson.id).join(", ")}).`,
    );
    lines.push("");
    for (const lesson of pendingLessons) {
      lines.push(`- #${lesson.id} [${lesson.role}] ${lesson.text.replace(/\s+/g, " ").trim()}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

function renderWaveEvent(event: Pick<EventRow, "kind" | "at" | "data_json">): string {
  const data = parseJsonRecord(event.data_json);
  const generation = numberOrNull(data.generation);
  const generationText = generation === null ? "" : ` generation ${generation};`;
  if (event.kind === "review.wave.started") {
    const cause = typeof data.cause === "string" ? data.cause : "unknown";
    const members = stringList(data.members).join(", ");
    return `- ${event.at} started (${cause}):${generationText}${members ? ` members ${members}.` : ""}`;
  }
  if (event.kind === "review.wave.denied") {
    const code = typeof data.gate_code === "string" ? data.gate_code : "unknown";
    const failing = recordList(data.failing_members)
      .map((member) => {
        const role = typeof member.role === "string" ? member.role : "unknown";
        const artifact = typeof member.artifact === "string" ? ` (${member.artifact})` : "";
        return `${role}${artifact}`;
      })
      .join(", ");
    return `- ${event.at} denied (${code}):${generationText}${failing ? ` failing ${failing}.` : ""}`;
  }
  if (event.kind === "review.wave.completed") {
    const to = typeof data.to === "string" ? data.to : "docs";
    const skipped = typeof data.skipped === "string" ? ` (skipped ${data.skipped})` : "";
    const members = recordList(data.members)
      .map((member) => (typeof member.role === "string" ? member.role : "unknown"))
      .join(", ");
    const duration = numberOrNull(data.duration_ms);
    const durationText = duration === null ? "" : `; duration ${formatDuration(duration)}`;
    return `- ${event.at} completed:${generationText} ${members || "members"} -> ${to}${skipped}${durationText}.`;
  }
  return `- ${event.at} ${event.kind.replace(/^review\.wave\./, "")}: ${event.data_json ?? ""}`;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function recordList(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value)
    ? value.filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null && !Array.isArray(entry))
    : [];
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function writeRunReport(rootDir: string, input: ReportInput): string {
  const directory = ensureDirectory(runDirectory(rootDir, input.run.id));
  const reportPath = path.join(directory, "report.md");
  writeFileSync(reportPath, renderRunReport(input), "utf8");
  return reportPath;
}

interface ToolGroup {
  readonly key: string;
  readonly calls: number;
  readonly failures: number;
  readonly duration: number;
  readonly outputBytes: number;
}

function groupToolCalls(
  rows: readonly ToolCallRow[],
  keyOf: (row: ToolCallRow) => string,
): ToolGroup[] {
  const groups = new Map<string, { calls: number; failures: number; duration: number; outputBytes: number }>();
  for (const row of rows) {
    const key = keyOf(row);
    const group = groups.get(key) ?? { calls: 0, failures: 0, duration: 0, outputBytes: 0 };
    group.calls += 1;
    if (row.ok === 0) group.failures += 1;
    group.duration += number(row.duration_ms);
    group.outputBytes += number(row.output_bytes);
    groups.set(key, group);
  }
  return [...groups.entries()]
    .map(([key, group]) => ({ key, ...group }))
    .sort((left, right) => left.key.localeCompare(right.key));
}

interface MessageGroup {
  readonly agent: string;
  readonly model: string;
  readonly messages: number;
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly cost: number;
}

function groupMessages(rows: readonly MessageRow[]): MessageGroup[] {
  const groups = new Map<string, MessageGroup>();
  for (const row of rows) {
    const agent = row.agent ?? "unknown";
    const model = row.model ?? "unknown";
    const key = `${agent}\u0000${model}`;
    const group = groups.get(key) ?? {
      agent,
      model,
      messages: 0,
      tokensIn: 0,
      tokensOut: 0,
      cost: 0,
    };
    groups.set(key, {
      ...group,
      messages: group.messages + 1,
      tokensIn: group.tokensIn + number(row.tokens_in),
      tokensOut: group.tokensOut + number(row.tokens_out),
      cost: group.cost + number(row.cost),
    });
  }
  return [...groups.values()].sort((left, right) =>
    left.agent.localeCompare(right.agent) || left.model.localeCompare(right.model));
}

function messageTotals(rows: readonly MessageRow[]): {
  readonly messages: number;
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly cost: number;
} {
  return {
    messages: rows.length,
    tokensIn: rows.reduce((total, row) => total + number(row.tokens_in), 0),
    tokensOut: rows.reduce((total, row) => total + number(row.tokens_out), 0),
    cost: rows.reduce((total, row) => total + number(row.cost), 0),
  };
}

function number(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function parseTime(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "unknown";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  if (ms < 3_600_000) return `${(ms / 60_000).toFixed(1)} min`;
  return `${(ms / 3_600_000).toFixed(1)} h`;
}

function formatCost(cost: number): string {
  return `$${cost.toFixed(6)}`;
}
