import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseConfig } from "../../src/config";
import deliveryTeam, { getDeliveryTeamSnapshot } from "../../src/index";
import { getDefaultPrompt } from "../../src/prompts";
import { openDatabase } from "../../src/state/db";
import {
  classifyInfrastructureFailure,
  sanitizeFailureDetail,
  type InfrastructureFailureKind,
} from "../../src/state/infra-failures";
import { RunRepository, type EventRow } from "../../src/state/runs";
import { createFakeContext, type FakeContextHarness } from "../fakes/ctx";

interface Harness {
  readonly fake: FakeContextHarness;
  readonly projectDir: string;
  readonly rootDir: string;
}

interface RunEvent {
  readonly id: number;
  readonly run_id: string | null;
  readonly kind: string;
  readonly at: string;
  readonly data: Record<string, any>;
}

const directories: string[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

// Synthetic credential-shaped fixtures are assembled at runtime so committed
// test source never contains a contiguous secret-shaped literal.
const OPENAI_SHAPED_TOKEN = ["sk", "-", "abcdefghijklmnopqrstuvwxyz012345"].join("");

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup();
    } catch {
      // Tests may deliberately break setup; cleanup stays best-effort.
    }
  }
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

async function setup(options: { readonly config?: unknown } = {}): Promise<Harness> {
  const projectDir = mkdtempSync(path.join(os.tmpdir(), "delivery-team-infra-"));
  directories.push(projectDir);
  const fake = createFakeContext({
    projectDirectory: projectDir,
    ...(options.config === undefined ? {} : { options: options.config }),
  });
  const cleanup = await deliveryTeam.setup(fake.context);
  if (typeof cleanup !== "function") throw new Error("Plugin setup did not return a cleanup function.");
  cleanups.push(cleanup);
  return { fake, projectDir, rootDir: path.join(projectDir, ".team") };
}

async function call(
  harness: Harness,
  name: string,
  input: unknown = {},
  context: { sessionID?: string; agent?: string; id?: string } = {},
): Promise<Record<string, any>> {
  return ((await harness.fake.invokeTool(name, input, context)).output ?? {}) as Record<string, any>;
}

async function runEvents(harness: Harness, runId: string): Promise<RunEvent[]> {
  const { db } = await openDatabase(path.join(harness.rootDir, "team.db"));
  try {
    return db
      .all<EventRow>("SELECT * FROM events WHERE run_id = ? ORDER BY id", [runId])
      .map((row) => ({
        id: Number(row.id),
        run_id: row.run_id,
        kind: row.kind,
        at: row.at,
        data: JSON.parse(row.data_json ?? "{}") as Record<string, any>,
      }));
  } finally {
    db.close();
  }
}

async function loopCounts(harness: Harness, runId: string): Promise<Record<string, number>> {
  const { db } = await openDatabase(path.join(harness.rootDir, "team.db"));
  try {
    const result: Record<string, number> = {};
    for (const row of new RunRepository(db).getLoops(runId)) {
      result[`${row.phase}:${row.role}`] = Number(row.count);
    }
    return result;
  } finally {
    db.close();
  }
}

async function emitExecutionFailure(
  harness: Harness,
  message: string,
  type = "ProviderError",
  sessionID = "session-1",
): Promise<void> {
  await harness.fake.emit("session.execution.failed", {
    data: {
      sessionID,
      error: { type, message },
    },
  });
}

function writeArtifact(harness: Harness, runId: string, artifact: string, contents: string): void {
  const directory = path.join(harness.rootDir, "runs", runId);
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, artifact), contents, "utf8");
}

