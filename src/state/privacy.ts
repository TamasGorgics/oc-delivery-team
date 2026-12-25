export interface RedactionOptions {
  readonly maxDepth?: number;
}

const SECRET_KEYS = new Set([
  "accesskey",
  "accountkey",
  "apikey",
  "authorization",
  "proxyauthorization",
  "bearer",
  "clientsecret",
  "cookie",
  "cookies",
  "setcookie",
  "credential",
  "credentials",
  "password",
  "passwd",
  "pwd",
  "privatekey",
  "refreshtoken",
  "secret",
  "secretkey",
  "secrets",
  "token",
  "tokens",
  "accesstoken",
  "accesstokens",
  "accesskeys",
  "apikeys",
  "authtoken",
  "authtokens",
  "idtoken",
  "passwords",
  "refreshtoken",
  "refreshtokens",
]);

const SECRET_KEY_SUFFIXES = [
  "accesskey",
  "apikey",
  "auth",
  "authorization",
  "cookie",
  "cookies",
  "credential",
  "credentials",
  "password",
  "passwd",
  "pwd",
  "privatekey",
  "secret",
  "secretkey",
  "session",
  "setcookie",
  "token",
];

// Word-level indicators so `monkey`/`author`/`tokenizer`/`input_keys`/
// `input_tokens` are not treated as secrets while `x-api-key`,
// `x-amz-credential`, `x-cookie`, and `x api key` are.
const SECRET_KEY_WORDS = new Set([
  "accesskey",
  "accountkey",
  "accesstoken",
  "apikey",
  "auth",
  "authentication",
  "authorization",
  "authtoken",
  "bearer",
  "clientsecret",
  "cookie",
  "credential",
  "idtoken",
  "key",
  "oauth",
  "password",
  "passwd",
  "privatekey",
  "pwd",
  "refreshtoken",
  "secret",
  "secretkey",
  "session",
  "setcookie",
  "token",
]);

// Session identifiers are correlation metadata, not credentials.
const NON_SECRET_KEY_NAMES = new Set(["sessionid", "sessionids", "sessionidentifier"]);

// Trace/event identifier fields whose values are correlation metadata. Secret
// key matching still takes precedence, and explicit provider-token rules still
// run on metadata values; only the generic entropy heuristic is skipped.
const METADATA_KEY_NAMES = new Set([
  "id",
  "ids",
  "identifier",
  "identifiers",
  "sessionid",
  "sessionids",
  "sessionidentifier",
  "sessionidentifiers",
  "messageid",
  "messageids",
  "parentid",
  "parentids",
  "toolcallid",
  "toolcallids",
  "callid",
  "callids",
  "runid",
  "runids",
  "shellid",
  "shellids",
  "partid",
  "partids",
  "eventid",
  "eventids",
  "requestid",
  "requestids",
  "traceid",
  "traceids",
  "spanid",
  "spanids",
  "correlationid",
  "correlationids",
  "agentid",
  "agentids",
  "jobid",
  "jobids",
  "inputkeys",
  "inputtokens",
]);

// OpenCode/host/plugin opaque ID namespaces. These are correlation handles, not
// credentials, so the generic high-entropy heuristic must leave them intact.
const HOST_OPAQUE_ID_PATTERN =
  /^(?:ses|sess|session|msg|message|call|prt|part|run|evt|event|usr|user|agent|tool|shell|sh|job|task|req|request|res|response|per|que|wks|wrk|trc|trace|span|ctx|sub|subagent)_[A-Za-z0-9]{8,}$/;

const METADATA_VALUE_PREFIX_PATTERN =
  /(?:^|[^A-Za-z0-9_.-])(?:\\?["']?)([A-Za-z0-9_.-]+)(?:\\?["']?)\s*[:=]\s*(?:\\?["']?)$/;

