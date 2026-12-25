import { redactText } from "./privacy";

export const INFRASTRUCTURE_FAILURE_EVENT = "infrastructure.failure";
export const INFRASTRUCTURE_FAILURE_CONSUMED_EVENT = "infrastructure.failure.consumed";
export const INFRA_RETRY_EVENT = "loop.infra.incremented";

export type InfrastructureFailureKind =
  | "provider_unavailable"
  | "auth_denied"
  | "spawn_failed"
  | "rate_limited"
  | "transport_error";

export interface InfrastructureFailureClassification {
  readonly isInfrastructure: boolean;
  readonly kind: InfrastructureFailureKind | null;
  readonly detail: string | null;
}

const MAX_DETAIL_CHARS = 240;

/**
 * Workflow failures always win over the infrastructure allowlist. The text is
 * normalized before matching, so camelCase/snake_case/kebab-case variants are
 * handled consistently.
 */
const AUTH_TEST_TARGETS =
  "unauthorized|unauthenticated|forbidden|denied|401|403"
  + "|(?:invalid|expired|revoked|missing|bad|rejected|denied)\\s+(?:api key|access key|auth token|access token|token|credentials?|oauth|key)"
  + "|(?:api key|access key|auth token|access token|token|credentials?|oauth|key)\\s+(?:is\\s+|was\\s+|be\\s+|being\\s+)?(?:invalid|expired|revoked|missing|bad|rejected|denied)";
const AUTH_DESCRIPTION_VERBS =
  "rejects?|rejecting|handles?|handling|expects?|expecting|ensures?|ensuring|verif(?:y|ies|ying)|covers?|covering|checks?|checking|asserts?|asserting|describes?|describing|validates?|validating|detects?|detecting|for";
const AUTH_TEST_VERBS = `${AUTH_DESCRIPTION_VERBS}|fails?|failing`;

