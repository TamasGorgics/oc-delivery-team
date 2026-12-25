import path from "node:path";

export type ApprovalTargetGroup = "lessons" | "prompts";

export interface BlockedApprovalInvocation {
  readonly group: ApprovalTargetGroup;
  readonly action: string;
  /** Canonical phrase shown in the gate denial message, e.g. `team lessons approve`. */
  readonly phrase: string;
  /** The executable/script token that identified the CLI invocation. */
  readonly executable: string;
}

/**
 * Tokenizing matcher for human-only approval commands run from an agent shell.
 *
 * Matching rules (kept deliberately positional so prose and arguments do not
 * false-positive):
 * 1. The command string is lexed like a small POSIX shell: single/double quotes,
 *    ANSI-C (`$'...'`, decoded) and locale (`$"..."`) quotes, backslash escapes,
 *    line continuations (`\` + newline), comments, command substitution
 *    (`$(...)`, backticks), subshell parentheses, and command list operators
 *    (`&&`, `||`, `;`, `|`, `&`, newline).
 * 2. Each simple command is analyzed from its command position. Leading
 *    environment assignments, shell keywords/wrappers (`env` incl. attached
 *    `-S`/combined flags, `command`, `exec`, `nohup`, `time`, `nice`,
 *    `timeout`, `sudo`/`doas` incl. combined short flags, `caffeinate`,
 *    `script`, `setsid`, `stdbuf`, `flock`, `watch`, `su`, `busybox`, `xargs`,
 *    `parallel`), and shell interpreters (`sh -c`, `bash -lc`, `eval`) are
 *    unwrapped.
 * 2b. A dynamic/unknown command position (command substitution, backtick,
 *    `$VAR`, or glob/brace expansion) followed by mutating CLI tokens fails
 *    closed, because runtime expansion cannot be recovered statically. A
 *    command-name token made wholly of command substitution/backticks fails
 *    closed as well, since its runtime output can be a mutating invocation.
 * 3. A CLI invocation is recognized for `team` (or any path whose basename is
 *    `team`), a team entry script (`team.ts`, `src/cli/team.ts`,
 *    extensionless `src/cli/team`, `team`), package-script shorthands (`bun
 *    team`, `bun run team`, `node --run team --`, `npm/pnpm/yarn team`), and
 *    runtime/package runners (`bun [run] <script>`, `bunx team`, `npx team`,
 *    `npm run team --`, `npm exec -c 'team ...'`, package-runner global
 *    value flags before `run`/script, ...). The CLI's global options and their values
 *    (`--root <dir>`, `--db <file>`, `--run <id>`, `--status`, `--yes`,
 *    `--open`, `--jsonl`, ...) are skipped the same way the real CLI parses
 *    them, so interspersed flags do not hide the subcommand/action.
 * 4. Mutating lesson actions (`approve`, `reject`, `retire`) and prompt
 *    approval actions (`approve`, `reject`) are blocked. Read-only commands
 *    such as `team lessons review` are allowed. A `team` token appearing only
 *    as an argument to another command (for example `echo "team lessons
 *    approve 1"` or `grep team lessons approve file`) is not in command
 *    position and is allowed.
 * 5. `xargs`/`parallel` invocations that could execute the team CLI fail
 *    closed, because their stdin-supplied arguments cannot be inspected
 *    statically.
 * 6. Primary defense (Wave G6a): a decoded-text mutation scan. The whole
 *    command is decoded (ANSI-C `$'...'` and locale `$"..."` quotes, quote
 *    removal, backslash escapes, adjacent-fragment concatenation) and the
 *    resulting token stream is scanned regardless of command position,
 *    wrappers, redirections, assignments, `find -exec`, extglob, runners, or
 *    here-strings. Any `lessons` token co-occurring with a mutating action
 *    (`approve`/`reject`/`retire`), or `prompts` with `approve`/`reject`,
 *    blocks. This deliberately fails closed on prose/echo/grep mentions of
 *    mutating syntax (for example `echo 'team lessons approve 1'`), which is
 *    the accepted trade-off for closing positional-parsing bypasses.
 * 6f. Shell option parsing (Wave G17a/G18a/G19a): plus-prefixed shell options
 *    (`+x`, `+e`, `+o posix`, `+O extglob`, including attached `+oposix` and
 *    real zsh/ksh option names such as `+oSH_WORD_SPLIT`) before `-c` are
 *    consumed as options. Any single-dash short-option cluster containing `c`
 *    enters command-string mode with the next non-option argv as code; attached
 *    `-o`/`-O` option names (`-coerrexit`, `-coSH_WORD_SPLIT`, zsh/ksh)
 *    consume no operand, while bash/sh/dash/ash consume one following operand
 *    for every `o`/`O` letter in a cluster (`-co posix`, `-cO extglob`,
 *    `-xo pipefail`, `-cOO compat31 extglob <code>`, `+oo posix nounset <code>`),
 *    and a dynamic code string after those option operands fails closed.
 *    Option names allow the full `[A-Za-z0-9_-]` alphabet (underscores and
 *    digits included).
 * 6b. Fail-closed dynamic expansion (Wave G7a): when `lessons` or `prompts`
 *    (or a mutating action token) appears together with a construct that can
 *    encode words at runtime — command substitution (`$(...)`), backticks,
 *    variable expansion (`$VAR`, `${...}`), word-splitting (`$IFS`/`${IFS}`),
 *    unquoted globs (`*`, `?`, `[...]`), process substitution, or
 *    extglob/brace patterns — the command blocks even if no action word is
 *    statically visible. `${...}` expansion literal content (defaults,
 *    alternatives, error/pattern/replacement words) is never discarded: it is
 *    decoded and aggregated into the global scan stream, with the expansion
 *    site acting as a possible word separator. Non-literal tokens in the
 *    action position after `lessons`/`prompts` fail closed. Simple literal
 *    read-only forms (`team lessons review|list|export|stale`, `team prompts
 *    list|diff`, and literal wrappers such as `bash -c -- 'team lessons
 *    review'`) stay allowed.
 * 6c. Fail-closed team invocation + dynamic construct (Wave G8a): assignment
 *    RHS values (`=`, `+=`, array elements) are split into scanned tokens and
 *    simple literal assignments are reconstructed (`a=l; a+=essons` becomes
 *    `lessons`). More importantly, whenever the command mentions the team CLI
 *    (`team`, `team.ts`, `cli/team`, package forms, function definitions) and
 *    also contains an assignment, function definition, or any decoded dynamic
 *    construct (command substitution, expansion, glob), the command fails
 *    closed. Literal read-only invocations without those constructs stay
 *    allowed; dynamic/assignment/glob read-only forms fail closed.
 * 6d. Fail-closed dynamic runtime/interpreter/runner arguments (Wave G12a):
 *    any runtime (`bun`, `node`, `deno`, `tsx`, `ts-node`), package runner
 *    (`npx`, `bunx`, `npm`, `pnpm`, `yarn`), shell interpreter (`sh`, `bash`,
 *    `zsh`, `dash`, `ksh`, ...), or common interpreter (`python`, `python3`,
 *    `ruby`, `perl`, `php`) invocation whose script, module, eval/print code,
 *    package, or value-flag operand is dynamic/composed (expansions, arrays,
 *    positional parameters, substring slicing, builtin-produced words, globs,
 *    process substitutions, here-strings) fails closed even without a literal
 *    `team` token. Literal non-mutating invocations stay allowed; literal code
 *    strings in `-c`/`-e`/`--eval` are recursively scanned. In-command
 *    composition (`set --`, `printf -v`, `read` here-strings/here-docs, arrays,
 *    `${var:offset:length}`) is also reconstructed when literal.
 * 6e. Fail-closed Bun value flags and stdin-fed interpreter programs (Wave G13a/G14a):
 *    every value-taking Bun flag (including `--cwd`) fails closed on dynamic
 *    operands, and any interpreter/shell/runtime that reads its program from
 *    stdin (`-`, `-s`, `--`, or no script for shells, or explicit stdin/fd
 *    aliases such as `/dev/stdin`, `/dev/fd/0`, `/proc/self/fd/0`) fails
 *    closed for explicit stdin/fd aliases and when stdin is a pipe,
 *    here-string, here-doc, input redirection, or process-substitution stdin
 *    input, including optional numeric fd prefixes (`0<<<`, `0<<`, `0<`) and
 *    literal stdin programs (accepted trade-off).
 *
 * Limitation: this is still a static scanner. Shell text that is fully hidden
 * from the command text at runtime cannot be recovered statically: arbitrary
 * external script files, shell aliases/functions defined outside the command,
 * or `eval` bodies assembled from opaque values with no literal action words.
 * The decoded scan plus positional matcher is defense-in-depth rather than a
 * complete shell sandbox.
 */
export function findBlockedApprovalCommand(command: string): BlockedApprovalInvocation | undefined {
  // The global decoded scan is the primary defense; the positional matcher
  // remains as defense-in-depth and for structured error phrases.
  return scanDecodedMutation(command, 0) ?? scanShell(command, 0);
}

const MAX_SCAN_DEPTH = 8;

const LEADING_KEYWORDS = new Set([
  "{",
  "}",
  "!",
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "do",
  "done",
  "while",
  "until",
  "coproc",
]);

const SHELL_INTERPRETERS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash", "fish"]);
const RUNTIMES = new Set(["bun", "node", "tsx", "ts-node", "deno"]);
const PACKAGE_RUNNERS = new Set(["bunx", "npx", "npm", "pnpm", "yarn"]);
const COMMON_INTERPRETERS = new Set(["python", "python3", "ruby", "perl", "php"]);

// Wave G15a: separate-valued long options for supported shells and common
// interpreters. Wave G12a/G14a treated every `--flag` as boolean, so a value
// token such as `always`/`UTF-8`/`sh` was mistaken for the script operand and
// later `-c`/`-e`/stdin forms were never scanned.
const SHELL_LONG_VALUE_FLAGS = new Set([
  "--emulate",
  "--rcfile",
  "--init-file",
  "--features",
  "--profile",
  "--profile-startup",
]);
const SHELL_LONG_CODE_FLAGS = new Set(["--command", "--init-command"]);
const SHELL_LONG_BOOLEAN_FLAGS = new Set([
  "--help",
  "--version",
  "--norc",
  "--noprofile",
  "--login",
  "--posix",
  "--restricted",
  "--verbose",
  "--debugger",
  "--dump-strings",
  "--dump-po-strings",
  "--noediting",
  "--rcs",
  "--no-rcs",
  "--no-globalrcs",
  "--no-zshenv",
  "--no-zdotdir",
  "--interactive",
  "--shinstdin",
  "--no-shinstdin",
  "--no-config",
  "--private",
  "--no-execute",
  "--print-rusage-self",
  "--print-debug-categories",
  "--debug",
  "--xtrace",
]);
const PYTHON_LONG_VALUE_FLAGS = new Set(["--check-hash-based-pycs"]);
const PYTHON_LONG_BOOLEAN_FLAGS = new Set(["--help", "--version"]);
const RUBY_LONG_VALUE_FLAGS = new Set([
  "--encoding",
  "--external-encoding",
  "--internal-encoding",
  "--parser",
  "--backtrace-limit",
]);
const RUBY_LONG_BOOLEAN_FLAGS = new Set([
  "--help",
  "--version",
  "--verbose",
  "--debug",
  "--disable-gems",
  "--enable-gems",
  "--disable-did_you_mean",
  "--enable-did_you_mean",
  "--disable-error_highlight",
  "--enable-error_highlight",
  "--disable-rubyopt",
  "--enable-rubyopt",
  "--disable-frozen-string-literal",
  "--enable-frozen-string-literal",
  "--disable-all",
  "--enable-all",
  "--yjit",
  "--no-yjit",
  "--mjit",
  "--no-mjit",
  "--yjit-stats",
]);
const PERL_LONG_VALUE_FLAGS = new Set<string>();
const PERL_LONG_BOOLEAN_FLAGS = new Set(["--help", "--version"]);
const PHP_LONG_VALUE_FLAGS = new Set([
  "--define",
  "--zend-extension",
  "--include-path",
  "--rf",
  "--rc",
  "--re",
  "--rn",
  "--ry",
  "--ri",
  "--rz",
  "--rm",
]);
const PHP_LONG_BOOLEAN_FLAGS = new Set([
  "--help",
  "--version",
  "--syntax-check",
  "--modules",
  "--info",
  "--ini",
  "--no-php-ini",
  "--interactive",
]);

interface InterpreterOptionModel {
  readonly codeFlags: ReadonlySet<string>;
  readonly moduleFlags: ReadonlySet<string>;
  readonly requiredValueFlags: ReadonlySet<string>;
  readonly optionalValueFlags: ReadonlySet<string>;
  readonly booleanFlags: ReadonlySet<string>;
  readonly longValueFlags: ReadonlySet<string>;
  readonly longBooleanFlags: ReadonlySet<string>;
}

function interpreterOptionModel(name: string): InterpreterOptionModel {
  if (name.startsWith("python")) {
    return {
      codeFlags: new Set(["c"]),
      moduleFlags: new Set(["m"]),
      requiredValueFlags: new Set(["W", "X", "Q"]),
      optionalValueFlags: new Set<string>(),
      booleanFlags: new Set(["h", "V", "i", "u", "B", "b", "d", "E", "I", "O", "P", "q", "s", "S", "v", "x", "R"]),
      longValueFlags: PYTHON_LONG_VALUE_FLAGS,
      longBooleanFlags: PYTHON_LONG_BOOLEAN_FLAGS,
    };
  }
  if (name.startsWith("ruby")) {
    return {
      codeFlags: new Set(["e"]),
      moduleFlags: new Set(["r"]),
      requiredValueFlags: new Set(["E", "I", "C", "F"]),
      optionalValueFlags: new Set(["W", "T", "K", "0", "x"]),
      booleanFlags: new Set(["a", "c", "d", "h", "l", "n", "p", "s", "S", "v", "w", "y"]),
      longValueFlags: RUBY_LONG_VALUE_FLAGS,
      longBooleanFlags: RUBY_LONG_BOOLEAN_FLAGS,
    };
  }
  if (name.startsWith("perl")) {
    return {
      codeFlags: new Set(["e", "E"]),
      moduleFlags: new Set(["M", "m"]),
      requiredValueFlags: new Set(["I"]),
      optionalValueFlags: new Set(["x", "C", "0", "i"]),
      booleanFlags: new Set(["a", "c", "d", "D", "F", "h", "l", "n", "p", "P", "s", "S", "t", "T", "u", "U", "v", "V", "w", "W", "X"]),
      longValueFlags: PERL_LONG_VALUE_FLAGS,
      longBooleanFlags: PERL_LONG_BOOLEAN_FLAGS,
    };
  }
  return {
    codeFlags: new Set(["r"]),
    moduleFlags: new Set(["f", "c"]),
    requiredValueFlags: new Set(["d", "z"]),
    optionalValueFlags: new Set(["t"]),
    booleanFlags: new Set(["a", "e", "h", "i", "l", "m", "n", "v", "w", "B"]),
    longValueFlags: PHP_LONG_VALUE_FLAGS,
    longBooleanFlags: PHP_LONG_BOOLEAN_FLAGS,
  };
}

/**
 * Wave G15a: when an unmodeled long/short option is followed by an operand-like
 * token, assume the option may consume it and keep scanning so a later
 * `-c`/`-e`/stdin form is not hidden. The tentative value still fails closed
 * when dynamic, a stdin alias, or a mutating team invocation.
 */
function ambiguousOptionOperandLike(token: string | undefined): token is string {
  return token !== undefined && (token === "-" || !token.startsWith("-"));
}

function matchTeamLikeOptionValue(
  value: string,
  rest: readonly string[],
): BlockedApprovalInvocation | undefined {
  if (!(value === "team" || isTeamScriptPath(value) || isTeamPackageInvocation(value))) return undefined;
  return matchTeamArgs(stripLeadingDoubleDash(rest), value);
}

const NODE_MODULE_VALUE_FLAGS = new Set([
  "--require",
  "-r",
  "--loader",
  "--experimental-loader",
  "--import",
  "--env-file",
  "--env-file-if-exists",
  "--experimental-config-file",
  "--experimental-policy",
  "--build-snapshot-config",
  "--snapshot-blob",
  "--openssl-config",
  "--icu-data-dir",
  "--conditions",
  "-C",
]);

const TEAM_VALUE_FLAGS = new Set([
  "--root",
  "--db",
  "--run",
  "--status",
  "--models",
  "--by",
  "--config",
]);