describe("infrastructure failure classifier", () => {
  test("matches only strict infrastructure/auth launch allowlist positives", () => {
    const positives: Array<[string, InfrastructureFailureKind]> = [
      ["Provider unavailable: upstream returned 503 Service Unavailable", "provider_unavailable"],
      ["HTTP 502 Bad Gateway from the provider", "provider_unavailable"],
      ["Authentication failed: invalid API key", "auth_denied"],
      ["Credentials expired: 401 Unauthorized", "auth_denied"],
      ["spawn /usr/local/bin/opencode ENOENT", "spawn_failed"],
      ["spawn EACCES: permission denied", "spawn_failed"],
      ["failed to launch subagent process", "spawn_failed"],
      ["subagent launch failed: could not start child process", "spawn_failed"],
      ["429 Too Many Requests: rate limit exceeded", "rate_limited"],
      ["upstream returned status code 429", "rate_limited"],
      ["gateway response code 502", "provider_unavailable"],
      ["request failed with HTTP 401", "auth_denied"],
      ["HTTP/1.1 403 Forbidden", "auth_denied"],
      ["HTTP 403 Forbidden at provider.example.com:443", "auth_denied"],
      ["Request failed at api.example.com:443: ECONNREFUSED", "transport_error"],
      ["Provider quota exhausted: throttled", "rate_limited"],
      ["connect ECONNREFUSED 127.0.0.1:443", "transport_error"],
      ["fetch failed: network error while contacting upstream", "transport_error"],
      ["connection timed out while connecting to provider", "transport_error"],
      ["ECONNRESET during transport", "transport_error"],
    ];

    for (const [text, kind] of positives) {
      const result = classifyInfrastructureFailure(text);
      expect(result.isInfrastructure).toBe(true);
      expect(result.kind).toBe(kind);
      expect(result.detail).toBeTruthy();
    }
  });

  test("explicit workflow denylist wins and unknown text is never infrastructure", () => {
    const negatives = [
      "Test failed: 2 tests failed in test/unit/tools.test.ts",
      "3 failing tests in the suite",
      "Gate failed: gate_denied missing_artifact impl-notes.md",
      "Typecheck error TS2322: Type 'string' is not assignable",
      "tsc reported an error",
      "ESCALATE_TO_HUMAN: maxLoops=3 exceeded",
      "loop cap exceeded after retries",
      "Blocked by policy: edits outside allowed scope",
      "policy block: tool permission denied",
      "tool permission denied by policy",
      "Something unexpected happened while processing",
      "provider unavailable while running tests: test suite failed",
      "SyntaxError: Unexpected token at src/app.ts:401:5",
      "bun test exited with code 401",
      "bun test expects unauthorized",
      "test expects status 401",
      "rate limit exceeded in test assertion",
      "Failed to run tests: ECONNREFUSED",
      "    at run (/app/src/app.ts:401:5)",
      "SpawError: undefined provider token",
      "unexpected token at src/provider.ts:503:1",
      "HTTP 401 Unauthorized at /path/file.py:12",
      "connect ECONNREFUSED at src/app.ts:401:5",
    ];

    for (const text of negatives) {
      const result = classifyInfrastructureFailure(text);
      expect(result.isInfrastructure).toBe(false);
      expect(result.kind).toBeNull();
      expect(result.detail).toBeNull();
    }
  });

  test("redacts tokens, authorization headers, emails, and bounds stored detail", () => {
    const raw = [
      "Authentication failed for user@example.com using Authorization: Bearer super-secret-token",
      OPENAI_SHAPED_TOKEN,
      "api_key=my-secret-value",
      "https://user:url-password@provider.example/path?token=query-secret-value",
    ].join(" ");
    const result = classifyInfrastructureFailure(raw);

    expect(result.isInfrastructure).toBe(true);
    expect(result.kind).toBe("auth_denied");
    expect(result.detail).toBeTruthy();
    for (const secret of [
      "user@example.com",
      "super-secret-token",
      OPENAI_SHAPED_TOKEN,
      "my-secret-value",
      "url-password",
      "query-secret-value",
    ]) {
      expect(result.detail).not.toContain(secret);
    }
    expect(result.detail).toContain("[REDACTED");
    expect(sanitizeFailureDetail("x".repeat(500)).length).toBeLessThanOrEqual(240);
  });

  test("redacts cookie and authorization headers, secret CLI flags, and key/value forms", () => {
    const cookie = classifyInfrastructureFailure(
      "403 Forbidden; Cookie: sessionid=COOKIE_SECRET_789",
    );
    expect(cookie).toMatchObject({ isInfrastructure: true, kind: "auth_denied" });
    expect(cookie.detail).toContain("403 Forbidden");
    expect(cookie.detail).not.toContain("COOKIE_SECRET_789");

    const cases: Array<[string, readonly string[], string]> = [
      ["403 Forbidden; Cookie: sessionid=COOKIE_SECRET_789", ["COOKIE_SECRET_789"], "403 Forbidden"],
      ["403 Forbidden; Set-Cookie: sid=SET_COOKIE_SECRET_789; Path=/", ["SET_COOKIE_SECRET_789"], "403 Forbidden"],
      ["403 Forbidden; Proxy-Authorization: Basic PROXY_SECRET_789", ["PROXY_SECRET_789"], "403 Forbidden"],
      ["spawn provider --api-key SUPERSECRET123 ENOENT", ["SUPERSECRET123"], "spawn provider"],
      ["Authentication failed: --access-token SUPERSECRET456", ["SUPERSECRET456"], "Authentication failed"],
      ["spawn failed --password PASSWORD_SECRET_789", ["PASSWORD_SECRET_789"], "spawn failed"],
      ["provider error token: TOKEN_SECRET_789", ["TOKEN_SECRET_789"], "provider error"],
      ["provider error client_secret=CLIENT_SECRET_789", ["CLIENT_SECRET_789"], "provider error"],
      ["provider error --token=FLAG_EQUALS_SECRET_789", ["FLAG_EQUALS_SECRET_789"], "provider error"],
    ];
    for (const [raw, secrets, expectedPrefix] of cases) {
      const detail = sanitizeFailureDetail(raw);
      expect(detail).toContain(expectedPrefix);
      expect(detail).toContain("[REDACTED");
      for (const secret of secrets) expect(detail).not.toContain(secret);
    }
    expect(sanitizeFailureDetail('{"detail":"403 Forbidden; Cookie: JSON_COOKIE_SECRET_789"}'))
      .not.toContain("JSON_COOKIE_SECRET_789");
  });

  test("accepts structured error objects and derives text from type/code/message", () => {
    expect(classifyInfrastructureFailure({
      type: "SpawnError",
      code: "ENOENT",
      message: "child process could not start",
    })).toMatchObject({ isInfrastructure: true, kind: "spawn_failed" });
    expect(classifyInfrastructureFailure({
      error: { type: "AuthError", message: "invalid token" },
    })).toMatchObject({ isInfrastructure: true, kind: "auth_denied" });
  });

  test("does not treat test descriptions as auth failures and excludes source-tld hostnames from stack locations", () => {
    const infra: Array<[string, InfrastructureFailureKind]> = [
      ["Request failed with ECONNREFUSED at api.example.sh:443", "transport_error"],
      ["HTTP 403 Forbidden at api.example.md:443", "auth_denied"],
      ["Request failed at api.example.com:443: ECONNREFUSED", "transport_error"],
      ["HTTP 403 Forbidden at provider.example.com:443", "auth_denied"],
    ];
    for (const [text, kind] of infra) {
      expect(classifyInfrastructureFailure(text)).toMatchObject({ isInfrastructure: true, kind });
    }

    const workflow = [
      "test rejects unauthorized access",
      "bun test: auth handles unauthorized",
      "unit test expecting 401 Unauthorized",
      "tests for auth denied behavior failed",
      "SyntaxError: Unexpected token at src/app.ts:401:5",
      "HTTP 401 Unauthorized at /path/file.py:12",
      "    at run (/app/src/app.ts:401:5)",
      "connect ECONNREFUSED at src/app.ts:401:5",
      "at app.ts:401",
      "bun test expects unauthorized",
      "test expects status 401",
      "Failed to run tests: ECONNREFUSED",
      "rate limit exceeded in test assertion",
    ];
    for (const text of workflow) {
      const result = classifyInfrastructureFailure(text);
      expect(result).toMatchObject({ isInfrastructure: false, kind: null, detail: null });
    }
  });

  test("handles auth-wording test descriptions, host:port source-TLDs, and fetch transport wording", () => {
    const infra: Array<[string, InfrastructureFailureKind]> = [
      ["Request failed with ECONNREFUSED at api.sh:443", "transport_error"],
      ["HTTP 403 Forbidden at api.md:443", "auth_denied"],
      ["Request failed with ECONNREFUSED at api.py:443", "transport_error"],
      ["connect ECONNREFUSED at api.rs:443", "transport_error"],
      ["Failed to fetch", "transport_error"],
      ["Failed to fetch from the upstream endpoint", "transport_error"],
      ["TypeError: fetch failed", "transport_error"],
      ["TypeError: Failed to fetch", "transport_error"],
    ];
    for (const [text, kind] of infra) {
      expect(classifyInfrastructureFailure(text)).toMatchObject({ isInfrastructure: true, kind });
    }

    const workflow = [
      "test rejects invalid token",
      "unit test handles invalid api key",
      "test rejects expired token",
      "test rejects revoked credentials",
      "spec checks invalid access token",
      "TypeError: Cannot read properties of undefined",
      "TypeError: x is not a function",
      "TypeError: network request failed",
      "Failed to run tests: fetch failed",
    ];
    for (const text of workflow) {
      expect(classifyInfrastructureFailure(text)).toMatchObject({
        isInfrastructure: false,
        kind: null,
        detail: null,
      });
    }
  });

  test("classifies gen-5 test wording, line-only stack locations, uppercase extensions, and fetch precedence", () => {
    const workflow = [
      "auth handles unauthorized",
      "test handles unauthorized",
      "test fails when token is invalid",
      "test ensures invalid token fails",
      "auth handles 401",
      "HTTP 401 Unauthorized in src/app.ts:401",
      "HTTP 401 Unauthorized in /path/file.py:12",
      "HTTP 401 Unauthorized at APP.TS:401",
      "HTTP 401 Unauthorized src/app.ts:401",
      "TypeError: fetch failed: failed to run tests",
    ];
    for (const text of workflow) {
      expect(classifyInfrastructureFailure(text)).toMatchObject({
        isInfrastructure: false,
        kind: null,
        detail: null,
      });
    }

    const infra: Array<[string, InfrastructureFailureKind]> = [
      ["TypeError: fetch failed: invalid token", "transport_error"],
      ["TypeError: fetch failed: 401 Unauthorized", "transport_error"],
      ["Failed to fetch: invalid api key", "transport_error"],
      ["HTTP 403 Forbidden at provider.example.com:443", "auth_denied"],
      ["HTTP 403 Forbidden at api.example.sh:443", "auth_denied"],
      ["HTTP 403 Forbidden at api.example.md:443", "auth_denied"],
      ["Request failed with ECONNREFUSED at api.sh:443", "transport_error"],
      ["Request failed with ECONNREFUSED at api.py:443", "transport_error"],
      ["Authentication failed: invalid API key", "auth_denied"],
      ["auth failed: invalid token", "auth_denied"],
      ["HTTP 401 Unauthorized", "auth_denied"],
    ];
    for (const [text, kind] of infra) {
      expect(classifyInfrastructureFailure(text)).toMatchObject({ isInfrastructure: true, kind });
    }
  });
});

