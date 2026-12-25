# OpenCode Delivery Team

[![CI](https://github.com/TamasGorgics/oc-delivery-team/actions/workflows/ci.yml/badge.svg)](https://github.com/TamasGorgics/oc-delivery-team/actions/workflows/ci.yml)

A software delivery team for OpenCode V2. One plugin registers nine role agents, phase-gated tools and hooks, a human CLI, a learning loop, optional Git worktrees, and a fixture-based eval harness.

The plugin is deliberately stack-agnostic. Project-specific build, test, lint, and run commands come from the Stack Profile, not from hardcoded language assumptions.

## Requirements

- OpenCode `2.2.0` (the verified host version)
- Bun `1.4.4` or newer for the plugin runtime and `team` CLI
- Git for optional worktree support and for `team_commit_docs` documentation commits

The plugin stores machine state in SQLite and human-readable artifacts under `.team/`.

## Install

The package is distributed from GitHub tags while it is pre-1.0. You do **not** need a local checkout, and you do not need to add the plugin to the project's `node_modules`.

### Project plugin

Add the package tag to the project's `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "github:TamasGorgics/oc-delivery-team#v0.5.0",
      "options": {
        "root": ".team",
        "maxLoops": 3
      }
    }
  ]
}
```

OpenCode installs the package into its plugin cache and resolves the tag. Every developer using the project gets the same plugin version without cloning this repository.

Pin the tag. To upgrade, change the tag to a newer release tag and restart OpenCode. Use the same tag everywhere below.

### Global plugin

If you want the plugin in every project, install it through OpenCode instead:

```sh
opencode plugin add 'github:TamasGorgics/oc-delivery-team#v0.5.0'
opencode plugin list
```

This writes the package entry to the global OpenCode config. Edit that entry to add plugin options if needed.

### Human CLI

The `team` CLI is a separate executable. Install it globally from the same GitHub tag:

```sh
npm install --global 'github:TamasGorgics/oc-delivery-team#v0.5.0'
team --help
```

Or run it one-off without a global install:

```sh
npx --yes --package 'github:TamasGorgics/oc-delivery-team#v0.5.0' team --help
```

Bun must be installed and available on `PATH` because the package entry and CLI are TypeScript. To upgrade the CLI, run the install command with the new tag.

## Quick start

1. Open the project in OpenCode.
2. Start a run from the lead agent:

   ```text
   /team Add a small health-check endpoint and cover it with the project's existing tests.
   ```

3. The lead moves through:

   `brainstorm -> spec -> plan -> implement -> test -> qa -> adversary -> docs -> retro -> done`

   By default, `qa` is a two-artifact review wave that also runs `adversary`; the separate `adversary` phase is skipped. Set `reviews.parallel:false` for the exact sequential `qa -> adversary` pipeline.

   The `spec` subagent owns both the `spec` and `plan` phases. The `plan` phase is verification-only when `plan.md` already exists; if it is missing, re-dispatch `spec`. The built-in read-only `plan` agent is not part of this team.

4. Approve `spec.md` when the lead asks. The spec gate requires both `STATUS: APPROVED` and a decision note recording human approval.
5. When the run finishes, inspect it with:

   ```sh
   team runs
   team report <run-id>
   ```

The first command writes a database at `.team/team.db`. Use `--root <dir>` to select a different data root or `--db <file>` to override the database path.

## Artifact paths

`team_start` returns the run's exact `artifact_dir`. The lead must pass that directory to every subagent. Artifact-writing roles write fully qualified paths such as:

```text
<artifact_dir>/brainstorm.md
<artifact_dir>/spec.md
```

A bare `brainstorm.md` in the project root is outside the run directory and is blocked by the gate. If a role cannot write its artifact, pass it the exact path and retry; do not use another role to persist it.

## Configuration

Plugin options are passed under the `options` object in `opencode.json`:

| Option | Default | Purpose |
|---|---|---|
| `root` | `.team` | Data root for the database, run artifacts, prompt approvals, proposals, and exports |
| `dbPath` | `<root>/team.db` | SQLite database path |
| `maxLoops` | `3` | Loop-review cap per phase and role before escalation |
| `maxInfraRetries` | `3` | Independent cap on corroborated infrastructure/auth retries per run before escalation |
| `reviews.parallel` | `true` | Run QA and adversary as one review wave in `qa` (default); requires both roles. Set `false` for the exact sequential `qa -> adversary` pipeline |
| `lessons.topN` | `8` | Maximum approved lessons considered per request |
| `lessons.budgetChars` | `4000` | Hard cap on injected lesson text |
| `stack.detect` | `true` | Detect the Stack Profile from project markers |
| `stack.overrides` | unset | Human-supplied Stack Profile overrides |
| `roles.disabled` | `[]` | Role ids to omit |
| `roles.colors` | `{}` | Per-role agent colors as six-digit hex values; invalid or unknown entries warn and use the default palette |
| `gating.enabled` | `true` | Enable phase and scope gates |
| `gating.strict` | `false` | Block tool calls that cannot be tied to an open run |
| `gating.editTools` | `["edit", "write", "patch"]` | Tools subject to edit gates |
| `gating.pathKeys` | unset | Per-tool input path-key overrides |
| `trace.captureInput` | `false` | Persist redacted tool inputs |
| `trace.previewChars` | `0` | Persist this many redacted output characters |
| `worktrees.enabled` | `false` | Allow `team_worktree` to create worktrees (the tool is always registered; creation is opt-in and requires Git) |
| `worktrees.baseDir` | `../.team-worktrees` | Base directory for Git worktrees |

### Role colors

Each role agent has a display color. The defaults are:

| Role | Color |
|---|---|
| `team-lead` | `#8B5CF6` |
| `researcher` | `#0EA5E9` |
| `spec` | `#2563EB` |
| `developer` | `#16A34A` |
| `tester` | `#CA8A04` |
| `qa` | `#DB2777` |
| `adversary` | `#DC2626` |
| `docs` | `#0D9488` |
| `retro` | `#EA580C` |

Override individual roles with `roles.colors`:

```json
{
  "plugins": [
    {
      "package": "github:TamasGorgics/oc-delivery-team#v0.5.0",
      "options": {
        "roles": {
          "colors": {
            "developer": "#123ABC",
            "docs": "#0F766E"
          }
        }
      }
    }
  ]
}
```

Values must be six-digit hex colors (`#RRGGBB`, case-insensitive). Unknown role ids, non-string or non-hex values, and a non-object `roles.colors` emit a configuration warning and fall back to the defaults; valid entries for other roles still apply. Colors are presentation metadata only: the plugin sets `Agent.Info.color` when it registers the agents, and no database or schema change is involved.

### Models

Every role inherits the OpenCode host model unless routing is configured. Model references use `provider/model` and optional variants. Presets in `evals/models/` use the same routing shape.

```json
{
  "plugins": [
    {
      "package": "opencode-delivery-team",
      "options": {
        "models": {
          "default": { "model": "provider/model-placeholder" },
          "tiers": {
            "reasoning": { "model": "provider/reasoning-placeholder" },
            "coding": { "model": "provider/coding-placeholder" },
            "fast": { "model": "provider/fast-placeholder" }
          },
          "roles": {
            "developer": { "model": "provider/developer-placeholder" }
          },
          "roleTier": {
            "researcher": "fast"
          },
          "params": {
            "developer": { "temperature": 0.1, "maxSteps": 120 }
          }
        }
      }
    }
  ]
}
```