// Wave G12a/G13a: all value-taking Bun flags. Dynamic operands for any of
// these fail closed (QA D1: `--cwd` and siblings must not skip the check);
// only literal glob patterns for `--filter`/`-F` stay allowed.
const BUN_VALUE_FLAGS = new Set([
  "--cwd",
  "--config",
  "-c",
  "--env-file",
  "--env-file-if-exists",
  "--preload",
  "-r",
  "--require",
  "--import",
  "--port",
  "--inspect-port",
  "--title",
  "--conditions",
  "--define",
  "-d",
  "--loader",
  "-l",
  "--filter",
  "-F",
  "--elide-lines",
  "--shell",
  "--watch-kill-signal",
  "--cpu-prof-name",
  "--cpu-prof-dir",
  "--cpu-prof-interval",
  "--heap-prof-name",
  "--heap-prof-dir",
  "--heap-prof-interval",
  "--install",
  "--fetch-preconnect",
  "--max-http-header-size",
  "--dns-result-order",
  "--redirect-warnings",
  "--disable-warning",
  "--unhandled-rejections",
  "--console-depth",
  "--user-agent",
  "--cron-title",
  "--cron-period",
  "--drop",
  "--feature",
  "--jsx-runtime",
  "--jsx-import-source",
  "--jsx-factory",
  "--jsx-fragment",
  "--target",
  "--format",
  "--external",
  "--packages",
  "--tsconfig-override",
  "--extension-order",
  "--main-fields",
  "--public-path",
  "--outdir",
  "--outfile",
  "--script-shell",
  "--reporter",
  "--reporter-outfile",
  "--timeout",
  "--rerun-each",
  "--coverage-reporter",
  "--coverage-dir",
  "--test-name-pattern",
  "--compile-exec-argv",
  "--origin",
  // Wave G14a: audited missing Bun value-taking/runtime, test, build, and
  // install flags so attached or separate dynamic operands fail closed.
  "--inspect",
  "--inspect-wait",
  "--inspect-brk",
  "--coverage-threshold",
  "--retry",
  "--seed",
  "--bail",
  "--max-concurrency",
  "--path-ignore-patterns",
  "--changed",
  "--parallel",
  "--parallel-delay",
  "--shard",
  "--timings",
  "--bytecode-order",
  "--compile-jit-policy",
  "--compile-executable-path",
  "--asset",
  "--bytecode-depth",
  "--metafile",
  "--metafile-md",
  "--sourcemap",
  "--banner",
  "--footer",
  "--root",
  "--min-chunk-size",
  "--allow-unresolved",
  "--entry-naming",
  "--chunk-naming",
  "--asset-naming",
  "--env",
  "--windows-icon",
  "--windows-title",
  "--windows-publisher",
  "--windows-version",
  "--windows-description",
  "--windows-copyright",
  "--ca",
  "--cafile",
  "--cache-dir",
  "--backend",
  "--registry",
  "--concurrent-scripts",
  "--network-concurrency",
  "--omit",
  "--linker",
  "--minimum-release-age",
  "--minimum-release-age-excludes",
  "--cpu",
  "--os",
  "--libc",
  "--catalog",
]);

// Wave G14a: Bun debugger flags are optional-value flags: bare
// `bun --inspect src/cli/team.ts ...` must keep treating the next token as the
// script (preserving script detection), while attached `--inspect=$DIR` and
// separate dynamic-looking operands still fail closed.
const BUN_OPTIONAL_VALUE_FLAGS = new Set([
  "--inspect",
  "--inspect-wait",
  "--inspect-brk",
]);

const NODE_VALUE_FLAGS = new Set([
  "--require",
  "-r",
  "--loader",
  "--experimental-loader",
  "--import",
  "--env-file",
  "--env-file-if-exists",
  "--conditions",
  "-C",
  "--title",
  "--inspect-port",
  "--debug-port",
  "--inspect-publish-uid",
  "--input-type",
  "--redirect-warnings",
  "--max-old-space-size",
  "--max-semi-space-size",
  "--max-new-space-size",
  "--stack-size",
  "--max-http-header-size",
  "--v8-pool-size",
  "--heapsnapshot-signal",
  "--heapsnapshot-near-heap-limit",
  "--diagnostic-dir",
  "--openssl-config",
  "--icu-data-dir",
  "--tls-cipher-list",
  "--report-dir",
  "--report-filename",
  "--report-signal",
  "--cpu-prof-dir",
  "--cpu-prof-interval",
  "--cpu-prof-name",
  "--heap-prof-dir",
  "--heap-prof-interval",
  "--heap-prof-name",
  "--snapshot-blob",
  "--build-snapshot-config",
  "--watch-path",
  "--test-name-pattern",
  "--test-reporter",
  "--test-reporter-destination",
  "--test-concurrency",
  "--test-shard",
  "--test-timeout",
  "--trace-event-categories",
  "--trace-event-file-pattern",
  "--secure-heap",
  "--secure-heap-min",
  "--dns-result-order",
  "--network-family-autoselection-attempt-timeout",
  "--disable-warning",
  "--allow-fs-read",
  "--allow-fs-write",
  "--experimental-default-type",
  "--experimental-config-file",
  "--experimental-policy",
  "--experimental-sea-config",
  "--experimental-specifier-resolution",
  "--test-skip-pattern",
  "--localstorage-file",
  "--disable-proto",
  "--tls-keylog",
  "--tls-key",
  "--tls-cert",
  "--tls-passphrase",
]);

const PACKAGE_RUNNER_VALUE_FLAGS = new Set([
  "-p",
  "--package",
  "-c",
  "--call",
  "--prefix",
  "--cache",
  "--cache-dir",
  "--store-dir",
  "--state-dir",
  "--global-dir",
  "--modules-dir",
  "--virtual-store-dir",
  "--config-dir",
  "--registry",
  "--userconfig",
  "--globalconfig",
  "--location",
  "--loglevel",
  "--logs-dir",
  "--proxy",
  "--https-proxy",
  "--noproxy",
  "--config",
  "--env-file",
  "--cwd",
  "-C",
  "--dir",
  "--filter",
  "-F",
  "--filter-prod",
  "--workspace",
  "-w",
  "--cache-folder",
  "--global-folder",
  "--modules-folder",
  "--link-folder",
  "--preferred-cache-folder",
  "--network-timeout",
  "--network-concurrency",
  "--mutex",
]);

const SUDO_VALUE_FLAGS = new Set([
  "-u",
  "-g",
  "-h",
  "-p",
  "-C",
  "-D",
  "-R",
  "-T",
  "-U",
  "-r",
  "-t",
  "--user",
  "--group",
  "--host",
  "--prompt",
  "--close-from",
  "--chdir",
  "--chroot",
  "--command-timeout",
  "--other-user",
  "--role",
  "--type",
]);

const SUDO_SHORT_VALUE_CHARS = new Set(["u", "g", "h", "p", "C", "D", "R", "T", "U", "r", "t"]);
const DOAS_SHORT_VALUE_CHARS = new Set(["u", "C"]);

interface ShellToken {
  readonly kind: "word" | "operator";
  readonly value: string;
}

interface ShellLexResult {
  readonly tokens: ShellToken[];
  readonly substitutions: string[];
}

interface ScanContext {
  /** True when the command is the target of xargs/parallel and stdin adds arguments. */
  readonly stdinArgs?: boolean;
  readonly stdinSource?: "xargs" | "parallel";
  /** Wave G13a: true when stdin is piped from a preceding pipeline command. */
  readonly pipedStdin?: boolean;
  /** Wave G13a: true when this command segment has a here-string or here-doc. */
  readonly hereInput?: boolean;
}

const XARGS_VALUE_FLAGS = new Set([
  "-I",
  "-n",
  "-L",
  "-P",
  "-s",
  "-d",
  "-E",
  "-a",
  "--max-args",
  "--max-lines",
  "--max-procs",
  "--max-chars",
  "--delimiter",
  "--eof",
  "--arg-file",
  "--process-slot-var",
]);

const PARALLEL_VALUE_FLAGS = new Set([
  "-j",
  "--jobs",
  "-S",
  "--sshlogin",
  "--sshloginfile",
  "-a",
  "--arg-file",
  "-N",
  "--max-args",
  "--colsep",
  "-C",
  "--results",
  "--joblog",
  "-I",
  "--replace",
  "--timeout",
  "--retries",
  "--delay",
  "--load",
  "--memfree",
  "--tmpdir",
  "--workdir",
  "--wd",
  "--tagstring",
  "--rpl",
  "--env",
  "--slurm",
  "--jobname",
  "--basename",
  "--controlmaster",
]);

function scanLiteralTeamConstruct(command: string): BlockedApprovalInvocation | undefined {
  if (!hasAssignmentConstruct(command) && !hasFunctionDefinition(command)) return undefined;
  const decoded = decodeShellForScan(command);
  const tokens = decoded.text.split(DECODED_TOKEN_SPLIT).filter((token) => token.length > 0);
  if (!tokens.some((token) => isTeamMentionToken(token))) return undefined;
  return {
    group: "lessons",
    action: "dynamic",
    phrase: "team approval via assignment, builtin, or function construct",
    executable: "team",
  };
}

/**
 * Wave G15a: true when `exec` has no command operand after its own options.
 * Wave G16a: wrapper prefixes (`time`, `command`, `builtin`, `env`, `nohup`,
 * `nice`, `timeout`) are peeled before checking for `exec`, so wrapped
 * redirection-only `exec` is still recognized as persistent stdin.
 */
function execHasNoOperand(args: readonly string[]): boolean {
  let index = 0;
  while (index < args.length && (args[index] as string).startsWith("-")) {
    const arg = args[index] as string;
    if (arg === "--") {
      index += 1;
      break;
    }
    if (arg === "-a") {
      index += 2;
      continue;
    }
    index += 1;
  }
  return index >= args.length;
}

function skipWrapperFlags(args: readonly string[]): string[] {
  let index = 0;
  while (index < args.length && (args[index] as string).startsWith("-")) {
    if (args[index] === "--") {
      index += 1;
      break;
    }
    index += 1;
  }
  return args.slice(index);
}

function skipEnvForExec(args: readonly string[]): string[] {
  let index = 0;
  while (index < args.length) {
    const arg = args[index] as string;
    if (arg === "--") {
      index += 1;
      break;
    }
    if (arg.startsWith("--")) {
      if (arg === "--unset" || arg === "--chdir" || arg === "--split-string") index += 2;
      else index += 1;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      const cluster = arg.slice(1);
      let consumesNext = false;
      for (let pos = 0; pos < cluster.length; pos += 1) {
        const ch = cluster[pos] as string;
        if (ch === "S" || ch === "u" || ch === "C") {
          consumesNext = pos === cluster.length - 1;
          break;
        }
      }
      index += consumesNext ? 2 : 1;
      continue;
    }
    if (isAssignment(arg)) {
      index += 1;
      continue;
    }
    break;
  }
  return args.slice(index);
}

function isRedirectionOnlyExec(words: readonly string[]): boolean {
  let tokens = stripRedirections(words).filter((word) => word.length > 0);
  let guard = 0;
  while (tokens.length > 0 && guard < 16) {
    guard += 1;
    const first = tokens[0] as string;
    if (isAssignment(first) || LEADING_KEYWORDS.has(first)) {
      tokens = tokens.slice(1);
      continue;
    }
    const name = executableName(first);
    if (name === "exec") return execHasNoOperand(tokens.slice(1));
    const rest = tokens.slice(1);
    if (name === "command" || name === "builtin") {
      let index = 0;
      while (index < rest.length && (rest[index] as string).startsWith("-")) {
        if (rest[index] === "--") {
          index += 1;
          break;
        }
        index += 1;
      }
      tokens = rest.slice(index);
      continue;
    }
    if (name === "time" || name === "nohup") {
      tokens = skipWrapperFlags(rest);
      continue;
    }
    if (name === "env") {
      tokens = skipEnvForExec(rest);
      continue;
    }
    if (name === "nice") {
      let index = 0;
      while (index < rest.length && (rest[index] as string).startsWith("-")) {
        const arg = rest[index] as string;
        if (arg === "--") {
          index += 1;
          break;
        }
        if (arg === "-n" || arg === "--adjustment") {
          index += 2;
          continue;
        }
        index += 1;
      }
      tokens = rest.slice(index);
      continue;
    }
    if (name === "timeout") {
      let index = 0;
      while (index < rest.length && (rest[index] as string).startsWith("-")) {
        const arg = rest[index] as string;
        if (arg === "--") {
          index += 1;
          break;
        }
        if (arg === "-s" || arg === "--signal" || arg === "-k" || arg === "--kill-after") {
          index += 2;
          continue;
        }
        index += 1;
      }
      if (index >= rest.length) return false;
      tokens = rest.slice(index + 1);
      continue;
    }
    return false;
  }
  return false;
}

interface ShellScanState {
  readonly match?: BlockedApprovalInvocation;
  readonly persistentStdin: boolean;
}

function scanShell(
  command: string,
  depth: number,
  context: ScanContext = {},
): BlockedApprovalInvocation | undefined {
  return scanShellState(command, depth, context).match;
}

function scanShellState(
  command: string,
  depth: number,
  context: ScanContext = {},
): ShellScanState {
  if (depth > MAX_SCAN_DEPTH || command.trim().length === 0) return { persistentStdin: false };
  const constructMatch = scanLiteralTeamConstruct(command);
  if (constructMatch) return { match: constructMatch, persistentStdin: false };
  const lexed = lexShell(command);
  for (const substitution of lexed.substitutions) {
    const match = scanShell(substitution, depth + 1, context);
    if (match) return { match, persistentStdin: false };
  }
  // Wave G15a/G16a: redirection-only `exec` (including through wrappers and
  // literal `eval` scripts) persists stdin into later segments.
  let persistentStdin = false;
  for (const segment of splitCommandSegmentsDetailed(lexed.tokens)) {
    const localStdin = segmentHasStdinRedirection(segment.words);
    const segmentContext: ScanContext = {
      ...context,
      ...(segment.pipedStdin ? { pipedStdin: true } : {}),
      ...(localStdin || persistentStdin ? { hereInput: true } : {}),
    };
    if (isRedirectionOnlyExec(segment.words)) {
      if (localStdin) persistentStdin = true;
    }
    const shellState = { persistentStdin: false };
    const match = analyzeSegment(segment.words, depth, segmentContext, shellState);
    if (match) return { match, persistentStdin };
    if (shellState.persistentStdin) persistentStdin = true;
  }
  return { persistentStdin };
}

function failClosedStdin(source: string | undefined): BlockedApprovalInvocation {
  const label = source ?? "xargs";
  return {
    group: "lessons",
    action: "stdin",
    phrase: `team approval (stdin-supplied arguments via ${label})`,
    executable: "team",
  };
}

function lexShell(command: string): ShellLexResult {
  const tokens: ShellToken[] = [];
  const substitutions: string[] = [];
  let current = "";
  let hasToken = false;
  let index = 0;

  const pushWord = (): void => {
    if (!hasToken) return;
    tokens.push({ kind: "word", value: current });
    current = "";
    hasToken = false;
  };
  const pushOperator = (value: string): void => {
    pushWord();
    tokens.push({ kind: "operator", value });
  };

  while (index < command.length) {
    const char = command[index] as string;

    if (char === "\\" && command[index + 1] === "\n") {
      index += 2;
      continue;
    }
    if (char === "\\" && command[index + 1] === "\r" && command[index + 2] === "\n") {
      index += 3;
      continue;
    }
    if (char === "\n" || char === "\r") {
      pushOperator(";");
      index += 1;
      continue;
    }
    if (char === " " || char === "\t") {
      pushWord();
      index += 1;
      continue;
    }
    if (char === "&" || char === "|") {
      // Wave G15a: `&>file` / `&>>file` emit a standalone redirection operator
      // so the target word is consumed before command-position analysis.
      if (char === "&" && command[index + 1] === ">") {
        const operator = command[index + 2] === ">" ? "&>>" : "&>";
        pushWord();
        tokens.push({ kind: "word", value: operator });
        index += operator.length;
        continue;
      }
      // Redirection forms (`2>&1`, `>&2`) are words, not list operators.
      if (
        char === "&"
        && (hasToken && (current.endsWith(">") || current.endsWith("<")))
      ) {
        current += char;
        hasToken = true;
        index += 1;
        continue;
      }
      if (command[index + 1] === char) {
        pushOperator(char === "&" ? "&&" : "||");
        index += 2;
      } else {
        pushOperator(char);
        index += 1;
      }
      continue;
    }
    if (char === ";" || char === "(" || char === ")") {
      pushOperator(char);
      index += 1;
      continue;
    }
    if (char === "#" && !hasToken) {
      while (index < command.length && command[index] !== "\n") index += 1;
      continue;
    }
    if (char === "\\") {
      if (index + 1 < command.length) {
        current += command[index + 1];
        hasToken = true;
        index += 2;
      } else {
        index += 1;
      }
      continue;
    }
    if (char === "'") {
      hasToken = true;
      index += 1;
      while (index < command.length && command[index] !== "'") {
        current += command[index];
        index += 1;
      }
      if (index < command.length) index += 1;
      continue;
    }
    if (char === "\"") {
      hasToken = true;
      index += 1;
      while (index < command.length && command[index] !== "\"") {
        const inner = command[index] as string;
        if (inner === "\\") {
          const next = command[index + 1];
          if (next === "\n") {
            index += 2;
            continue;
          }
          if (next === "\r" && command[index + 2] === "\n") {
            index += 3;
            continue;
          }
          if (next === "\"" || next === "\\" || next === "$" || next === "`") {
            current += next;
            index += 2;
            continue;
          }
          current += inner;
          index += 1;
          continue;
        }
        if (inner === "$" && command[index + 1] === "(") {
          const extracted = extractCommandSubstitution(command, index + 2);
          if (extracted) {
            substitutions.push(extracted.content);
            if (extracted.content.length > 0) current += `$(${extracted.content})`;
            index = extracted.nextIndex;
            continue;
          }
        }
        if (inner === "`") {
          const extracted = extractBacktick(command, index + 1);
          if (extracted) {
            substitutions.push(extracted.content);
            if (extracted.content.length > 0) current += `\`${extracted.content}\``;
            index = extracted.nextIndex;
            continue;
          }
        }
        current += inner;
        index += 1;
      }
      if (index < command.length) index += 1;
      continue;
    }
    if (char === "$" && command[index + 1] === "'") {
      hasToken = true;
      const decoded = decodeAnsiCQuoted(command, index + 2);
      current += decoded.value;
      index = decoded.nextIndex;
      continue;
    }
    if (char === "$" && command[index + 1] === "\"") {
      // Locale translation quotes behave like double quotes; let the next
      // iteration process the double-quoted span.
      hasToken = true;
      index += 1;
      continue;
    }
    if (char === "$" && command[index + 1] === "(") {
      hasToken = true;
      const extracted = extractCommandSubstitution(command, index + 2);
      if (extracted) {
        substitutions.push(extracted.content);
        if (extracted.content.length > 0) current += `$(${extracted.content})`;
        index = extracted.nextIndex;
        continue;
      }
    }
    if (char === "`") {
      hasToken = true;
      const extracted = extractBacktick(command, index + 1);
      if (extracted) {
        substitutions.push(extracted.content);
        if (extracted.content.length > 0) current += `\`${extracted.content}\``;
        index = extracted.nextIndex;
        continue;
      }
    }
    if ((char === "<" || char === ">") && command[index + 1] === "(") {
      hasToken = true;
      const extracted = extractCommandSubstitution(command, index + 2);
      if (extracted) {
        substitutions.push(extracted.content);
        current += `${char}(${extracted.content})`;
        index = extracted.nextIndex;
        continue;
      }
    }
    if (char === "<" || char === ">") {
      // Wave G15a: split unquoted redirection operators from adjacent words
      // (`bash<`, `bash<<<'x'`, `2>/dev/null`, `0<<<`) and carry numeric fd
      // prefixes into the operator token so placement/tokenization cannot hide
      // the real executable or its stdin redirection.
      const next = command[index + 1];
      let operator = char;
      if (char === "<") {
        if (next === "<") {
          if (command[index + 2] === "<") operator = "<<<";
          else if (command[index + 2] === "-") operator = "<<-";
          else operator = "<<";
        } else if (next === ">") {
          operator = "<>";
        } else if (next === "&") {
          operator = "<&";
        }
      } else if (next === ">") {
        operator = ">>";
      } else if (next === "&") {
        operator = ">&";
      } else if (next === "|") {
        operator = ">|";
      }
      if (hasToken && /^\d+$/.test(current)) {
        tokens.push({ kind: "word", value: current + operator });
        current = "";
        hasToken = false;
      } else {
        pushWord();
        tokens.push({ kind: "word", value: operator });
      }
      index += operator.length;
      continue;
    }
    current += char;
    hasToken = true;
    index += 1;
  }

  pushWord();
  return { tokens, substitutions };
}