describe("maxInfraRetries configuration", () => {
  test("defaults to 3 and validates positive integers", () => {
    const defaults = parseConfig(undefined, "/project");
    expect(defaults.maxInfraRetries).toBe(3);
    expect(defaults.warnings).toEqual([]);

    const configured = parseConfig({ maxInfraRetries: 5 }, "/project");
    expect(configured.maxInfraRetries).toBe(5);
    expect(configured.warnings).toEqual([]);

    const invalid = parseConfig({ maxInfraRetries: 0 }, "/project");
    expect(invalid.maxInfraRetries).toBe(3);
    expect(invalid.warnings).toContainEqual({
      path: "maxInfraRetries",
      message: "Must be a positive integer; using default.",
    });
  });
});

describe("infrastructure.failure event emission", () => {
  test("emits sanitized events from session.execution.failed and subagent/task execute.after errors", async () => {
    const h = await setup();
    const run = (await call(h, "team_start", { title: "Infra ingestion" })).run as string;

    await h.fake.emit("session.execution.failed", {
      data: {
        sessionID: "session-1",
        error: {
          type: "ProviderError",
          message: `Provider unavailable (503): Bearer supersecret ${OPENAI_SHAPED_TOKEN}`,
        },
      },
    });
    await emitExecutionFailure(h, "gate failed: missing_artifact impl-notes.md");

    await h.fake.invokeToolAfter({
      tool: "subagent",
      id: "call-subagent-infra",
      status: "error",
      input: { agent: "developer" },
      error: { message: "spawn /usr/local/bin/opencode ENOENT; token=raw-secret-value" },
      sessionID: "session-1",
      agent: "team-lead",
    });
    await h.fake.invokeToolAfter({
      tool: "subagent",
      id: "call-subagent-workflow",
      status: "error",
      input: { agent: "developer" },
      error: { message: "tests failed: 3 failing tests" },
      sessionID: "session-1",
      agent: "team-lead",
    });
    await h.fake.invokeToolAfter({
      tool: "task",
      id: "call-task-infra",
      status: "error",
      input: { subagent_type: "qa" },
      error: { message: "429 Too Many Requests: rate limit exceeded" },
      sessionID: "session-1",
      agent: "team-lead",
    });
    await h.fake.invokeToolAfter({
      tool: "read",
      id: "call-read-not-subagent",
      status: "error",
      input: { path: "src/a.ts" },
      error: { message: "Provider unavailable while reading" },
      sessionID: "session-1",
      agent: "team-lead",
    });

    const infraEvents = (await runEvents(h, run)).filter((event) => event.kind === "infrastructure.failure");
    expect(infraEvents).toHaveLength(3);
    expect(infraEvents.every((event) => event.run_id === run)).toBe(true);
    expect(infraEvents.map((event) => event.data.kind)).toEqual([
      "provider_unavailable",
      "spawn_failed",
      "rate_limited",
    ]);
    const serialized = JSON.stringify(infraEvents.map((event) => event.data));
    expect(serialized).not.toContain("supersecret");
    expect(serialized).not.toContain(OPENAI_SHAPED_TOKEN);
    expect(serialized).not.toContain("raw-secret-value");
    expect(infraEvents.every((event) => {
      const payloadKeys = Object.keys(event.data)
        .filter((key) => !["session_id", "agent", "tool_call_id", "phase"].includes(key))
        .sort()
        .join(",");
      return payloadKeys === "detail,kind";
    })).toBe(true);
  });

  test("stores no raw credentials in events or tool call previews", async () => {
    const h = await setup();
    await call(h, "team_start", { title: "Infra redaction persistence" });

    await emitExecutionFailure(
      h,
      `Authentication failed: Authorization: Bearer supersecret-token ${OPENAI_SHAPED_TOKEN}`,
      "AuthError",
    );
    await h.fake.invokeToolAfter({
      tool: "subagent",
      id: "call-subagent-secret",
      status: "error",
      input: { agent: "developer" },
      error: { message: "spawn /usr/local/bin/opencode ENOENT; token=raw-secret-value" },
      sessionID: "session-1",
      agent: "team-lead",
    });

    const { db } = await openDatabase(path.join(h.rootDir, "team.db"));
    try {
      const events = db.all<{ kind: string; data_json: string | null }>(
        "SELECT kind, data_json FROM events",
      );
      const calls = db.all<{ input_json: string | null; output_preview: string | null }>(
        "SELECT input_json, output_preview FROM tool_calls",
      );
      const persisted = JSON.stringify({ events, calls });
      for (const secret of [
        "supersecret-token",
        OPENAI_SHAPED_TOKEN,
        "raw-secret-value",
      ]) {
        expect(persisted).not.toContain(secret);
      }
      const infra = events.filter((row) => row.kind === "infrastructure.failure");
      expect(infra.length).toBeGreaterThanOrEqual(2);
    } finally {
      db.close();
    }
  });

  test("redacts cookie headers and secret flags from infrastructure events and tool previews end to end", async () => {
    const h = await setup({ config: { trace: { captureInput: true, previewChars: 500 } } });
    const run = (await call(h, "team_start", { title: "Infra header redaction" })).run as string;

    await emitExecutionFailure(
      h,
      "403 Forbidden; Cookie: sessionid=COOKIE_SECRET_123",
      "HttpError",
    );
    await emitExecutionFailure(
      h,
      "spawn provider --api-key SUPERSECRET123 ENOENT",
      "SpawnError",
    );
    await emitExecutionFailure(
      h,
      "Authentication failed: --access-token SUPERSECRET456",
      "AuthError",
    );
    await h.fake.invokeToolAfter({
      tool: "read",
      id: "call-preview-secret",
      status: "error",
      input: {
        path: "src/app.ts",
        command: "provider --token INPUT_SECRET_789",
      },
      error: {
        message: "403 Forbidden; Proxy-Authorization: Basic PREVIEW_SECRET_789; Cookie: sid=TOOL_COOKIE_SECRET_789",
      },
      sessionID: "session-1",
      agent: "team-lead",
    });

    const infraEvents = (await runEvents(h, run)).filter((event) => event.kind === "infrastructure.failure");
    expect(infraEvents).toHaveLength(3);
    expect(infraEvents.map((event) => event.data.kind)).toEqual([
      "auth_denied",
      "spawn_failed",
      "auth_denied",
    ]);
    expect(infraEvents[0]?.data.detail).toContain("403 Forbidden");

    const { db } = await openDatabase(path.join(h.rootDir, "team.db"));
    try {
      const events = db.all<{ kind: string; data_json: string | null }>(
        "SELECT kind, data_json FROM events",
      );
      const calls = db.all<{ input_json: string | null; output_preview: string | null }>(
        "SELECT input_json, output_preview FROM tool_calls",
      );
      const persisted = JSON.stringify({ events, calls });
      for (const secret of [
        "COOKIE_SECRET_123",
        "SUPERSECRET123",
        "SUPERSECRET456",
        "PREVIEW_SECRET_789",
        "TOOL_COOKIE_SECRET_789",
        "INPUT_SECRET_789",
      ]) {
        expect(persisted).not.toContain(secret);
      }
      const callsText = JSON.stringify(calls);
      expect(callsText).toContain("[REDACTED");
    } finally {
      db.close();
    }
  });

  test("registers no session retry hook", async () => {
    const h = await setup();
    const snapshot = getDeliveryTeamSnapshot(h.fake.context);
    expect(snapshot?.setupWarnings.filter((warning) => warning.includes("Unsupported fake session hook"))).toEqual([]);
    expect(h.fake.state.contextHook).toBeDefined();
  });
});