These are placeholders. Use model references available in your OpenCode installation. Run `team models` after setup to inspect the resolved routing and any fallback warnings. The example's `maxSteps: 120` overrides the developer default budget of 100.

### Step budgets and continuation

Each role has a configured step budget. The defaults are:

| Role | Default steps |
|---|---:|
| `team-lead` | unlimited |
| `researcher` | 40 |
| `spec` | 40 |
| `developer` | 100 |
| `tester` | 50 |
| `qa` | 40 |
| `adversary` | 80 |
| `docs` | 40 |
| `retro` | 40 |

`team_status.step_budgets` and `team report` expose each role's configured budget with `stepsSource` (`default`, `config`, or `unlimited`) and its observed completed steps per run session. Observed steps are computed best-effort from existing `messages` rows, so missing rows read as 0 and never fail the status or report.

A warning surfaces when observed steps reach 80% (`0.8`) of a role's configured budget; nothing is emitted below the threshold and unlimited budgets cannot warn. When a role nears or reaches its budget, continue it with `team_loop` plus a focused re-dispatch that names the exact artifact path and the next narrow instruction. There is no runtime step-budget extension tool: budgets change only through `models.params.<role>.maxSteps` in plugin config followed by a reload or restart.

### Infrastructure and auth launch failures

Infrastructure/auth launch failures are classified with a strict allowlist (provider unavailable, auth denied, spawn/launch failure, rate limit, transport) and an explicit workflow denylist (test failures, failed-to-run-test phrases, test/spec expectation wording such as `test expects ...`, test-description wording such as `test rejects unauthorized`, `auth handles unauthorized`, `test fails when token is invalid`, `test ensures invalid token fails`, or `unit test expecting 401` (covering `rejects`/`handles`/`expects`/`ensures`/`fails` and reversed invalid-token wording), including invalid/expired/revoked/missing/bad token, credential, key, and API-key wording such as `test rejects invalid token` or `test rejects expired token`, assertion/syntax/type/stack errors and source-file `file:line[:column]` locations, gate failures, typecheck errors, loop-cap, policy blocks). Numeric HTTP codes require HTTP/status context (such as `HTTP 401`, `HTTP/1.1 403`, `status code 429`, `response code 502`, or `403 Forbidden`); bare numbers such as line numbers do not qualify. The stack-location guard is case-insensitive, requires a path-like prefix (slash-separated) or single-extension filename shape with an explicit source-file extension, and recognizes `at`-prefixed locations as well as single-line `in`/no-`at` path forms such as `... in src/app.ts:401`, `... in /path/file.py:12`, and `APP.TS:401`, while hostname-shaped tokens whose suffix is a source-like TLD (`sh`, `md`, `py`, `rs`, `pl`, `pm`, `ml`, `cc`) are excluded from the bare single-extension form. Network `host:port` endpoints—including multi-dot hostnames such as `api.example.com:443`, `api.example.sh:443`, `api.example.md:443` and single-label `api.sh:443`/`api.md:443`—are therefore handled as infrastructure, while path-like locations such as `src/app.ts:401:5`, `/path/file.py:12`, and `at app.ts:401` stay workflow failures. Explicit fetch/transport wording (`fetch failed` / `failed to fetch`) takes precedence over auth wording, so `TypeError: fetch failed` and `TypeError: Failed to fetch` classify as `transport_error` and `TypeError: fetch failed: invalid token` is a transport error rather than `auth_denied`, while generic `TypeError` errors (for example `TypeError: Cannot read properties of undefined` or `TypeError: network request failed`) remain workflow failures and `Failed to run tests: fetch failed` stays denied by the test-failure guard. The classifier remains a finite heuristic: unrecognized test-description phrasings can still be treated as infrastructure. Unknown text is treated as a workflow failure.

Stored `infrastructure.failure` event text, trace previews, and tool-call traces are bounded and share one redaction ruleset across every path (`redactText`, `previewText`, `redactSecrets`, `sanitizeFailureDetail`, and Tracer event/tool-call persistence): Cookie/Set-Cookie and Authorization/Proxy-Authorization headers; any secret-ish key whose word-boundary/camelCase tokenized name contains a secret indicator such as token, secret, key, credential, cookie, auth, or password/pwd, in quoted, unquoted, single-quoted, embedded, escaped, prefixed, CLI-flag, nested, or space-separated form, including camelCase and case-insensitive keys such as `accessToken`, `clientSecret`, `refreshToken`, `authToken`, `sessionToken`, `apiKey`, `privateKey`, `accessKeyId`, and `AccountKey` (for example `x-api-key`, `x-auth-token`, `x-amz-credential`, `x-cookie`, `"x api key"`, `accessToken=...`, `response {'clientSecret':'...'}`, `{"clientSecret":"..."}`, escaped `{\"clientSecret\":\"...\"}`, and `--accessToken ...`); curl `-u`/`-U`/`--user`/`--proxy-user` credentials including attached or mixed quoted values containing spaces; URL userinfo for every scheme (for example `https://`, `postgres://`, `redis://`, `mongodb://`, `git+ssh://`) while preserving scheme/host/path, redacting through the last `@` in the authority when a password contains multiple `@` characters; space- or `=`/`:`-separated secret CLI flags; key/value credentials; JSON secret keys, including JSON Unicode-escaped keys (for example `"api\u005fkey"`), embedded numeric secret values (for example `{"api_key":987654321}`) inside prose, single-quoted numeric JS secrets (for example `{'api_key':987654321}`), nested embedded JSON object/array values under secret keys (replaced wholesale, plain or escaped, failing closed on truncation), plural secret keys (`tokens`, `secrets`), and truncated `-----BEGIN ... PRIVATE KEY-----` blocks without an END marker; presigned URL/query signature parameters (`X-Amz-Signature`, `X-Goog-Signature`, `X-Amz-Credential`, `X-Amz-Security-Token`, `X-Goog-Credential`, `sig`, `signature`); and provider/API token shapes—Google API keys (`AIza...`) and OAuth (`ya29.`), Stripe-style `sk_live_`/`sk_test_`/`rk_live_`/`rk_test_` and webhook `whsec_`, `npm_`, GitLab `glpat-`/`gldt-`/`glrt-`, Hugging Face `hf_`, PyPI `pypi-`, Slack `xapp-`/`xox*`, SendGrid `SG.`, DigitalOcean `dop_v1_`, Linear `lin_api_`, Databricks `dapi`, GitHub `ghp_`/`github_pat_`, AWS `AKIA`/`ASIA`, Twilio `SK` hex, and Mailgun `key-` tokens—in every view above rather than only in failure details. A generic high-entropy token heuristic also redacts opaque long tokens (mixed-case/digit, long hex, or long alphanumeric strings, separator-segmented so paths/slugs are less likely to match). All of these paths delegate to the same shared ruleset across `redactText`, `previewText`, `redactSecrets`, `sanitizeFailureDetail`, and Tracer event/tool-call persistence. Host/plugin opaque IDs in recognized namespaces (`ses_`, `msg_`, `call_`, `prt_`, and similar host/plugin prefixes) and identifier metadata fields (`session_id`/`sessionID`, `message_id`, `parent_id`, `tool_call_id`, `part_id`, `id`, and similar correlation names) are preserved from the generic entropy heuristic, as is non-secret trace metadata such as `input_keys`, `input_tokens`, `monkey`, `author`, and `tool_name`; provider-prefix rules and secret-key rules still apply to those values. The heuristic is intentionally broad and may over-redact long opaque non-secret strings or identifiers outside those namespaces/metadata keys, secret-key matching also redacts a bare `session` key even though `session_id` is preserved, and tokens matching neither a listed prefix nor the heuristic can still pass through.