/**
 * Decode a Bash ANSI-C quoted string (`$'...'`). `start` is the index just past
 * the opening `$'`. Decoding keeps the matcher aware of escaped command names
 * such as `$'\x74\x65\x61\x6d'`.
 */
function decodeAnsiCQuoted(
  command: string,
  start: number,
): { readonly value: string; readonly nextIndex: number } {
  let index = start;
  let value = "";
  while (index < command.length) {
    const char = command[index] as string;
    if (char === "'") return { value, nextIndex: index + 1 };
    if (char === "\\" && index + 1 < command.length) {
      const next = command[index + 1] as string;
      index += 2;
      switch (next) {
        case "a":
          value += "\x07";
          break;
        case "b":
          value += "\b";
          break;
        case "e":
        case "E":
          value += "\x1b";
          break;
        case "f":
          value += "\f";
          break;
        case "n":
          value += "\n";
          break;
        case "r":
          value += "\r";
          break;
        case "t":
          value += "\t";
          break;
        case "v":
          value += "\v";
          break;
        case "\\":
          value += "\\";
          break;
        case "'":
          value += "'";
          break;
        case "\"":
          value += "\"";
          break;
        case "?":
          value += "?";
          break;
        case "x": {
          const hex = /^[0-9A-Fa-f]{1,2}/.exec(command.slice(index, index + 2));
          if (hex) {
            value += String.fromCharCode(parseInt(hex[0], 16));
            index += hex[0].length;
          } else {
            value += "\\x";
          }
          break;
        }
        case "u":
        case "U": {
          const max = next === "u" ? 4 : 8;
          const hex = new RegExp(`^[0-9A-Fa-f]{1,${max}}`).exec(command.slice(index, index + max));
          if (hex) {
            const codePoint = parseInt(hex[0], 16);
            if (codePoint <= 0x10ffff) value += String.fromCodePoint(codePoint);
            index += hex[0].length;
          } else {
            value += `\\${next}`;
          }
          break;
        }
        default: {
          if (next >= "0" && next <= "7") {
            let digits = next;
            while (digits.length < 3 && index < command.length) {
              const digit = command[index] as string;
              if (digit < "0" || digit > "7") break;
              digits += digit;
              index += 1;
            }
            value += String.fromCharCode(parseInt(digits, 8));
          } else {
            value += `\\${next}`;
          }
          break;
        }
      }
      continue;
    }
    value += char;
    index += 1;
  }
  return { value, nextIndex: index };
}

function extractCommandSubstitution(
  command: string,
  start: number,
): { readonly content: string; readonly nextIndex: number } | undefined {
  let depth = 1;
  let index = start;
  let inSingle = false;
  let inDouble = false;
  while (index < command.length) {
    const char = command[index] as string;
    if (inSingle) {
      if (char === "'") inSingle = false;
      index += 1;
      continue;
    }
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (char === "'" && !inDouble) {
      inSingle = true;
      index += 1;
      continue;
    }
    if (char === "\"") {
      inDouble = !inDouble;
      index += 1;
      continue;
    }
    if (!inDouble && char === "(") depth += 1;
    if (!inDouble && char === ")") {
      depth -= 1;
      if (depth === 0) {
        return { content: command.slice(start, index), nextIndex: index + 1 };
      }
    }
    index += 1;
  }
  return undefined;
}

function extractBacktick(
  command: string,
  start: number,
): { readonly content: string; readonly nextIndex: number } | undefined {
  let index = start;
  let content = "";
  while (index < command.length) {
    const char = command[index] as string;
    if (char === "\\" && index + 1 < command.length) {
      const next = command[index + 1] as string;
      if (next === "`" || next === "\\" || next === "$") {
        content += next;
        index += 2;
        continue;
      }
    }
    if (char === "`") return { content, nextIndex: index + 1 };
    content += char;
    index += 1;
  }
  return undefined;
}

interface ShellCommandSegment {
  readonly words: string[];
  /** True when the segment is immediately preceded by a pipe operator. */
  readonly pipedStdin: boolean;
}

function splitCommandSegmentsDetailed(tokens: readonly ShellToken[]): ShellCommandSegment[] {
  const segments: ShellCommandSegment[] = [];
  let current: string[] = [];
  let pipedForSegment = false;
  let nextPiped = false;
  const flush = (): void => {
    if (current.length === 0) return;
    segments.push({ words: current, pipedStdin: pipedForSegment });
    current = [];
    pipedForSegment = false;
  };
  for (const token of tokens) {
    if (token.kind === "operator") {
      flush();
      if (token.value === "|") nextPiped = true;
      else if (token.value === "&" && nextPiped) {
        // `|&` is lexed as `|` then `&`; keep the pipe marker.
      } else {
        nextPiped = false;
      }
      continue;
    }
    if (current.length === 0) {
      pipedForSegment = nextPiped;
      nextPiped = false;
    }
    current.push(token.value);
  }
  flush();
  return segments;
}

function splitCommandSegments(tokens: readonly ShellToken[]): string[][] {
  return splitCommandSegmentsDetailed(tokens).map((segment) => segment.words);
}

/**
 * Wave G13a: true when a command segment receives stdin from a here-string
 * (`<<<`) or here-document (`<<`, `<<-`). Used to fail closed on interpreter
 * programs fed through stdin.
 */
function segmentHasStdinRedirection(words: readonly string[]): boolean {
  return words.some((word) =>
    // Wave G14a: optional numeric fd prefixes (`0<<<`, `0<<`, `0<`, etc.) and
    // input/process-substitution redirections are stdin-program input too.
    /^\d*<<</.test(word)
    || /^\d*<<-?(?!<)/.test(word)
    || /^\d*<(?!<)/.test(word)
  );
}

/** Wave G13a/G14a: remove here-string tokens/operands from an interpreter arg list. */
function stripHereStringTokens(args: readonly string[]): string[] {
  const result: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (/^\d*<<<$/.test(arg)) {
      index += 1;
      continue;
    }
    if (/^\d*<<</.test(arg)) continue;
    result.push(arg);
  }
  return result;
}

/** Wave G13a: true when an interpreter reading a stdin program has piped/here input. */
function hasStdinProgramInput(context: ScanContext): boolean {
  return context.pipedStdin === true || context.hereInput === true || context.stdinArgs === true;
}

/**
 * Wave G14a: true when a script/executable operand names a literal stdin or
 * file-descriptor alias (`/dev/stdin`, `/dev/fd/0`, `/proc/self/fd/0`,
 * `/proc/<pid>/fd/0`, or equivalent fd stream paths).
 */
function isStdinProgramAlias(token: string): boolean {
  if (!token) return false;
  let normalized = path.posix.normalize(token.replace(/\\/g, "/"));
  if (normalized.length > 1) normalized = normalized.replace(/\/+$/, "");
  return (
    normalized === "/dev/stdin"
    || /^\/dev\/fd\/\d+$/.test(normalized)
    || /^\/proc\/(?:self|thread-self|\d+)\/fd\/\d+$/.test(normalized)
  );
}

// Wave G15a: standalone redirection operator tokens produced by lexShell,
// including numeric fd prefixes (`2>`, `0<<<`, `3<&`) and `&>`/`&>>`.
const REDIRECTION_OPERATOR = /^(?:\d+)?(?:<<<|<<-?|<>|<&|<|>>|>&|>\||>)$|^&>>?$/;

function stripRedirections(words: readonly string[]): string[] {
  const result: string[] = [];
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] as string;
    if (REDIRECTION_OPERATOR.test(word)) {
      // Wave G15a: consume the operator and its target operand regardless of
      // position (leading, interposed, or after the command word), so a
      // redirection target can never become the apparent executable.
      index += 1;
      continue;
    }
    if (/^\d*<\(/.test(word) || /^\d*>\('/.test(word)) {
      // Wave G12a/G14a: keep process-substitution operands (including
      // fd-prefixed forms) visible for dynamic-argument fail-closed checks.
      result.push(word);
      continue;
    }
    if (/^&?>>?.+$/.test(word) || /^\d*(?:>>?|<<?|<>|>&|<&).+$/.test(word)) {
      continue;
    }
    result.push(word);
  }
  return result;
}

function analyzeSegment(
  rawWords: readonly string[],
  depth: number,
  context: ScanContext = {},
  shellState?: { persistentStdin: boolean },
): BlockedApprovalInvocation | undefined {
  if (rawWords.length === 0) return undefined;
  let tokens = stripRedirections(rawWords).filter((word) => word.length > 0);
  let guard = 0;

  while (tokens.length > 0) {
    guard += 1;
    if (guard > 64) return undefined;

    while (tokens.length > 0) {
      const first = tokens[0] as string;
      if (isAssignment(first) || LEADING_KEYWORDS.has(first)) {
        tokens = tokens.slice(1);
        continue;
      }
      break;
    }
    if (tokens.length === 0) return context.stdinArgs ? failClosedStdin(context.stdinSource) : undefined;

    const executable = tokens[0] as string;
    const name = executableName(executable);
    const args = tokens.slice(1) as string[];

    if (name === "env") {
      const skipped = skipEnv(args, depth);
      if (skipped.match) return skipped.match;
      tokens = skipped.rest;
      continue;
    }
    if (name === "command" || name === "builtin") {
      let index = 0;
      while (index < args.length && (args[index] as string).startsWith("-")) {
        if (args[index] === "--") {
          index += 1;
          break;
        }
        index += 1;
      }
      tokens = args.slice(index);
      continue;
    }
    if (name === "exec") {
      let index = 0;
      while (index < args.length && (args[index] as string).startsWith("-")) {
        const arg = args[index] as string;
        if (arg === "--") {
          index += 1;
          break;
        }
        if (arg === "-a") {
          index += 2;
          continue;
        }
        index += 1;
      }
      tokens = args.slice(index);
      continue;
    }
    if (name === "nohup") {
      tokens = skipLeadingFlags(args);
      continue;
    }
    if (name === "time") {
      tokens = skipLeadingFlags(args);
      continue;
    }
    if (name === "nice") {
      let index = 0;
      while (index < args.length && (args[index] as string).startsWith("-")) {
        const arg = args[index] as string;
        if (arg === "--") {
          index += 1;
          break;
        }
        if (arg === "-n" || arg === "--adjustment") {
          index += 2;
          continue;
        }
        index += 1;
      }
      tokens = args.slice(index);
      continue;
    }
    if (name === "timeout") {
      let index = 0;
      while (index < args.length && (args[index] as string).startsWith("-")) {
        const arg = args[index] as string;
        if (arg === "--") {
          index += 1;
          break;
        }
        if (arg === "-s" || arg === "--signal" || arg === "-k" || arg === "--kill-after") {
          index += 2;
          continue;
        }
        index += 1;
      }
      if (index >= args.length) return undefined;
      tokens = args.slice(index + 1);
      continue;
    }
    if (name === "sudo" || name === "doas") {
      const shortValueChars = name === "sudo" ? SUDO_SHORT_VALUE_CHARS : DOAS_SHORT_VALUE_CHARS;
      let index = 0;
      while (index < args.length) {
        const arg = args[index] as string;
        if (arg === "--") {
          index += 1;
          break;
        }
        if (!arg.startsWith("-") || arg === "-") {
          if (isAssignment(arg)) {
            index += 1;
            continue;
          }
          break;
        }
        if (arg.startsWith("--")) {
          const equals = arg.indexOf("=");
          const flag = equals >= 0 ? arg.slice(0, equals) : arg;
          if (SUDO_VALUE_FLAGS.has(flag) && equals < 0) {
            index += 2;
            continue;
          }
          index += 1;
          continue;
        }
        // Short option cluster, e.g. `-Eu root` (E boolean, u takes `root`).
        let consumed = 1;
        for (let pos = 1; pos < arg.length; pos += 1) {
          const ch = arg[pos] as string;
          if (shortValueChars.has(ch)) {
            consumed = pos === arg.length - 1 ? 2 : 1;
            break;
          }
        }
        index += consumed;
      }
      tokens = args.slice(index);
      continue;
    }
    if (name === "caffeinate") {
      const rest = skipValueAwareFlags(args, new Set(["-t", "-w"]));
      tokens = rest;
      continue;
    }
    if (name === "setsid") {
      tokens = skipLeadingFlags(args);
      continue;
    }
    if (name === "stdbuf") {
      tokens = skipValueAwareFlags(
        args,
        new Set(["-i", "-o", "-e", "--input", "--output", "--error"]),
        /^[-][ioe]./,
      );
      continue;
    }
    if (name === "busybox") {
      tokens = skipLeadingFlags(args);
      continue;
    }
    if (name === "watch") {
      const rest = skipValueAwareFlags(args, new Set(["-n", "--interval", "-q", "--equexit"]));
      if (depth >= MAX_SCAN_DEPTH || rest.length === 0) return undefined;
      const nested = analyzeSegment(rest, depth + 1, context);
      if (nested) return nested;
      if (rest.length === 1 || rest.some((word) => /\s/.test(word))) {
        return scanShell(rest.join(" "), depth + 1, context);
      }
      return undefined;
    }
    if (name === "script" || name === "su" || name === "flock") {
      const commandOption = scanInlineCommandOptions(args, depth, context);
      if (commandOption.match) return commandOption.match;
      if (commandOption.found) return undefined;
      if (name === "script") {
        // `script [options] [file [command ...]]`: first operand is the log file.
        const rest = skipValueAwareFlags(args, new Set(["-t", "-F", "-O", "-I", "-B", "-P", "-E"]));
        if (rest.length <= 1) return undefined;
        tokens = rest.slice(1);
        continue;
      }
      if (name === "su") {
        const rest = skipValueAwareFlags(args, new Set(["-s", "-g", "-G", "-w"]));
        if (rest.length <= 1) return undefined;
        tokens = rest.slice(1);
        continue;
      }
      // flock [options] <lockfile> <command ...>
      const rest = skipValueAwareFlags(args, new Set(["-w", "--timeout", "-E", "--conflict-exit-code"]));
      if (rest.length <= 1) return undefined;
      tokens = rest.slice(1);
      continue;
    }
    if (name === "xargs" || name === "parallel") {
      const index = skipStdinWrapperFlags(name, args);
      const rest = args.slice(index);
      if (rest.length === 0) return undefined;
      if (depth >= MAX_SCAN_DEPTH) return undefined;
      const stdinContext: ScanContext = {
        ...context,
        stdinArgs: true,
        stdinSource: name,
      };
      const nested = analyzeSegment(rest, depth + 1, stdinContext);
      if (nested) return nested;
      if (name === "parallel" && rest.some((word) => /\s/.test(word))) {
        return scanShell(rest.join(" "), depth + 1, stdinContext);
      }
      return undefined;
    }
    if (name === "eval") {
      if (depth >= MAX_SCAN_DEPTH) return undefined;
      // Wave G16a: literal `eval` runs in the current shell, so a
      // redirection-only `exec` inside it persists stdin to outer segments.
      const evaluated = scanShellState(args.join(" "), depth + 1, context);
      if (evaluated.persistentStdin && shellState) shellState.persistentStdin = true;
      return evaluated.match;
    }
    if (name === "source" || name === ".") {
      // Wave G14a: `source /dev/stdin <<< ...` / `. /dev/fd/0` execute stdin.
      const sourceOperand = args[0];
      if (sourceOperand !== undefined && isStdinProgramAlias(sourceOperand)) {
        return dynamicInvocationMatch(sourceOperand, context);
      }
      return undefined;
    }
    if (name === "find") {
      let findIndex = 0;
      while (findIndex < args.length) {
        const arg = args[findIndex] as string;
        if (arg === "-exec" || arg === "-execdir" || arg === "-ok" || arg === "-okdir") {
          let end = findIndex + 1;
          while (end < args.length && args[end] !== ";" && args[end] !== "+") end += 1;
          if (depth < MAX_SCAN_DEPTH) {
            const nested = analyzeSegment(args.slice(findIndex + 1, end), depth + 1, context);
            if (nested) return nested;
          }
          findIndex = end + 1;
          continue;
        }
        findIndex += 1;
      }
      return context.stdinArgs ? failClosedStdin(context.stdinSource) : undefined;
    }
    if (SHELL_INTERPRETERS.has(name)) {
      return scanShellInterpreter(name, args, depth, context);
    }
    if (RUNTIMES.has(name)) {
      return scanRuntime(name, args, depth, context);
    }
    if (PACKAGE_RUNNERS.has(name)) {
      return scanPackageRunner(name, args, depth, context);
    }
    if (isCommonInterpreterName(name)) {
      return scanCommonInterpreter(name, args, depth, context);
    }
    if (isStdinProgramAlias(executable)) {
      // Wave G14a: `/dev/stdin` & co. in command position executes a program
      // supplied through stdin/fd input; fail closed like an interpreter.
      return dynamicInvocationMatch(executable, context);
    }
    if (name === "team" || isTeamScriptPath(executable)) {
      const match = matchTeamArgs(args, executable);
      if (match) return match;
      if (context.stdinArgs) return failClosedStdin(context.stdinSource);
      return undefined;
    }
    if (isCommandSubstitutionToken(executable)) {
      // A command substitution in command position produces the command name
      // (and possibly its leading arguments) at runtime. Statically this is
      // unknown, so fail closed rather than let `$(echo team lessons approve 1)`
      // or an opaque `$(cat script)` execute potentially mutating commands.
      return {
        group: "lessons",
        action: "substitution",
        phrase: "team approval (command substitution)",
        executable,
      };
    }
    if (isDynamicCommandToken(executable)) {
      // Wave G11a: any runtime-expanded command position fails closed, even
      // when the remaining arguments look read-only. Shell builtins, positional
      // parameters, and arrays can compose the executable and action words at
      // runtime, so assuming the expansion is harmless is unsafe.
      return {
        group: "lessons",
        action: "dynamic",
        phrase: "team approval (dynamic command position)",
        executable,
      };
    }
    return undefined;
  }
  return context.stdinArgs ? failClosedStdin(context.stdinSource) : undefined;
}

