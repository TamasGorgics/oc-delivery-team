import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseConfig } from "../../src/config";
import { emitInfrastructureFailure } from "../../src/hooks/infra-failure";
import { openDatabase } from "../../src/state/db";
import { sanitizeFailureDetail } from "../../src/state/infra-failures";
import { isSecretKey, previewText, redactSecrets, redactText } from "../../src/state/privacy";
import { Tracer } from "../../src/state/trace";

const directories: string[] = [];

// Synthetic credential-shaped fixtures are assembled at runtime so committed
// test source never contains a contiguous secret-shaped literal.
const synthetic = (...parts: string[]): string => parts.join("");
const syntheticPrivateKey = (body: string): string =>
  synthetic("-----BEGIN", " RSA", " PRIVATE", " KEY-----", "\n", body);

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const JSON_KEY_CASES: ReadonlyArray<readonly [string, string]> = [
  ["x-api-key", "XAPIKEY_JSON_SECRET_001"],
  ["x-auth-token", "XAUTH_JSON_SECRET_002"],
  ["api-key", "APIKEY_JSON_SECRET_003"],
  ["api_key", "API_KEY_JSON_SECRET_004"],
  ["access-token", "ACCESS_TOKEN_JSON_SECRET_005"],
  ["auth-token", "AUTH_TOKEN_JSON_SECRET_006"],
  ["token", "TOKEN_JSON_SECRET_007"],
  ["secret", "SECRET_JSON_SECRET_008"],
  ["password", "PASSWORD_JSON_SECRET_009"],
  ["passwd", "PASSWD_JSON_SECRET_010"],
  ["pwd", "PWD_JSON_SECRET_011"],
  ["cookie", "COOKIE_JSON_SECRET_012"],
  ["authorization", "AUTHZ_JSON_SECRET_013"],
  ["proxy-authorization", "PROXY_AUTHZ_JSON_SECRET_014"],
];

const FREE_TEXT_CASES: ReadonlyArray<readonly [string, string]> = [
  ["HTTP 401 Unauthorized; x-api-key: XAPIKEY_TEXT_SECRET_101", "XAPIKEY_TEXT_SECRET_101"],
  ["HTTP 401 Unauthorized; x-api-key=XAPIKEY_EQ_SECRET_102", "XAPIKEY_EQ_SECRET_102"],
  ["403 Forbidden; x-auth-token: XAUTH_TEXT_SECRET_103", "XAUTH_TEXT_SECRET_103"],
  ["403 Forbidden; api-key=API_KEY_TEXT_SECRET_104", "API_KEY_TEXT_SECRET_104"],
  ["403 Forbidden; api_key: API_KEY_COLON_SECRET_105", "API_KEY_COLON_SECRET_105"],
  ["403 Forbidden; access-token=ACCESS_TOKEN_TEXT_SECRET_106", "ACCESS_TOKEN_TEXT_SECRET_106"],
  ["403 Forbidden; auth-token: AUTH_TOKEN_TEXT_SECRET_107", "AUTH_TOKEN_TEXT_SECRET_107"],
  ["403 Forbidden; token: TOKEN_TEXT_SECRET_108", "TOKEN_TEXT_SECRET_108"],
  ["403 Forbidden; secret=SECRET_TEXT_SECRET_109", "SECRET_TEXT_SECRET_109"],
  ["403 Forbidden; password: PASSWORD_TEXT_SECRET_110", "PASSWORD_TEXT_SECRET_110"],
  ["403 Forbidden; passwd=PASSWD_TEXT_SECRET_111", "PASSWD_TEXT_SECRET_111"],
  ["403 Forbidden; pwd: PWD_TEXT_SECRET_112", "PWD_TEXT_SECRET_112"],
  ["403 Forbidden; cookie: COOKIE_TEXT_SECRET_113", "COOKIE_TEXT_SECRET_113"],
  ["403 Forbidden; authorization: AUTHZ_TEXT_SECRET_114", "AUTHZ_TEXT_SECRET_114"],
  ["403 Forbidden; proxy-authorization: PROXY_AUTHZ_TEXT_SECRET_115", "PROXY_AUTHZ_TEXT_SECRET_115"],
  ['403 Forbidden; x-api-key: "XAPIKEY_QUOTED_TEXT_SECRET_116"', "XAPIKEY_QUOTED_TEXT_SECRET_116"],
  ["403 Forbidden; password='PASSWORD_SINGLE_TEXT_SECRET_117'", "PASSWORD_SINGLE_TEXT_SECRET_117"],
  ['403 Forbidden; body {\\"x-api-key\\":\\"ESCAPED_XAPIKEY_SECRET_118\\"}', "ESCAPED_XAPIKEY_SECRET_118"],
];

const CURL_CASES: ReadonlyArray<readonly [string, string]> = [
  ["HTTP 401 Unauthorized; curl -u user:CURL_CRED_LEAK_789 https://example.com", "CURL_CRED_LEAK_789"],
  ["HTTP 401 Unauthorized; curl --user USERPASS_456 https://example.com", "USERPASS_456"],
  ["HTTP 401 Unauthorized; curl --proxy-user proxy:PROXY_USERPASS_457 https://example.com", "PROXY_USERPASS_457"],
  ["HTTP 401 Unauthorized; curl -uattached:ATTACHED_CRED_458 https://example.com", "ATTACHED_CRED_458"],
];

const TOKEN_URL_SECRET = "TOKENONLY_URL_LEAK_456";