The plugin emits `infrastructure.failure` events from `session.execution.failed` ingestion and from `subagent`/`task` `execute.after` errors. Call `team_loop(reason=..., failure_kind="infrastructure")` only for those failures. A fresh, unconsumed corroborating event skips the workflow retry counter once and is consumed; corroboration is run-scoped (the earliest unconsumed `infrastructure.failure` event for the run is used, with no separate phase or time window), and absent, consumed, or unverified claims count as normal workflow retries with `corroborated: false`. Each corroborated retry increments a separate `infra_count`; up to `maxInfraRetries` (default `3`) corroborated retries are allowed. When that cap is reached, the next fresh corroborated attempt consumes the event, records `loop.exceeded`, and returns `ESCALATE_TO_HUMAN` without charging the workflow loop counter; responses report `infra_count`, `max_infra_retries`, and `infra_remaining`. Explicit workflow `team_loop` calls and `team_rewind` are always counted. No schema migration is required; persisted state and events remain compatible, and no `retry` session hook is registered.

## Worktrees

`team_worktree` is always registered; worktree creation is opt-in. Creation requires `worktrees.enabled: true` and a Git repository:

```json
{
  "plugins": [
    {
      "package": "opencode-delivery-team",
      "options": {
        "worktrees": {
          "enabled": true,
          "baseDir": "../.team-worktrees"
        }
      }
    }
  ]
}
```

Call `team_worktree` only for an isolated parallel task. When creation is enabled, the lead may dispatch independent developer tasks in parallel. Each developer calls `team_worktree` with the run id and a unique lowercase name, works only in the returned path, and commits its branch. The lead coordinates integration in the main checkout through a developer, reviews the result, and records a decision note.

If worktrees are disabled (the default), a call returns `worktrees_disabled`. In a non-Git project it returns `not_git_repository`; if the `git` executable is missing or unusable it returns `git_unavailable`. In all three cases, continue sequentially in the main checkout and do not retry the tool. Do not use `team_worktree` for sequential work.

All worktrees share the main repository's `.team/` database and run artifacts. Worktrees are never deleted automatically; `team runs` lists delivery-team worktrees for manual cleanup.

## Parallel review wave

The review wave is the default. After `test` passes, the run enters `qa` and the lead dispatches `qa` and `adversary` together, or sequentially when the host cannot run them together. The `adversary` phase is skipped:

```text
test -> qa (qa.md + adversary.md barrier) -> docs -> retro
```

The fixed phase list still contains `adversary`; the wave means both reviews happen while the run is in `qa`. No configuration is needed.

Set `reviews.parallel` to `false` for the exact sequential pipeline that shipped before the wave existed:

```json
{
  "plugins": [
    {
      "package": "opencode-delivery-team",
      "options": { "reviews": { "parallel": false } }
    }
  ]
}
```

With explicit `false`, the pipeline is `test -> qa -> adversary -> docs -> retro`; each gate requires only its own artifact (`qa.md`, then `adversary.md`); no `review.wave.*` event is written; no non-empty role loop rows are created; `review_wave` has `enabled: false` and empty `members`/`artifacts`; `team_rewind(to="adversary")` remains allowed; `team_loop(role="qa"|"adversary")` is rejected with `review_role_not_enabled`; and effective prompts equal the built-in role prompts with no `## Parallel review wave` section. This is the compatibility escape hatch, not a second feature mode.

When the wave is enabled (the default):

- After `test` passes, the run enters `qa`. The lead dispatches `qa` and `adversary` together, or sequentially when the host cannot run them together. QA writes only `qa.md` with `VERDICT: PASS`; adversary writes only `adversary.md` with an integer `BLOCKERS: 0`.
- The `qa` gate is a **barrier**. Both artifacts are checked in the fixed order `qa`, then `adversary`; a missing artifact or failing footer keeps the run in `qa`. A passing `qa.md` alone never advances the run. The denial names every failing member and artifact.
- When both pass, `team_advance` moves directly `qa -> docs`. The `adversary` phase is not entered; `docs` starts only after the barrier, and `retro` remains last.
- `team_status.review_wave` exposes `enabled`, `active`, `ready`, `phase`, `members[].gate`, `members[].loop`, `artifacts`, `started_at`, `generation`, `stale`, and `stale_members`; each member's `gate.freshness` and the sequential `gate.freshness` report the expected/found generation and why it was accepted or rejected. An active barrier is also the top-level `gate`, with a `members` array. `role_loops` appears only when per-role retry rows exist. The disabled `review_wave` shape is unchanged.
- Retry counters are per role: `team_loop` uses `(run, qa, qa)` and `(run, qa, adversary)`, so one reviewer can escalate without consuming the other's budget. Reviewers infer their role; a non-reviewer such as the lead must pass `role="qa"` or `role="adversary"`.
- `team_rewind(to="adversary")` is rejected with `review_wave_rewind_blocked` while the wave is enabled. A rewind to `qa` restarts the wave, increments the wave-level counter, preserves member counters, and emits `review.wave.started` with `cause: "rewind"`. Use `implement` for fixes.
- **Fallback:** if the host serializes child sessions or a reviewer fails to start, run the missing reviewer sequentially in the same `qa` phase. The barrier only checks artifact contents, so either completion order works and both artifacts are still required. This is the supported fallback.
- Lifecycle events `review.wave.started`, `review.wave.denied`, and `review.wave.completed` and a `## Review wave` section in `team report` record the wave. Loop lines gain a `[role]` suffix only for reviewer retries.

### Review artifact freshness

`qa.md` and `adversary.md` end with a `GENERATION: <n>` line in their footer. Generation is derived from `phase_transitions` with no schema migration and no HEAD or Git fingerprinting: in wave mode it is the number of `advance`/`rewind` entries into `qa`; in sequential mode it is the number of `advance`/`rewind` entries into the reviewing role's own phase (`start` rows never count).

- Reviewers write the current generation from `team_status.review_wave.generation` in a wave or `team_status.gate.freshness.expected` in sequential mode.
- An unmarked footer is accepted only at generation 1 (legacy tolerance). Invalid or mismatched markers fail at any generation, and from generation 2 a missing marker also fails. These rejections use the gate code `stale_review_artifact` and name the artifact plus expected versus found generation.
- On successful re-entry into a review phase, existing regular review artifacts are archived best-effort by copying them to `<run>/archive/<stem>.g<old>.md` (for example `archive/qa.g1.md`). The originals remain at `qa.md`/`adversary.md`, so the freshness gate rejects them until the reviewer rewrites them. A rewind that fails at the loop cap does not archive, and disabled reviewers' artifacts are never archived. Archive failures are reported as `archive_errors` on the transition response and never fail the transition.
- `team_status.review_wave` surfaces `stale`, `stale_members`, and per-member `gate.freshness`; sequential mode surfaces `gate.freshness`. Freshness fields include `expected`, `found`, `stale`, `accepted`, and `reason`.

If `qa` or `adversary` is listed in `roles.disabled`, setup emits one warning at `reviews.parallel` and treats the wave as disabled; sequential mode applies and no artifact is requested from the unregistered reviewer. Disabled review phases are skipped in both the default and explicit-`false` pipelines: with `adversary` disabled the advance is `test -> qa -> docs` and returns `skipped: ["adversary"]`; with `qa` disabled it is `test -> adversary -> docs`; with both disabled it is `test -> docs`. `team_status.next_action` names the skipped phases, and a run already sitting in a disabled review phase reports that no review artifact is required. `team_rewind` to a disabled review role is rejected with `review_role_disabled` before any state or loop change. Changing the option during an open run is unsupported — finish or restart the run before toggling it. An open run resumed after upgrading to `0.3.0` uses the new default; set `reviews.parallel:false` before reloading if you need the sequential pipeline.