/**
 * True when a command-position token consists wholly of command substitution
 * (and/or backtick) spans. The lexer rewrites each substitution into
 * `$(...)`/`` `...` `` inside the token, so a token can be checked by
 * consuming complete substitution spans until the end.
 */
function isCommandSubstitutionToken(token: string): boolean {
  let index = 0;
  let sawSubstitution = false;
  while (index < token.length) {
    if (token.startsWith("$(", index)) {
      const extracted = extractCommandSubstitution(token, index + 2);
      if (!extracted) return false;
      sawSubstitution = true;
      index = extracted.nextIndex;
      continue;
    }
    if (token[index] === "`") {
      const extracted = extractBacktick(token, index + 1);
      if (!extracted) return false;
      sawSubstitution = true;
      index = extracted.nextIndex;
      continue;
    }
    return false;
  }
  return sawSubstitution;
}

/**
 * True when a command-position token depends on runtime expansion the static
 * tokenizer cannot resolve: command substitution, backticks, variable
 * expansion (`$VAR`, `${VAR}`), glob expansion, or brace expansion.
 */
function isDynamicCommandToken(token: string): boolean {
  if (!token) return false;
  if (token.includes("$") || token.includes("`")) return true;
  if (/[*?[\]]/.test(token)) return true;
  if (token.includes("{") || token.includes("}")) return true;
  if (token.startsWith("~")) return true;
  if (token.includes("<(") || token.includes(">(")) return true;
  return false;
}

/**
 * Wave G12a: true when an argument that selects a script, module, package, or
 * code string to execute is dynamic/composed rather than a pure literal. Any
 * unresolved expansion (`$VAR`, `$1`, `${...}`, `$(...)`, backticks, array
 * refs, substring slicing), glob, brace pattern, tilde, or process substitution
 * fails closed. Literal script names/flags (`run`, `test`, `typecheck`, ...)
 * and literal paths stay allowed.
 */
function isDynamicInvocationArg(token: string | undefined): boolean {
  if (token === undefined || token.length === 0) return false;
  return isDynamicCommandToken(token);
}

/**
 * Wave G13a: value-flag operands fail closed when dynamic/composed. Literal
 * workspace-filter globs (`--filter '*'`, `-F foo-*`) stay allowed because
 * README explicitly allows quoted `--filter '*'`; expansions and brace/tilde/
 * process-substitution forms still fail closed.
 */
function isDynamicValueFlagOperand(flag: string, token: string | undefined): boolean {
  if (!isDynamicInvocationArg(token)) return false;
  if ((flag === "--filter" || flag === "-F") && token !== undefined && !/[$`{}~]|<\(|>\(/.test(token)) {
    return false;
  }
  return true;
}

/**
 * Fail-closed result for a runtime/interpreter/runner invocation whose
 * script, module, eval/print code, or package argument is dynamic/composed.
 * Unlike earlier rules this fires even when no literal `team` token is present.
 */
function dynamicInvocationMatch(
  executable: string,
  context: ScanContext,
): BlockedApprovalInvocation | undefined {
  if (context.stdinArgs) return failClosedStdin(context.stdinSource);
  return {
    group: "lessons",
    action: "dynamic",
    phrase: "team approval via dynamic runtime, interpreter, or runner invocation",
    executable,
  };
}

function isCommonInterpreterName(name: string): boolean {
  if (COMMON_INTERPRETERS.has(name)) return true;
  return /^(?:python3?|ruby|perl|php)(?:\d+(?:\.\d+)*)?$/.test(name);
}

interface ParsedEvalFlag {
  readonly attached?: string;
}

/**
 * Parse `-e`/`--eval`/`-p`/`--print` (separate or attached value) for runtimes.
 */
function parseRuntimeEvalFlag(arg: string): ParsedEvalFlag | undefined {
  for (const flag of ["--eval", "--print", "-e", "-p"]) {
    if (arg === flag) return {};
    if (arg.startsWith(`${flag}=`)) return { attached: arg.slice(flag.length + 1) };
  }
  for (const flag of ["-e", "-p"]) {
    if (arg.length > flag.length && arg.startsWith(flag)) {
      return { attached: arg.slice(flag.length) };
    }
  }
  return undefined;
}

/**
 * Skip wrapper flags, consuming a value operand for flags in `valueFlags` and
 * for short flags whose attached form matches `attachedValuePattern`.
 */
function skipValueAwareFlags(
  args: readonly string[],
  valueFlags: ReadonlySet<string>,
  attachedValuePattern?: RegExp,
): string[] {
  let index = 0;
  while (index < args.length) {
    const arg = args[index] as string;
    if (arg === "--") {
      index += 1;
      break;
    }
    if (!arg.startsWith("-") || arg === "-") break;
    if (valueFlags.has(arg)) {
      index += 2;
      continue;
    }
    if (attachedValuePattern && attachedValuePattern.test(arg)) {
      index += 1;
      continue;
    }
    index += 1;
  }
  return args.slice(index);
}

/**
 * Scan inline command options (`-c`, `--call`, `--command`) for wrappers
 * (`script`, `su`, `flock`) and package runners (`npm exec`, `npx`, ...) that
 * execute an inline shell command. Returns the first blocked match, plus
 * whether any command option was present at all.
 */
function scanInlineCommandOptions(
  args: readonly string[],
  depth: number,
  context: ScanContext,
  longOptions: readonly string[] = ["--command"],
): { readonly match?: BlockedApprovalInvocation; readonly found: boolean } {
  let found = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (arg === "--") break;
    let value: string | undefined;
    let consumesNext = false;
    if (arg === "-c") {
      value = args[index + 1];
      consumesNext = true;
    } else if (arg.startsWith("--")) {
      const equals = arg.indexOf("=");
      const flag = equals >= 0 ? arg.slice(0, equals) : arg;
      if (longOptions.includes(flag)) {
        if (equals >= 0) {
          value = arg.slice(equals + 1);
        } else {
          value = args[index + 1];
          consumesNext = true;
        }
      }
    } else if (arg.startsWith("-") && arg.length > 1) {
      const shortFlags = arg.slice(1);
      for (let pos = 0; pos < shortFlags.length; pos += 1) {
        if (shortFlags[pos] !== "c") continue;
        let attached = shortFlags.slice(pos + 1);
        if (attached.startsWith("=")) attached = attached.slice(1);
        if (attached.length > 0) {
          value = attached;
        } else {
          value = args[index + 1];
          consumesNext = true;
        }
        break;
      }
    }
    if (value !== undefined) {
      found = true;
      if (depth < MAX_SCAN_DEPTH) {
        const match = scanShell(value, depth + 1, context);
        if (match) return { match, found: true };
      }
    }
    if (consumesNext && index + 1 < args.length) index += 1;
  }
  return { found };
}

function skipStdinWrapperFlags(name: "xargs" | "parallel", args: readonly string[]): number {
  const valueFlags = name === "xargs" ? XARGS_VALUE_FLAGS : PARALLEL_VALUE_FLAGS;
  let index = 0;
  while (index < args.length && (args[index] as string).startsWith("-")) {
    const arg = args[index] as string;
    if (arg === "--") return index + 1;
    if (valueFlags.has(arg)) {
      index += 2;
      continue;
    }
    index += 1;
  }
  return index;
}

function skipEnv(
  args: readonly string[],
  depth: number,
): { readonly rest: string[]; readonly match?: BlockedApprovalInvocation } {
  let index = 0;
  while (index < args.length) {
    const arg = args[index] as string;
    if (arg === "--") {
      index += 1;
      break;
    }
    if (arg.startsWith("--")) {
      if (arg === "--split-string") {
        const value = args[index + 1];
        if (value !== undefined && depth < MAX_SCAN_DEPTH) {
          const nested = scanShell(value, depth + 1);
          if (nested) return { rest: [], match: nested };
        }
        index += 2;
        continue;
      }
      if (arg.startsWith("--split-string=")) {
        if (depth < MAX_SCAN_DEPTH) {
          const nested = scanShell(arg.slice("--split-string=".length), depth + 1);
          if (nested) return { rest: [], match: nested };
        }
        index += 1;
        continue;
      }
      if (arg === "--unset" || arg === "--chdir") {
        index += 2;
        continue;
      }
      index += 1;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      // Short option cluster: boolean flags (`-i`, `-v`, `-0`) may precede
      // `-S` (split string) or value flags (`-u`/`-C`). `-S` may be attached
      // (`-S'...'`, `-iS'...'`) or consume the following operand.
      const cluster = arg.slice(1);
      let consumesNext = false;
      for (let pos = 0; pos < cluster.length; pos += 1) {
        const ch = cluster[pos] as string;
        if (ch === "S") {
          const attached = cluster.slice(pos + 1);
          const value = attached.length > 0 ? attached : args[index + 1];
          consumesNext = attached.length === 0;
          if (value !== undefined && depth < MAX_SCAN_DEPTH) {
            const nested = scanShell(value, depth + 1);
            if (nested) return { rest: [], match: nested };
          }
          break;
        }
        if (ch === "u" || ch === "C") {
          consumesNext = pos === cluster.length - 1;
          break;
        }
      }
      index += consumesNext ? 2 : 1;
      continue;
    }
    if (isAssignment(arg)) {
      index += 1;
      continue;
    }
    break;
  }
  return { rest: args.slice(index) };
}

function skipLeadingFlags(args: readonly string[]): string[] {
  let index = 0;
  while (index < args.length && (args[index] as string).startsWith("-")) {
    if (args[index] === "--") {
      index += 1;
      break;
    }
    index += 1;
  }
  return args.slice(index);
}

function scanShellInterpreter(
  name: string,
  argsInput: readonly string[],
  depth: number,
  context: ScanContext,
): BlockedApprovalInvocation | undefined {
  const args = stripHereStringTokens(argsInput);
  const failDynamic = (): BlockedApprovalInvocation | undefined => dynamicInvocationMatch(name, context);
  const handleCode = (code: string | undefined): BlockedApprovalInvocation | undefined => {
    if (code === undefined) return context.stdinArgs ? failClosedStdin(context.stdinSource) : undefined;
    if (isDynamicInvocationArg(code)) return failDynamic();
    if (depth >= MAX_SCAN_DEPTH) return undefined;
    return scanShell(code, depth + 1, context);
  };

  // Wave G17a/G18a: zsh/ksh accept an attached option name after `-o`/`-O`/
  // `+o`/`+O` inside a short-option cluster (`-coerrexit`, `+oerrexit`,
  // `-coSH_WORD_SPLIT`), so no following argv is consumed and the rest of the
  // token is option-name text, not flags. Other supported shells take the next
  // argv as the option-name operand for every `o`/`O` in the cluster (bash
  // `-coerrexit posix <code>`, `-xo pipefail <code>`, `+ox posix <code>`).
  // Real zsh option names include underscores and digits (`SH_WORD_SPLIT`,
  // `GLOB_DOTS`, `HIST_IGNORE_SPACE`), so option tokens accept the full
  // `[A-Za-z0-9_-]` alphabet.
  const attachedShellOptionNames = name === "zsh" || name === "ksh";
  const optionClusterPattern = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;
  const parseOptionCluster = (cluster: string) => {
    let hasCode = false;
    let hasStdin = false;
    let optionOperands = 0;
    for (let pos = 0; pos < cluster.length; pos += 1) {
      const ch = cluster[pos] as string;
      if (ch === "c") hasCode = true;
      if (ch === "s") hasStdin = true;
      if (ch !== "o" && ch !== "O") continue;
      if (attachedShellOptionNames && pos < cluster.length - 1) break;
      optionOperands += 1;
    }
    return { hasCode, hasStdin, optionOperands };
  };

  let index = 0;
  let commandMode = false;
  let operandSeen = false;
  let stdinRequested = false;
  let commandModeOptionOperands = 0;
  while (index < args.length) {
    const arg = args[index] as string;
    if (arg === "--") {
      index += 1;
      if (commandMode) {
        return handleCode(args[index]);
      }
      break;
    }
    if (arg === "-" || isStdinProgramAlias(arg)) {
      if (commandMode) return handleCode(arg);
      // Wave G14a: explicit stdin aliases are stdin-program operands.
      if (isStdinProgramAlias(arg)) return failDynamic();
      stdinRequested = true;
      index += 1;
      break;
    }
    // Wave G17a/G18a: POSIX shells accept plus-prefixed option toggles (`+x`,
    // `+e`, `+o posix`, `+O extglob`, zsh/ksh `+oSH_WORD_SPLIT`) before `-c`.
    // Skip them (honoring `o`/`O` option-name operands per shell) so a later
    // command-string form is not mistaken for a script operand.
    if (arg.startsWith("+") && optionClusterPattern.test(arg.slice(1))) {
      // Plus-option clusters honor the same option-name arity as single-dash
      // clusters: zsh/ksh attached names consume no following operand, while
      // bash/sh/dash/ash consume one following operand for every `o`/`O`
      // letter (`+oo posix nounset -c <code>`, `+oO posix extglob -c <code>`).
      // When the next token cannot be an option name (for example `-c`), keep
      // the prior single-operand fallback so a later command form stays
      // reachable and dynamic code still fails closed.
      let optionOperands = parseOptionCluster(arg.slice(1)).optionOperands;
      if (optionOperands > 1) {
        const next = args[index + 1];
        if (next === undefined || !optionClusterPattern.test(next)) optionOperands = 1;
      }
      index += 1 + optionOperands;
      continue;
    }
    if (!arg.startsWith("-")) {
      if (commandMode) return handleCode(arg);
      if (isDynamicInvocationArg(arg)) return failDynamic();
      operandSeen = true;
      index += 1;
      break;
    }
    if (name === "fish") {
      const initCommandFlag = /^-([A-Za-z]*)C([\s\S]*)$/.exec(arg);
      if (initCommandFlag) {
        const attached = initCommandFlag[2] as string;
        const code = attached.length > 0 ? attached : args[index + 1];
        const match = handleCode(code);
        if (match) return match;
        index += attached.length > 0 || code === undefined ? 1 : 2;
        continue;
      }
    }
    // Wave G17a/G18a: ANY single-dash short-option cluster containing `c`
    // enters command-string mode with the NEXT non-option argv as code (fail
    // closed when dynamic). zsh/ksh attached `-o`/`-O` option names
    // (`-coerrexit`, `-cOextglob`, `-coSH_WORD_SPLIT`) consume nothing, so the
    // next argv is code; a trailing `o`/`O` consumes the next argv as its
    // option name (`-co posix`). Other shells consume the next argv for every
    // `o`/`O` (`-coerrexit posix <code>`, `-xo pipefail <code>`). Non-`c`
    // clusters honor the same arity so later `-c` forms stay reachable.
    const shortCluster = /^-([A-Za-z0-9_][A-Za-z0-9_-]*)$/.exec(arg);
    if (shortCluster) {
      const cluster = shortCluster[1] as string;
      const parsedCluster = parseOptionCluster(cluster);
      let optionOperands = parsedCluster.optionOperands;
      if (parsedCluster.hasCode && !attachedShellOptionNames && optionOperands > 0 && /[oO]./.test(cluster)) {
        // POSIX shells consume the next argv as an option name for every
        // `o`/`O` letter (`-coerrexit posix <code>`, `-cOO compat31 extglob
        // <code>`). A next token matching the documented option-name alphabet
        // `[A-Za-z0-9_-]` is kept as an option operand so the real code
        // operand after all option operands is still scanned; only a token
        // that cannot be an option name (e.g. quoted code with spaces or a
        // dynamic expansion) falls back to being treated as the code string.
        const next = args[index + 1];
        if (next !== undefined && !optionClusterPattern.test(next)) optionOperands = 0;
      }
      if (parsedCluster.hasCode) {
        commandMode = true;
        if (optionOperands > 0) commandModeOptionOperands += optionOperands;
      }
      if (parsedCluster.hasStdin) stdinRequested = true;
      index += 1 + optionOperands;
      continue;
    }
    const commandFlag = /^-([a-zA-Z]*)c([\s\S]*)$/.exec(arg);
    if (commandFlag) {
      const attached = commandFlag[2] as string;
      commandMode = true;
      index += 1;
      if (attached.length > 0) {
        return handleCode(attached.startsWith("=") ? attached.slice(1) : attached);
      }
      continue;
    }
    if (arg.startsWith("--")) {
      // Wave G15a: model value-taking long options (zsh `--emulate sh`, bash
      // `--rcfile file`, fish `--command`/`--init-command`) and treat unknown
      // option/value combinations conservatively so a later `-c`/`-s`/stdin
      // form cannot be mistaken for a script operand.
      const equals = arg.indexOf("=");
      const flag = equals >= 0 ? arg.slice(0, equals) : arg;
      const attachedValue = equals >= 0 ? arg.slice(equals + 1) : undefined;
      if (SHELL_LONG_CODE_FLAGS.has(flag)) {
        const code = attachedValue ?? args[index + 1];
        const match = handleCode(code);
        if (match) return match;
        index += attachedValue !== undefined || code === undefined ? 1 : 2;
        continue;
      }
      if (SHELL_LONG_VALUE_FLAGS.has(flag)) {
        const value = attachedValue ?? args[index + 1];
        if (value !== undefined && (isDynamicInvocationArg(value) || isStdinProgramAlias(value))) {
          return failDynamic();
        }
        index += attachedValue !== undefined || value === undefined ? 1 : 2;
        continue;
      }
      if (SHELL_LONG_BOOLEAN_FLAGS.has(flag)) {
        index += 1;
        continue;
      }
      if (attachedValue !== undefined) {
        if (isDynamicInvocationArg(attachedValue) || isStdinProgramAlias(attachedValue)) return failDynamic();
        index += 1;
        continue;
      }
      const next = args[index + 1];
      if (ambiguousOptionOperandLike(next)) {
        if (isDynamicInvocationArg(next) || isStdinProgramAlias(next)) return failDynamic();
        const teamMatch = matchTeamLikeOptionValue(next, args.slice(index + 2));
        if (teamMatch) return teamMatch;
        index += 2;
        continue;
      }
      index += 1;
      continue;
    }
    index += 1;
  }
  if (!commandMode && !stdinRequested && !operandSeen && index < args.length) {
    const operand = args[index];
    if (operand === "-") {
      stdinRequested = true;
    } else {
      if (operand !== undefined && isStdinProgramAlias(operand)) return failDynamic();
      if (isDynamicInvocationArg(operand)) return failDynamic();
      operandSeen = true;
    }
    index += 1;
  }
  if (commandMode) {
    if (context.stdinArgs) return failClosedStdin(context.stdinSource);
    // Wave G17a: if cluster `-o`/`-O` operands consumed the remaining argv and
    // no command string remained, fail closed (bash rejects these forms, but
    // they must never be treated as allowed static commands).
    if (commandModeOptionOperands > 0) return failDynamic();
    return undefined;
  }
  if (!operandSeen) {
    // Wave G13a: shells read their program from stdin when given `-`, `-s`,
    // `--` with no operand, or no script operand. Piped or here-string/here-doc
    // input fails closed (including literal input as an accepted trade-off).
    if (hasStdinProgramInput(context)) return failDynamic();
    if (context.stdinArgs) return failClosedStdin(context.stdinSource);
    return undefined;
  }
  return undefined;
}