describe("team_loop infrastructure corroboration", () => {
  test("skips workflow counter once per fresh corroborating event and consumes it", async () => {
    const h = await setup({ config: { maxLoops: 5 } });
    const run = (await call(h, "team_start", { title: "Corroboration" })).run as string;

    expect(await call(h, "team_loop", { run, reason: "workflow 1" }))
      .toMatchObject({ ok: true, loop_count: 1 });

    await emitExecutionFailure(h, "Provider unavailable: 503 Service Unavailable");

    // Explicit workflow retries stay counted and do not consume the failure event.
    expect(await call(h, "team_loop", { run, reason: "workflow 2" }))
      .toMatchObject({ ok: true, loop_count: 2 });
    expect((await runEvents(h, run)).filter((event) => event.kind === "infrastructure.failure.consumed"))
      .toHaveLength(0);

    const corroborated = await call(h, "team_loop", {
      run,
      reason: "provider outage",
      failure_kind: "infrastructure",
    });
    expect(corroborated).toMatchObject({
      ok: true,
      failure_kind: "infrastructure",
      corroborated: true,
      loop_count: 2,
      max_loops: 5,
      remaining: 3,
      infra_count: 1,
      max_infra_retries: 3,
      infra_remaining: 2,
      escalate: false,
    });
    expect(await loopCounts(h, run)).toEqual({ "brainstorm:": 2 });
    expect((await runEvents(h, run)).filter((event) => event.kind === "infrastructure.failure.consumed"))
      .toHaveLength(1);
    expect((await runEvents(h, run)).filter((event) => event.kind === "loop.infra.incremented"))
      .toHaveLength(1);

    // The consumed event cannot corroborate a second skipped workflow retry.
    const unverifiedSecond = await call(h, "team_loop", {
      run,
      reason: "same failure again",
      failure_kind: "infrastructure",
    });
    expect(unverifiedSecond).toMatchObject({
      ok: true,
      failure_kind: "infrastructure",
      corroborated: false,
      loop_count: 3,
      infra_count: 1,
      max_infra_retries: 3,
      escalate: false,
    });
    expect(await loopCounts(h, run)).toEqual({ "brainstorm:": 3 });
    expect((await runEvents(h, run)).filter((event) => event.kind === "infrastructure.failure.consumed"))
      .toHaveLength(1);
  });

  test("unverified infrastructure claims count as workflow retries and consume nothing", async () => {
    const h = await setup({ config: { maxLoops: 5 } });
    const run = (await call(h, "team_start", { title: "Unverified claim" })).run as string;

    const result = await call(h, "team_loop", {
      run,
      reason: "claimed outage",
      failure_kind: "infrastructure",
    });
    expect(result).toMatchObject({
      ok: true,
      failure_kind: "infrastructure",
      corroborated: false,
      loop_count: 1,
      infra_count: 0,
      max_infra_retries: 3,
      infra_remaining: 3,
      escalate: false,
    });
    expect(await loopCounts(h, run)).toEqual({ "brainstorm:": 1 });
    expect((await runEvents(h, run)).filter((event) => event.kind === "infrastructure.failure.consumed"))
      .toHaveLength(0);

    expect(await call(h, "team_loop", {
      run,
      reason: "not a valid failure kind",
      failure_kind: "workflow",
    })).toMatchObject({ ok: false, code: "invalid_input" });
    expect(await loopCounts(h, run)).toEqual({ "brainstorm:": 1 });
  });

  test("separate infra_count is capped by maxInfraRetries and escalates when exhausted", async () => {
    const h = await setup();
    const run = (await call(h, "team_start", { title: "Infra cap" })).run as string;

    for (let index = 1; index <= 4; index += 1) {
      await emitExecutionFailure(h, `Provider unavailable attempt ${index}: 503 Service Unavailable`);
    }

    for (let index = 1; index <= 3; index += 1) {
      const result = await call(h, "team_loop", {
        run,
        reason: `infra retry ${index}`,
        failure_kind: "infrastructure",
      });
      expect(result).toMatchObject({
        ok: true,
        failure_kind: "infrastructure",
        corroborated: true,
        loop_count: 0,
        infra_count: index,
        max_infra_retries: 3,
        infra_remaining: 3 - index,
        escalate: false,
      });
    }
    expect(await loopCounts(h, run)).toEqual({});

    const exhausted = await call(h, "team_loop", {
      run,
      reason: "infra retry 4",
      failure_kind: "infrastructure",
    });
    expect(exhausted).toMatchObject({
      ok: true,
      failure_kind: "infrastructure",
      corroborated: true,
      loop_count: 0,
      infra_count: 3,
      max_infra_retries: 3,
      infra_remaining: 0,
      escalate: true,
      action: "ESCALATE_TO_HUMAN",
    });
    expect(await loopCounts(h, run)).toEqual({});

    const events = await runEvents(h, run);
    expect(events.filter((event) => event.kind === "infrastructure.failure")).toHaveLength(4);
    expect(events.filter((event) => event.kind === "infrastructure.failure.consumed")).toHaveLength(4);
    expect(events.filter((event) => event.kind === "loop.infra.incremented")).toHaveLength(3);
    expect(events.find((event) => event.kind === "loop.exceeded")?.data).toMatchObject({
      failure_kind: "infrastructure",
      infra_count: 3,
      max_infra_retries: 3,
      action: "ESCALATE_TO_HUMAN",
    });
  });

  test("honors configured maxInfraRetries and leaves workflow counters untouched on infra escalation", async () => {
    const h = await setup({ config: { maxInfraRetries: 2 } });
    const run = (await call(h, "team_start", { title: "Configured infra cap" })).run as string;
    for (let index = 1; index <= 3; index += 1) {
      await emitExecutionFailure(h, `Authentication failed attempt ${index}: 401 Unauthorized`);
    }

    expect(await call(h, "team_loop", { run, reason: "infra 1", failure_kind: "infrastructure" }))
      .toMatchObject({ infra_count: 1, max_infra_retries: 2, escalate: false, loop_count: 0 });
    expect(await call(h, "team_loop", { run, reason: "infra 2", failure_kind: "infrastructure" }))
      .toMatchObject({ infra_count: 2, max_infra_retries: 2, infra_remaining: 0, escalate: false, loop_count: 0 });
    expect(await call(h, "team_loop", { run, reason: "infra 3", failure_kind: "infrastructure" }))
      .toMatchObject({
        infra_count: 2,
        max_infra_retries: 2,
        infra_remaining: 0,
        escalate: true,
        action: "ESCALATE_TO_HUMAN",
        loop_count: 0,
      });
    expect(await loopCounts(h, run)).toEqual({});
  });

  test("explicit workflow retries and rewinds stay counted alongside infrastructure handling", async () => {
    const h = await setup({ config: { reviews: { parallel: false }, maxLoops: 5 } });
    const run = (await call(h, "team_start", { title: "Workflow counting" })).run as string;
    writeArtifact(h, run, "brainstorm.md", "# Brainstorm\n");
    expect(await call(h, "team_advance", { run })).toMatchObject({ ok: true, from: "brainstorm", to: "spec" });

    await emitExecutionFailure(h, "Provider unavailable: 503 Service Unavailable");

    const rewound = await call(h, "team_rewind", { run, to: "brainstorm", reason: "explicit rewind" });
    expect(rewound).toMatchObject({ ok: true, from: "spec", to: "brainstorm", loop_count: 1 });
    expect(await loopCounts(h, run)).toEqual({ "brainstorm:": 1 });

    const corroborated = await call(h, "team_loop", {
      run,
      reason: "provider outage",
      failure_kind: "infrastructure",
    });
    expect(corroborated).toMatchObject({
      ok: true,
      corroborated: true,
      loop_count: 1,
      infra_count: 1,
      escalate: false,
    });
    expect(await loopCounts(h, run)).toEqual({ "brainstorm:": 1 });

    expect(await call(h, "team_loop", { run, reason: "workflow retry" }))
      .toMatchObject({ ok: true, loop_count: 2 });
    expect(await loopCounts(h, run)).toEqual({ "brainstorm:": 2 });
  });
});

describe("infrastructure documentation", () => {
  test("README and lead prompt describe maxInfraRetries and corroborated failure_kind", () => {
    const readme = readFileSync(path.resolve(import.meta.dir, "../../README.md"), "utf8");
    expect(readme).toContain("maxInfraRetries");
    expect(readme).toContain("failure_kind=\"infrastructure\"");
    expect(readme).toContain("infrastructure.failure");
    expect(readme).toContain("No schema migration");

    const prompt = getDefaultPrompt("team-lead");
    expect(prompt).toContain("failure_kind=\"infrastructure\"");
    expect(prompt).toContain("maxInfraRetries");
    expect(prompt).toContain("workflow loop counter");
  });
});