Known limitations in `0.5.0`:

- Reviewer artifact ownership is prompt-level. The barrier verifies the two files' contents, not which agent wrote them, so run trusted agents and do not rely on the wave for review independence against a hostile or misconfigured writer.
- Concurrent duplicate `team_advance` calls can both apply the same stale `qa -> docs` transition. Let one advance finish before re-reading status and retrying.
- Host child-session overlap was verified in a two-session spike (~10.45s). Two-process shared-WAL safety and the sequential fallback are tested; provider rate limits or host scheduling can still serialize reviewers, in which case the fallback applies.
- `0.5.0` adds no schema migration; schema version remains 3. Upgrading from a pre-`0.2.0` database applies migration 3, which rebuilds the `loops` table. Back up `.team/team.db` first. Legacy loop rows whose `run_id` is missing from `runs` make the migration fail safely and roll back; clean them up before retrying.

## Documentation commits

The docs agent is verification-only: it has no shell permission (`shell: "deny"`), there is no config knob to enable one, and it must not claim to have run commands, tests, or builds. It edits documentation files with the edit/write tools and commits them through the first-class mechanical tool `team_commit_docs`. The docs role declares `team_commit_docs` in `toolNeeds`; the tool is permission- and phase-gated to the `docs` agent and the open run's `docs` phase, and other roles or phases are rejected before any Git command runs.

`team_commit_docs` accepts optional `run`, `message` (default `docs: update documentation`), and `paths`:

- With no `paths`, it commits every changed file that matches the run's Stack Profile docs globs (excluding the data/run root).
- Every path (explicit or discovered) is validated against the project root and docs globs. The data/run root (`.team` by default), non-docs paths, traversal (`..`), pathspec magic or glob characters, directories, symlink documentation paths (internal symlinks are rejected even when their target is inside the docs globs; pass the real target path instead), and symlink escapes are rejected before anything is staged.
- It uses argv-array Git commands (`git add -- ...`, `git commit -m ... -- ...`) and commits only the validated documentation paths. Unrelated staged or unstaged changes are left untouched, and a clean/no-op call returns `changed: false` without creating an empty commit.
- It only creates a local documentation commit: it never pushes, creates branches or pull requests, or invokes `gh`.
- Missing Git identity, a non-Git repository, unresolved conflicts, or invalid paths return actionable errors and create no commit. The docs agent records the blocker and reports it; the lead never runs Git on the docs agent's behalf.

## Background jobs and verification

The plugin ingests `session.shell.started` and `session.shell.ended` events (plus `session.deleted` for cleanup) and tracks open shell jobs for tester sessions or commands that match a Stack Profile test command. Command matching compares normalized tokens (whitespace, line continuations, common shell operators, and surrounding quotes are ignored) and matches when the test command's tokens appear contiguously anywhere in the shell command; it avoids substring matches inside a token, but commands that merely mention a test command (for example `echo`/`grep` arguments containing it) can still be tracked. Tracking is best-effort and depends on ingested events.

While a tracked job remains open, the test gate is blocked with `pending_background_jobs`. Open jobs are listed in `team_status.pending_jobs` and in the report's `## Pending background jobs` section. A matching `session.shell.ended` event clears the job; a genuine terminal `session.deleted` event ends the owning session and clears its jobs; and advancing the run to `done` clears tracked jobs. `session.idle` is a per-turn idle boundary, not session termination, so it does not clear jobs or mark a session ended (it is not subscribed). Jobs whose session has ended are ignored so a missed end event does not permanently deadlock the gate. To bound missed-event deadlocks, open jobs stop blocking once they are more than 60 minutes past `started_at`, even if no end event is observed; expiry is derived on read and emits no event. The tester and lead prompts prohibit backgrounding verification commands and require verification to run in the foreground.

## Human approvals

Human approval remains human-only: agents may propose lessons and complete prompt overrides, but they cannot approve them. The operator/agent obligation not to mutate lesson or prompt approvals is the primary boundary; the shell gate below is a fail-closed best-effort defense-in-depth guard, not a sandbox or absolute enforcement.

```sh
# Lessons
team lessons [--status proposed]
team lessons review [--run <id>] [--status <status>]
team lessons approve|reject|retire <id...>
team lessons approve|reject --run <run> [--yes]
team lessons export
team lessons stale

# Prompt overrides
team prompts list
team prompts diff <role.timestamp>
team prompts approve <role.timestamp>
team prompts reject <role.timestamp>
```

`team lessons review` is read-only and human-facing. It prints a compact plain-text table with columns `ID`, `ROLE`, `STACK`, `SOURCE RUN`, `STATUS`, `HITS`, and `TEXT`, optionally filtered by `--run` and `--status`. It is not exposed as an agent tool.

Mutating lesson commands remain human-only CLI operations:

- `approve`, `reject`, and `retire` accept one or more IDs (`<id...>`). A multi-ID batch is atomic: every ID and transition is validated before any write, and any error leaves the store unchanged. Single-ID JSON output keeps its prior shape; multi-ID output adds `count`, `changed_count`, and a `results` array.
- `approve --run <run>` and `reject --run <run>` target that run's pending (`proposed`) lessons. Without `--yes` they print a preview and mutate nothing; `--yes` applies the decision atomically. `retire` remains ID-only.
- `team report <run>` and `report/report.md` include a `## Pending Lesson Approvals` summary (placed after Notes) with the run-scoped pending (`proposed`) lessons: count, IDs, and one bullet per lesson (`Pending approvals: 0.` when none). `report.md` is regenerated when the run enters `retro` and again when it enters `done`; `team report <run>` renders the same section.
- Proposal duplicate detection compares same-role plus `*` lessons and rejects duplicates by Jaccard similarity `>= 0.8` or containment `>= 0.8` (with at least three tokens in the smaller set). The `duplicate_lesson` error includes the matched lesson, rule, and score; successful proposals may include non-blocking `near_matches` hints.
- Agent shell sessions are blocked from invoking mutating lesson or prompt approval commands with the shell gate denial code `cli_approval_blocked`. As recorded in the human-approved spec amendment on the best-effort approval boundary, human approval remains human-only procedurally and the operator/agent obligation not to mutate approvals is the primary boundary; the gate is a **fail-closed static decoded-shell scanner** and defense-in-depth guard—**not a sandbox or absolute enforcement**. It decodes the command (ANSI-C `$'...'` and locale `$"..."` quotes, backslash escapes and line continuations, quote removal and adjacent-fragment concatenation, and recursively scanned command-substitution/backtick bodies) and any decoded mention of a mutating CLI action sequence—`lessons` with `approve`/`reject`/`retire`, or `prompts` with `approve`/`reject`—is blocked anywhere in the command, regardless of wrappers, runners, redirections such as `>|` and here-strings, assignments (including `+=` and arrays), `find -exec`, extglob, or process substitution. Assignment RHS values, `+=` fragments, and array elements are scanned as decoded tokens, and before CLI/mutation detection simple literal assignments are propagated and reconstructed in order across `=`/`+=`, `export`/declarators/`env` assignment position, cross-variable concatenation, quoted/unquoted fragments, unset/default parameter expansion, and literal `$(printf ...)`/`echo` substitutions (`P=open; Q=code-delivery-team; npx "$P$Q@0.5.0" ...`, `a=l; a+=essons`, `l${X}essons` with unset `X`, and `$(printf l)essons` all reconstruct their full words), while mutating action words are matched at word boundaries. Parameter expansions inside `${...}` are no longer dropped: variable names and their literal default/alternative/error/pattern/replacement text (`:-`, `:=`, `:+`, `:?`, `#`/`##`, `%`/`%%`, `/`/`//`, and pattern parts) are decoded and scanned (so `${ADV_UNSET:-lessons}` keeps `lessons`), expansion sites and `$IFS` are treated as word separators, and command-substitution/backtick bodies (quoted and unquoted, including nested bodies) are recursively decoded and aggregated into one scan stream so split dynamic bodies such as `$(printf lessons) $(printf approve)` are detected together. Unquoted globs (`*`, `?`, `[a-z]`) mark the command dynamic, and any dynamic or expanded executable word in command position—variable/parameter expansion (`$VAR`/`${...}`), array references, command substitution/backticks, arithmetic expansion, process substitution, or glob/brace/tilde expansion leaving the command non-literal—fails closed even when the remaining arguments look read-only or non-team, while literal decoded commands and simple literal read-only forms remain allowed. The scan also fails closed whenever a `team` CLI mention or invocation co-occurs with any dynamic, expansion, assignment, function-definition, glob, or substitution construct—even when no mutation words are statically reconstructable—as well as when globs, brackets, or question marks appear in action position or dynamic constructs (`$(...)`, backticks, `$VAR`/`${...}`, `$IFS`, process substitution, extglob, brace patterns, unquoted globs) co-occur with `lessons`/`prompts` or a mutating action token; a `>|` clobber redirection combined with a `team` token also fails closed. Shell builtin/construction compositions are reconstructed in order across `set --` positional parameters (`$1`, `${1}`, `$@`/`$*`/`$#`), `printf -v`, `read` here-string/here-doc, array assignments/elements, and `${var:offset:length}` slicing, and `declare`/`typeset` (including array flags or assignments, also after `command`/`builtin`/`env` and leading assignments); these constructs also fail closed when combined with a literal `team` CLI, package, or path mention, and `find -exec`/`-execdir`/`-ok`/`-okdir` targets are analyzed recursively. Independently of any literal `team` mention or reconstruction, runtimes (`bun`, `node`, `deno`, `tsx`, `ts-node`), package runners (`npx`, `bunx`, `npm`, `pnpm`, `yarn`), shell interpreters (`sh`, `bash`, `zsh`, `dash`, `ksh`, `ash`, `fish`), and common interpreters (`python`/`python3`, `ruby`, `perl`, `php`, including versioned names) fail closed when given a dynamic/composed script, module, eval/print code (`-e`/`--eval`/`-p`/`--print`, `deno eval`, `python -c`, `ruby -e`, `perl -e`), package/script/target, value-flag operand (such as `--preload`, `--require`, `--import`, `--loader`, `--env-file`, `--config`, `--define`, `-p`/`--package`, `-c`/`--call`, `--prefix`, `--dir`, `--cwd`, `--rcfile`/`--init-file`, `-m`, `--...`/`-f`), or stdin program input (pipe, here-string, here-doc, process-substitution input such as `< <(...)`/`0< <(...)`, numeric fd-prefixed redirections such as `0<<<`/`0<<`/`0<`, and leading, interposed, or attached redirections such as `<<< "$CODE" bash`, `2>/dev/null <<< "$CODE" bash`, `bash< <(echo "$CODE")`, `bash</dev/null <<< "$CODE"`, and `bash<<<'echo hi'`; redirection-only `exec` segments persist stdin into later segments and propagate through literal wrapper prefixes (`time`, recursive literal `eval`, `command`, `builtin`, `env`, `nohup`, `nice`, `timeout`), so `exec <<< "$CODE"; bash`, `exec 0< <(...); bash`, `time exec <<< "$CODE"; bash`, and `eval 'exec <<< "$CODE"'; bash` fail closed too, including when inherited dynamic, here-string, or process-substitution stdin reaches a later shell or interpreter) when the runtime, shell, or interpreter reads its program from stdin, even without a literal team token. Interpreter and shell option arity is modeled for Python, Ruby, Perl, PHP, and shells (`sh`/`bash`/`zsh`/`dash`/`ksh`/`ash`/`fish`): separate-valued and attached options consume their values (for example `python3 --check-hash-based-pycs always -c "$CODE"`, `ruby --encoding UTF-8 -e "$CODE"`, `zsh --emulate sh -c "$CMD"`, `bash --rcfile $FILE -c "$CMD"`), unknown or ambiguous options followed by an operand-like token are treated conservatively, and repeated code flags (such as `ruby -e ... -e ...`) continue scanning, so a later dynamic code or stdin-program form does not hide behind a literal option value. Shell short-option clusters containing `c` (`-cx`, `-cl`, `-ci`, `-cE`, `-ce`, `-cf`, `-xc`, `-fc`, and similar) for `bash`/`sh`/`dash`/`zsh`/`ksh`/`ash` enter command-string mode and scan the next argument as the command string—failing closed when it is dynamic—modeling `-o`/`-O` option-name arity per shell: for `zsh`/`ksh`, an attached `-o`/`-O` option name (`-coerrexit`, `-xcoerrexit`, `-coSH_WORD_SPLIT`) consumes no argv and the next argv is scanned as the command string (real zsh/ksh accept `-o` option names; attached `-O` names such as `-cOextglob` are rejected by real zsh/ksh and the scanner handles them conservatively), while `bash`/`sh`/`dash`/`ash` consume one following option-name operand per `o`/`O` letter in the cluster (`-coerrexit <opt> <code>`, `-cxo pipefail <code>`, `-cO extglob <code>`, `-cOO compat31 extglob "$CODE"`, `-coo errexit nounset <code>`), then scan the next operand as command code—failing closed when it is dynamic. Shell option names accept `[A-Za-z0-9_-]` (underscores and digits included, covering zsh options such as `SH_WORD_SPLIT`, `GLOB_DOTS`, `NULL_GLOB`, and `HIST_IGNORE_SPACE`). Dynamic code after these forms fails closed, and operand-consuming forms with no remaining command string fail closed; some missing-code and benign real-shell-rejected forms (for example `zsh -cOextglob` with no code, or attached/equals forms such as `-cOO=compat31`/`-co=errexit` that real shells reject before executing) may be allowed because they do not execute payloads. Plus-prefixed options (`+x`, `+e`, `+o posix`, `+O extglob`, attached `+oposix`, zsh/ksh `+oSH_WORD_SPLIT`) are skipped before `-c` using the same option-name alphabet; repeated `bash`/`sh`/`dash`/`ash` plus-prefixed `o`/`O` clusters (`+oo`, `+oO`, `+Oo`, for example `bash +oo errexit nounset -c "$CODE"`) consume one following option-name operand per letter (falling back to one when the next token is not option-name-like), while zsh/ksh attached forms consume no argv, so a later command-string mode is recognized and scanned. Standalone `-c`, `-lc`, and `--command` keep their command-string behavior. Every audited value-taking Bun flag—Bun 1.4.4 run/test/build/install flags plus the debugger, coverage, sourcemap, and env flags, including `--cwd`, `--inspect`, `--coverage-threshold`, `--sourcemap`, and `--env`—uses the unified fail-closed dynamic-operand check in separate and attached forms (for example `bun --cwd $DIR run lint`, `bun --cwd=$DIR run lint`, and `bun --inspect=$DIR run lint` fail closed), while explicit literal `--cwd /tmp` and quoted literal `--filter '*'`/`-F` glob controls stay allowed (literal `--filter`/`-F` globs are the only literal-glob exception; expansions, braces, tilde, and process substitution still fail closed). The optional-value debugger flags (`--inspect`, `--inspect-wait`, `--inspect-brk`) fail closed on attached or separate dynamic operands while bare use preserves literal script detection, so `bun --inspect src/cli/team.ts` and literal `bun --inspect=127.0.0.1:9229 ...` controls stay allowed. Reading the program from stdin fails closed for shells, interpreters, and runtimes regardless of the stdin program form (`-`, `-s`, `--` with no operand, or an omitted script operand), including literal stdin programs such as `python - <<< 'print(1)'`, `echo 'ls' | bash`, or `bash <<< 'echo hi'` (accepted trade-off); explicit stdin/fd alias operands (`/dev/stdin`, `/dev/fd/<n>`, `/proc/self/fd/<n>`, `/proc/thread-self/fd/<n>`, `/proc/<pid>/fd/<n>`) fail closed unconditionally for shells, interpreters, and runtimes, in command position, and as shell `source`/`.` operands, even without a pipe or redirection. Stdin data redirected to a literal script or code flag (for example `python script.py <<< 'hello'` or `node -e 'console.log(1)' <<< 'data'`) and non-interpreter stdin consumers such as `cat <<< $CODE` or `cat /dev/stdin` remain allowed. Explicit literal code arguments passed to `-c`/`-e`/`--eval`/`-p`/`--print` are token-scanned as decoded text rather than rejected merely for being code; shell literal `-c` bodies and short-option-cluster command strings (`bash -c`/`sh -c`/`bash -cx`) are recursively decoded and scanned as shell text, while arbitrary literal interpreter code (`python3 -c`, `ruby -e`, `perl -e`, `php -r`, `node -e`, `bun -e`) is not language-level analyzed—string concatenation, variables, and runtime logic inside interpreter code are not modeled, so mutating literal interpreter code is not guaranteed to be blocked—and literal script files remain allowed (for example `bash script.sh`, `python script.py`, `python -m json.tool`). Nested shell scripts (`bash -c`/`sh -c`), `eval`, and wrapper scripts fail closed when a literal CLI mention co-occurs with an assignment, builtin/construction, or function construct. Team CLI mentions and package-runner invocations recognize versioned package specifiers—`opencode-delivery-team[@spec]` and the `team` binary/package (`team`, `team@0.5.0`, `opencode-delivery-team`, `opencode-delivery-team@0.5.0`, `@latest`, `^0.5.0`, `>=0.5.0`), scoped forms (`@scope/opencode-delivery-team@...`), `npm:` aliases, `-p`/`--package` forms, and `opencode-delivery-team` as a package-name substring inside tarball/file/git/URL package specifiers (for example `https://registry.npmjs.org/opencode-delivery-team/-/opencode-delivery-team-0.5.0.tgz`, `example.org/opencode-delivery-team-0.5.0.tgz`, or `git+https://github.com/org/opencode-delivery-team.git#v0.5.0`)—across `npx`, `bunx`, `bun x`, `npm exec`/`x`, `pnpm exec`/`x`/`dlx`, `yarn exec`/`x`/`dlx`, and wrapper prefixes. Package-runner invocations fail closed on ANY dynamic, expansion, assignment, function-definition, glob, or substitution construct even when the package name is not identifiable, while simple literal non-mutating package-runner forms (for example `npx --no-install opencode-delivery-team@0.5.0 lessons review`, `npx --package=opencode-delivery-team@0.5.0 team lessons list`, or literal read-only tarball spec forms) remain allowed. This is deliberately conservative: prose, `echo`, or `grep` mentions of mutating syntax are also blocked (for example `echo 'team lessons approve 1'`, `git commit -m "team prompts reject docs"`, or a prose mention followed by a glob token), and as a deliberate trade-off dynamic non-team package-runner commands are blocked too (for example `npx some-pkg --dir $DIR` or `bunx pkg --flag *`), as are dynamic/expanded command-position words even when the surrounding command looks read-only or non-team (for example `$CMD lessons review` or `$(echo team) lessons review`), and dynamic/composed runtime, interpreter, or runner arguments (for example `bun $SCRIPT`, `bash -c "$CMD"`, `node -e "$CODE"`, `python -m $MOD`, `bash <<< $CODE`, `bun --preload $X script.ts`, or `npm --prefix $DIR run lint`). Simple literal read-only direct forms—direct or wrapped `team lessons review`, `list`, `export`, and `stale`, and `team prompts list`/`diff` (including read-only `bun`/`node`/package-runner/package-script forms and quoted-literal option values such as `bun run --filter '*' team lessons review`)—remain allowed, as do literal non-mutating runtime/interpreter commands (for example `bun test`, `bun run typecheck`, `node -e 'console.log(1)'`, `python -c 'print(1)'`, `bash script.sh`, `npm run lint`) and benign non-team builtin constructs, but dynamic, assignment, function-definition, and glob forms on otherwise read-only commands now fail closed too (for example `X+=1 team lessons review`, an unquoted `*` option such as `team lessons review --status *`, `${STATUS:-proposed}`, or `prompts list --format [a-z]`). A positional shell tokenizer/runner matcher remains as defense-in-depth (covering global options, multiple IDs, `--run`/`--yes`, wrapper families such as `env` `-S`/`--split-string`, shell interpreters, `sudo`/`doas`, `caffeinate`, `script`, `setsid`, `stdbuf`, `flock`, `watch`, `su`, `busybox`, `command`, `exec`, `nohup`, `time`, `nice`, `timeout`, `bun team`/`node --run`/`npm`/`pnpm`/`yarn` package-script and runner forms, and `xargs`/`parallel` team/shell-target fail-closed invocations because stdin arguments cannot be inspected, even when visible arguments look read-only; literal non-team targets such as `xargs echo` remain allowed). The scan is static and best-effort defense-in-depth, not a complete shell sandbox: arbitrary or unmodeled shell syntax and semantics may bypass it, and it cannot recover fully hidden external scripts, shell aliases/functions defined outside the command, opaque `eval` or program bodies assembled from values whose text contains no literal action words, arbitrary literal non-shell interpreter code (including string concatenation, variables, and runtime logic, so mutating literal interpreter code such as a `python3 -c` or `ruby -e` program built from fragments is not guaranteed to be blocked), or runtime-generated external content (including action names from external command output). Shell option-arity modeling is conservative and does not guarantee real-shell option acceptance: some missing-code or benign real-shell-rejected forms (such as `zsh -cOextglob` with no code or `-cOO=compat31`) may be allowed, though they do not execute payloads. Fail-closed trade-offs—such as blocking prose/`echo`/`grep` mentions of mutating syntax, dynamic non-team package-runner commands, dynamic command-position words, and literal interpreter stdin programs—mean some non-mutating commands are denied; human approval remains human-only procedurally and the operator/agent obligation remains the primary boundary.