function scanRuntime(
  runtime: string,
  argsInput: readonly string[],
  depth: number,
  context: ScanContext,
): BlockedApprovalInvocation | undefined {
  const args = stripHereStringTokens(argsInput);
  const valueFlags = runtime === "bun" ? BUN_VALUE_FLAGS : NODE_VALUE_FLAGS;
  // Wave G13a: Bun treats every value-taking flag as code/module-affecting, so
  // dynamic operands (including `--cwd`) fail closed (QA D1).
  const moduleFlags = runtime === "bun" ? BUN_VALUE_FLAGS : NODE_MODULE_VALUE_FLAGS;
  const failClosed = (): BlockedApprovalInvocation | undefined =>
    context.stdinArgs ? failClosedStdin(context.stdinSource) : undefined;
  const failDynamic = (): BlockedApprovalInvocation | undefined => dynamicInvocationMatch(runtime, context);
  const dynamicArg = (token: string | undefined): BlockedApprovalInvocation | undefined =>
    isDynamicInvocationArg(token) ? failDynamic() : undefined;
  const attachedShortValueFlag = (arg: string): { readonly flag: string; readonly value: string } | undefined => {
    if (!arg.startsWith("-") || arg.startsWith("--") || arg.length <= 2) return undefined;
    const flag = arg.slice(0, 2);
    if (!valueFlags.has(flag)) return undefined;
    return { flag, value: arg.slice(2) };
  };
  let index = 0;
  let sawTerminalFlag = false;

  // Literal eval/print code may be recursively scanned as shell text; dynamic
  // or missing-before-parse code fails closed.
  const scanCodeArg = (code: string | undefined): BlockedApprovalInvocation | undefined => {
    if (code === undefined) return context.stdinArgs ? failClosedStdin(context.stdinSource) : undefined;
    if (isDynamicInvocationArg(code)) return failDynamic();
    if (depth >= MAX_SCAN_DEPTH) return undefined;
    return scanShell(code, depth + 1, context);
  };

  const consumeAmbiguousOption = (): BlockedApprovalInvocation | undefined => {
    const arg = args[index] as string;
    const equals = arg.indexOf("=");
    if (equals >= 0) {
      if (isDynamicValueFlagOperand(arg.slice(0, equals), arg.slice(equals + 1))) return failDynamic();
      index += 1;
      return undefined;
    }
    const next = args[index + 1];
    if (ambiguousOptionOperandLike(next)) {
      if (isDynamicValueFlagOperand(arg, next) || isStdinProgramAlias(next)) return failDynamic();
      const teamMatch = matchTeamLikeOptionValue(next, args.slice(index + 2));
      if (teamMatch) return teamMatch;
      index += 2;
      return undefined;
    }
    index += 1;
    return undefined;
  };

  /**
   * Advance over runtime flags. Dynamic values for value-taking flags and
   * dynamic eval/print flags fail closed. Returns a blocked match when the
   * flags themselves cannot be trusted statically.
   */
  const skipFlags = (): BlockedApprovalInvocation | undefined => {
    while (index < args.length) {
      const arg = args[index] as string;
      if (arg === "--") {
        index += 1;
        return undefined;
      }
      if (!arg.startsWith("-") || arg === "-") return undefined;
      if (arg === "--version" || arg === "-v" || arg === "--help" || arg === "-h") {
        sawTerminalFlag = true;
        index += 1;
        continue;
      }
      const evalFlag = parseRuntimeEvalFlag(arg);
      if (evalFlag) {
        // `-e`/`-p`/`--eval`/`--print`: code string (attached or next operand).
        sawTerminalFlag = true;
        if (evalFlag.attached !== undefined) {
          const match = scanCodeArg(evalFlag.attached);
          if (match) return match;
          index += 1;
          continue;
        }
        const match = scanCodeArg(args[index + 1]);
        if (match) return match;
        index += 2;
        continue;
      }
      const attached = attachedShortValueFlag(arg);
      if (attached) {
        if (isDynamicValueFlagOperand(attached.flag, attached.value)) return failDynamic();
        index += 1;
        continue;
      }
      const equals = arg.indexOf("=");
      const flag = equals >= 0 ? arg.slice(0, equals) : arg;
      const value = equals >= 0 ? arg.slice(equals + 1) : args[index + 1];
      if ((valueFlags.has(flag) || moduleFlags.has(flag)) && isDynamicValueFlagOperand(flag, value)) {
        return failDynamic();
      }
      if (valueFlags.has(flag) && equals < 0) {
        if (runtime === "bun" && BUN_OPTIONAL_VALUE_FLAGS.has(flag)) {
          // Bare optional-value flags (`--inspect`) may or may not consume the
          // next token; consume it tentatively so a later `-e`/stdin cannot be
          // hidden while preserving literal script/team detection.
          const ambiguous = consumeAmbiguousOption();
          if (ambiguous) return ambiguous;
          continue;
        }
        index += 2;
        continue;
      }
      if (arg.startsWith("--") && !valueFlags.has(flag) && !moduleFlags.has(flag)) {
        const ambiguous = consumeAmbiguousOption();
        if (ambiguous) return ambiguous;
        continue;
      }
      index += 1;
    }
    return undefined;
  };

  if (runtime === "node") {
    while (index < args.length) {
      const arg = args[index] as string;
      if (arg === "--") {
        index += 1;
        break;
      }
      if (!arg.startsWith("-") || arg === "-") break;
      if (arg === "--version" || arg === "-v" || arg === "--help" || arg === "-h") {
        sawTerminalFlag = true;
        index += 1;
        continue;
      }
      if (arg === "--run") {
        const script = args[index + 1];
        const dynamic = dynamicArg(script);
        if (dynamic) return dynamic;
        if (script === undefined) return failClosed();
        if (script === "team" || isTeamScriptPath(script)) {
          const match = matchTeamArgs(stripLeadingDoubleDash(args.slice(index + 2)), script);
          if (match) return match;
          return failClosed();
        }
        return undefined;
      }
      if (arg.startsWith("--run=")) {
        const script = arg.slice("--run=".length);
        const dynamic = dynamicArg(script);
        if (dynamic) return dynamic;
        if (script === "team" || isTeamScriptPath(script)) {
          const match = matchTeamArgs(stripLeadingDoubleDash(args.slice(index + 1)), script);
          if (match) return match;
          return failClosed();
        }
        return undefined;
      }
      const evalFlag = parseRuntimeEvalFlag(arg);
      if (evalFlag) {
        sawTerminalFlag = true;
        if (evalFlag.attached !== undefined) {
          const match = scanCodeArg(evalFlag.attached);
          if (match) return match;
          index += 1;
          continue;
        }
        const match = scanCodeArg(args[index + 1]);
        if (match) return match;
        index += 2;
        continue;
      }
      const attached = attachedShortValueFlag(arg);
      if (attached) {
        if (isDynamicValueFlagOperand(attached.flag, attached.value)) return failDynamic();
        index += 1;
        continue;
      }
      const equals = arg.indexOf("=");
      const flag = equals >= 0 ? arg.slice(0, equals) : arg;
      const value = equals >= 0 ? arg.slice(equals + 1) : args[index + 1];
      if ((valueFlags.has(flag) || moduleFlags.has(flag)) && isDynamicValueFlagOperand(flag, value)) {
        return failDynamic();
      }
      if (valueFlags.has(flag) && equals < 0) {
        index += 2;
        continue;
      }
      if (arg.startsWith("--") && !valueFlags.has(flag) && !moduleFlags.has(flag)) {
        const ambiguous = consumeAmbiguousOption();
        if (ambiguous) return ambiguous;
        continue;
      }
      index += 1;
    }
    if (index >= args.length) {
      if (!sawTerminalFlag && hasStdinProgramInput(context)) return failDynamic();
      return failClosed();
    }
    const token = args[index] as string;
    if (isStdinProgramAlias(token)) return failDynamic();
    if (token === "-") {
      if (hasStdinProgramInput(context)) return failDynamic();
      return failClosed();
    }
    const dynamic = dynamicArg(token);
    if (dynamic) return dynamic;
    if (token === "team" || isTeamScriptPath(token)) {
      const match = matchTeamArgs(stripLeadingDoubleDash(args.slice(index + 1)), token);
      if (match) return match;
      return failClosed();
    }
    return undefined;
  }

  const flagMatch = skipFlags();
  if (flagMatch) return flagMatch;
  if (index >= args.length) {
    if (!sawTerminalFlag && hasStdinProgramInput(context)) return failDynamic();
    return failClosed();
  }
  let token = args[index] as string;

  if (runtime === "bun") {
    if (isStdinProgramAlias(token)) return failDynamic();
    if (token === "-") {
      if (hasStdinProgramInput(context)) return failDynamic();
      return failClosed();
    }
    if (token === "run" || token === "run-script" || token === "x" || token === "exec") {
      const subcommand = token;
      index += 1;
      const nestedFlags = skipFlags();
      if (nestedFlags) return nestedFlags;
      if (index >= args.length) return failClosed();
      token = args[index] as string;
      if (isStdinProgramAlias(token)) return failDynamic();
      if (token === "-" && hasStdinProgramInput(context)) return failDynamic();
      // Wave G12a: dynamic script/package argument fails closed even with a
      // literal `bun` prefix and no literal `team` token.
      const dynamic = dynamicArg(token);
      if (dynamic) return dynamic;
      const rest = stripLeadingDoubleDash(args.slice(index + 1));
      if (subcommand === "x" || subcommand === "exec") {
        if (isTeamPackageInvocation(token)) {
          const match = matchTeamArgs(rest, token);
          if (match) return match;
          return failClosed();
        }
        return undefined;
      }
      if (token === "team" || isTeamScriptPath(token)) {
        const match = matchTeamArgs(rest, token);
        if (match) return match;
        return failClosed();
      }
      return undefined;
    }
    const dynamic = dynamicArg(token);
    if (dynamic) return dynamic;
    if (token === "team" || isTeamScriptPath(token)) {
      const match = matchTeamArgs(stripLeadingDoubleDash(args.slice(index + 1)), token);
      if (match) return match;
      return failClosed();
    }
    return undefined;
  }

  if (runtime === "deno" && token === "eval") {
    index += 1;
    // Deno eval accepts flags before the code operand; use the same
    // value-arity-aware flag skipper so an option value cannot be mistaken
    // for the eval code operand.
    const evalFlags = skipFlags();
    if (evalFlags) return evalFlags;
    return scanCodeArg(args[index]);
  }

  if (runtime === "deno" && token === "run") {
    index += 1;
    const nestedFlags = skipFlags();
    if (nestedFlags) return nestedFlags;
    if (index >= args.length) return failClosed();
    token = args[index] as string;
  }
  if (isStdinProgramAlias(token)) return failDynamic();
  if (token === "-") {
    if (hasStdinProgramInput(context)) return failDynamic();
    return failClosed();
  }
  const dynamic = dynamicArg(token);
  if (dynamic) return dynamic;
  if (token === "team" || isTeamScriptPath(token)) {
    const match = matchTeamArgs(stripLeadingDoubleDash(args.slice(index + 1)), token);
    if (match) return match;
    return failClosed();
  }
  return undefined;
}

/**
 * Wave G12a: true when a package-runner value flag (including `-p`/`--package`
 * and `-c`/`--call`) has a dynamic/composed operand.
 */
function hasDynamicPackageRunnerFlagValue(args: readonly string[]): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (arg === "--") break;
    if (!arg.startsWith("-") || arg === "-") continue;
    const equals = arg.indexOf("=");
    if (equals >= 0) {
      if (isDynamicInvocationArg(arg.slice(equals + 1))) return true;
      continue;
    }
    if (arg.startsWith("-p") && !arg.startsWith("--") && arg.length > 2) {
      if (isDynamicInvocationArg(arg.slice(2))) return true;
      continue;
    }
    if (arg.startsWith("--package") && arg.length > "--package".length) {
      if (isDynamicInvocationArg(arg.slice("--package".length))) return true;
      continue;
    }
    if (PACKAGE_RUNNER_VALUE_FLAGS.has(arg)) {
      if (isDynamicInvocationArg(args[index + 1])) return true;
      index += 1;
    }
  }
  return false;
}

