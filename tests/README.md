# Tests Layout

The test suite is organized by feedback speed and boundary depth:

- `tests/unit`: fast module-level tests for pure logic and stable contracts.
- `tests/integration`: multi-module tests that can touch the filesystem or command registry without spawning the full CLI process.
- `tests/e2e`: CLI process tests for a small number of user-facing flows and output contracts.

Guidelines:

- Prefer `unit` or `integration` when a behavior can be verified without a full CLI spawn.
- Keep `e2e` focused on critical user journeys and process-level guarantees.
- Put shared helpers under the narrowest layer that needs them. Only place helpers in `tests/e2e/helpers` when they are specific to end-to-end CLI execution.
- `tests/helpers` holds cross-layer fixtures (for example a capture workspace) that are valid for more than one layer.

E2E execution:

- `npm test` and `npm run test:e2e` build the CLI first (`pretest` / `pretest:e2e`) and e2e files spawn the built `dist/cli/index.js`, so the packaged entry point and builtin assets are exercised. `auth-cancellation.test.ts` is the exception: it starts the source entry so the test can signal its child process directly, and it runs only on POSIX.
- Running `npx vitest` directly requires an up-to-date `npm run build`; the helper refuses to run a stale or missing artifact instead of silently testing old code.
- Set `WEBSCULPT_E2E_CLI=source` to run the source entry through `tsx` for debugging.
- The suite does not configure retries. An intermittent failure must be fixed at its synchronization or isolation source.

## E2E Coverage Map