Approving a prompt moves it to `.team/prompts/<role>.md`, supersedes the previous version, and returns `restart_required: true`. The CLI runs outside the plugin host, so restart OpenCode to apply the approved prompt. A prompt file is used only when its SHA matches an approved `prompt_versions` row; direct edits are ignored.

Lessons are injected only after human approval. Proposed lessons and proposed prompts are never active. Retro lists newly proposed lesson IDs and the pending count and points the human to `team lessons review`; `team_lesson_propose` responses also include a human-review hint.

## Code Mode

OpenCode's `execute` tool runs a restricted JavaScript-like sandbox, not unrestricted TypeScript or Node. In Code Mode:

- Call plugin tools as `tools.team_*`.
- Do not use `import()`, `require()`, classes, BigInt, timers, filesystem APIs, or `fetch`.
- Use the built-in `read`, `write`, and `shell` tools for file and command access.

An `ImportExpression is not supported` error means the generated Code Mode script tried to import a module. It is not a plugin installation failure.

## Evaluation harness

The eval harness exercises the plugin against fixture projects:

```sh
team eval run
team eval run ts-slug --models host-default
team eval report --by prompt_set_sha
```

Tasks live in `evals/tasks/` and model presets in `evals/models/`. The runner copies a fixture into a temporary project, uses the fixture's own Stack Profile commands, and stores one `eval_runs` row per task. Tests inject a fake runner; a live `team eval run` uses the OpenCode headless CLI and needs a configured model/provider.