function scanPackageRunner(
  name: string,
  args: readonly string[],
  depth: number,
  context: ScanContext,
): BlockedApprovalInvocation | undefined {
  const failClosed = (): BlockedApprovalInvocation | undefined =>
    context.stdinArgs ? failClosedStdin(context.stdinSource) : undefined;
  const failDynamic = (): BlockedApprovalInvocation | undefined => dynamicInvocationMatch(name, context);
  const dynamicArg = (token: string | undefined): BlockedApprovalInvocation | undefined =>
    isDynamicInvocationArg(token) ? failDynamic() : undefined;
  const inlineCall = scanInlineCommandOptions(args, depth, context, ["--call"]);
  if (inlineCall.match) return inlineCall.match;
  if (hasDynamicPackageRunnerFlagValue(args)) return failDynamic();
  const skipFlags = (list: readonly string[], start: number): number => {
    let index = start;
    while (index < list.length) {
      const arg = list[index] as string;
      if (arg === "--") return index + 1;
      if (!arg.startsWith("-")) return index;
      const equals = arg.indexOf("=");
      const flag = equals >= 0 ? arg.slice(0, equals) : arg;
      index += PACKAGE_RUNNER_VALUE_FLAGS.has(flag) && equals < 0 ? 2 : 1;
    }
    return index;
  };

  const index = skipFlags(args, 0);
  if (index >= args.length) return failClosed();
  const token = args[index] as string;
  const dynamic = dynamicArg(token);
  if (dynamic) return dynamic;
  const rest = args.slice(index + 1);
  const isTeamPackage = isTeamPackageInvocation(token);

  if (name === "npx" || name === "bunx") {
    if (isTeamPackage) {
      const match = matchTeamArgs(stripLeadingDoubleDash(rest), token);
      if (match) return match;
      return failClosed();
    }
    return undefined;
  }

  if (token === "exec" || token === "x" || token === "dlx") {
    const inner = skipFlags(rest, 0);
    if (inner >= rest.length) return failClosed();
    const packageName = rest[inner] as string;
    const packageDynamic = dynamicArg(packageName);
    if (packageDynamic) return packageDynamic;
    if (isTeamPackageInvocation(packageName)) {
      const match = matchTeamArgs(stripLeadingDoubleDash(rest.slice(inner + 1)), packageName);
      if (match) return match;
      return failClosed();
    }
    return undefined;
  }

  if (token === "run" || token === "run-script") {
    const inner = skipFlags(rest, 0);
    if (inner >= rest.length) return failClosed();
    const script = rest[inner] as string;
    const scriptDynamic = dynamicArg(script);
    if (scriptDynamic) return scriptDynamic;
    if (script === "team" || isTeamScriptPath(script)) {
      const match = matchTeamArgs(stripLeadingDoubleDash(rest.slice(inner + 1)), script);
      if (match) return match;
      return failClosed();
    }
    return undefined;
  }

  if (token === "team" && (name === "yarn" || name === "pnpm" || name === "npm")) {
    const match = matchTeamArgs(stripLeadingDoubleDash(rest), token);
    if (match) return match;
    return failClosed();
  }
  return undefined;
}

/**
 * Wave G12a: common script interpreters (`python`/`python3`/`ruby`/`perl`/`php`).
 * Dynamic/composed script, module, or literal-code arguments fail closed;
 * literal code strings are recursively scanned as shell text.
 */
function scanCommonInterpreter(
  name: string,
  argsInput: readonly string[],
  depth: number,
  context: ScanContext,
): BlockedApprovalInvocation | undefined {
  const args = stripHereStringTokens(argsInput);
  const failDynamic = (): BlockedApprovalInvocation | undefined => dynamicInvocationMatch(name, context);
  const {
    codeFlags,
    moduleFlags,
    requiredValueFlags,
    optionalValueFlags,
    booleanFlags,
    longValueFlags,
    longBooleanFlags,
  } = interpreterOptionModel(name);

  const handleCode = (code: string | undefined): BlockedApprovalInvocation | undefined => {
    if (code === undefined) return context.stdinArgs ? failClosedStdin(context.stdinSource) : undefined;
    if (isDynamicInvocationArg(code)) return failDynamic();
    if (depth >= MAX_SCAN_DEPTH) return undefined;
    return scanShell(code, depth + 1, context);
  };
  const handlePathOrModule = (value: string | undefined): BlockedApprovalInvocation | undefined => {
    if (value === "-" && hasStdinProgramInput(context)) return failDynamic();
    // Wave G14a: explicit stdin/fd aliases are stdin-program operands.
    if (value !== undefined && isStdinProgramAlias(value)) return failDynamic();
    return isDynamicInvocationArg(value) ? failDynamic() : undefined;
  };

  let index = 0;
  let operandSeen = false;
  let stdinProgram = false;
  let programSelected = false;
  while (index < args.length) {
    const arg = args[index] as string;
    if (arg === "--") {
      index += 1;
      break;
    }
    if (arg === "-") {
      stdinProgram = true;
      index += 1;
      break;
    }
    if (!arg.startsWith("-")) {
      const dynamic = handlePathOrModule(arg);
      if (dynamic) return dynamic;
      operandSeen = true;
      index += 1;
      break;
    }
    if (arg.startsWith("--")) {
      // Wave G15a: value-taking long options consume a separate value
      // (`--check-hash-based-pycs always`, `--encoding UTF-8`) or `=value`.
      const equals = arg.indexOf("=");
      const flag = equals >= 0 ? arg.slice(0, equals) : arg;
      const attachedValue = equals >= 0 ? arg.slice(equals + 1) : undefined;
      if (longValueFlags.has(flag)) {
        const value = attachedValue ?? args[index + 1];
        if (value !== undefined && (isDynamicInvocationArg(value) || isStdinProgramAlias(value))) {
          return failDynamic();
        }
        index += attachedValue !== undefined || value === undefined ? 1 : 2;
        continue;
      }
      if (longBooleanFlags.has(flag)) {
        index += 1;
        continue;
      }
      if (attachedValue !== undefined) {
        if (isDynamicInvocationArg(attachedValue) || isStdinProgramAlias(attachedValue)) return failDynamic();
        index += 1;
        continue;
      }
      const next = args[index + 1];
      if (ambiguousOptionOperandLike(next)) {
        if (isDynamicInvocationArg(next) || isStdinProgramAlias(next)) return failDynamic();
        const teamMatch = matchTeamLikeOptionValue(next, args.slice(index + 2));
        if (teamMatch) return teamMatch;
        index += 2;
        continue;
      }
      index += 1;
      continue;
    }
    // Short option cluster: scan characters left to right for code/module/value
    // flags; the remaining characters (or next operand) are the flag's value.
    let consumed = false;
    let ambiguousShort: string | undefined;
    for (let pos = 1; pos < arg.length; pos += 1) {
      const ch = arg[pos] as string;
      const rest = arg.slice(pos + 1);
      if (codeFlags.has(ch)) {
        const code = rest.length > 0 ? rest : args[index + 1];
        const match = handleCode(code);
        if (match) return match;
        if (code !== undefined) programSelected = true;
        // Wave G15a: keep scanning so repeated code flags (`ruby -e ... -e`)
        // cannot hide a later dynamic code operand behind a literal one.
        index += rest.length > 0 || code === undefined ? 1 : 2;
        consumed = true;
        break;
      }
      if (moduleFlags.has(ch)) {
        const value = rest.length > 0 ? rest : args[index + 1];
        const match = handlePathOrModule(value);
        if (match) return match;
        if (value !== undefined && ((name.startsWith("python") && ch === "m") || (name.startsWith("php") && ch === "f"))) {
          programSelected = true;
        }
        index += rest.length > 0 || value === undefined ? 1 : 2;
        consumed = true;
        break;
      }
      if (requiredValueFlags.has(ch)) {
        index += rest.length > 0 ? 1 : 2;
        consumed = true;
        break;
      }
      if (optionalValueFlags.has(ch)) {
        if (rest.length > 0) index += 1;
        else if (ambiguousOptionOperandLike(args[index + 1])) index += 2;
        else index += 1;
        consumed = true;
        break;
      }
      if (booleanFlags.has(ch)) continue;
      if (rest.length > 0) {
        if (isDynamicInvocationArg(rest)) return failDynamic();
        index += 1;
        consumed = true;
        break;
      }
      ambiguousShort = ch;
    }
    if (!consumed) {
      if (ambiguousShort !== undefined && ambiguousOptionOperandLike(args[index + 1])) {
        const next = args[index + 1] as string;
        if (isDynamicInvocationArg(next) || isStdinProgramAlias(next)) return failDynamic();
        const teamMatch = matchTeamLikeOptionValue(next, args.slice(index + 2));
        if (teamMatch) return teamMatch;
        index += 2;
      } else {
        index += 1;
      }
    }
  }
  if (!operandSeen && !stdinProgram && !programSelected && index < args.length) {
    const operand = args[index];
    if (operand === "-") {
      stdinProgram = true;
    } else {
      const dynamic = handlePathOrModule(operand);
      if (dynamic) return dynamic;
      operandSeen = true;
    }
    index += 1;
  }
  if (!operandSeen && !programSelected) {
    // Wave G13a: no script file (or explicit `-`/`--`) reads the program from
    // stdin; piped or here-string/here-doc input fails closed (including
    // literal input as an accepted trade-off).
    if (hasStdinProgramInput(context)) return failDynamic();
    if (context.stdinArgs) return failClosedStdin(context.stdinSource);
  }
  return undefined;
}

function matchTeamArgs(args: readonly string[], executable: string): BlockedApprovalInvocation | undefined {
  const positionals: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (arg === "--") continue;
    if (arg.startsWith("-") && arg.length > 1) {
      const equals = arg.indexOf("=");
      const flag = equals >= 0 ? arg.slice(0, equals) : arg;
      if (TEAM_VALUE_FLAGS.has(flag) && equals < 0) index += 1;
      continue;
    }
    positionals.push(arg);
  }

  const command = positionals[0];
  const action = positionals[1];
  if (command === "lessons" && (action === "approve" || action === "reject" || action === "retire")) {
    return { group: "lessons", action, phrase: `team lessons ${action}`, executable };
  }
  if (command === "prompts" && (action === "approve" || action === "reject")) {
    return { group: "prompts", action, phrase: `team prompts ${action}`, executable };
  }
  return undefined;
}

function stripLeadingDoubleDash(args: readonly string[]): string[] {
  let index = 0;
  while (index < args.length && args[index] === "--") index += 1;
  return args.slice(index);
}

function executableName(token: string): string {
  return path.posix.basename(token.replace(/\\/g, "/"));
}

function isTeamScriptPath(token: string): boolean {
  if (!token) return false;
  const normalized = path.posix.normalize(token.replace(/\\/g, "/"));
  return /^(.+\/)?(?:src\/cli\/)?team(?:\.(?:ts|js|mjs|cjs|mts|cts|tsx|jsx))?$/.test(normalized);
}

/**
 * True when a token names the team package (or the `team` binary/package)
 * with an optional version, tag, or range specifier — `team`,
 * `team@0.5.0`, `opencode-delivery-team`, `opencode-delivery-team@0.5.0`,
 * `opencode-delivery-team@latest`, scoped `@scope/opencode-delivery-team@...`,
 * `npm:` aliases, package-runner `-p`/`--package` prefixes, or a path suffix.
 * Used for both package-runner dispatch and the fail-closed mention check so
 * versioned package invocations cannot bypass the approval gate.
 */
function isTeamPackageSpec(token: string): boolean {
  if (!token) return false;
  let normalized = token.replace(/\\/g, "/");
  normalized = normalized.replace(/^--package=/, "").replace(/^npm:/, "");
  if (normalized.startsWith("-p") && normalized.length > 2) normalized = normalized.slice(2);
  // Wave G10: recognize `opencode-delivery-team` as a package-name substring
  // inside tarball/file/git/URL package specifiers (with optional version),
  // e.g. `https://.../opencode-delivery-team-0.5.0.tgz`,
  // `example.org/opencode-delivery-team-0.5.0.tgz`,
  // `git+https://github.com/org/opencode-delivery-team.git#v0.5.0`.
  if (/(?:^|[/@:])(?:opencode-delivery-team)(?:$|[^A-Za-z0-9_])/.test(normalized)) return true;
  return /(?:^|\/)(?:team|opencode-delivery-team)(?:@[^\s]*)?$/.test(normalized);
}

function isTeamPackageInvocation(token: string): boolean {
  return isTeamPackageSpec(token) || isTeamScriptPath(token);
}

function isAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

const MAX_DECODE_DEPTH = 8;
const LESSON_MUTATING_ACTIONS = new Set(["approve", "reject", "retire"]);
const PROMPT_MUTATING_ACTIONS = new Set(["approve", "reject"]);
const DECODED_TOKEN_SPLIT = /[\s;|&()<>{}`,=+]+/;
const BRACE_EXPANSION_PATTERN = /\{[^{}\s]*,[^{}\s]*\}|\{[^{}\s]*\.\.[^{}\s]*\}/;

interface DecodedShellScan {
  /** Decoded text with quotes/escapes resolved; `$()`/backtick bodies omitted. */
  readonly text: string;
  /** True when runtime expansion/substitution/extglob/brace can alter words. */
  readonly dynamic: boolean;
  /** True when a `>|` clobber redirection appears unquoted. */
  readonly clobber: boolean;
  /** Shell text embedded in quote contexts that another shell may execute. */
  readonly nested: readonly string[];
}

/**
 * Decode a raw shell command for the global mutation scan. Adjacent quoted and
 * unquoted fragments concatenate into the same word (`a""pprove`, `a\pprove`,
 * `$'\x61pprove'` all become `approve`). Command substitutions and backticks
 * are decoded and their bodies aggregated into the same stream (so split
 * fragments such as `$(printf lessons) $(printf approve)` are visible), and
 * their raw bodies are also kept for recursive scanning. Parameter expansions
 * (`${...}`) never discard literal content: defaults, alternatives, error
 * words, and pattern/replacement parts are decoded and scanned, while the
 * expansion site itself becomes a word-separator/dynamic marker (so
 * `$IFS`/`${IFS}` split words and `${VAR:-lessons}` preserves `lessons`).
 * Unquoted globs (`*`, `?`, `[...]`), extglobs, brace expansion, and process
 * substitution all mark the stream dynamic.
 */
function decodeShellForScan(
  command: string,
  parameterExpansion = false,
  depth = 0,
): DecodedShellScan {
  let text = "";
  let unquoted = "";
  let dynamic = false;
  let clobber = false;
  const nested: string[] = [];
  let index = 0;

  const appendPlain = (value: string): void => {
    text += value;
    unquoted += value;
  };

  const appendFragment = (fragment: DecodedShellScan): void => {
    text += ` ${fragment.text} `;
    if (fragment.dynamic) dynamic = true;
    if (fragment.clobber) clobber = true;
    for (const item of fragment.nested) nested.push(item);
  };

  const decodeFragment = (content: string, nestedParameterExpansion = false): DecodedShellScan => {
    if (depth >= MAX_DECODE_DEPTH) {
      // Fail closed on pathological nesting without risking stack exhaustion:
      // keep raw content in the scan stream and mark the stream dynamic.
      return { text: content, dynamic: true, clobber: false, nested: [] };
    }
    return decodeShellForScan(content, nestedParameterExpansion, depth + 1);
  };

  const handleDollarExpansion = (at: number): number => {
    dynamic = true;
    if (command[at + 1] === "{") {
      const extracted = extractBraceExpansion(command, at + 2);
      if (extracted) {
        appendFragment(decodeFragment(extracted.content, true));
        return extracted.nextIndex;
      }
      text += " ";
      return at + 2;
    }
    const name = readDollarExpansionName(command, at);
    text += ` ${name} `;
    return at + 1 + name.length;
  };

  while (index < command.length) {
    const char = command[index] as string;

    if (char === "\\" && command[index + 1] === "\n") {
      index += 2;
      continue;
    }
    if (char === "\\" && command[index + 1] === "\r" && command[index + 2] === "\n") {
      index += 3;
      continue;
    }
    if (char === "\n" || char === "\r") {
      appendPlain(" ");
      index += 1;
      continue;
    }
    if (char === "\\") {
      if (index + 1 < command.length) {
        appendPlain(command[index + 1] as string);
        index += 2;
      } else {
        index += 1;
      }
      continue;
    }
    if ((char === "<" || char === ">") && command[index + 1] === "(") {
      // Process substitution: inner text is scanned linearly, and the
      // construct is dynamic because its operand is produced at runtime.
      dynamic = true;
      appendPlain(" ");
      index += 1;
      continue;
    }
    if (
      (char === "@" || char === "*" || char === "+" || char === "?" || char === "!")
      && command[index + 1] === "("
    ) {
      // Extglob pattern: alternatives can encode action words.
      dynamic = true;
      appendPlain(" ");
      index += 1;
      continue;
    }
    if (char === ">" && command[index + 1] === "|") {
      // Clobber redirection: the adversary showed it can split team args in
      // positional parsers, so fail closed when it accompanies a team token.
      clobber = true;
      appendPlain(" ");
      index += 2;
      continue;
    }
    if (";|&()<>".includes(char)) {
      appendPlain(" ");
      index += 1;
      continue;
    }
    if (
      !parameterExpansion
      && char === "#"
      && (index === 0 || /[\s;|&(]/.test(command[index - 1] as string))
    ) {
      while (index < command.length && command[index] !== "\n") index += 1;
      continue;
    }
    if (char === "'") {
      index += 1;
      let content = "";
      while (index < command.length && command[index] !== "'") {
        content += command[index];
        index += 1;
      }
      if (index < command.length) index += 1;
      text += content;
      if (/[$`\\=]/.test(content)) nested.push(content);
      continue;
    }
    if (char === "\"") {
      index += 1;
      while (index < command.length && command[index] !== "\"") {
        const inner = command[index] as string;
        if (inner === "\\") {
          const next = command[index + 1];
          if (next === "\n") {
            index += 2;
            continue;
          }
          if (next === "\r" && command[index + 2] === "\n") {
            index += 3;
            continue;
          }
          if (next === "\"" || next === "\\" || next === "$" || next === "`") {
            text += next;
            index += 2;
            continue;
          }
          text += inner;
          index += 1;
          continue;
        }
        if (inner === "$" && command[index + 1] === "(") {
          dynamic = true;
          const extracted = extractCommandSubstitution(command, index + 2);
          if (extracted) {
            if (extracted.content.length > 0) {
              appendFragment(decodeFragment(extracted.content));
            } else {
              text += " ";
            }
            index = extracted.nextIndex;
            continue;
          }
        }
        if (inner === "`") {
          dynamic = true;
          const extracted = extractBacktick(command, index + 1);
          if (extracted) {
            if (extracted.content.length > 0) {
              appendFragment(decodeFragment(extracted.content));
            } else {
              text += " ";
            }
            index = extracted.nextIndex;
            continue;
          }
        }
        if (inner === "$" && isDynamicDollarStart(command, index)) {
          index = handleDollarExpansion(index);
          continue;
        }
        text += inner;
        index += 1;
      }
      if (index < command.length) index += 1;
      continue;
    }
    if (char === "$" && command[index + 1] === "'") {
      const decoded = decodeAnsiCQuoted(command, index + 2);
      text += decoded.value;
      if (/[$`\\]/.test(decoded.value)) nested.push(decoded.value);
      index = decoded.nextIndex;
      continue;
    }
    if (char === "$" && command[index + 1] === "\"") {
      // Locale translation quotes behave like double quotes.
      index += 1;
      continue;
    }
    if (char === "$" && command[index + 1] === "(") {
      dynamic = true;
      const extracted = extractCommandSubstitution(command, index + 2);
      if (extracted) {
        if (extracted.content.length > 0) {
          appendFragment(decodeFragment(extracted.content));
        } else {
          text += " ";
        }
        index = extracted.nextIndex;
        continue;
      }
      appendPlain(" ");
      index += 2;
      continue;
    }
    if (char === "`") {
      dynamic = true;
      const extracted = extractBacktick(command, index + 1);
      if (extracted) {
        if (extracted.content.length > 0) {
          appendFragment(decodeFragment(extracted.content));
        } else {
          text += " ";
        }
        index = extracted.nextIndex;
        continue;
      }
      appendPlain(" ");
      index += 1;
      continue;
    }
    if (char === "$" && isDynamicDollarStart(command, index)) {
      index = handleDollarExpansion(index);
      continue;
    }
    if (parameterExpansion && PARAM_EXPANSION_SEPARATORS.has(char)) {
      // Parameter-expansion variable/operator punctuation separates literal
      // default/pattern/replacement words (`${VAR:-lessons}` -> `VAR`, `lessons`).
      appendPlain(" ");
      index += 1;
      continue;
    }
    if (char === "*" || char === "?") {
      dynamic = true;
      appendPlain(char);
      index += 1;
      continue;
    }
    if (char === "[") {
      if (/^\[[^\]\s]+\]/.test(command.slice(index))) dynamic = true;
      appendPlain(char);
      index += 1;
      continue;
    }
    appendPlain(char);
    index += 1;
  }

  if (BRACE_EXPANSION_PATTERN.test(unquoted)) dynamic = true;
  return { text, dynamic, clobber, nested };
}

