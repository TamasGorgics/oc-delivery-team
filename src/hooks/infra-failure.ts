import {
  INFRASTRUCTURE_FAILURE_EVENT,
  classifyInfrastructureFailure,
} from "../state/infra-failures";
import type { Tracer } from "../state/trace";

export interface InfrastructureFailureContext {
  readonly runId?: string | null;
  readonly sessionId?: string | null;
  readonly agent?: string | null;
  readonly toolCallId?: string | null;
  readonly phase?: string | null;
}

/**
 * Persist a corroborating infrastructure failure with sanitized kind/detail
 * only. Returns true when the input classified as infrastructure.
 */
export function emitInfrastructureFailure(
  tracer: Tracer,
  input: unknown,
  context: InfrastructureFailureContext = {},
): boolean {
  const classification = classifyInfrastructureFailure(input);
  if (!classification.isInfrastructure) return false;
  tracer.event(
    INFRASTRUCTURE_FAILURE_EVENT,
    {
      kind: classification.kind,
      detail: classification.detail,
    },
    {
      runId: context.runId ?? null,
      sessionId: context.sessionId ?? null,
      agent: context.agent ?? null,
      toolCallId: context.toolCallId ?? null,
      phase: context.phase ?? null,
    },
  );
  return true;
}