const TEXT_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    "[REDACTED_PRIVATE_KEY]",
  ],
  // Truncated/unterminated private key blocks fail closed to end of text.
  [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/g,
    "[REDACTED_PRIVATE_KEY]",
  ],
  [
    /\b((?:set-)?cookie|(?:proxy-)?authorization)\b(\s*[:=]\s*)([^\r\n]+?)(?=\s*["'}\]]*\s*(?:\r?\n|$))/gi,
    "$1$2[REDACTED]",
  ],
  // Presigned URL / query signature parameters (AWS, Google, Azure/`sig`).
  [
    /\b(x-amz-signature|x-goog-signature|x-amz-credential|x-amz-security-token|x-goog-credential)(\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s&"',;()\[\]{}]+)/gi,
    "$1$2[REDACTED]",
  ],
  [/([?&](?:sig|signature)=)[^&\s"']+/gi, "$1[REDACTED]"],
  [/\b(sig)(\s*=\s*)([A-Za-z0-9%+/=_-]{8,})\b/gi, "$1$2[REDACTED]"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]"],
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_API_KEY]"],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[REDACTED_GITHUB_TOKEN]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED_AWS_KEY]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED_SLACK_TOKEN]"],
  [/\bxapp-[A-Za-z0-9-]{10,}\b/g, "[REDACTED_SLACK_TOKEN]"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED_JWT]"],
  [/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_TOKEN]"],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED_TOKEN]"],
  [/\bglpat-[A-Za-z0-9_-]{12,}\b/g, "[REDACTED_TOKEN]"],
  [/\b(?:gldt|glrt)-[A-Za-z0-9_-]{12,}\b/g, "[REDACTED_TOKEN]"],
  [/\bya29\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED_TOKEN]"],
  [/\bSG\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED_TOKEN]"],
  [/\bdop_v1_[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_TOKEN]"],
  [/\blin_api_[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_TOKEN]"],
  [/\bwhsec_[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_TOKEN]"],
  [/\bdapi[0-9a-fA-F]{16,}\b/g, "[REDACTED_TOKEN]"],
  [/\bSK[0-9a-fA-F]{20,}\b/g, "[REDACTED_TOKEN]"],
  [/\bkey-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_TOKEN]"],
  [/\b(?:hf|npm)_[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_TOKEN]"],
  [/\bpypi-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_TOKEN]"],
  // Greedy authority match redacts userinfo through the last `@` in the
  // authority (`scheme://user:pass@secret@host`) while preserving host/path.
  [/\b([a-z][a-z0-9+.-]*:\/\/)([^\s/?#"'<>\\]*@)/gi, "$1[REDACTED]@"],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[REDACTED_EMAIL]"],
  [/(?:\/Users\/|\/home\/)[^/\s]+/g, "[HOME]"],
  [/\b[A-Za-z]:\\Users\\[^\\\s]+/gi, "C:\\Users\\[REDACTED]"],
];

const SECRET_KEY_INDICATORS = [
  "token",
  "secret",
  "key",
  "credentials?",
  "cookies?",
  "set-?cookie",
  "auth",
  "authorization",
  "authentication",
  "password",
  "passwd",
  "pwd",
  "session",
  "bearer",
  "oauth",
  "access[_-]?key",
  "api[_-]?key",
  "private[_-]?key",
  "secret[_-]?key",
].join("|");

// Candidate key shape for free-text key/value pairs. The lookahead admits
// camelCase indicators (for example `accessToken`, `clientSecret`, and
// `AccountKey`), while every caller still validates the key with
// `isSecretKey`, so matching shares the same case-insensitive word/camelCase
// tokenizer as structured objects.
const SECRET_KEY_PATTERN =
  `(?=(?:[A-Za-z0-9_. -]*?)(?:${SECRET_KEY_INDICATORS}))`
  + String.raw`[A-Za-z0-9_.-]+(?:\s+[A-Za-z0-9_.-]+){0,4}`;

// JSON-style `"key": value` pairs embedded in prose. Keys may contain JSON
// Unicode escapes (`"api\u005fkey"`); values may be quoted strings or JSON
// scalars (numeric secret values are redacted even though bare
// `max token: 100` prose remains untouched).
const JSON_KEY_VALUE_PATTERN =
  /"((?:\\u[0-9a-fA-F]{4}|[^"\\\r\n])+)"(\s*:\s*)("(?:[^"\\\r\n]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)(?=[\s,}\]]|$)/g;

const QUOTED_KEY_VALUE_PATTERN = new RegExp(
  String.raw`(["'])(${SECRET_KEY_PATTERN})\1(\s*:\s*)("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*')`,
  "gi",
);

const UNQUOTED_KEY_VALUE_PATTERN = new RegExp(
  String.raw`(^|[^A-Za-z0-9_])(["']?)(${SECRET_KEY_PATTERN})\2(\s*[:=]\s*)("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|[^\s"',;()\[\]{}]+)`,
  "gi",
);

const ESCAPED_JSON_KEY_VALUE_PATTERN = new RegExp(
  String.raw`\\"(${SECRET_KEY_PATTERN})\\"(\s*:\s*)\\"((?:\\.|[^"\\\r\n])*)\\"`,
  "gi",
);

// Secret key followed by an object/array value (`"token": {...}`,
// `"tokens": [...]`, `'password': {...}`). The balanced container is replaced
// wholesale so nested non-secret keys (`{"value": ...}`) cannot leak.
const NESTED_SECRET_CONTAINER_PATTERN = new RegExp(
  String.raw`(?:"((?:\\u[0-9a-fA-F]{4}|[^"\\\r\n])+)"|'((?:\\.|[^'\\\r\n])+)'|((?:${SECRET_KEY_PATTERN})))`
    + String.raw`(\s*:\s*)(?=[{\[])`,
  "gi",
);

// Escaped-JSON variant (`{\"token\":{\"value\":\"...\"}}`) seen in nested logs.
const ESCAPED_NESTED_SECRET_CONTAINER_PATTERN = new RegExp(
  String.raw`\\"((?:\\.|[^"\\\r\n])+)\\"(\s*:\s*)(?=[{\[])`,
  "gi",
);

const GENERIC_TOKEN_PATTERN =
  /(?<![A-Za-z0-9._~+=-])[A-Za-z0-9][A-Za-z0-9._~+=-]{18,}[A-Za-z0-9=](?![A-Za-z0-9._~+=-])/g;

/**
 * Redact common secret shapes from free-form text. This is a defence-in-depth
 * measure for previews and CLI exports, not a substitute for capture defaults.
 */
export function redactText(text: string): string {
  return redactTextValue(text, false);
}

function redactTextValue(text: string, preserveGeneric: boolean): string {
  let result = redactFreeText(text, preserveGeneric);
  try {
    const parsed: unknown = JSON.parse(result);
    if (Array.isArray(parsed) || isRecord(parsed)) {
      result = stringify(redactParsedJson(parsed, 0, preserveGeneric));
    }
  } catch {
    // Most previews are plain text, not serialized JSON.
  }
  return result;
}

function redactFreeText(text: string, preserveGeneric = false): string {
  let result = text;
  for (const [pattern, replacement] of TEXT_RULES) {
    result = result.replace(pattern, replacement);
  }
  result = redactSecretCliFlags(result);
  result = redactCurlCredentials(result);
  result = redactNestedSecretContainers(result);
  result = redactEscapedNestedSecretContainers(result);
  result = replaceKeyValueMatches(result, JSON_KEY_VALUE_PATTERN, redactJsonKeyValue);
  result = replaceKeyValueMatches(result, QUOTED_KEY_VALUE_PATTERN, redactQuotedKeyValue);
  result = replaceKeyValueMatches(result, UNQUOTED_KEY_VALUE_PATTERN, redactUnquotedKeyValue);
  result = replaceKeyValueMatches(result, ESCAPED_JSON_KEY_VALUE_PATTERN, redactEscapedJsonKeyValue);
  if (!preserveGeneric) result = redactGenericTokens(result);
  return result;
}

type KeyValueReplacer = (match: string, ...groups: string[]) => string;

/**
 * Replace only matches whose key is accepted by `isSecretValueKey`. Non-secret
 * key/value matches are skipped one character at a time so a nested secret pair
 * inside their value is still scanned instead of being swallowed wholesale.
 */
function replaceKeyValueMatches(
  text: string,
  pattern: RegExp,
  replacer: KeyValueReplacer,
): string {
  pattern.lastIndex = 0;
  let result = "";
  let cursor = 0;
  let searchIndex = 0;
  while (searchIndex < text.length) {
    pattern.lastIndex = searchIndex;
    const match = pattern.exec(text);
    if (!match) break;
    const replacement = replacer(match[0], ...match.slice(1));
    if (replacement === match[0]) {
      searchIndex = match.index + 1;
      continue;
    }
    result += text.slice(cursor, match.index) + replacement;
    cursor = match.index + match[0].length;
    searchIndex = cursor;
  }
  result += text.slice(cursor);
  return result;
}

function redactSecretCliFlags(text: string): string {
  return text.replace(
    /(?<![A-Za-z0-9_-])(--[A-Za-z0-9_-]+)(\s+|[=:]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"`]+)/g,
    (match: string, flag: string, separator: string) => (
      isSecretKey(flag) ? `${flag}${separator}[REDACTED]` : match
    ),
  );
}

function redactNestedSecretContainers(text: string): string {
  const parts: string[] = [];
  let cursor = 0;
  let searchIndex = 0;
  while (searchIndex < text.length) {
    NESTED_SECRET_CONTAINER_PATTERN.lastIndex = searchIndex;
    const match = NESTED_SECRET_CONTAINER_PATTERN.exec(text);
    if (!match) break;
    const doubleKey = match[1];
    const singleKey = match[2];
    const rawKey = doubleKey ?? singleKey ?? match[3] ?? "";
    const key = doubleKey !== undefined
      ? decodeJsonKey(doubleKey)
      : singleKey !== undefined
        ? singleKey.replace(/\\(['\\])/g, "$1")
        : rawKey;
    const valueStart = match.index + match[0].length;
    if (!isSecretValueKey(key)) {
      searchIndex = valueStart;
      continue;
    }
    const quote = doubleKey !== undefined ? '"' : singleKey !== undefined ? "'" : "";
    const valueEnd = findBalancedContainerEnd(text, valueStart);
    const endIndex = valueEnd === -1 ? text.length - 1 : valueEnd;
    parts.push(text.slice(cursor, match.index));
    parts.push(text.slice(match.index, valueStart));
    parts.push(`${quote}[REDACTED]${quote}`);
    cursor = endIndex + 1;
    searchIndex = cursor;
    if (valueEnd === -1) break;
  }
  parts.push(text.slice(cursor));
  return parts.join("");
}

function redactEscapedNestedSecretContainers(text: string): string {
  const parts: string[] = [];
  let cursor = 0;
  let searchIndex = 0;
  while (searchIndex < text.length) {
    ESCAPED_NESTED_SECRET_CONTAINER_PATTERN.lastIndex = searchIndex;
    const match = ESCAPED_NESTED_SECRET_CONTAINER_PATTERN.exec(text);
    if (!match) break;
    const key = decodeJsonKey(match[1] ?? "");
    const valueStart = match.index + match[0].length;
    if (!isSecretValueKey(key)) {
      searchIndex = valueStart;
      continue;
    }
    const valueEnd = findBalancedEscapedContainerEnd(text, valueStart);
    const endIndex = valueEnd === -1 ? text.length - 1 : valueEnd;
    parts.push(text.slice(cursor, match.index));
    parts.push(text.slice(match.index, valueStart));
    parts.push(String.raw`\"[REDACTED]\"`);
    cursor = endIndex + 1;
    searchIndex = cursor;
    if (valueEnd === -1) break;
  }
  parts.push(text.slice(cursor));
  return parts.join("");
}

function findBalancedContainerEnd(text: string, start: number): number {
  let depth = 0;
  let quote = "";
  for (let index = start; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (quote) {
      if (char === "\\") {
        index += 1;
        continue;
      }
      if (char === quote) quote = "";
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === "{" || char === "[") {
      depth += 1;
    } else if (char === "}" || char === "]") {
      depth -= 1;
      if (depth <= 0) return index;
    }
  }
  return -1;
}

function findBalancedEscapedContainerEnd(text: string, start: number): number {
  let depth = 0;
  let inQuote = false;
  let escaped = false;
  let index = start;
  while (index < text.length) {
    let char = text.charAt(index);
    let span = 1;
    if (char === "\\" && index + 1 < text.length) {
      const next = text.charAt(index + 1);
      if (next === '"' || next === "\\") {
        char = next;
        span = 2;
      }
    }
    if (inQuote) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inQuote = false;
    } else if (char === '"') {
      inQuote = true;
    } else if (char === "{" || char === "[") {
      depth += 1;
    } else if (char === "}" || char === "]") {
      depth -= 1;
      if (depth <= 0) return index + span - 1;
    }
    index += span;
  }
  return -1;
}

function redactGenericTokens(text: string): string {
  return text.replace(
    GENERIC_TOKEN_PATTERN,
    (token: string, offset: number) => {
      if (isMetadataValueAt(text, offset) || !isGenericSecretToken(token)) return token;
      return "[REDACTED_TOKEN]";
    },
  );
}

function isMetadataValueAt(text: string, offset: number): boolean {
  const prefix = text.slice(Math.max(0, offset - 160), offset);
  const match = METADATA_VALUE_PREFIX_PATTERN.exec(prefix);
  return match ? isMetadataKey(match[1] ?? "") : false;
}

function isMetadataKey(key: string): boolean {
  if (isSecretKey(key)) return false;
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  return normalized.length > 0 && METADATA_KEY_NAMES.has(normalized);
}

function isSecretValueKey(key: string): boolean {
  if (isMetadataKey(key)) return false;
  // Free-text key candidates may include preceding space-separated words
  // (`foo session_id`); if the trailing field name is metadata, keep it safe.
  const trimmed = key.trim();
  const lastWord = trimmed.split(/\s+/).pop() ?? "";
  if (lastWord && lastWord !== trimmed && isMetadataKey(lastWord)) return false;
  return isSecretKey(key);
}

function isHostOpaqueId(token: string): boolean {
  // A generic token may glue `key=value` together because `=` is allowed in
  // token shapes; inspect the value after the final `=` as well.
  const candidate = token.includes("=") ? token.slice(token.lastIndexOf("=") + 1) : token;
  return HOST_OPAQUE_ID_PATTERN.test(candidate);
}

/**
 * Catch unlisted opaque provider token shapes: long mixed-case/digit blobs,
 * long hex strings, and long lowercase or uppercase alphanumeric identifiers.
 * Date/time, UUID, slug, host-ID, and metadata identifier shapes are excluded
 * to avoid corrupting safe metadata (`session_id`, `tool_name`, run ids,
 * paths).
 */
function isGenericSecretToken(token: string): boolean {
  if (token.includes("REDACTED")) return false;
  if (isHostOpaqueId(token)) return false;
  const assignment = /^([A-Za-z0-9_.-]+)=([A-Za-z0-9._~+=-]+)$/.exec(token);
  if (assignment && isMetadataKey(assignment[1] ?? "")) return false;
  // Analyze separator-delimited segments so paths, slugs, hostnames, and
  // temp-dir names (`delivery-team-tools-87HVBY`) are not mistaken for
  // tokens, while an opaque long segment inside a token still fails closed.
  const segments = token.split(/[-._]/).filter((part) => part.length > 0);
  return segments.some(isGenericSecretSegment);
}

function isGenericSecretSegment(segment: string): boolean {
  if (segment.length < 20) return false;
  if (!/[0-9]/.test(segment)) return false;
  const digitCount = (segment.match(/[0-9]/g) ?? []).length;
  const distinct = new Set(segment).size;
  if (/^[0-9a-fA-F]{32,}$/.test(segment) && /[a-fA-F]/.test(segment)) return true;
  if (/[A-Z]/.test(segment) && /[a-z]/.test(segment) && digitCount >= 2 && distinct >= 10) {
    return true;
  }
  if (/^[a-z0-9]{32,}$/.test(segment) && digitCount >= 2 && distinct >= 10) return true;
  if (/^[A-Z0-9]{24,}$/.test(segment) && digitCount >= 2 && distinct >= 8) return true;
  return false;
}

const CURL_CREDENTIAL_OPTIONS = ["--proxy-user", "--user", "-u", "-U"] as const;

/**
 * Quote-aware scan for curl credential option values. Handles attached,
 * `=`-joined, quoted and mixed/concatenated quoted segments containing spaces
 * without swallowing the following URL or flags.
 */
function redactCurlCredentials(text: string): string {
  let result = "";
  let index = 0;
  while (index < text.length) {
    const option = curlOptionAt(text, index);
    if (!option) {
      result += text.charAt(index);
      index += 1;
      continue;
    }
    let cursor = index + option.length;
    if (option.startsWith("--") && cursor < text.length && !/[\s=]/.test(text.charAt(cursor))) {
      result += text.slice(index, cursor);
      index = cursor;
      continue;
    }
    const whitespaceStart = cursor;
    while (cursor < text.length && /\s/.test(text.charAt(cursor))) cursor += 1;
    if (cursor < text.length && text.charAt(cursor) === "=") {
      cursor += 1;
      while (cursor < text.length && /\s/.test(text.charAt(cursor))) cursor += 1;
    } else if (cursor === whitespaceStart && option.startsWith("--")) {
      result += text.slice(index, cursor);
      index = cursor;
      continue;
    }
    if (cursor >= text.length) {
      result += text.slice(index);
      break;
    }
    const valueEnd = scanCurlValue(text, cursor);
    if (valueEnd <= cursor) {
      result += text.slice(index, cursor);
      index = cursor;
      continue;
    }
    const value = text.slice(cursor, valueEnd);
    if (value.startsWith("[REDACTED")) {
      result += text.slice(index, valueEnd);
    } else {
      result += `${text.slice(index, cursor)}[REDACTED]`;
    }
    index = valueEnd;
  }
  return result;
}

function curlOptionAt(text: string, index: number): string | null {
  if (index > 0) {
    const previous = text.charAt(index - 1);
    if (!/[\s;|&(`]/.test(previous)) return null;
  }
  const lower = text.slice(index, index + 13).toLowerCase();
  for (const option of CURL_CREDENTIAL_OPTIONS) {
    if (lower.startsWith(option)) return option;
  }
  return null;
}

function scanCurlValue(text: string, start: number): number {
  let cursor = start;
  while (cursor < text.length) {
    const char = text.charAt(cursor);
    if (char === "'" || char === '"') {
      const quote = char;
      cursor += 1;
      while (cursor < text.length) {
        const inner = text.charAt(cursor);
        if (inner === "\\" && quote === '"' && cursor + 1 < text.length) {
          cursor += 2;
          continue;
        }
        cursor += 1;
        if (inner === quote) break;
      }
      continue;
    }
    if (char === "\\" && cursor + 1 < text.length) {
      cursor += 2;
      continue;
    }
    if (/\s/.test(char) || ";|&<>()`".includes(char)) break;
    cursor += 1;
  }
  return cursor;
}

function redactJsonKeyValue(
  match: string,
  rawKey: string,
  separator: string,
  rawValue: string,
): string {
  if (!isSecretValueKey(decodeJsonKey(rawKey))) return match;
  const inner = rawValue.startsWith('"') && rawValue.endsWith('"')
    ? rawValue.slice(1, -1)
    : rawValue;
  if (inner.startsWith("[REDACTED")) return match;
  return `"${rawKey}"${separator}"[REDACTED]"`;
}

function decodeJsonKey(rawKey: string): string {
  if (!rawKey.includes("\\")) return rawKey;
  try {
    const decoded: unknown = JSON.parse(`"${rawKey}"`);
    return typeof decoded === "string" ? decoded : rawKey;
  } catch {
    return rawKey;
  }
}

function redactEscapedJsonKeyValue(
  match: string,
  key: string,
  separator: string,
  value: string,
): string {
  if (!isSecretValueKey(key)) return match;
  if (value.startsWith("[REDACTED")) return match;
  return `\\"${key}\\"${separator}\\"[REDACTED]\\"`;
}

function redactQuotedKeyValue(
  match: string,
  keyQuote: string,
  key: string,
  separator: string,
  quotedValue: string,
): string {
  if (!isSecretValueKey(key)) return match;
  const valueQuote = quotedValue.charAt(0);
  return `${keyQuote}${key}${keyQuote}${separator}${valueQuote}[REDACTED]${valueQuote}`;
}

function redactUnquotedKeyValue(
  match: string,
  prefix: string,
  keyQuote: string,
  key: string,
  separator: string,
  value: string,
): string {
  if (!isSecretValueKey(key)) return match;
  const quoted = value.length >= 2
    && (value.charAt(0) === '"' || value.charAt(0) === "'")
    && value.endsWith(value.charAt(0));
  const valueQuote = quoted ? value.charAt(0) : "";
  const inner = quoted ? value.slice(1, -1) : value;
  if (inner.startsWith("[REDACTED")) return match;
  // Numeric prose (`max token: 100`) stays untouched, but numeric values
  // behind a quoted JS-style key (`{'api_key':987654321}`) are redacted.
  if (!keyQuote && /^(?:\d+(?:\.\d+)?|true|false|null)$/i.test(inner)) return match;
  return `${prefix}${keyQuote}${key}${keyQuote}${separator}${valueQuote}[REDACTED]${valueQuote}`;
}

function redactParsedJson(value: unknown, depth = 0, preserveGeneric = false): unknown {
  if (typeof value === "string") {
    return preserveGeneric ? redactTextValue(value, true) : redactFreeText(value);
  }
  if (value === null || typeof value !== "object") return value;
  if (depth >= 12) return "[TRUNCATED_DEPTH]";
  if (Array.isArray(value)) {
    return value.map((item) => redactParsedJson(item, depth + 1, preserveGeneric));
  }
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    result[key] = isSecretKey(key)
      ? "[REDACTED]"
      : redactParsedJson(item, depth + 1, preserveGeneric || isMetadataKey(key));
  }
  return result;
}

/**
 * Recursively redact secret-looking object keys and redact string values.
 * Cycles are preserved as a marker because trace data must always serialize.
 */
export function redactSecrets(value: unknown, options: RedactionOptions = {}): unknown {
  const maxDepth = options.maxDepth ?? 12;
  const seen = new WeakSet<object>();

  const walk = (current: unknown, depth: number, preserveGeneric = false): unknown => {
    if (typeof current === "string") {
      return preserveGeneric ? redactTextValue(current, true) : redactText(current);
    }
    if (current === null || typeof current !== "object") return current;
    if (depth >= maxDepth) return "[TRUNCATED_DEPTH]";
    if (seen.has(current)) return "[CIRCULAR]";
    seen.add(current);

    if (Array.isArray(current)) {
      return current.map((item) => walk(item, depth + 1, preserveGeneric));
    }
    if (current instanceof Date) return current.toISOString();
    if (current instanceof Error) {
      return { name: current.name, message: redactText(current.message) };
    }

    const record = current as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(record)) {
      result[key] = isSecretKey(key)
        ? "[REDACTED]"
        : walk(item, depth + 1, preserveGeneric || isMetadataKey(key));
    }
    return result;
  };

  return walk(value, 0);
}

export function isSecretKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!normalized) return false;
  if (NON_SECRET_KEY_NAMES.has(normalized)) return false;
  if (SECRET_KEYS.has(normalized)) return true;
  if (SECRET_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix))) return true;
  return splitKeyWords(key).some((word) => SECRET_KEY_WORDS.has(word));
}

function splitKeyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0);
}

/** Truncate to at most `maxChars` characters. Zero disables preview capture. */
export function truncatePreview(text: string, maxChars: number): string | null {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return null;
  const limit = Math.floor(maxChars);
  return text.length <= limit ? text : text.slice(0, limit);
}

export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * Produce a stable, redacted text view of a tool result or error for previews
 * and byte accounting. Structured output is preferred over host content.
 */
export function previewText(value: unknown): string {
  if (typeof value === "string") return redactText(value);
  if (value === undefined) return "";
  if (isRecord(value) && "output" in value && value.output !== undefined) {
    return typeof value.output === "string"
      ? redactText(value.output)
      : stringify(redactSecrets(value.output));
  }
  if (isRecord(value) && "content" in value) {
    const content = value.content;
    if (typeof content === "string") return redactText(content);
    if (Array.isArray(content)) {
      const text = content
        .map((part) => isRecord(part) && typeof part.text === "string" ? part.text : "")
        .filter((part) => part.length > 0)
        .join("\n");
      if (text) return redactText(text);
    }
  }
  return redactText(stringify(value));
}

export function stringify(value: unknown): string {
  try {
    const serialized = JSON.stringify(value, (_key, entry) => {
      if (typeof entry === "bigint") return entry.toString();
      if (entry instanceof Error) return { name: entry.name, message: redactText(entry.message) };
      return entry;
    });
    return serialized === undefined ? "null" : serialized;
  } catch {
    return JSON.stringify({ error: "unserializable trace data" });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