## Version control

Commit approved behavior and exported lessons, but not the SQLite runtime state:

```gitignore
.team/team.db*
```

Keep `.team/prompts/` and `.team/lessons-export/` tracked if you want approved project behavior in version control. Run artifacts under `.team/runs/` may be committed or ignored according to your team's policy.

## Local plugin development

This repository can be loaded directly during development through `.opencode/plugins/delivery-team/index.ts`. The installed package uses the same `src/index.ts` entry through its `exports` field.

### Developing the plugin with itself

Yes, you can use the plugin to develop the plugin. OpenCode in this checkout already loads the local source through `.opencode/plugins/delivery-team/index.ts`; do not configure the published `github:...#v0.5.0` package for self-development, or you will run the released code instead of your working tree.

1. Start with a clean branch and run `/team` from this repository.
2. Let the lead drive the normal phase gates. Source edits are blocked before `implement`; the developer and tester edit and run the project's Stack Profile commands.
3. Use the source CLI while developing, not the globally installed release:

   ```sh
   bun run team runs
   bun run team report <run-id>
   bun run team lessons --status proposed
   ```

4. Restart OpenCode after changing plugin source files or approving a prompt. The running plugin is loaded in memory and does not hot-reload its own TypeScript changes.
5. Keep the working tree clean between runs and run `bun run typecheck && bun test` before merging changes.

Self-development uses the same `.team/` data root as other runs in this checkout. Run artifacts and the SQLite database are local state; approved prompts and lesson exports are the files intended for version control.

## Limitations