- `tests/e2e/config-init.test.ts`: verifies `config init` bootstraps a fresh `~/.websculpt` home with the default config and an empty command directory, and that the home is lazily initialized on the first CLI invocation even when `config init` is not explicitly run.
- `tests/e2e/command-create.test.ts`: verifies `command create` installs a command into an isolated home and rebuilds the registry index, reports `ALREADY_EXISTS` without `--force` and overwrites with it, and returns `INVALID_PACKAGE` for an unusable source. Reserved domains, identity injection, layered validation, completeness warnings, and stale-file removal are covered by `tests/integration/cli/meta/command/create.test.ts`.
- `tests/e2e/capture-new.test.ts`: verifies `capture new` creates the workspace and returns its snapshot through the CLI, warns about a builtin conflict while still succeeding, and translates invalid names and reserved domains into exit-1 errors. Template contents, runtime variants, conflict rules, and force behavior are covered by `tests/integration/cli/meta/capture/new.test.ts`.
- `tests/e2e/capture-status.test.ts`: verifies `capture status` reports the JSON artifact map and next action for a fresh workspace, returns `NOT_FOUND` with exit 1 for a missing workspace, reports stale validation after `capture validate` followed by a draft edit, and matches the workspace files produced by `capture new` against the shared status fixture. Rule-level derivation is covered by `tests/integration/cli/meta/capture/status.test.ts`.
- `tests/e2e/capture-validate.test.ts`: verifies `capture validate` returns success and failure envelopes with exit codes and persists the validation record, and returns `NOT_FOUND` for a missing workspace. Fingerprint persistence, manifest mismatches, and undeclared credential reads are covered by `tests/integration/cli/meta/capture/validate.test.ts`.
- `tests/e2e/capture-finalize.test.ts`: verifies `capture finalize` installs a freshly validated command through the CLI and returns `VALIDATION_NOT_FOUND` with exit 1 when validation has not run. Evidence, staleness, incomplete-artifact, and overwrite gates are covered by `tests/integration/cli/meta/capture/finalize.test.ts`.
- `tests/e2e/capture-import.test.ts`: verifies `capture import` imports a builtin command under a custom name and reports it ready to finalize, and returns `NOT_FOUND` with exit 1 for an uninstalled command. Precedence, name derivation, backup/validation synthesis, and `EVIDENCE_MISSING` rules are covered by `tests/integration/cli/meta/capture/import.test.ts`.
- `tests/e2e/capture-restore.test.ts`: verifies `capture restore` rolls an imported, re-validated, and finalized user command back to its backup through the CLI and returns `NOT_FOUND` with exit 1 for a missing workspace. Builtin-override removal, idempotence, and remaining error codes are covered by `tests/integration/cli/meta/capture/restore.test.ts`.
- `tests/e2e/command-validate.test.ts`: verifies `command validate` reports completeness warnings in JSON and aggregates layered validation errors into one `VALIDATION_ERROR` response with exit 1 during installation simulation. Preflight/simulation distinctions, identity mismatches, reserved domains, and credential declarations are covered by `tests/integration/cli/meta/command/validate.test.ts`.
- `tests/e2e/command-draft.test.ts`: verifies `command draft` creates a browser draft with declared parameters and actionable next steps, produces output consumable by `command create --from-dir`, and rejects an existing draft without `--force` before overwriting it. Runtime templates, `--param` prefill, reserved domains, and runtime warnings are covered by `tests/integration/cli/meta/command/draft.test.ts`.
- `tests/e2e/command-export.test.ts`: verifies `command export` exports the resolved command library, exports a domain identifier while refusing a non-empty target without `--force`, returns `NO_COMMANDS_MATCHED` for unknown identifiers, and warns when exported commands contain `evidence.md`. Identifier union resolution and package contents are covered by `tests/integration/cli/meta/command/export.test.ts`.
- `tests/e2e/command-import.test.ts`: verifies `command import` imports an exported package into a fresh home, skips existing commands by default and overwrites with `--force`, previews with `--dry-run` without writing, returns `INDEX_MISMATCH`, and recommends `websculpt secret check` in JSON and human output. Package structure, discovery, validation abort, and partial-write reporting are covered by `tests/integration/cli/meta/command/import.test.ts`.
- `tests/e2e/command-registry-show-help.test.ts`: verifies `command show` contract cards with and without `--include-readme` (JSON and human), declared credential dependencies in show output and the domain help trailer, and effective parameter types.
- `tests/e2e/command-registry-list.test.ts`: verifies `command list` builtin and user visibility, alphabetical ordering, exact domain filtering, unknown-domain empty results, and `command domains` listing and human count header.
- `tests/e2e/command-registry-execution.test.ts`: verifies installed user commands execute through the built CLI with passed, defaulted, and boolean parameters, append an execution record to `log.jsonl`, and exit non-zero when the command fails; one fixture-equivalence test proves the direct installed-command fixture matches `command create` output and remains discoverable; `command remove` deletes a user command and it disappears from the list.
- `tests/e2e/command-registry-index.test.ts`: verifies the process-level registry index journeys: generation on first invocation, reuse of a valid index, rebuild after `command remove`, recovery from a corrupted index, and `NOT_FOUND` when `command remove` targets a command deleted behind the CLI's back. Index eviction and reuse/rebuild/drift/version rules are covered by `tests/integration/cli/engine/registry-index.test.ts` and the drift predicate unit tests.
- `tests/e2e/explore-new.test.ts`: verifies `explore new` creates an explore workspace with `explore.yaml` and `trace.md`, rejects invalid names, rejects duplicate workspaces without `--force`, and overwrites existing workspaces with `--force`.
- `tests/e2e/explore-assess.test.ts`: verifies `explore assess` passes a candidate trace through the CLI and persists the assessment, reports audit gaps with exit 1 in both JSON and generic `CODE: message` human output when a required section is missing, and returns `NOT_FOUND` with exit 1. Rule-level audit branches are covered by `tests/integration/cli/meta/explore/assess.test.ts` and the `auditTrace` unit tests.
- `tests/e2e/scope.test.ts`: verifies the scope commands manage the nearest `.websculpt/scope.json` through one init/add/show/remove/destroy journey, report `NO_SCOPE_FOUND` and `SCOPE_ALREADY_EXISTS` with exit 1, and snapshot every installed command when adding a domain. Ancestor resolution, filter rules, config persistence, and mutation handlers are covered by `tests/integration/cli/engine/scope.test.ts`.
- `tests/e2e/scope-filtering.test.ts`: verifies `command list`/`command domains` apply the nearest ancestor scope while `--all` and the positional domain filter still apply, and that `capture finalize` auto-appends the finalized command to the active scope.
- `tests/e2e/secret-list.test.ts`: verifies `secret list` returns sorted domains and field names as JSON and as human-readable lines, and reports `SECRETS_UNAVAILABLE` for missing or corrupted configuration and an unavailable `keepassxc-cli`. Real-vault cases copy one shared immutable vault created by `tests/e2e/helpers/keepassxc-vault.ts`.
- `tests/e2e/secret-check.test.ts`: verifies `secret check` against a real vault: every required credential ready, a positional domain with no declared credentials, commands hidden by the project scope, invalid declarations reported as `VALIDATION_ERROR` naming the command, and corrupted configuration or an unavailable CLI classified as `SECRETS_UNAVAILABLE`.
- `tests/e2e/secret-config.test.ts`: verifies `secret config` round-trips a real keyfile-only vault end to end through the built CLI, merges incremental updates without re-detecting a discoverable executable, clears an invalid `secrets` section while preserving other fields, and never overwrites a corrupted configuration. Command-specific renderers, command-bound output wiring, handlers, and real config-store rules are covered by their unit and integration tests.
- `tests/e2e/auth-cancellation.test.ts`: verifies the first `Ctrl+C` during a waiting browser login produces structured `MANUAL_LOGIN_REQUIRED` with `reason: "aborted"` and exit code 130; POSIX-only (Windows console signals require the manual terminal acceptance) and skipped when the shared daemon pipe is already in use or no CDP browser is reachable on `127.0.0.1:9222`.