const WORKFLOW_DENYLIST: readonly RegExp[] = [
  /\b(?:tests?|specs?|test suites?)\s+(?:failed|failing|failures?|failure)\b/,
  /\b(?:failing|failed)\s+(?:tests?|specs?|test suites?)\b/,
  /\b(?:failed|failing|unable|could not|couldn't)\s+to\s+(?:run|execute)\s+(?:the\s+)?(?:tests?|specs?|test suite|test command)\b/,
  /\b(?:tests?|specs?|test suite|test command)\s+(?:exited|terminated|killed|timed out)\b/,
  /\btest\s+(?:command\s+)?(?:failed|failure|run failed)\b/,
  /\b(?:tests?|specs?)\s+(?:assertions?|expectations?|expects?|expected)\b/,
  new RegExp(
    `\\b(?:tests?|specs?|test suites?)\\b.{0,60}\\b(?:${AUTH_TEST_VERBS})\\b.{0,60}\\b(?:${AUTH_TEST_TARGETS})\\b`,
  ),
  // Standalone test-description wording without a literal `test`/`spec` token
  // (documented example: `auth handles unauthorized`).
  new RegExp(
    `\\bauth(?:entication|orization)?\\s+(?:${AUTH_DESCRIPTION_VERBS})\\b.{0,60}\\b(?:${AUTH_TEST_TARGETS})\\b`,
  ),
  /\b(?:assertionerror|assertion failed|assert failed|expectation failed)\b/,
  /\b(?:syntax|reference|range|eval|uri|aggregate|assertion)\s*error\b/,
  /\bunexpected\s+(?:token|identifier|end\s+of\s+input)\b/,
  /\bstack\s+trace\b/,
  /\bgate\b.{0,40}\b(?:denied|failed|failure|blocked|unresolved)\b/,
  /\b(?:gate denied|gate failed|gate failure|gate unresolved|missing artifact|stale review artifact|verdict not pass|blockers|cli approval blocked|review wave rewind blocked|pending background jobs)\b/,
  /\btype\s*check(?:er|ing)?\b|\btsc\b|\bts\d{3,5}\b/,
  /\btype\s*script\s+(?:error|errors|failed|failure)\b/,
  /\b(?:loop|retry)\s+(?:cap|limit|count|budget)\b/,
  /\b(?:max(?:imum)?\s+)?(?:loops?|retries?)\s+(?:cap|limit|count|budget)\b/,
  /\b(?:too many|excessive)\s+(?:loops?|retries?)\b/,
  /\b(?:max loops|maxloops|escalate to human|loop exceeded|loop budget|retry budget)\b/,
  /\bexceed(?:ed|s)?\s+(?:the\s+)?(?:loop|retry)\b/,
  /\bpolicy\b/,
  /\b(?:approval|policy)\s+(?:denied|blocked|block|violation|required)\b/,
  /\btool\s+permission\s+(?:denied|blocked)\b/,
  /\bblocked by (?:policy|gate|permission|approval)\b/,
  /\b(?:tool permission|access policy|scope violation|outside (?:the )?scope)\b/,
];

/**
 * Stack traces and `file:line[:column]` locations are workflow/code failures
 * even when they embed a number that resembles an HTTP status code. The
 * extension must look like a source/config file so `at host.tld:port` (for
 * example `at api.example.com:443`) is not mistaken for a stack location.
 */
const SOURCE_FILE_EXTENSIONS = [
  "[cm]?[jt]sx?",
  "py|pyi|rb|go|rs|java|kt|kts|scala|swift|cs|php|pl|pm|lua|r|dart|ex|exs|erl|hrl|clj|cljs|hs|ml|mli|fs|fsx|vb",
  "c|cc|cpp|cxx|h|hh|hpp|asm|s|zig|nim|v|proto|graphql|gql",
  "sh|bash|zsh|fish|ps1|bat|cmd",
  "sql|json|jsonc|json5|ya?ml|toml|ini|cfg|conf|md|markdown|txt|log|xml|html?|css|scss|sass|less|vue|svelte|astro|tf|hcl|nix",
].join("|");

const PATH_LIKE_SOURCE_FILE =
  `(?:[A-Za-z]:)?[/\\\\]?(?:[A-Za-z0-9_.-]+[/\\\\])+[A-Za-z0-9_.-]+\\.(?:${SOURCE_FILE_EXTENSIONS})`;
// Source extensions that are also delegated country-code TLDs. A bare
// `label.ext:port` with one of these extensions is host:port shaped
// (`at api.sh:443`, `at api.md:443`), so it needs a slash-separated path to
// qualify as a stack location.
const HOSTNAME_SHAPED_EXTENSIONS = "sh|md|py|rs|pl|pm|ml|cc";
// A bare filename must have a single unambiguous extension
// (`at app.ts:401`), not a multi-dot hostname (`at api.example.sh:443`) or a
// host:port with a source-like TLD (`at api.sh:443`).
const SINGLE_EXTENSION_SOURCE_FILE =
  `[A-Za-z0-9_-]+\\.(?!(?:${HOSTNAME_SHAPED_EXTENSIONS})(?![A-Za-z0-9]))(?:${SOURCE_FILE_EXTENSIONS})`;
const STACK_LOCATION_SOURCE_FILE =
  `(?:${PATH_LIKE_SOURCE_FILE}|${SINGLE_EXTENSION_SOURCE_FILE})`;

const RAW_WORKFLOW_DENYLIST: readonly RegExp[] = [
  new RegExp(`\\bat\\s+${STACK_LOCATION_SOURCE_FILE}:\\d+(?::\\d+)?\\b`, "i"),
  // `path/file.ext:line[:col]` locations also count without `at`
  // (`... in src/app.ts:401`, `... in /path/file.py:12`). Case-insensitive so
  // uppercase extensions (`APP.TS:401`) are still stack locations.
  new RegExp(
    `(?:^|[\\s(])${STACK_LOCATION_SOURCE_FILE}:\\d+(?::\\d+)?\\b`,
    "i",
  ),
];

interface AllowlistRule {
  readonly kind: InfrastructureFailureKind;
  readonly patterns: readonly RegExp[];
}

const INFRA_ALLOWLIST: readonly AllowlistRule[] = [
  {
    kind: "auth_denied",
    patterns: [
      /\b(?:http(?:\s+status)?|status(?:\s+code)?|response(?:\s+code)?|error\s+code)(?:\s+\d+(?:\s+\d+)?)?\s+(?:401|403)\b/,
      /\b(?:401|403)\s+(?:unauthorized|unauthenticated|forbidden|denied|access\s+denied|permission\s+denied)\b/,
      /\b(?:unauthorized|unauthenticated)\b/,
      /\b(?:access|auth(?:entication|orization)?)\s+(?:denied|forbidden)\b/,
      /\b(?:authentication|authorization|auth)\s+(?:failed|failure|denied|error|required|invalid|rejected)\b/,
      /\b(?:invalid|expired|revoked|missing|bad|rejected|denied)\s+(?:api key|access key|auth token|access token|token|credentials?|oauth)\b/,
      /\b(?:api key|access key|access token|auth token|token|credentials?|oauth)\b.{0,40}\b(?:invalid|expired|revoked|denied|rejected|missing|not found|unauthorized)\b/,
    ],
  },
  {
    kind: "rate_limited",
    patterns: [
      /\brate limit(?:ed|ing|s)?\b/,
      /\btoo many requests\b/,
      /\b(?:http(?:\s+status)?|status(?:\s+code)?|response(?:\s+code)?|error\s+code)(?:\s+\d+(?:\s+\d+)?)?\s+429\b/,
      /\b429\s+(?:too\s+many\s+requests|rate\s+limit(?:ed|ing)?|status)\b/,
      /\b(?:resource exhausted|quota exceeded|quota exhausted|throttl(?:ed|ing))\b/,
    ],
  },
  {
    kind: "spawn_failed",
    patterns: [
      /\b(?:spawn|launch|fork|exec|execute|child process|subprocess|subagent|sub agent)\b.{0,50}\b(?:failed|failure|error|enoent|eacces|enomem|eagain|eperm|epipe|not found|unable to start|could not start)\b/,
      /\b(?:failed|failure|unable|cannot|can't|could not)\s+(?:to\s+)?(?:spawn|launch|start|fork|exec|execute)\b/,
      /\b(?:launch|startup)\s+(?:failed|failure|error)\b/,
      /\b(?:enoent|eacces|enomem|eagain|eperm)\b.{0,40}\b(?:spawn|launch|fork|exec|process|child|session)\b/,
    ],
  },
  {
    kind: "provider_unavailable",
    patterns: [
      /\bprovider\b.{0,50}\b(?:unavailable|down|outage|overloaded|offline|not available|not found|503|502|504)\b/,
      /\b(?:service|server|upstream|model)\s+(?:unavailable|overloaded|down|outage)\b/,
      /\b(?:http(?:\s+status)?|status(?:\s+code)?|response(?:\s+code)?|error\s+code)(?:\s+\d+(?:\s+\d+)?)?\s+(?:502|503|504)\b/,
      /\b(?:502|503|504)\s+(?:bad gateway|service unavailable|gateway timeout)\b/,
      /\b(?:bad gateway|service unavailable|gateway timeout)\b/,
      /\bno providers? available\b/,
    ],
  },
  {
    kind: "transport_error",
    patterns: [
      /\b(?:econnreset|econnrefused|econnaborted|etimedout|enetunreach|ehostunreach|eai again|epipe|enotfound)\b/,
      /\b(?:connection|connect|network|transport|socket|request|upstream|http|https|fetch|dns)\b.{0,50}\b(?:reset|refused|closed|timed out|timeout|failed|failure|error|unreachable|aborted|interrupted|lookup failed|resolution failed)\b/,
      /\b(?:network error|connection error|connection refused|connection reset|connection timed out|socket hang up|transport error|dns lookup failed|dns resolution failed|tls handshake|ssl error)\b/,
      /\b(?:timed out|timeout)\b.{0,30}\b(?:connecting|connection|request|provider|upstream|network|socket)\b/,
      /\b(?:connecting|connection|request|provider|upstream|network|socket)\b.{0,30}\b(?:timed out|timeout)\b/,
      /\b(?:fetch\s+failed|failed\s+to\s+fetch)\b/,
    ],
  },
];

// Explicit fetch transport failures are commonly wrapped in `TypeError`
// (`TypeError: fetch failed` on Node/Bun). Only bypass the TypeError workflow
// guard for these narrow transport phrases; generic TypeError text remains a
// workflow failure.
const FETCH_TRANSPORT_PATTERN = /\b(?:fetch\s+failed|failed\s+to\s+fetch)\b/;
const TYPE_ERROR_PATTERN = /\btype\s*error\b/;

/**
 * Pure infrastructure/auth launch-failure classifier.
 *
 * Unknown text is never infrastructure: callers must emit corroborating events
 * only for an explicit allowlisted failure kind that is not denylisted as a
 * workflow failure.
 */
export function classifyInfrastructureFailure(input: unknown): InfrastructureFailureClassification {
  const raw = failureInputText(input);
  if (!raw.trim()) return notInfrastructure();

  if (RAW_WORKFLOW_DENYLIST.some((pattern) => pattern.test(raw))) {
    return notInfrastructure();
  }
  const normalized = normalizeForMatch(raw);
  const typeErrorIsWorkflow = TYPE_ERROR_PATTERN.test(normalized)
    && !FETCH_TRANSPORT_PATTERN.test(normalized);
  if (typeErrorIsWorkflow || WORKFLOW_DENYLIST.some((pattern) => pattern.test(normalized))) {
    return notInfrastructure();
  }

  // Explicit fetch transport failures take precedence over auth wording
  // (`TypeError: fetch failed: invalid token` is a transport error).
  if (FETCH_TRANSPORT_PATTERN.test(normalized)) {
    return {
      isInfrastructure: true,
      kind: "transport_error",
      detail: sanitizeFailureDetail(raw),
    };
  }

  for (const rule of INFRA_ALLOWLIST) {
    if (rule.patterns.some((pattern) => pattern.test(normalized))) {
      return {
        isInfrastructure: true,
        kind: rule.kind,
        detail: sanitizeFailureDetail(raw),
      };
    }
  }
  return notInfrastructure();
}

/**
 * Redact common credential/token shapes, emails, and home-directory names from
 * failure text, then collapse whitespace and bound the stored detail length.
 */
export function sanitizeFailureDetail(input: unknown, maxChars = MAX_DETAIL_CHARS): string {
  const raw = failureInputText(input);
  if (!raw) return "";

  let sanitized = redactText(raw);
  sanitized = sanitized
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const limit = Math.max(1, Math.floor(maxChars));
  if (sanitized.length > limit) {
    sanitized = `${sanitized.slice(0, Math.max(1, limit - 1))}…`;
  }
  return sanitized;
}

function notInfrastructure(): InfrastructureFailureClassification {
  return { isInfrastructure: false, kind: null, detail: null };
}

function normalizeForMatch(text: string): string {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[_:./\\-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function failureInputText(input: unknown, depth = 0): string {
  if (typeof input === "string") return input;
  if (input instanceof Error) return [input.name, input.message].filter((part) => part.trim()).join(": ");
  if (typeof input === "number" || typeof input === "boolean") return String(input);
  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    const record = input as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of ["type", "name", "code", "message", "detail"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) parts.push(value.trim());
      else if (typeof value === "number" && Number.isFinite(value)) parts.push(String(value));
    }
    if (depth < 1) {
      for (const key of ["error", "cause"]) {
        const nested = record[key];
        if (
          typeof nested === "string"
          || nested instanceof Error
          || (typeof nested === "object" && nested !== null && !Array.isArray(nested))
        ) {
          const text = failureInputText(nested, depth + 1);
          if (text) parts.push(text);
        }
      }
    }
    if (parts.length > 0) return parts.join(": ");
    try {
      return JSON.stringify(input);
    } catch {
      return "";
    }
  }
  return input === undefined || input === null ? "" : String(input);
}