describe("privacy redaction coverage", () => {
  test("redacts prefixed/suffixed secret keys in embedded and whole-string JSON", () => {
    const body = JSON.stringify(Object.fromEntries(JSON_KEY_CASES));
    const raw = `HTTP 401 Unauthorized; response body ${body}`;
    const redacted = redactText(raw);

    expect(redacted).toContain("HTTP 401 Unauthorized");
    expect(redacted).toContain('"x-api-key":"[REDACTED]"');
    for (const [, secret] of JSON_KEY_CASES) {
      expect(redacted).not.toContain(secret);
    }

    const parsed = JSON.parse(redactText(body)) as Record<string, string>;
    for (const [key] of JSON_KEY_CASES) {
      expect(parsed[key]).toBe("[REDACTED]");
    }
    expect(JSON.parse(redactText('{"x-api-key":123}'))).toEqual({ "x-api-key": "[REDACTED]" });
  });

  test("redacts unquoted, quoted, and embedded secret forms in free text", () => {
    for (const [raw, secret] of FREE_TEXT_CASES) {
      const redacted = redactText(raw);
      expect(redacted).not.toContain(secret);
      expect(redacted).toContain("[REDACTED");
    }
  });

  test("redacts curl user and proxy-user credentials", () => {
    for (const [raw, secret] of CURL_CASES) {
      const redacted = redactText(raw);
      expect(redacted).toContain("HTTP 401 Unauthorized");
      expect(redacted).toContain("https://example.com");
      expect(redacted).toContain("[REDACTED]");
      expect(redacted).not.toContain(secret);
    }
  });

  test("redacts token-only URL userinfo in redactText and previews while preserving host and path", () => {
    const url = `https://${TOKEN_URL_SECRET}@api.example.com/v1`;
    const expected = "https://[REDACTED]@api.example.com/v1";
    for (const raw of [url, `HTTP 401 Unauthorized; see ${url}`]) {
      const redacted = redactText(raw);
      expect(redacted).toContain(expected);
      expect(redacted).not.toContain(TOKEN_URL_SECRET);
      expect(previewText(raw)).toContain(expected);
      expect(previewText(raw)).not.toContain(TOKEN_URL_SECRET);
      expect(previewText({ output: raw })).toContain(expected);
      expect(previewText({ output: raw })).not.toContain(TOKEN_URL_SECRET);
    }
    expect(previewText({ "x-api-key": "PREVIEW_STRUCT_XAPIKEY_SECRET_466" }))
      .not.toContain("PREVIEW_STRUCT_XAPIKEY_SECRET_466");
  });

  test("keeps existing controls redacted and avoids numeric token false positives", () => {
    const controls: ReadonlyArray<readonly [string, string]> = [
      ["403 Forbidden; Cookie: sessionid=COOKIE_SAFE_111", "COOKIE_SAFE_111"],
      ["403 Forbidden; Set-Cookie: sid=SET_COOKIE_SAFE_112; Path=/", "SET_COOKIE_SAFE_112"],
      ["403 Forbidden; Authorization: Bearer AUTH_SAFE_222", "AUTH_SAFE_222"],
      ["403 Forbidden; Proxy-Authorization: Basic PROXY_SAFE_223", "PROXY_SAFE_223"],
      ["spawn provider --api-key SPACE_SAFE_333 ENOENT", "SPACE_SAFE_333"],
      ["spawn provider --access-token SPACE_SAFE_334 ENOENT", "SPACE_SAFE_334"],
      ["Authentication failed: --token='QUOTED SAFE 335'", "QUOTED SAFE 335"],
      ["https://user:URL_SAFE_336@example.com/path", "URL_SAFE_336"],
      ["https://example.com/path?access_token=QUERY_SAFE_337", "QUERY_SAFE_337"],
      ['{"api_key":"JSON_SAFE_338"}', "JSON_SAFE_338"],
      ['{"Authorization":"Bearer EMBED_SAFE_339"}', "EMBED_SAFE_339"],
    ];
    for (const [raw, secret] of controls) {
      const redacted = redactText(raw);
      expect(redacted).toContain("[REDACTED");
      expect(redacted).not.toContain(secret);
    }
    expect(redactText("max token: 100 allowed")).toBe("max token: 100 allowed");
    expect(previewText("max token: 100 allowed")).toBe("max token: 100 allowed");
  });

  test("persists redacted infrastructure.failure events and previews through the real Tracer", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "delivery-team-privacy-"));
    directories.push(directory);
    const config = parseConfig({}, directory);
    const { db } = await openDatabase(config.dbPath);
    try {
      const tracer = new Tracer(db, undefined, () => {});
      const messages = [
        'HTTP 401 Unauthorized body {"x-api-key":"XAPIKEY_SECRET_LEAK_123"}',
        'HTTP 401 Unauthorized body {"x-auth-token":"XAUTH_SECRET_LEAK_124"}',
        "HTTP 401 Unauthorized; curl -u user:CURL_CRED_LEAK_789 https://example.com",
        "HTTP 401 Unauthorized; curl --user USERPASS_456 https://example.com",
        "HTTP 401 Unauthorized; curl --proxy-user proxy:PROXY_PASS_457 https://example.com",
        "HTTP 401 Unauthorized; curl -uattached:ATTACHED_PASS_458 https://example.com",
        `HTTP 401 Unauthorized; see https://${TOKEN_URL_SECRET}@api.example.com/v1`,
        "HTTP 401 Unauthorized; pwd=PWD_SECRET_459 token: TOKEN_SECRET_460",
      ];
      for (const message of messages) {
        expect(emitInfrastructureFailure(
          tracer,
          { type: "HttpError", message },
          { sessionId: "s-redact", agent: "team-lead" },
        )).toBe(true);
      }

      const rawPreview = 'HTTP 401 Unauthorized; response body {"x-api-key":"PREVIEW_XAPIKEY_SECRET_461"} '
        + "curl -u user:PREVIEW_CURL_SECRET_462 https://PREVIEW_URL_SECRET_463@api.example.com/v1";
      tracer.event("privacy.raw", { detail: rawPreview, preview: rawPreview }, { sessionId: "s-raw" });
      tracer.event("privacy.keys", {
        "x-api-key": "STRUCT_XAPIKEY_SECRET_464",
        nested: { "x-auth-token": "STRUCT_XAUTH_SECRET_465" },
      });
      tracer.toolCall({ tool: "read", sessionId: "s-raw", outputPreview: rawPreview });

      const events = db.all<{ kind: string; data_json: string }>(
        "SELECT kind, data_json FROM events",
      );
      const calls = db.all<{ input_json: string | null; output_preview: string | null }>(
        "SELECT input_json, output_preview FROM tool_calls",
      );
      const infra = events.filter((event) => event.kind === "infrastructure.failure");
      expect(infra).toHaveLength(messages.length);

      const persisted = JSON.stringify({ events, calls });
      for (const secret of [
        "XAPIKEY_SECRET_LEAK_123",
        "XAUTH_SECRET_LEAK_124",
        "CURL_CRED_LEAK_789",
        "USERPASS_456",
        "PROXY_PASS_457",
        "ATTACHED_PASS_458",
        TOKEN_URL_SECRET,
        "PWD_SECRET_459",
        "TOKEN_SECRET_460",
        "PREVIEW_XAPIKEY_SECRET_461",
        "PREVIEW_CURL_SECRET_462",
        "PREVIEW_URL_SECRET_463",
        "STRUCT_XAPIKEY_SECRET_464",
        "STRUCT_XAUTH_SECRET_465",
      ]) {
        expect(persisted).not.toContain(secret);
      }

      const tokenUrlEvent = infra.find((event) => event.data_json.includes("api.example.com/v1"));
      expect(tokenUrlEvent?.data_json).toContain("https://[REDACTED]@api.example.com/v1");
      const toolCall = calls[0];
      expect(toolCall?.output_preview).toContain("https://[REDACTED]@api.example.com/v1");
      expect(toolCall?.output_preview).toContain("[REDACTED");

      const detail = sanitizeFailureDetail(
        `HTTP 401 Unauthorized; https://${TOKEN_URL_SECRET}@api.example.com/v1`,
      );
      expect(detail).toContain("https://[REDACTED]@api.example.com/v1");
      expect(detail).not.toContain(TOKEN_URL_SECRET);
    } finally {
      db.close();
    }
  });

  test("redacts gen-3 curl credential forms across redact, preview, and sanitize paths", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['HTTP 401 Unauthorized; curl -u"user:PASS WITH SPACE_SECRET_123" https://example.com', "PASS WITH SPACE_SECRET_123"],
      ["HTTP 401 Unauthorized; curl -u user:'PASS MIXED_SPACE_SECRET_456' https://example.com", "PASS MIXED_SPACE_SECRET_456"],
      ['HTTP 401 Unauthorized; curl -u "user":"PASS MIXED_SPACE_SECRET_457" https://example.com', "PASS MIXED_SPACE_SECRET_457"],
      ["HTTP 401 Unauthorized; curl --user 'user:MIXED PASS_SECRET_789' https://example.com", "MIXED PASS_SECRET_789"],
      ['HTTP 401 Unauthorized; curl --proxy-user="proxy:PROXY PASS_SECRET_790" https://example.com', "PROXY PASS_SECRET_790"],
      ["HTTP 401 Unauthorized; CURL -U user:UPPER_USER_SECRET_791 https://example.com", "UPPER_USER_SECRET_791"],
      ["HTTP 401 Unauthorized; curl -U'user:UPPER_ATTACHED_SECRET_792' https://example.com", "UPPER_ATTACHED_SECRET_792"],
    ];
    for (const [raw, secret] of cases) {
      const views = [
        redactText(raw),
        previewText(raw),
        previewText({ output: raw }),
        sanitizeFailureDetail(raw),
      ];
      for (const view of views) {
        expect(view).toContain("HTTP 401 Unauthorized");
        expect(view).toContain("https://example.com");
        expect(view).toContain("[REDACTED");
        expect(view).not.toContain(secret);
      }
    }
  });

  test("redacts URL userinfo for all schemes across redact, preview, and sanitize paths", () => {
    const cases: ReadonlyArray<readonly [string, string, string]> = [
      ["connect ECONNREFUSED postgres://app:DB_URL_SECRET_321@localhost:5432/app", "DB_URL_SECRET_321", "postgres://[REDACTED]@localhost:5432/app"],
      ["HTTP 403 Forbidden; redis://:REDIS_PASS_SECRET_322@cache.local:6379/0", "REDIS_PASS_SECRET_322", "redis://[REDACTED]@cache.local:6379/0"],
      ["Authentication failed; mongodb://user:MONGO_SECRET_323@db.example.net/app?retryWrites=true", "MONGO_SECRET_323", "mongodb://[REDACTED]@db.example.net/app"],
      ["HTTP 401 Unauthorized; https://TOKEN_ONLY_URL_SECRET_324@api.example.com/v1", "TOKEN_ONLY_URL_SECRET_324", "https://[REDACTED]@api.example.com/v1"],
    ];
    for (const [raw, secret, expected] of cases) {
      for (const view of [
        redactText(raw),
        previewText(raw),
        previewText({ output: raw }),
        sanitizeFailureDetail(raw),
      ]) {
        expect(view).toContain(expected);
        expect(view).not.toContain(secret);
      }
    }
  });

  test("redacts prefixed, credential/cookie, and spaced secret keys in JSON and free text", () => {
    const keys: ReadonlyArray<readonly [string, string]> = [
      ["x-amz-credential", "AMZ_CRED_SECRET_654"],
      ["x-goog-credential", "GOOG_CRED_SECRET_655"],
      ["x-cookie", "XCOOKIE_SECRET_987"],
      ["x-credential", "XCRED_SECRET_111"],
      ["x-api-key", "XAPI3_SECRET_656"],
      ["x-auth-token", "XAUTH3_SECRET_657"],
      ["x-goog-api-key", "XGOOG_API3_SECRET_658"],
    ];
    const body = JSON.stringify(Object.fromEntries(keys));
    const embedded = `HTTP 401 Unauthorized; response body ${body}`;
    for (const [raw, secrets] of [
      [embedded, keys.map(([, secret]) => secret)],
      [
        `HTTP 401 Unauthorized; body {\\"x-amz-credential\\":\\"ESCAPED_AMZ_SECRET_659\\",\\"x-cookie\\":\\"ESCAPED_XCOOKIE_SECRET_660\\"}`,
        ["ESCAPED_AMZ_SECRET_659", "ESCAPED_XCOOKIE_SECRET_660"],
      ],
      ['HTTP 401 Unauthorized; body {"x api key":"SPACEKEY_SECRET_222"}', ["SPACEKEY_SECRET_222"]],
      ["HTTP 401 Unauthorized; body {\\\"x api key\\\":\\\"ESCAPED_SPACEKEY_SECRET_223\\\"}", ["ESCAPED_SPACEKEY_SECRET_223"]],
      ["HTTP 401 Unauthorized; x api key: UNQUOTED_SPACE_KEY_SECRET_224", ["UNQUOTED_SPACE_KEY_SECRET_224"]],
      ["HTTP 401 Unauthorized; 'x api key': 'SINGLE_SPACE_KEY_SECRET_225'", ["SINGLE_SPACE_KEY_SECRET_225"]],
      ["HTTP 401 Unauthorized; x-amz-credential=EQ_AMZ_SECRET_226", ["EQ_AMZ_SECRET_226"]],
    ] as ReadonlyArray<readonly [string, readonly string[]]>) {
      for (const view of [
        redactText(raw),
        previewText(raw),
        previewText({ output: raw }),
        sanitizeFailureDetail(raw),
      ]) {
        expect(view).toContain("[REDACTED");
        for (const secret of secrets) expect(view).not.toContain(secret);
      }
    }
    expect(redactText(embedded)).toContain('"x-amz-credential":"[REDACTED]"');
    expect(redactText('HTTP 401 Unauthorized; body {"x api key":"SPACEKEY_SECRET_222"}'))
      .toContain('{"x api key":"[REDACTED]"}');
    expect(JSON.parse(redactText(body))).toEqual(Object.fromEntries(keys.map(([key]) => [key, "[REDACTED]"])));
  });

  test("detects prefixed and spaced secret key names without obvious identifier over-redaction", () => {
    for (const key of [
      "x-amz-credential",
      "x-goog-credential",
      "x-cookie",
      "x-credential",
      "x-api-key",
      "x-auth-token",
      "x api key",
      "client secret",
      "session_token",
    ]) {
      expect(isSecretKey(key)).toBe(true);
    }
    for (const key of [
      "monkey",
      "author",
      "tokenizer",
      "keyboard",
      "session_id",
      "sessionId",
      "input_keys",
      "input_tokens",
    ]) {
      expect(isSecretKey(key)).toBe(false);
    }
  });

  test("redacts provider/API tokens with parity across redact, preview, sanitize, and Tracer persistence", async () => {
    const tokens = [
      synthetic("AIza", "SyA1234567890abcdefghijklmnopqrstu"),
      synthetic("sk", "_live_", "51HABCDEFGHIJKLMNOPQRSTUV"),
      synthetic("sk", "_test_", "51HABCDEFGHIJKLMNOPQRSTUV"),
      synthetic("rk", "_live_", "51HABCDEFGHIJKLMNOPQRSTUV"),
      synthetic("rk", "_test_", "51HABCDEFGHIJKLMNOPQRSTUV"),
      synthetic("npm", "_", "ABCDEFGHIJKLMNOPQRSTUVWX"),
      synthetic("glpat", "-", "ABCDEFGHIJKLMNOPQRSTUV"),
      synthetic("hf", "_", "ABCDEFGHIJKLMNOPQRSTUVWX"),
      synthetic("pypi", "-", "ABCDEFGHIJKLMNOPQRSTUVWX"),
    ];
    const raw = `provider error key ${tokens[0]} and ${tokens[1]} and ${tokens[2]} and ${tokens[3]} `
      + `and ${tokens[4]} and ${tokens[5]} and ${tokens[6]} and ${tokens[7]} and ${tokens[8]} failed`;
    for (const view of [
      redactText(raw),
      previewText(raw),
      previewText({ output: raw }),
      previewText({ content: raw }),
      sanitizeFailureDetail(raw),
      JSON.stringify(redactSecrets({ detail: raw })),
    ]) {
      for (const token of tokens) expect(view).not.toContain(token);
      expect(view).toContain("[REDACTED_TOKEN]");
    }

    const directory = mkdtempSync(path.join(os.tmpdir(), "delivery-team-privacy-tokens-"));
    directories.push(directory);
    const config = parseConfig({ trace: { captureInput: true, previewChars: 600 } }, directory);
    const { db } = await openDatabase(config.dbPath);
    try {
      const tracer = new Tracer(db, undefined, () => {});
      expect(emitInfrastructureFailure(
        tracer,
        { type: "HttpError", message: raw },
        { sessionId: "s-token", agent: "team-lead" },
      )).toBe(true);
      tracer.event("privacy.token.probe", { detail: raw, output: raw, content: raw }, { sessionId: "s-token" });
      tracer.toolCall({
        tool: "bash",
        sessionId: "s-token",
        input: { detail: raw, session_id: "s-token", input_keys: ["a"], input_tokens: 12 },
        outputPreview: raw,
      });

      const events = db.all<{ kind: string; data_json: string }>(
        "SELECT kind, data_json FROM events",
      );
      const calls = db.all<{ input_json: string | null; output_preview: string | null }>(
        "SELECT input_json, output_preview FROM tool_calls",
      );
      const persisted = JSON.stringify({ events, calls });
      for (const token of tokens) expect(persisted).not.toContain(token);
      const infra = events.find((event) => event.kind === "infrastructure.failure");
      expect(infra?.data_json).toContain("[REDACTED_TOKEN]");
      expect(calls[0]?.output_preview).toContain("[REDACTED_TOKEN]");
      expect(calls[0]?.input_json).toContain('"session_id":"s-token"');
      expect(calls[0]?.input_json).toContain('"input_tokens":12');
    } finally {
      db.close();
    }
  });

  test("redacts multi-@ URL userinfo, Unicode-escaped JSON keys, numeric JSON secrets, and preserves metadata", () => {
    const multiAt = "postgres://app:DB_PASS_PART_ONE@SECRET_SUFFIX@localhost:5432/app";
    for (const view of [
      redactText(multiAt),
      previewText(multiAt),
      previewText({ output: multiAt }),
      sanitizeFailureDetail(multiAt),
      JSON.stringify(redactSecrets({ detail: multiAt })),
    ]) {
      expect(view).toContain("postgres://[REDACTED]@localhost:5432/app");
      expect(view).not.toContain("DB_PASS_PART_ONE");
      expect(view).not.toContain("SECRET_SUFFIX");
    }

    const unicodeJson = String.raw`response body {"api\u005fkey":"UNICODE_KEY_SECRET_792"}`;
    const numericJson = 'response body {"api_key":987654321}';
    for (const [raw, secret] of [[unicodeJson, "UNICODE_KEY_SECRET_792"], [numericJson, "987654321"]] as const) {
      for (const view of [
        redactText(raw),
        previewText(raw),
        previewText({ output: raw }),
        sanitizeFailureDetail(raw),
        JSON.stringify(redactSecrets({ detail: raw })),
      ]) {
        expect(view).not.toContain(secret);
        expect(view).toContain("[REDACTED]");
      }
    }

    const metadata = JSON.stringify(redactSecrets({
      session_id: "s-1",
      input_keys: ["path"],
      input_tokens: 12,
      monkey: "m",
      author: "a",
      tool_name: "bash",
    }));
    expect(metadata).toContain('"session_id":"s-1"');
    expect(metadata).toContain('"input_keys":["path"]');
    expect(metadata).toContain('"input_tokens":12');
    expect(metadata).toContain('"monkey":"m"');
    expect(metadata).toContain('"author":"a"');
    expect(metadata).toContain('"tool_name":"bash"');
  });

  test("persists gen-3 redacted events, tool inputs, and previews through the real Tracer", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "delivery-team-privacy-gen3-"));
    directories.push(directory);
    const config = parseConfig({ trace: { captureInput: true, previewChars: 600 } }, directory);
    const { db } = await openDatabase(config.dbPath);
    try {
      const tracer = new Tracer(db, undefined, () => {});
      const messages: ReadonlyArray<readonly [string, string]> = [
        ["AuthError", 'HTTP 401 Unauthorized; curl -u"user:PASS WITH SPACE_SECRET_123" https://example.com'],
        ["HttpError", "HTTP 401 Unauthorized; curl -u user:'PASS MIXED_SPACE_SECRET_456' https://example.com"],
        ["AuthError", "HTTP 401 Unauthorized; curl --user 'user:MIXED PASS_SECRET_789' https://example.com"],
        ["TransportError", "connect ECONNREFUSED postgres://app:DB_URL_SECRET_321@localhost:5432/app"],
        ["HttpError", 'HTTP 401 Unauthorized; response body {"x-amz-credential":"AMZ_CRED_SECRET_654","x-cookie":"XCOOKIE_SECRET_987","x-credential":"XCRED_SECRET_111"}'],
        ["HttpError", 'HTTP 401 Unauthorized; body {"x api key":"SPACEKEY_SECRET_222"}'],
      ];
      for (const [type, message] of messages) {
        expect(emitInfrastructureFailure(
          tracer,
          { type, message },
          { sessionId: "s-gen3", agent: "developer" },
        )).toBe(true);
      }
      const raw = 'HTTP 401 Unauthorized; curl --user \'user:MIXED PASS_SECRET_789\' https://example.com '
        + "postgres://app:DB_URL_SECRET_321@localhost:5432/app "
        + '{"x-amz-credential":"AMZ_CRED_SECRET_654","x api key":"SPACEKEY_SECRET_222"}';
      tracer.event("probe.raw", {
        detail: raw,
        headers: {
          "x-cookie": "XCOOKIE_SECRET_987",
          "x-credential": "XCRED_SECRET_111",
          "session_id": "s-gen3",
        },
      }, { sessionId: "s-gen3" });
      tracer.toolCall({
        tool: "bash",
        sessionId: "s-gen3",
        input: {
          command: raw,
          "x api key": "SPACEKEY_SECRET_222",
        },
        outputPreview: raw,
      });

      const events = db.all<{ kind: string; data_json: string }>(
        "SELECT kind, data_json FROM events",
      );
      const calls = db.all<{ input_json: string | null; output_preview: string | null }>(
        "SELECT input_json, output_preview FROM tool_calls",
      );
      expect(events.filter((event) => event.kind === "infrastructure.failure")).toHaveLength(messages.length);
      const persisted = JSON.stringify({ events, calls });
      for (const secret of [
        "PASS WITH SPACE_SECRET_123",
        "PASS MIXED_SPACE_SECRET_456",
        "MIXED PASS_SECRET_789",
        "DB_URL_SECRET_321",
        "AMZ_CRED_SECRET_654",
        "XCOOKIE_SECRET_987",
        "XCRED_SECRET_111",
        "SPACEKEY_SECRET_222",
      ]) {
        expect(persisted).not.toContain(secret);
      }
      const postgresEvent = events.find((event) => event.data_json.includes("localhost:5432/app"));
      expect(postgresEvent?.data_json).toContain("postgres://[REDACTED]@localhost:5432/app");
      const rawEvent = events.find((event) => event.kind === "probe.raw");
      expect(rawEvent?.data_json).toContain('"session_id":"s-gen3"');
      expect(rawEvent?.data_json).toContain('"x-cookie":"[REDACTED]"');
      expect(calls[0]?.input_json).toContain('"[REDACTED]"');
      expect(calls[0]?.output_preview).toContain("https://example.com");
      expect(calls[0]?.output_preview).toContain("postgres://[REDACTED]@localhost:5432/app");
    } finally {
      db.close();
    }
  });

  test("redacts gen-5 provider tokens and generic high-entropy tokens across all views", () => {
    const tokens = [
      synthetic("ya29", ".a0AfH6SMBxTOKEN_SECRET_abcdefghijklmnopqrstuvwxyz"),
      synthetic("xapp", "-1-A1234567890-1234567890-abcdef0123456789abcdef"),
      synthetic("gldt", "-ABCDEFGHIJKLMNOPQRST42"),
      synthetic("glrt", "-ABCDEFGHIJKLMNOPQRST42"),
      synthetic("SG", ".abcdefghijklmnopqrstuv.ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcd"),
      synthetic("dop", "_v1_", "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"),
      synthetic("lin", "_api_", "ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890"),
      synthetic("whsec", "_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345"),
      synthetic("dapi", "0123456789abcdef0123456789abcdef"),
      synthetic("ghp", "_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"),
      synthetic("xoxb", "-1234567890-ABCDEFGHIJKLMNOP"),
      synthetic("AKIA", "IOSFODNN7EXAMPLE"),
      synthetic("ASIA", "IOSFODNN7EXAMPLE"),
      synthetic("SK", "0123456789abcdef0123456789abcdef"),
      synthetic("key", "-3ax6xnjp29jd6fds4gc373sgvjxteol0"),
      synthetic("Q7mZ2kL9", "pX4vN8rT", "5wB1cY6d"),
    ];
    const raw = `provider error key ${tokens.join(" and ")} failed`;
    for (const view of [
      redactText(raw),
      previewText(raw),
      previewText({ output: raw }),
      previewText({ content: raw }),
      sanitizeFailureDetail(raw),
      JSON.stringify(redactSecrets({ detail: raw })),
    ]) {
      for (const token of tokens) expect(view).not.toContain(token);
      expect(view).toContain("[REDACTED");
    }
    const metadata = "session_id=s-abc input_keys=[path] input_tokens=12 monkey=m author=a tool_name=bash";
    expect(redactText(metadata)).toBe(metadata);
  });

  test("redacts nested embedded JSON secrets, single-quoted numerics, presigned signatures, and truncated keys", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['response {"token":{"value":"NESTED_TRACE_SECRET"}}', "NESTED_TRACE_SECRET"],
      ['response {"password":{"value":"NESTED_PW_456"}}', "NESTED_PW_456"],
      ['response {"tokens":["ARRAY_SECRET_789"]}', "ARRAY_SECRET_789"],
      ['response {"nested":{"token":{"a":{"b":["DEEP_NESTED_SECRET_1"]}}}}', "DEEP_NESTED_SECRET_1"],
      ['response {"token":{"value":"TRUNCATED_NESTED_SECRET_2"', "TRUNCATED_NESTED_SECRET_2"],
      ['response {\\"token\\":{\\"value\\":\\"ESCAPED_NESTED_SECRET\\"}}', "ESCAPED_NESTED_SECRET"],
      ['response {\\"tokens\\":[\\"ESCAPED_ARRAY_SECRET\\"]}', "ESCAPED_ARRAY_SECRET"],
      ["response {'api_key':987654321}", "987654321"],
      [
        "https://bucket.s3.amazonaws.com/obj?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=AMZ_SIG_SECRET_abc123def456&X-Amz-Expires=900",
        "AMZ_SIG_SECRET_abc123def456",
      ],
      [
        "https://storage.googleapis.com/obj?X-Goog-Signature=GOOG_SIG_SECRET_1234567890",
        "GOOG_SIG_SECRET_1234567890",
      ],
      [
        "https://files.example.com/obj?expires=1&sig=SIG_QUERY_SECRET_123456",
        "SIG_QUERY_SECRET_123456",
      ],
      [
        syntheticPrivateKey("MIIEowIBAAKCAQEATruncatedBodyLine"),
        "MIIEowIBAAKCAQEATruncatedBodyLine",
      ],
    ];
    for (const [raw, secret] of cases) {
      for (const view of [
        redactText(raw),
        previewText(raw),
        previewText({ output: raw }),
        previewText({ content: raw }),
        sanitizeFailureDetail(raw),
        JSON.stringify(redactSecrets({ detail: raw })),
      ]) {
        expect(view).not.toContain(secret);
        expect(view).toContain("[REDACTED");
      }
    }
    expect(redactText('response {"token":{"value":"NESTED_TRACE_SECRET"}}'))
      .toBe('response {"token":"[REDACTED]"}');
    expect(redactText('response {"tokens":["ARRAY_SECRET_789"]}'))
      .toBe('response {"tokens":"[REDACTED]"}');
    expect(redactText(syntheticPrivateKey("body")))
      .toBe("[REDACTED_PRIVATE_KEY]");
  });

  test("persists gen-5 tokens and nested embedded JSON redacted through the real Tracer and SQLite", async () => {
    const tokens = [
      synthetic("ya29", ".a0AfH6SMBxGEN5_TRACE_SECRET_abcdefghijklmnop"),
      synthetic("xapp", "-1-A1234567890-1234567890-GEN5TRACESECRETabcdef"),
      synthetic("gldt", "-GEN5TRACESECRET42"),
      synthetic("glrt", "-GEN5TRACESECRET42"),
      synthetic("SG", ".gen5tracesecretvalue.ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcd"),
      synthetic("dop", "_v1_", "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"),
      synthetic("lin", "_api_", "GEN5TRACESECRET0123456789ABCDEF"),
      synthetic("whsec", "_GEN5TRACESECRET0123456789ABCDEF"),
      synthetic("dapi", "0123456789abcdefGEN5TRACESECRET012345"),
    ];
    const nested = [
      '{"token":{"value":"NESTED_TRACE_SECRET"}}',
      '{"password":{"value":"NESTED_PW_456"}}',
      '{"tokens":["ARRAY_SECRET_789"]}',
    ];
    const raw = `HTTP 401 Unauthorized; response ${tokens.join(" ")} ${nested.join(" ")} `
      + 'response {\\"token\\":{\\"value\\":\\"ESCAPED_TRACE_SECRET\\"}} '
      + "response {'api_key':987654321} "
      + "https://bucket.s3.amazonaws.com/obj?X-Amz-Signature=AMZ_SIG_TRACE_SECRET_123456 "
      + "https://files.example.com/obj?sig=SIG_QUERY_TRACE_SECRET_123456 "
      + syntheticPrivateKey("MIIEowIBAAKCAQEATruncatedTraceKey");
    for (const view of [
      redactText(raw),
      previewText(raw),
      previewText({ output: raw }),
      previewText({ content: raw }),
      sanitizeFailureDetail(raw),
      JSON.stringify(redactSecrets({ detail: raw })),
    ]) {
      for (const secret of [
        ...tokens,
        "NESTED_TRACE_SECRET",
        "NESTED_PW_456",
        "ARRAY_SECRET_789",
        "ESCAPED_TRACE_SECRET",
        "987654321",
        "AMZ_SIG_TRACE_SECRET_123456",
        "SIG_QUERY_TRACE_SECRET_123456",
        "MIIEowIBAAKCAQEATruncatedTraceKey",
      ]) {
        expect(view).not.toContain(secret);
      }
    }

    const directory = mkdtempSync(path.join(os.tmpdir(), "delivery-team-privacy-gen5-"));
    directories.push(directory);
    const config = parseConfig({ trace: { captureInput: true, previewChars: 2000 } }, directory);
    const { db } = await openDatabase(config.dbPath);
    try {
      const tracer = new Tracer(db, undefined, () => {});
      for (const message of [
        raw,
        ...nested.map((body) => `HTTP 401 Unauthorized; response ${body}`),
      ]) {
        expect(emitInfrastructureFailure(
          tracer,
          { type: "HttpError", message },
          { sessionId: "s-gen5", agent: "team-lead" },
        )).toBe(true);
      }
      tracer.event("privacy.gen5.probe", { detail: raw, output: raw, content: raw }, { sessionId: "s-gen5" });
      tracer.toolCall({
        tool: "bash",
        sessionId: "s-gen5",
        input: {
          detail: raw,
          command: raw,
          session_id: "s-gen5",
          input_keys: ["path"],
          input_tokens: 12,
        },
        outputPreview: raw,
      });

      const events = db.all<{ kind: string; data_json: string }>(
        "SELECT kind, data_json FROM events",
      );
      const calls = db.all<{ input_json: string | null; output_preview: string | null }>(
        "SELECT input_json, output_preview FROM tool_calls",
      );
      const persisted = JSON.stringify({ events, calls });
      for (const secret of [
        ...tokens,
        "NESTED_TRACE_SECRET",
        "NESTED_PW_456",
        "ARRAY_SECRET_789",
        "ESCAPED_TRACE_SECRET",
        "987654321",
        "AMZ_SIG_TRACE_SECRET_123456",
        "SIG_QUERY_TRACE_SECRET_123456",
        "MIIEowIBAAKCAQEATruncatedTraceKey",
      ]) {
        expect(persisted).not.toContain(secret);
      }
      const probe = events.find((event) => event.kind === "privacy.gen5.probe");
      expect(probe?.data_json).toContain('"session_id":"s-gen5"');
      expect(probe?.data_json).toContain('\\"token\\":\\"[REDACTED]\\"');
      expect(probe?.data_json).toContain('\\"tokens\\":\\"[REDACTED]\\"');
      expect(calls[0]?.input_json).toContain('"session_id":"s-gen5"');
      expect(calls[0]?.input_json).toContain('"input_keys":["path"]');
      expect(calls[0]?.input_json).toContain('"input_tokens":12');
      expect(calls[0]?.output_preview).toContain("[REDACTED");
    } finally {
      db.close();
    }
  });

  test("redacts camelCase secret keys across all shared views, forms, and metadata controls", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["accessToken=ACCESSTOKEN_CAMEL_SECRET_456", "ACCESSTOKEN_CAMEL_SECRET_456"],
      ["clientSecret=CLIENTSECRET_CAMEL_SECRET_789", "CLIENTSECRET_CAMEL_SECRET_789"],
      ["AccountKey=ACCOUNTKEY_CAMEL_SECRET_345", "ACCOUNTKEY_CAMEL_SECRET_345"],
      ["response {'clientSecret':'JS_CLIENTSECRET_SECRET_222'}", "JS_CLIENTSECRET_SECRET_222"],
      ["apiKey=APIKEY_CAMEL_SECRET_111", "APIKEY_CAMEL_SECRET_111"],
      ["authToken=AUTHTOKEN_CAMEL_SECRET_333", "AUTHTOKEN_CAMEL_SECRET_333"],
      ["sessionToken=SESSIONTOKEN_CAMEL_SECRET_444", "SESSIONTOKEN_CAMEL_SECRET_444"],
      ["privateKey=PRIVATEKEY_CAMEL_SECRET_555", "PRIVATEKEY_CAMEL_SECRET_555"],
      ["accessKeyId=ACCESSKEYID_CAMEL_SECRET_666", "ACCESSKEYID_CAMEL_SECRET_666"],
      ['response {"clientSecret":"DOUBLE_CLIENTSECRET_SECRET_777"}', "DOUBLE_CLIENTSECRET_SECRET_777"],
      ['response {\\"clientSecret\\":\\"ESCAPED_CLIENTSECRET_SECRET_888\\"}', "ESCAPED_CLIENTSECRET_SECRET_888"],
      ["response {'authToken':{'value':'NESTED_CAMEL_SECRET_999'}}", "NESTED_CAMEL_SECRET_999"],
      ["spawn provider --accessToken CLI_FLAG_CAMEL_SECRET_000 ENOENT", "CLI_FLAG_CAMEL_SECRET_000"],
    ];
    for (const [raw, secret] of cases) {
      for (const view of [
        redactText(raw),
        previewText(raw),
        previewText({ output: raw }),
        previewText({ content: raw }),
        JSON.stringify(redactSecrets({ detail: raw })),
        sanitizeFailureDetail(raw),
      ]) {
        expect(view).not.toContain(secret);
        expect(view).toContain("[REDACTED");
      }
    }

    expect(redactSecrets({
      accessToken: "STRUCT_ACCESS_SECRET",
      clientSecret: "STRUCT_CLIENT_SECRET",
      nested: { AccountKey: "STRUCT_ACCOUNT_SECRET", authToken: "STRUCT_AUTH_SECRET" },
      headers: { apiKey: "STRUCT_API_SECRET" },
    })).toEqual({
      accessToken: "[REDACTED]",
      clientSecret: "[REDACTED]",
      nested: { AccountKey: "[REDACTED]", authToken: "[REDACTED]" },
      headers: { apiKey: "[REDACTED]" },
    });
    expect(JSON.parse(redactText(
      '{"clientSecret":"JSON_CLIENT_SECRET","accessToken":"JSON_ACCESS_SECRET"}',
    ))).toEqual({
      clientSecret: "[REDACTED]",
      accessToken: "[REDACTED]",
    });

    const metadata = "session_id=s-1 input_keys=[path] input_tokens=12 monkey=m author=a tool_name=bash";
    expect(redactText(metadata)).toBe(metadata);
    expect(previewText(metadata)).toBe(metadata);
    expect(isSecretKey("monkey")).toBe(false);
    expect(isSecretKey("author")).toBe(false);
    expect(isSecretKey("input_keys")).toBe(false);
    expect(isSecretKey("tool_name")).toBe(false);
  });

  test("preserves host metadata IDs across direct views and real Tracer/SQLite persistence", async () => {
    const sessionId = "ses_d584a32b1ffek15onYJ7qSE5fw";
    const messageId = "msg_d584a32b1ffek15onYJ7qSE5fw";
    const toolCallId = "call_d584a32b1ffek15onYJ7qSE5fw";
    const parentId = "ses_parenta32b1ffek15onYJ7qSE5fw";
    const partId = "prt_d584a32b1ffek15onYJ7qSE5fw";
    const genericToken = synthetic("Q7mZ2kL9", "pX4vN8rT", "5wB1cY6d");
    const providerToken = synthetic("sk", "_live_", "51HABCDEFGHIJKLMNOPQRSTUV");

    const shortText = `HTTP 401 Unauthorized; session_id=${sessionId} message_id=${messageId} tool_call_id=${toolCallId}`;
    for (const view of [
      redactText(shortText),
      previewText(shortText),
      previewText({ output: shortText }),
      previewText({ content: shortText }),
      JSON.stringify(redactSecrets({ detail: shortText })),
      sanitizeFailureDetail(shortText),
    ]) {
      expect(view).toContain(sessionId);
      expect(view).toContain(messageId);
      expect(view).toContain(toolCallId);
      expect(view).not.toContain("[REDACTED");
    }

    const metadataText = `HTTP 401 Unauthorized; session_id=${sessionId} message_id=${messageId} `
      + `tool_call_id=${toolCallId} parent_id=${parentId} part_id=${partId} `
      + "input_keys=[path] input_tokens=12 monkey=m author=a tool_name=bash";
    for (const view of [
      redactText(metadataText),
      previewText(metadataText),
      previewText({ output: metadataText }),
      previewText({ content: metadataText }),
      JSON.stringify(redactSecrets({ detail: metadataText })),
    ]) {
      for (const id of [sessionId, messageId, toolCallId, parentId, partId]) {
        expect(view).toContain(id);
      }
      expect(view).toContain("input_keys=[path]");
      expect(view).toContain("input_tokens=12");
      expect(view).toContain("monkey=m");
      expect(view).toContain("author=a");
      expect(view).toContain("tool_name=bash");
      expect(view).not.toContain("[REDACTED");
    }

    const metadata = {
      session_id: sessionId,
      sessionID: sessionId,
      message_id: messageId,
      parent_id: parentId,
      tool_call_id: toolCallId,
      part_id: partId,
      id: partId,
      input_keys: ["path"],
      input_tokens: 12,
      monkey: "m",
      author: "a",
      tool_name: "bash",
    };
    expect(redactSecrets(metadata)).toEqual(metadata);
    expect(JSON.parse(redactText(JSON.stringify(metadata)))).toEqual(metadata);
    expect(previewText({ output: {
      session_id: sessionId,
      message_id: messageId,
      tool_call_id: toolCallId,
    } })).toContain(`"session_id":"${sessionId}"`);

    const mixed = `session_id=${sessionId} generic=${genericToken} provider=${providerToken}`;
    const mixedRedacted = redactText(mixed);
    expect(mixedRedacted).toContain(sessionId);
    expect(mixedRedacted).not.toContain(genericToken);
    expect(mixedRedacted).not.toContain(providerToken);
    expect(mixedRedacted).toContain("[REDACTED_TOKEN]");

    const metadataWithProvider = redactSecrets({ session_id: sessionId, value: providerToken });
    expect(metadataWithProvider).toEqual({
      session_id: sessionId,
      value: "[REDACTED_TOKEN]",
    });
    expect(redactSecrets({ session_id: providerToken })).toEqual({
      session_id: "[REDACTED_TOKEN]",
    });

    const directory = mkdtempSync(path.join(os.tmpdir(), "delivery-team-privacy-gen6-"));
    directories.push(directory);
    const config = parseConfig({ trace: { captureInput: true, previewChars: 2000 } }, directory);
    const { db } = await openDatabase(config.dbPath);
    try {
      const tracer = new Tracer(db, undefined, () => {});
      tracer.event("privacy.gen6.probe", {
        session_id: sessionId,
        message_id: messageId,
        parent_id: parentId,
        tool_call_id: toolCallId,
        part_id: partId,
        input_keys: ["path"],
        input_tokens: 12,
        monkey: "m",
        author: "a",
        tool_name: "bash",
        detail: `session_id=${sessionId} accessToken=TRACE_ACCESS_SECRET`,
        nested: { clientSecret: "TRACE_CLIENT_SECRET" },
        generic: genericToken,
        provider: providerToken,
      }, { sessionId, agent: "adversary", toolCallId });
      tracer.toolCall({
        tool: "bash",
        sessionId,
        toolCallId,
        input: {
          session_id: sessionId,
          message_id: messageId,
          parent_id: parentId,
          tool_call_id: toolCallId,
          part_id: partId,
          input_keys: ["path"],
          input_tokens: 12,
          monkey: "m",
          author: "a",
          tool_name: "bash",
          detail: `session_id=${sessionId} clientSecret=TOOL_CLIENT_SECRET`,
          nested: { accessToken: "TOOL_ACCESS_SECRET" },
          generic: genericToken,
          provider: providerToken,
        },
        outputPreview: `session_id=${sessionId} message_id=${messageId} tool_call_id=${toolCallId} `
          + `accessToken=PREVIEW_ACCESS_SECRET ${genericToken}`,
      });

      const events = db.all<{ kind: string; data_json: string }>(
        "SELECT kind, data_json FROM events",
      );
      const calls = db.all<{ input_json: string | null; output_preview: string | null }>(
        "SELECT input_json, output_preview FROM tool_calls",
      );
      const persisted = JSON.stringify({ events, calls });
      for (const secret of [
        "TRACE_ACCESS_SECRET",
        "TRACE_CLIENT_SECRET",
        "TOOL_CLIENT_SECRET",
        "TOOL_ACCESS_SECRET",
        "PREVIEW_ACCESS_SECRET",
        genericToken,
        providerToken,
      ]) {
        expect(persisted).not.toContain(secret);
      }

      const probe = events.find((event) => event.kind === "privacy.gen6.probe");
      const probeData = JSON.parse(probe?.data_json ?? "{}") as Record<string, unknown>;
      expect(probeData).toMatchObject({
        session_id: sessionId,
        message_id: messageId,
        parent_id: parentId,
        tool_call_id: toolCallId,
        part_id: partId,
        input_keys: ["path"],
        input_tokens: 12,
        monkey: "m",
        author: "a",
        tool_name: "bash",
        nested: { clientSecret: "[REDACTED]" },
        generic: "[REDACTED_TOKEN]",
        provider: "[REDACTED_TOKEN]",
      });
      expect(String(probeData.detail)).toContain(`session_id=${sessionId}`);
      expect(String(probeData.detail)).toContain("accessToken=[REDACTED]");

      const call = calls[0];
      const persistedInput = JSON.parse(call?.input_json ?? "{}") as Record<string, unknown>;
      expect(persistedInput).toMatchObject({
        session_id: sessionId,
        message_id: messageId,
        parent_id: parentId,
        tool_call_id: toolCallId,
        part_id: partId,
        input_keys: ["path"],
        input_tokens: 12,
        monkey: "m",
        author: "a",
        tool_name: "bash",
        nested: { accessToken: "[REDACTED]" },
        generic: "[REDACTED_TOKEN]",
        provider: "[REDACTED_TOKEN]",
      });
      expect(String(persistedInput.detail)).toContain(`session_id=${sessionId}`);
      expect(String(persistedInput.detail)).toContain("clientSecret=[REDACTED]");
      expect(call?.output_preview).toContain(sessionId);
      expect(call?.output_preview).toContain(messageId);
      expect(call?.output_preview).toContain(toolCallId);
      expect(call?.output_preview).toContain("accessToken=[REDACTED]");
    } finally {
      db.close();
    }
  });
});