- No dashboard, OpenTelemetry exporter, or automatic prompt/lesson approval.
- Review-artifact freshness is enforced through phase-derived `GENERATION` footers, not Git HEAD or content fingerprints; an artifact rewritten with the current generation is accepted. Reviewer artifact ownership remains prompt-level.
- The CLI approval gate is a fail-closed static decoded-shell scanner backed by a static shell tokenizer/runner matcher; it is best-effort defense-in-depth, **not a sandbox or absolute enforcement**, and the operator/agent obligation not to mutate approvals plus human-only approval procedure remain the primary boundary. It blocks decoded word-boundary mentions of `lessons` + `approve|reject|retire` or `prompts` + `approve|reject` anywhere (including wrappers, runners, redirections like `>|`, here-strings, assignments and array assignments with RHS/`+=` scanning and propagation/reconstruction of literal `=`/`+=`, `export`/declarator/`env`, cross-variable, quoted/unquoted fragment, unset/default parameter-expansion, and literal `$(printf ...)` values before CLI/mutation detection, `find -exec`, extglob, and process substitution), decodes and scans `${...}` parameter-expansion defaults/content (`:-`/`:=`/`:+`/`:?`/pattern parts), treats expansion sites and `$IFS` as word separators, aggregates nested substitution bodies, marks unquoted globs dynamic, and any dynamic or expanded executable word in command position (variable/parameter expansion, array references, command substitution/backticks, arithmetic or process substitution, glob/brace/tilde expansion leaving the command non-literal) fails closed even when arguments look read-only or non-team, while literal decoded commands and simple literal read-only forms remain allowed; it also fails closed whenever a `team` CLI mention/invocation co-occurs with dynamic, expansion, assignment, function-definition, glob, or substitution constructs—even without reconstructable mutation words—or when globs/brackets/question marks appear in action position. Shell builtin/construction compositions are reconstructed in order across `set --` positional parameters, `printf -v`, `read` here-string/here-doc, array assignments/elements, and `${var:offset:length}` slicing, including `declare`/`typeset` (array flags/assignments, after `command`/`builtin`/`env` and leading assignments); these constructs fail closed with a literal CLI/package/path mention, and `find -exec`/`-execdir`/`-ok`/`-okdir` targets are analyzed recursively; nested shell scripts (`bash -c`/`sh -c`), `eval`, and wrapper scripts fail closed when a literal CLI mention co-occurs with an assignment, builtin/construction, or function construct. Independently of any literal team mention or reconstruction, runtimes (`bun`, `node`, `deno`, `tsx`, `ts-node`), package runners (`npx`, `bunx`, `npm`, `pnpm`, `yarn`), shell interpreters (`sh`, `bash`, `zsh`, `dash`, `ksh`, `ash`, `fish`), and common interpreters (`python`/`python3`, `ruby`, `perl`, `php`, including versioned names) fail closed on dynamic/composed script, module, eval/print code (`-e`/`--eval`/`-p`/`--print`, `deno eval`, `python -c`, `ruby -e`, `perl -e`), package/script/target, value-flag operand (`--preload`, `--require`, `--import`, `--loader`, `--env-file`, `--config`, `--define`, `-p`/`--package`, `-c`/`--call`, `--prefix`, `--dir`, `--cwd`, `--rcfile`/`--init-file`, `-m`, `--...`/`-f`), or stdin program input (pipe, here-string, here-doc, process-substitution input such as `< <(...)`/`0< <(...)`, numeric fd-prefixed redirections such as `0<<<`/`0<<`/`0<`, leading, interposed, or attached redirections such as `<<< "$CODE" bash`, `2>/dev/null <<< "$CODE" bash`, `bash< <(echo "$CODE")`, and `bash<<<'echo hi'`, redirection-only `exec` persistent stdin such as `exec <<< "$CODE"; bash` and `exec 0< <(...); bash` (propagated through literal wrappers `time`, recursive literal `eval`, `command`, `builtin`, `env`, `nohup`, `nice`, and `timeout` into later shells/interpreters, failing closed on inherited dynamic, here-string, or process-substitution stdin), or explicit stdin/fd alias operands `/dev/stdin`, `/dev/fd/<n>`, `/proc/self/fd/<n>`, `/proc/thread-self/fd/<n>`, and `/proc/<pid>/fd/<n>`, which also fail closed in command position and as shell `source`/`.` operands, and interpreter and shell option arity is modeled for Python, Ruby, Perl, PHP, and shells (`sh`/`bash`/`zsh`/`dash`/`ksh`/`ash`/`fish`) so separate-valued or attached options consume their values and unknown options with an operand-like next token are handled conservatively, while shell short-option clusters containing `c` (`-cx`, `-cl`, `-ci`, `-cE`, `-ce`, `-cf`, `-xc`, `-fc`) for `bash`/`sh`/`dash`/`zsh`/`ksh`/`ash` enter command-string mode with the next argument scanned (dynamic fails closed), modeling shell option-name arity with `[A-Za-z0-9_-]` option names (underscores/digits included, e.g. `SH_WORD_SPLIT`, `GLOB_DOTS`, `NULL_GLOB`, `HIST_IGNORE_SPACE`): `zsh`/`ksh` attached `-o`/`-O` option names (`-coerrexit`, `-xcoerrexit`, `-coSH_WORD_SPLIT`) consume no argv so the next argv is scanned as code (real zsh/ksh accept `-o` option names; attached `-O` forms such as `-cOextglob` are rejected by real zsh/ksh and handled conservatively by the scanner); `bash`/`sh`/`dash`/`ash` consume one following option-name operand per `o`/`O` letter in the cluster (`-coerrexit <opt> <code>`, `-cxo pipefail <code>`, `-cO extglob <code>`, `-cOO compat31 extglob <code>`, `-coo errexit nounset <code>`) and then scan the next operand as code; dynamic code and operand-consuming forms with no remaining command string fail closed, while some missing-code and benign real-shell-rejected forms (e.g. `zsh -cOextglob` with no code, or attached/equals forms such as `-cOO=compat31`/`-co=errexit` that real shells reject before executing) may be allowed because they do not execute payloads), skipping plus-prefixed options (`+x`, `+e`, `+o posix`, `+O extglob`, attached `+oposix`, zsh/ksh `+oSH_WORD_SPLIT`) before `-c`—repeated bash/sh/dash/ash `+oo`/`+oO`/`+Oo` clusters (e.g. `bash +oo errexit nounset -c "$CODE"`) consume one option-name operand per letter (single-operand fallback when the next token is not option-name-like), while zsh/ksh attached forms consume no argv—so later command-string mode is recognized, and standalone `-c`/`-lc`/`--command` keep their behavior) when a runtime, shell, or interpreter reads its program from stdin—including literal stdin programs as an accepted trade-off (for example `python - <<< 'print(1)'` or `echo 'ls' | bash`), while non-interpreter stdin consumers such as `cat <<< $CODE` and `cat /dev/stdin` stay allowed; every audited value-taking Bun flag (run/test/build/install flags plus debugger, coverage, sourcemap, and env flags), including `--cwd` and `--cwd=<value>`, fails closed on dynamic operands in separate and attached forms, and the optional-value debugger flags (`--inspect`, `--inspect-wait`, `--inspect-brk`) fail closed on attached or separate dynamic operands such as `--inspect=$DIR` while preserving literal script detection (`bun --inspect src/cli/team.ts`), while literal `bun --cwd /tmp run lint` and quoted literal `bun run --filter '*' ...` controls stay allowed. Explicit literal code arguments on `-c`/`-e`/`--eval`/`-p`/`--print` are token-scanned as decoded text (shell literal `-c` bodies are recursively decoded and scanned as shell text) and arbitrary literal interpreter code (`python3 -c`, `ruby -e`, and similar) is not language-level analyzed—string concatenation, variables, and runtime logic in interpreter code are not modeled, so mutating literal interpreter code is not guaranteed to be blocked. Literal non-mutating invocations stay allowed (for example `bun test`, `bun run typecheck`, `node -e 'console.log(1)'`, `python -c 'print(1)'`, `bash script.sh`, `npm run lint`), while dynamic equivalents fail closed as a deliberate trade-off (for example `bun $SCRIPT`, `bash -c "$CMD"`, `node -e "$CODE"`, `python -m $MOD`, `bash <<< $CODE`, `bun --cwd $DIR run lint`, `bun --preload $X script.ts`, `npm --prefix $DIR run lint`). Team mentions/invocations include versioned package specifiers (`opencode-delivery-team@<spec>`/`team@<spec>` with semver, tag, range, scoped, `npm:` alias, or `-p`/`--package` forms) and `opencode-delivery-team` as a package-name substring inside tarball/file/git/URL package specifiers across `npx`, `bunx`, `bun x`, `npm exec`/`x`, `pnpm exec`/`x`/`dlx`, `yarn exec`/`x`/`dlx`, and wrapper prefixes. Any package-runner invocation with a dynamic, expansion, assignment, function-definition, glob, or substitution construct fails closed even when the package name is not identifiable; as a deliberate trade-off dynamic non-team package-runner commands fail closed too (for example `npx some-pkg --dir $DIR` or `bunx pkg --flag *`), dynamic/expanded command-position words fail closed too (for example `$CMD lessons review` or `$(echo team) lessons review`), and prose/`echo`/`grep` mentions of mutating syntax and dynamic, assignment, or glob forms on otherwise read-only `lessons`/`prompts` commands are also blocked (for example `X+=1 team lessons review`, an unquoted `*` option, or `${STATUS:-proposed}`). Simple literal non-mutating package-runner forms (for example `npx --no-install opencode-delivery-team@0.5.0 lessons review` or literal read-only tarball spec forms) and simple literal read-only direct forms (`team lessons review|list|export|stale`, `team prompts list|diff`, quoted `--filter '*'`) stay allowed, dynamic/assignment/fragment/glob variants of those forms fail closed, and `>|` with `team` fails closed. Accepted residuals—the static scanner is not a sandbox, arbitrary or unmodeled shell syntax/semantics may bypass it, and fail-closed trade-offs may deny non-mutating commands—include fully hidden external scripts, shell aliases/functions defined outside the command, opaque `eval` or program bodies assembled from values containing no literal action words, arbitrary literal non-shell interpreter code (including string concatenation, variables, and runtime logic; mutating literal interpreter code is not guaranteed to be blocked), and runtime-generated external content (including action names from external command output), and conservative shell option-arity modeling that may allow missing-code or benign real-shell-rejected forms without executing payloads and does not guarantee real-shell option acceptance; `xargs`/`parallel` team/shell-target invocations fail closed even when they look read-only (literal non-team targets such as `xargs echo` stay allowed).
- There is no pull-request automation in this release, and PR `mergeStateStatus` handling is N/A. `team_commit_docs` creates local documentation commits only; it never pushes, creates branches or PRs, or invokes `gh`.
- Worktrees are opt-in, never created automatically, and never cleaned up automatically; use `team runs` and remove them manually.
- Disabled review roles (`qa`, `adversary`) are skipped, but other disabled roles can still own a phase with no registered agent and trap a run. Disable non-review roles only with a manual recovery plan.
- An approved local prompt override (`.team/prompts/<role>.md`) can be stale relative to new built-in wording after an upgrade. Runtime review-wave guidance is still appended, but re-approve or remove the override to pick up base-prompt changes.
- Prompt approvals require an OpenCode restart.
- The plugin is developed and verified against OpenCode `2.2.0`; newer host releases require a compatibility check.
- Live evals require an available model/provider; the unit suite uses a deterministic fake runner.
- The manual `/team` quick start has not been re-verified for `0.5.0`; it remains a release-checklist item and blocks `v1.0.0`. Automated tests and the local quality gate are the current evidence.

## Development

```sh
export PATH="$HOME/.bun/bin:$PATH"
bun run typecheck
bun test
npm pack --dry-run --json --ignore-scripts
```

See [docs/architecture.md](docs/architecture.md) for the design, [docs/SPEC.md](docs/SPEC.md) for the source specification, [docs/ROADMAP.md](docs/ROADMAP.md) for the delivery roadmap, and [docs/release.md](docs/release.md) for the release checklist.