const PARAM_EXPANSION_SEPARATORS = new Set([":", "=", "+", "-", "?", "#", "%", "/", "^", ",", "!", "@"]);

function isDynamicDollarStart(command: string, index: number): boolean {
  const next = command[index + 1];
  if (next === undefined) return false;
  if (next === "'" || next === "\"" || next === "(") return false;
  return /[A-Za-z0-9_{@*#?$!-]/.test(next);
}

/**
 * Find the matching `}` for a `${...}` expansion starting just after `${`.
 * Respects backslash escapes, quoted spans, nested `${...}`, and command
 * substitutions so a `}` inside a default/substitution does not end the
 * expansion early.
 */
function extractBraceExpansion(
  command: string,
  start: number,
): { readonly content: string; readonly nextIndex: number } | undefined {
  let depth = 1;
  let cursor = start;
  while (cursor < command.length) {
    const ch = command[cursor] as string;
    if (ch === "\\") {
      cursor += 2;
      continue;
    }
    if (ch === "'") {
      cursor += 1;
      while (cursor < command.length && command[cursor] !== "'") cursor += 1;
      if (cursor < command.length) cursor += 1;
      continue;
    }
    if (ch === "\"") {
      cursor += 1;
      while (cursor < command.length && command[cursor] !== "\"") {
        if (command[cursor] === "\\") cursor += 1;
        cursor += 1;
      }
      if (cursor < command.length) cursor += 1;
      continue;
    }
    if (ch === "$" && command[cursor + 1] === "(") {
      const sub = extractCommandSubstitution(command, cursor + 2);
      if (sub) {
        cursor = sub.nextIndex;
        continue;
      }
    }
    if (ch === "$" && command[cursor + 1] === "{") {
      depth += 1;
      cursor += 2;
      continue;
    }
    if (ch === "{") {
      depth += 1;
      cursor += 1;
      continue;
    }
    if (ch === "}") {
      depth -= 1;
      if (depth === 0) return { content: command.slice(start, cursor), nextIndex: cursor + 1 };
      cursor += 1;
      continue;
    }
    cursor += 1;
  }
  return undefined;
}

function readDollarExpansionName(command: string, index: number): string {
  const next = command[index + 1];
  if (next === undefined) return "$";
  if (next >= "0" && next <= "9") {
    let cursor = index + 2;
    while (cursor < command.length && command[cursor] >= "0" && command[cursor] <= "9") cursor += 1;
    return command.slice(index + 1, cursor);
  }
  if (/[A-Za-z_]/.test(next)) {
    let cursor = index + 2;
    while (cursor < command.length && /[A-Za-z0-9_]/.test(command[cursor] as string)) cursor += 1;
    return command.slice(index + 1, cursor);
  }
  return next;
}

function tokenHasDynamicSyntax(token: string): boolean {
  return /[$`*?[\]]/.test(token);
}

/**
 * Primary fail-closed defense: scan the decoded token stream for mutating CLI
 * action sequences anywhere in the command, fail closed on non-literal action
 * tokens after `lessons`/`prompts`, fail closed on dynamic expansion
 * co-occurring with `lessons`/`prompts` (or an action token), and recursively
 * scan nested script/quote bodies.
 */
function scanDecodedMutation(
  command: string,
  depth: number,
): BlockedApprovalInvocation | undefined {
  if (depth > MAX_DECODE_DEPTH || command.trim().length === 0) return undefined;
  const decoded = decodeShellForScan(command);
  const reconstructed = reconstructAssignments(command);
  const tokens = [
    ...decoded.text.split(DECODED_TOKEN_SPLIT).filter((token) => token.length > 0),
    ...reconstructed.split(DECODED_TOKEN_SPLIT).filter((token) => token.length > 0),
  ];

  let hasLessons = false;
  let hasPrompts = false;
  let lessonAction: string | undefined;
  let promptAction: string | undefined;
  let anyAction: string | undefined;
  let mentionsTeam = false;
  for (const token of tokens) {
    if (token === "lessons") hasLessons = true;
    else if (token === "prompts") hasPrompts = true;
    if (isTeamMentionToken(token)) mentionsTeam = true;
    if (!LESSON_MUTATING_ACTIONS.has(token)) continue;
    anyAction ??= token;
    lessonAction ??= token;
    if (PROMPT_MUTATING_ACTIONS.has(token) && promptAction === undefined) {
      promptAction = token;
    }
  }

  if (hasLessons && lessonAction !== undefined) {
    return {
      group: "lessons",
      action: lessonAction,
      phrase: `team lessons ${lessonAction}`,
      executable: "team",
    };
  }
  if (hasPrompts && promptAction !== undefined) {
    return {
      group: "prompts",
      action: promptAction,
      phrase: `team prompts ${promptAction}`,
      executable: "team",
    };
  }

  // Non-literal tokens (globs, brackets, unresolved `$`/backtick fragments)
  // in the action position after `lessons`/`prompts` fail closed.
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] as string;
    if (token !== "lessons" && token !== "prompts") continue;
    let cursor = i + 1;
    while (cursor < tokens.length) {
      const candidate = tokens[cursor] as string;
      if (candidate === "--") {
        cursor += 1;
        continue;
      }
      if (candidate.startsWith("-") && candidate.length > 1) {
        const equals = candidate.indexOf("=");
        const flag = equals >= 0 ? candidate.slice(0, equals) : candidate;
        cursor += equals < 0 && TEAM_VALUE_FLAGS.has(flag) ? 2 : 1;
        continue;
      }
      break;
    }
    const actionToken = tokens[cursor];
    if (actionToken !== undefined && tokenHasDynamicSyntax(actionToken)) {
      return {
        group: token === "lessons" ? "lessons" : "prompts",
        action: "dynamic",
        phrase: `team approval via dynamic action token (${token})`,
        executable: "team",
      };
    }
  }

  if (decoded.dynamic && (hasLessons || hasPrompts || anyAction !== undefined)) {
    const group: ApprovalTargetGroup = hasPrompts && !hasLessons ? "prompts" : "lessons";
    return {
      group,
      action: "dynamic",
      phrase: `team approval via dynamic expansion (${group})`,
      executable: "team",
    };
  }
  // Wave G10 fail-closed: a package-runner invocation (`npx`, `bunx`,
  // `bun x`, `npm exec`, `pnpm exec/dlx`, `yarn exec/dlx`, ...) combined with
  // ANY dynamic/expansion/assignment/function/glob/substitution construct
  // fails closed without needing to recognize the package name. Simple literal
  // package-runner read-only forms stay allowed; dynamic read-only fails closed.
  if (
    hasPackageRunnerInvocation(command)
    && (
      decoded.dynamic
      || hasAssignmentConstruct(command)
      || hasFunctionDefinition(command)
    )
  ) {
    return {
      group: "lessons",
      action: "dynamic",
      phrase: "team approval via dynamic package-runner invocation",
      executable: "team",
    };
  }
  // Wave G8a fail-closed: a team CLI mention combined with any construct that
  // can hide or compose arguments (expansions, substitutions, globs,
  // assignments, or an in-command function definition) blocks even when the
  // mutation words are not statically reconstructable.
  if (
    mentionsTeam
    && (
      decoded.dynamic
      || hasAssignmentConstruct(command)
      || hasFunctionDefinition(command)
    )
  ) {
    return {
      group: "lessons",
      action: "dynamic",
      phrase: "team approval via dynamic, assignment, or function construct",
      executable: "team",
    };
  }
  if (
    decoded.clobber
    && tokens.some((token) => isTeamMentionToken(token))
  ) {
    return {
      group: "lessons",
      action: "redirection",
      phrase: "team approval (clobber redirection hides arguments)",
      executable: "team",
    };
  }
  for (const nestedScript of decoded.nested) {
    const match = scanDecodedMutation(nestedScript, depth + 1);
    if (match) return match;
  }
  return undefined;
}

/**
 * Reconstruct simple literal shell assignments from the raw command and expand
 * them into subsequent words, so values split across distinct variables,
 * `=`/`+=` updates, quoted/unquoted fragments, concatenations, unset/default
 * parameter expansions, and literal command substitutions (for example
 * `P=open; Q=code-delivery-team; npx "$P$Q@0.5.0" ...`, `a=l; a+=essons`, or
 * `x=$(printf l)essons`) participate in the mutation scan as whole words.
 * Non-literal RHS values drop the variable from the literal map; unresolved
 * words remain covered by the fail-closed dynamic-construct rules.
 */
interface ReconstructionState {
  readonly env: Map<string, string>;
  readonly arrays: Map<string, string[]>;
  readonly positionals: string[];
}

function applyAssignment(word: string, state: ReconstructionState, output: string[]): void {
  const assignment = /^([A-Za-z_][A-Za-z0-9_]*)(\+?=)([\s\S]*)$/.exec(word);
  if (!assignment) return;
  const name = assignment[1] as string;
  const operator = assignment[2] as string;
  const rhs = assignment[3] as string;
  if (rhs.length === 0) {
    if (operator === "=") state.env.set(name, "");
    return;
  }
  if (rhs.startsWith("(")) {
    state.env.delete(name);
    state.arrays.delete(name);
    return;
  }
  const expanded = expandWordWithEnv(rhs, state);
  if (expanded.complete) {
    const value = operator === "+=" ? `${state.env.get(name) ?? ""}${expanded.value}` : expanded.value;
    state.env.set(name, value);
    output.push(value);
  } else {
    state.env.delete(name);
  }
}

function applySetBuiltin(rest: readonly string[], state: ReconstructionState): boolean {
  const separator = rest.indexOf("--");
  if (separator < 0) return false;
  const expanded: string[] = [];
  for (const item of rest.slice(separator + 1)) {
    const result = expandWordWithEnv(item, state);
    if (!result.complete) {
      state.positionals.length = 0;
      return true;
    }
    expanded.push(result.value);
  }
  state.positionals.length = 0;
  state.positionals.push(...expanded);
  return true;
}

function applyPrintfBuiltin(rest: readonly string[], state: ReconstructionState): boolean {
  let target: string | undefined;
  const words: string[] = [];
  for (let index = 0; index < rest.length; index += 1) {
    const word = rest[index] as string;
    if (target === undefined && word === "-v") {
      const name = rest[index + 1];
      if (name !== undefined && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        target = name;
        index += 1;
        continue;
      }
    }
    if (target === undefined && /^-v[A-Za-z_][A-Za-z0-9_]*$/.test(word)) {
      target = word.slice(2);
      continue;
    }
    words.push(word);
  }
  if (target === undefined) return false;
  const expanded: string[] = [];
  for (const word of words) {
    const result = expandWordWithEnv(word, state);
    if (!result.complete) {
      state.env.delete(target);
      return true;
    }
    expanded.push(result.value);
  }
  const value = evaluatePrintf(expanded);
  if (value === undefined) state.env.delete(target);
  else state.env.set(target, value);
  return true;
}

function parseReadTargets(args: readonly string[]): { readonly names: string[]; readonly arrayName?: string } {
  const names: string[] = [];
  let arrayName: string | undefined;
  let index = 0;
  while (index < args.length) {
    const word = args[index] as string;
    if (word === "--") {
      index += 1;
      continue;
    }
    if (word === "-a") {
      arrayName = args[index + 1];
      index += 2;
      continue;
    }
    if (/^-[a-zA-Z]*a$/.test(word)) {
      arrayName = args[index + 1];
      index += 2;
      continue;
    }
    if (/^-(?:d|n|N|p|t|u|i)$/.test(word)) {
      index += 2;
      continue;
    }
    if (word.startsWith("-") && word.length > 1) {
      index += 1;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(word)) names.push(word);
    index += 1;
  }
  return arrayName === undefined ? { names } : { names, arrayName };
}

function assignReadFields(
  targets: { readonly names: string[]; readonly arrayName?: string },
  fields: readonly string[],
  state: ReconstructionState,
): void {
  if (targets.arrayName !== undefined) {
    state.env.delete(targets.arrayName);
    state.arrays.set(targets.arrayName, [...fields]);
    return;
  }
  const { names } = targets;
  for (let index = 0; index < names.length; index += 1) {
    const name = names[index] as string;
    if (index === names.length - 1) {
      state.env.set(name, fields.slice(index).join(" "));
    } else {
      state.env.set(name, fields[index] ?? "");
    }
  }
}

function applyReadBuiltin(rest: readonly string[], state: ReconstructionState): boolean {
  let inputWord: string | undefined;
  const readArgs: string[] = [];
  let heredoc = false;
  for (let index = 0; index < rest.length; index += 1) {
    const word = rest[index] as string;
    if (/^\d*<<<$/.test(word)) {
      inputWord = rest[index + 1];
      break;
    }
    if (/^\d*<<</.test(word)) {
      inputWord = word.replace(/^\d*<<</, "");
      break;
    }
    if (/^\d*<<-?/.test(word)) {
      heredoc = true;
      break;
    }
    readArgs.push(word);
  }
  if (heredoc) return true;
  if (inputWord === undefined) return false;
  const expanded = expandWordWithEnv(inputWord, state);
  const targets = parseReadTargets(readArgs);
  if (!expanded.complete) {
    if (targets.arrayName !== undefined) state.arrays.delete(targets.arrayName);
    for (const name of targets.names) state.env.delete(name);
    return true;
  }
  const fields = expanded.value.trim().split(/\s+/).filter((field) => field.length > 0);
  assignReadFields(targets, fields, state);
  return true;
}

function collectArrayAssignments(command: string, state: ReconstructionState): void {
  const pattern = /(?:^|[;\n&|])\s*(?:(?:declare|typeset|local|readonly)\s+(?:-[A-Za-z]+\s+)*)?([A-Za-z_][A-Za-z0-9_]*)=\(([^()]*)\)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(command)) !== null) {
    const name = match[1] as string;
    const content = match[2] as string;
    const inner = lexShell(content);
    const items: string[] = [];
    let complete = true;
    for (const rawWords of splitCommandSegments(inner.tokens)) {
      for (const word of rawWords) {
        const expanded = expandWordWithEnv(word, state);
        if (!expanded.complete) {
          complete = false;
          break;
        }
        items.push(expanded.value);
      }
      if (!complete) break;
    }
    if (complete) state.arrays.set(name, items);
    else state.arrays.delete(name);
  }
}

function collectHeredocReads(command: string, state: ReconstructionState): void {
  const pattern = /(?:^|[;\n])[ \t]*read[ \t]+([^\n<]*?)<<-?[ \t]*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?[^\n]*\r?\n([\s\S]*?)\r?\n\2(?:\r?\n|$)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(command)) !== null) {
    const readArgs = (match[1] as string).trim().split(/\s+/).filter((word) => word.length > 0);
    const body = match[3] as string;
    const firstLine = body.split(/\r?\n/)[0] ?? "";
    if (/\$|`/.test(firstLine)) continue;
    const fields = firstLine.trim().split(/\s+/).filter((field) => field.length > 0);
    assignReadFields(parseReadTargets(readArgs), fields, state);
  }
}

function reconstructAssignments(command: string): string {
  const state: ReconstructionState = {
    env: new Map<string, string>(),
    arrays: new Map<string, string[]>(),
    positionals: [],
  };
  const output: string[] = [];
  collectArrayAssignments(command, state);
  collectHeredocReads(command, state);
  const segments = splitCommandSegments(lexShell(command).tokens);
  for (const rawWords of segments) {
    const words = stripRedirections(rawWords);
    let index = 0;
    while (index < words.length) {
      const word = words[index] as string;
      if (LEADING_KEYWORDS.has(word) || ASSIGNMENT_DECLARATORS.has(word)) {
        index += 1;
        continue;
      }
      if (executableName(word) === "env") {
        index += 1;
        while (index < words.length) {
          const flag = words[index] as string;
          if (!flag.startsWith("-")) break;
          if (flag === "--") {
            index += 1;
            break;
          }
          index += flag === "-u" || flag === "-C" || flag === "--unset" || flag === "--chdir" ? 2 : 1;
        }
        continue;
      }
      if (isAssignment(word)) {
        applyAssignment(word, state, output);
        index += 1;
        continue;
      }
      break;
    }
    if (index >= words.length) continue;
    const first = words[index] as string;
    const rest = words.slice(index + 1);
    if (first === "set" && applySetBuiltin(rest, state)) continue;
    if (first === "printf" && applyPrintfBuiltin(rest, state)) continue;
    if (first === "read" && applyReadBuiltin(rest, state)) continue;
    for (; index < words.length; index += 1) {
      const expanded = expandWordWithEnv(words[index] as string, state);
      if (expanded.value.length > 0) output.push(expanded.value);
    }
  }
  return output.join(" ");
}

/**
 * Expand literal variable references, positional parameters, array elements,
 * substring slicing, parameter-expansion defaults/alternatives, and literal
 * command substitutions inside one lexed shell word.
 */
function expandWordWithEnv(
  word: string,
  state: ReconstructionState,
): { readonly value: string; readonly complete: boolean } {
  let value = "";
  let complete = true;
  let index = 0;
  while (index < word.length) {
    const char = word[index] as string;
    if (char === "$" && word[index + 1] === "(") {
      const extracted = extractCommandSubstitution(word, index + 2);
      if (extracted) {
        const literal = evaluateLiteralSubstitution(extracted.content, state);
        if (literal === undefined) complete = false;
        else value += literal;
        index = extracted.nextIndex;
        continue;
      }
    }
    if (char === "`") {
      const extracted = extractBacktick(word, index + 1);
      if (extracted) {
        const literal = evaluateLiteralSubstitution(extracted.content, state);
        if (literal === undefined) complete = false;
        else value += literal;
        index = extracted.nextIndex;
        continue;
      }
    }
    if (char === "$" && word[index + 1] === "{") {
      const extracted = extractBraceExpansion(word, index + 2);
      if (extracted) {
        const expansion = expandBraceParameter(extracted.content, state);
        if (expansion === undefined) complete = false;
        else value += expansion;
        index = extracted.nextIndex;
        continue;
      }
    }
    if (char === "$" && isDynamicDollarStart(word, index)) {
      const name = readDollarExpansionName(word, index);
      if (/^\d+$/.test(name)) {
        value += state.positionals[Number(name) - 1] ?? "";
      } else if (name === "@" || name === "*") {
        value += state.positionals.join(" ");
      } else if (name === "#") {
        value += String(state.positionals.length);
      } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        // Unset/unknown variables expand to empty for composition purposes;
        // runtime-dependent values are still covered by fail-closed dynamic rules.
        value += state.env.get(name) ?? "";
      } else {
        complete = false;
      }
      index += 1 + name.length;
      continue;
    }
    if (char === "$") {
      complete = false;
      index += 1;
      continue;
    }
    value += char;
    index += 1;
  }
  return { value, complete };
}