## Controlled Manual Acceptance

These scripts exercise the compiled CLI/daemon, a real browser, or console signal behavior. They are not part of `npm test`; run them explicitly:

- `tests/e2e/manual/run-all.mjs`: builds the CLI and runs the meta-command, meta-scope, meta-daemon, meta-skill, and extension-parallel scripts in sequence with a summary table.
- `tests/e2e/manual/run-auth-lifecycle-acceptance.mjs`: real CLI→daemon→browser path against a controlled site for immediate manual-login return, `--wait` success, timeout, manual page close, direct disconnect, `auth-status` detection errors, same-domain login/logout serialization, and logout server revocation, old-credential replay, Cookie/localStorage/sessionStorage clearing, platform isolation, idempotency, and zero residual tabs.
- `tests/e2e/manual/run-auth-storage-probe.mjs`: real Chrome/CDP probe for exact host-only vs domain Cookie clearing, page-level localStorage clearing, in-page sessionStorage host matching and navigation isolation, and CDP session detach.
- `tests/e2e/manual/run-extension-parallel.mjs`: launches several extension commands concurrently and verifies each completes with a passing result.
- `tests/e2e/manual/run-lock-screen-probe.mjs`: isolated Chrome/CDP probe that fills and submits a local login page while the Windows session is locked.
- `tests/e2e/manual/run-meta-command.mjs`: smoke-checks `command list/show`, a draft → validate → create → remove flow, and the list states around it.
- `tests/e2e/manual/run-meta-daemon.mjs`: smoke-checks `daemon status/logs/start/restart/stop`.
- `tests/e2e/manual/run-meta-scope.mjs`: smoke-checks `scope init/add/show/remove/destroy` and filtered command listing.
- `tests/e2e/manual/run-meta-skill.mjs`: smoke-checks `skill status/install/uninstall`, including single-skill install and uninstall.
- `tests/e2e/manual/run-sigint-probe.mjs`: Windows console Ctrl+C probe for the two-stage signal semantics; it cannot produce a result without a real interactive console, so the full terminal acceptance remains a user-run check.
- `tests/e2e/manual/run-secret-login-acceptance.mjs`: KeePassXC credential auto-login acceptance retained from the previous change.

## Measuring the Suite

Run `npm run test:measure -- --label "<name>"` to measure the full suite through
`npm test`, including the e2e build step. The script prints external wall time,
Vitest duration, per-layer cumulative test time, retries, skips, external-tool
availability, and the resolved execution profile. Each run uses its own raw
report path under `.cache` and removes it after summarizing, so concurrent
measurements do not collide. Pass `--out <file>` to keep a JSON summary and
pass Vitest arguments after `--` (for example `-- --project e2e`) to measure a
subset; execution-topology overrides such as retry, pool, worker, or
parallelism flags are rejected. Compare only measurements with the same command
scope and environment, and prefer repeated runs over a single sample.

Test-risk classification and retention rationale for optimized areas live in
`tests/RISK-INVENTORY.md`.

Maintenance:

- Update this coverage map whenever an e2e file gains a new user-facing scenario or changes the scenario intent it documents.