function expandBraceParameter(
  content: string,
  state: ReconstructionState,
): string | undefined {
  const arrayMatch = /^([A-Za-z_][A-Za-z0-9_]*)\[(-?\d+|\*|@)\]$/.exec(content);
  if (arrayMatch) {
    const name = arrayMatch[1] as string;
    const selector = arrayMatch[2] as string;
    const items = state.arrays.get(name);
    if (items === undefined) return "";
    if (selector === "@" || selector === "*") return items.join(" ");
    const rawIndex = Number(selector);
    const itemIndex = rawIndex < 0 ? items.length + rawIndex : rawIndex;
    return items[itemIndex] ?? "";
  }
  if (/^\d+$/.test(content)) return state.positionals[Number(content) - 1] ?? "";
  if (content === "@" || content === "*") return state.positionals.join(" ");
  if (content === "#") return String(state.positionals.length);
  const substring = /^([A-Za-z_][A-Za-z0-9_]*):(-?\d+)(?::(-?\d+))?$/.exec(content);
  if (substring) {
    const value = state.env.get(substring[1] as string) ?? "";
    let offset = Number(substring[2]);
    const length = substring[3] === undefined ? undefined : Number(substring[3]);
    if (offset < 0) offset = Math.max(value.length + offset, 0);
    if (length === undefined) return value.slice(offset);
    if (length < 0) return value.slice(offset, Math.max(value.length + length, offset));
    return value.slice(offset, offset + length);
  }
  const match = /^([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-=+?])([\s\S]*))?$/.exec(content);
  if (!match) return undefined;
  const name = match[1] as string;
  const operator = match[2];
  const operand = match[3] ?? "";
  const assigned = state.env.get(name);
  if (operator === undefined) return assigned ?? "";
  const isSet = assigned !== undefined;
  const isNonEmpty = assigned !== undefined && assigned.length > 0;
  switch (operator) {
    case ":-":
    case "-":
    case ":=":
    case "=": {
      const useValue = operator.startsWith(":") ? isNonEmpty : isSet;
      if (useValue) return assigned;
      const expanded = expandWordWithEnv(operand, state);
      return expanded.complete ? expanded.value : undefined;
    }
    case ":+":
    case "+": {
      const useValue = operator.startsWith(":") ? isNonEmpty : isSet;
      if (!useValue) return "";
      const expanded = expandWordWithEnv(operand, state);
      return expanded.complete ? expanded.value : undefined;
    }
    case ":?":
    case "?":
      return isSet ? assigned : undefined;
    default:
      return undefined;
  }
}

/**
 * Evaluate a command substitution body only when it is a fully literal
 * `printf`/`echo` invocation (`$(printf l)`, `$(printf '%s' lessons)`).
 * Anything opaque returns `undefined` and fails closed via dynamic rules.
 */
function evaluateLiteralSubstitution(
  content: string,
  state: ReconstructionState,
): string | undefined {
  const inner = lexShell(content);
  if (inner.substitutions.length > 0) return undefined;
  const segments = splitCommandSegments(inner.tokens);
  if (segments.length !== 1) return undefined;
  const words = stripRedirections(segments[0] as string[]);
  if (words.length === 0) return "";
  const name = executableName(words[0] as string);
  const expanded: string[] = [];
  for (const arg of words.slice(1)) {
    const result = expandWordWithEnv(arg, state);
    if (!result.complete) return undefined;
    expanded.push(result.value);
  }
  if (name === "echo") return expanded.join(" ");
  if (name === "printf") return evaluatePrintf(expanded);
  return undefined;
}

function evaluatePrintf(args: readonly string[]): string | undefined {
  if (args.length === 0) return "";
  const format = args[0] as string;
  const values = args.slice(1);
  if (/\\/.test(format)) return undefined;
  let hasDirective = false;
  for (let index = 0; index < format.length; index += 1) {
    if (format[index] !== "%") continue;
    const next = format[index + 1];
    if (next === "%") {
      index += 1;
      continue;
    }
    if (next === "s" || next === "b" || next === "d" || next === "i") {
      hasDirective = true;
      index += 1;
      continue;
    }
    return undefined;
  }
  let output = "";
  if (!hasDirective) {
    output = format.replace(/%%/g, "%");
    return values.length === 0 ? output : output + values.join("");
  }
  let valueIndex = 0;
  let guard = 0;
  do {
    guard += 1;
    if (guard > 64) return undefined;
    for (let index = 0; index < format.length; index += 1) {
      const char = format[index] as string;
      if (char !== "%") {
        output += char;
        continue;
      }
      const next = format[index + 1];
      if (next === "%") {
        output += "%";
        index += 1;
        continue;
      }
      if (valueIndex < values.length) {
        output += values[valueIndex] as string;
        valueIndex += 1;
      }
      index += 1;
    }
  } while (valueIndex < values.length);
  return output;
}

function skipRunnerFlags(args: readonly string[], start = 0): number {
  let index = start;
  while (index < args.length) {
    const arg = args[index] as string;
    if (arg === "--") return index + 1;
    if (!arg.startsWith("-") || arg === "-") return index;
    const equals = arg.indexOf("=");
    const flag = equals >= 0 ? arg.slice(0, equals) : arg;
    index += PACKAGE_RUNNER_VALUE_FLAGS.has(flag) && equals < 0 ? 2 : 1;
  }
  return index;
}

/**
 * Wave G10: true when any command segment invokes a remote/dynamic package
 * runner (`npx`, `bunx`, `bun x`, `npm exec`/`x`, `pnpm exec`/`x`/`dlx`,
 * `yarn exec`/`x`/`dlx`, including through env/sudo/wrapper prefixes).
 * Used to fail closed on dynamic package-runner commands regardless of
 * whether the package name is recognizable.
 */
function hasPackageRunnerInvocation(command: string): boolean {
  const segments = splitCommandSegments(lexShell(command).tokens);
  for (const rawWords of segments) {
    let words = stripRedirections(rawWords).filter((word) => word.length > 0);
    let guard = 0;
    while (words.length > 0 && guard < 32) {
      guard += 1;
      while (
        words.length > 0
        && (isAssignment(words[0] as string) || LEADING_KEYWORDS.has(words[0] as string))
      ) {
        words = words.slice(1);
      }
      if (words.length === 0) break;
      const name = executableName(words[0] as string);
      const rest = words.slice(1);
      if (name === "env") {
        let cursor = 0;
        while (cursor < rest.length) {
          const arg = rest[cursor] as string;
          if (arg === "--") {
            cursor += 1;
            break;
          }
          if (arg.startsWith("--")) {
            cursor += arg === "--unset" || arg === "--chdir" ? 2 : 1;
            continue;
          }
          if (arg.startsWith("-") && arg.length > 1) {
            cursor += arg === "-u" || arg === "-C" ? 2 : 1;
            continue;
          }
          if (isAssignment(arg)) {
            cursor += 1;
            continue;
          }
          break;
        }
        words = rest.slice(cursor);
        continue;
      }
      if (
        name === "command"
        || name === "builtin"
        || name === "nohup"
        || name === "time"
        || name === "setsid"
        || name === "caffeinate"
        || name === "busybox"
        || name === "nice"
        || name === "exec"
      ) {
        words = skipLeadingFlags(rest);
        continue;
      }
      if (name === "sudo" || name === "doas") {
        const shortChars = name === "sudo" ? SUDO_SHORT_VALUE_CHARS : DOAS_SHORT_VALUE_CHARS;
        let cursor = 0;
        while (cursor < rest.length) {
          const arg = rest[cursor] as string;
          if (arg === "--") {
            cursor += 1;
            break;
          }
          if (arg.startsWith("-")) {
            const equals = arg.indexOf("=");
            const flag = equals >= 0 ? arg.slice(0, equals) : arg;
            const shortValue = arg.length === 2 && shortChars.has(arg[1] as string);
            cursor += (SUDO_VALUE_FLAGS.has(flag) && equals < 0) || shortValue ? 2 : 1;
            continue;
          }
          if (isAssignment(arg)) {
            cursor += 1;
            continue;
          }
          break;
        }
        words = rest.slice(cursor);
        continue;
      }
      if (name === "npx" || name === "bunx") return true;
      if (name === "bun") {
        return rest[skipRunnerFlags(rest, 0)] === "x";
      }
      if (name === "npm" || name === "pnpm" || name === "yarn") {
        const sub = rest[skipRunnerFlags(rest, 0)];
        if (sub === "exec" || sub === "x" || sub === "dlx") return true;
        return false;
      }
      break;
    }
  }
  return false;
}

const ASSIGNMENT_TOKEN_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/;
const ASSIGNMENT_DECLARATORS = new Set(["export", "declare", "typeset", "readonly", "local"]);

/**
 * True when the shell command text contains an assignment or shell-builtin
 * composition construct in command/declarator position: `NAME=`, `NAME+=`,
 * array element assignments, `set --`, `printf -v`, `read` with a here-string
 * or here-document, and `declare`/`typeset` array or assignment forms.
 * Arguments such as `bun --define foo=bar` are not shell assignments and stay
 * allowed.
 */
function hasAssignmentConstruct(command: string): boolean {
  const segments = splitCommandSegments(lexShell(command).tokens);
  for (const rawWords of segments) {
    let index = 0;
    while (index < rawWords.length && LEADING_KEYWORDS.has(rawWords[index] as string)) index += 1;
    while (index < rawWords.length) {
      const word = rawWords[index] as string;
      if (ASSIGNMENT_TOKEN_PATTERN.test(word)) return true;
      if (word === "command" || word === "builtin") {
        index += 1;
        while (index < rawWords.length && (rawWords[index] as string).startsWith("-")) {
          if (rawWords[index] === "--") {
            index += 1;
            break;
          }
          index += 1;
        }
        continue;
      }
      if (word === "env") {
        index += 1;
        while (index < rawWords.length) {
          const flag = rawWords[index] as string;
          if (!flag.startsWith("-")) break;
          if (flag === "--") {
            index += 1;
            break;
          }
          index += flag === "-u" || flag === "-C" || flag === "--unset" || flag === "--chdir" ? 2 : 1;
        }
        continue;
      }
      break;
    }
    if (index >= rawWords.length) continue;
    const first = rawWords[index] as string;
    const rest = rawWords.slice(index + 1);
    if (first === "set" && rest.includes("--")) return true;
    if (first === "printf" && rest.some((word) => word === "-v" || /^-v./.test(word))) return true;
    if (first === "read" && rest.some((word) => /^\d*<<<?/.test(word))) return true;
    if (first === "declare" || first === "typeset") {
      if (rest.some((word) => /^-[A-Za-z]*[aA][A-Za-z]*$/.test(word))) return true;
      if (rest.some((word) => ASSIGNMENT_TOKEN_PATTERN.test(word))) return true;
    } else if (ASSIGNMENT_DECLARATORS.has(first)) {
      if (rest.some((word) => ASSIGNMENT_TOKEN_PATTERN.test(word))) return true;
    }
  }
  return false;
}

/** True when the command defines a shell function inline. */
function hasFunctionDefinition(command: string): boolean {
  return /(?:^|[;|&\s])(?:function\s+[A-Za-z_][A-Za-z0-9_]*|[A-Za-z_][A-Za-z0-9_]*\s*\(\s*\))\s*\{/.test(
    command,
  );
}

/** True when a decoded token could refer to the team CLI executable/script. */
function isTeamMentionToken(token: string): boolean {
  if (!token) return false;
  if (isTeamPackageSpec(token)) return true;
  if (isTeamScriptPath(token)) return true;
  const normalized = token.replace(/\\/g, "/");
  return /(^|\/)cli\/team(?:\.(?:ts|js|mjs|cjs|mts|cts|tsx|jsx))?$/.test(normalized);
}
