# Test Risk Inventory

This inventory maps independent failure modes to the tests that detect them in
areas undergoing test optimization. Test titles and assertion similarity are
not evidence of redundancy: a test is redundant only when the same concrete
defect produces the same observable failure at the same collaboration depth.

Use the inventory to classify overlap before editing tests:

| Class | Meaning | Action |
| --- | --- | --- |
| Exact redundancy | Same defect, same observable outcome, same collaboration depth | Consolidate into the cheapest owner, then remove the duplicate. |
| Expensive placement | Real risk verified at a needlessly costly layer | Add coverage at the lowest layer that still exercises the relevant real collaborators, prove it fails for the same defect, then remove the expensive duplicate. |
| Intentional cross-layer coverage | Each layer guards a different wiring, persistence, protocol, or entry-point failure | Retain every owner and record the distinct risk per layer. |
| Missing coverage | A required risk has no reliable owner | Add coverage before optimizing around the area. |

Each entry records:

| Failure mode | Owner | Layer and collaboration | Assertion responsibility | Class | Retention rationale |
| --- | --- | --- | --- | --- | --- |

`Layer and collaboration` states the cheapest real boundary the test exercises
(renderer call, handler with real filesystem, process entry). `Assertion
responsibility` states what only this test proves. A retained high-cost test
must name a risk that a cheaper owner does not detect.

The inventory is scoped to optimized areas and is not a per-test census. Update
it together with the E2E Coverage Map in `tests/README.md`.

## Shared resources and synchronization

Audited before editing tests; revisit whenever an area changes its execution
topology.

- Isolation: every e2e test creates an isolated `HOME`/`USERPROFILE` directory
  and, where needed, an isolated working directory, so e2e files do not share
  mutable filesystem state. Every integration test file receives its own home
  directory from `tests/integration/setup.ts` before handler modules resolve
  user-data paths.
- Shared resources: `auth-cancellation.test.ts` depends on the per-user daemon
  socket and a CDP browser on `127.0.0.1:9222`; it skips when either is in use
  and is skipped entirely on Windows. These are explicit external-capability
  skips surfaced in the test report, not retry or tolerance mechanisms; the
  manual acceptance script remains the required check where they occur. KeePassXC-backed secret tests copy a shared
  immutable vault and keyfile created once per file; their success paths skip when
  `keepassxc-cli` is unavailable. Integration and unit daemon tests use random UUID
  pipe or socket names per test, so concurrently running files cannot collide.
- Parallelism: the top-level `fileParallelism` is in effect (`true`). The e2e
  project does not configure it because Vitest treats it as a non-project option.
- Retries: the suite configures none. An intermittent failure must be fixed at
  its synchronization or isolation source; a retried pass is never treated as a pass.
- Fixed sleeps: the auth-cancellation test waits for a marker file written when
  the handler enters `waitUntil` instead of sleeping. The integration socket
  server test uses bounded condition waits for the execution counter and for
  `onStop` instead of a fixed wait; its 200 ms mock execution delay simulates a
  running command rather than synchronizing tests.
- Timeouts: the default 20 s hook/test timeout leaves roughly 2x headroom over
  the slowest observed optimized test (~10 s, a multi-launch capture restore
  journey); the six-launch secret config journey keeps an explicit 60 s.
  Timeouts were not changed as part of this optimization.
- Temp cleanup: `removeTempDir` retries the Windows-transient `EBUSY`/`EPERM`
  conditions on directory removal (`maxRetries`/`retryDelay`), which is a bounded
  wait for operating-system handle release, not a test retry. Unit and
  integration tests use `os.tmpdir()` and clean up after themselves instead of
  writing into the repository.

Safe to parallelize: e2e files whose only shared state is the isolated
filesystem. Serialize until proven isolated: tests that bind the daemon pipe,
CDP browser, or a real external tool at a fixed location; the current owner of
those resources (`auth-cancellation.test.ts`) skips when they are busy.
Unresolved instability: no failing or retried tests since the `EBUSY` cleanup
and pipe-collision fixes. Occasional `EPIPE` diagnostics appear in both the
baseline and final logs; they do not fail tests and remain unexplained.

## Secret output and configuration

Pilot scope: `secret list`, `secret check`, `secret config show|set|clear`, and
the declaration rendering shared with `command show` and the domain help trailer.
Renderer unit tests own exact strings; explicit output bindings are covered at
the command call site; integration tests own the handler plus the real config
store and real service over an injected backend; E2E retains process wiring,
serialization, exit codes, and explicit KeePassXC availability. Real KeePassXC backend behavior is owned by
`tests/integration/infra/secrets/keepassxc.test.ts`; E2E real-vault cases keep
only process-level value.

| Failure mode | Owner | Layer and collaboration | Assertion responsibility | Class | Retention rationale |
| --- | --- | --- | --- | --- | --- |
| Declaration group order, empty-group dash, malformed tolerance | `tests/unit/cli/output/formatters.test.ts` (`formatSecretDeclarationLines`) | Pure formatter | Exact lines; non-array/non-string tolerance | Intentional cross-layer coverage | Consumers cannot prove the formatter itself; guarded separately below |
| Command-show and help render the declaration, omit it when absent | `tests/unit/cli/meta/command/render.test.ts` command-show cases; `tests/unit/cli/domains.test.ts` | Command renderer; Commander help | Section presence and required-before-optional order | Intentional cross-layer coverage | The shared formatter test cannot prove either consumer wires it |
| Secret list line text and empty-list message | `tests/unit/cli/meta/secret/render.test.ts` (`renderSecretList`) | Pure renderer | Exact human strings | Exact redundancy | Cheapest owner; no deeper collaborator needed for formatting |
| Secret list human dispatch | `tests/e2e/secret-list.test.ts` (human-format case) | CLI process + command-bound renderer | Secret list result reaches `renderSecretList` | Intentional cross-layer coverage | Proves the production call site binds the renderer in human mode |
| Secret list ordering and field order | `tests/integration/cli/meta/secret.test.ts` ("renders sorted entries with field names as JSON") | Handler + real service + injected backend + JSON | Exact sorted entries, field order, no values | Expensive placement | Unit handler mock added no collaboration depth over this owner |
| Secret list configuration/backend failure | `tests/integration/cli/meta/secret.test.ts` (corrupted); `tests/e2e/secret-list.test.ts` (not configured, corrupted, CLI unavailable) | Handler error translation; process serialization | `SECRETS_UNAVAILABLE`, exit 1 | Intentional cross-layer coverage | Integration adds the real config store; E2E adds process wiring |
| Secret check requirements derivation | `tests/unit/cli/meta/secret.test.ts` (`buildSecretRequirements`) | Pure function | User-over-builtin dedupe, per-domain merge, required-only, skip optional-only, malformed declarations | Missing coverage | Pure logic belongs at the cheapest layer; no collaborator needed |
| Secret check consults the full registry (scope bypass) | `tests/integration/cli/meta/secret.test.ts` (asserts `registry.listAll`); `tests/e2e/secret-check.test.ts` (empty scope) | Handler wiring; process | Registry consulted and command checked despite scope | Intentional cross-layer coverage | Integration proves the wiring; E2E proves the user-visible scope outcome |
| Secret check verifies a filtered domain without a declaration | `tests/integration/cli/meta/secret.test.ts`; `tests/e2e/secret-check.test.ts` | Real service over injected backend; real vault | Record verified for the positional domain | Intentional cross-layer coverage | Integration proves the requirements-to-backend path; E2E proves the real-vault outcome through the CLI |
| Secret check invalid declaration | `tests/integration/cli/meta/secret.test.ts`; `tests/e2e/secret-check.test.ts` | Handler error translation; process | `VALIDATION_ERROR`, offending command, backend not read | Intentional cross-layer coverage | Integration proves the deeper error translation; E2E proves process serialization and exit |
| Secret check result mapping (keep ok domains, `SECRET_NOT_FOUND`) | `tests/integration/cli/meta/secret.test.ts` ("keeps other results when one domain is missing") | Real service + render + exit code | Exact result entries and summary message | Exact redundancy | Covers rendering and exit, which the unit and JSON E2E cases did not uniquely add |
| Secret check backend unavailable (probe throws / CLI missing) | `tests/e2e/secret-check.test.ts` (CLI unavailable); `tests/unit/infra/secrets/service.test.ts` (stops when unavailable) | Process error translation; service | `SECRETS_UNAVAILABLE`, no record results | Intentional cross-layer coverage | E2E proves real propagation; the service unit isolates the stop condition |
| Secret check configuration failure before registry inspection | `tests/e2e/secret-check.test.ts` (corrupted); `tests/unit/infra/secrets/service.test.ts` (config hint) | Process; service | `SECRETS_UNAVAILABLE` | Intentional cross-layer coverage | E2E proves process error translation; the service unit owns the config hint |
| Secret check human rendering (ready, per-domain ok, missing fields) | `tests/unit/cli/meta/secret/render.test.ts`; `tests/integration/cli/meta/secret.test.ts` | Pure renderer; explicit output dispatch | Exact lines including `missing (fields)` | Intentional cross-layer coverage | Renderer owns text; integration owns the dispatch route |
| Secret config show unconfigured (missing file or missing section) | `tests/unit/cli/meta/secret.test.ts`; `tests/integration/cli/meta/secret.test.ts`; `tests/unit/infra/secrets/config.test.ts` | Handler + real files; render; config reader | Result shape vs actionable message; missing section distinct from corrupted | Intentional cross-layer coverage | The handler case is the cheapest owner of the missing-section distinction |
| Secret config show saved configuration | `tests/integration/cli/meta/secret.test.ts` ("renders a saved configuration") | Handler + real config file + render | Exact configuration lines | Exact redundancy | Same defect at a deeper layer than the removed handler equality |
| Secret config show corrupted document or invalid structure | `tests/unit/cli/meta/secret.test.ts`; `tests/e2e/secret-config.test.ts` | Handler + real files; process | `SECRETS_UNAVAILABLE` for both invalid JSON and invalid `secrets` structure | Intentional cross-layer coverage | E2E asserts only the exit; the unit case owns the structure distinction |
| Secret config set writes only after a successful probe | `tests/unit/cli/meta/secret.test.ts` ("writes the first configuration after a successful probe"); `tests/e2e/secret-config.test.ts` (real-vault set) | Handler + real file + injected probe; process | Probe invoked, document written | Intentional cross-layer coverage | Cheap handler owner plus real-vault verification |
| Secret config set probe failure leaves the file untouched | `tests/integration/cli/meta/secret.test.ts` ("keeps the file unchanged when the probe fails") | Handler + real file + render + exit | Error code and byte-identical file | Exact redundancy | Adds rendering and exit over the removed handler duplicate |
| Secret config set `--no-verify` skips the probe | `tests/integration/cli/meta/secret.test.ts` | Handler + real file + render | Verification-skipped result and no backend construction | Exact redundancy | Behavioral owner; the removed unit case asserted an implementation detail |
| Secret config set path normalization and unrelated-field preservation | `tests/unit/cli/meta/secret.test.ts`; `tests/unit/infra/secrets/config.test.ts` | Handler + real file; pure merge | `~`/relative expansion, preserved `cdpProxyPort` | Intentional cross-layer coverage | Handler composition and merge rules both needed |
| Secret config set executable detection | `tests/unit/cli/meta/secret.test.ts`; `tests/e2e/secret-config.test.ts` (clear without re-detection) | Handler + injected detector; process env | Detected path saved/reported; explicit clear skips detection | Intentional cross-layer coverage | Detector wiring vs CLI flags and `PATH` are distinct |
| Secret config set mutually exclusive options | `tests/unit/cli/meta/secret.test.ts` | Handler + real file | Error, file unchanged | Exact redundancy | Only owner |
| Secret config clear idempotence and field preservation | `tests/integration/cli/meta/secret.test.ts`; `tests/unit/infra/secrets/config-store.test.ts`; `tests/e2e/secret-config.test.ts` (invalid section) | Handler + render; store; process | Cleared flags, preserved unrelated fields | Exact redundancy | Store unit and E2E already own preservation |
| Corrupted configuration is never overwritten by set/show | `tests/e2e/secret-config.test.ts`; `tests/unit/infra/secrets/config-store.test.ts` | Process; store | Exit 1, byte-identical file | Intentional cross-layer coverage | Process safety contract plus write-path unit |
| Incremental merge and optional-field clearing through CLI flags | `tests/e2e/secret-config.test.ts`; `tests/unit/infra/secrets/config.test.ts` | Process arg mapping; pure merge | Flags map to the merged configuration | Intentional cross-layer coverage | Argument mapping exists only at the process layer |
| KeePassXC capability and availability reporting | `tests/e2e/secret-check.test.ts` (list/check unavailable); `tests/integration/infra/secrets/keepassxc.test.ts` | Process; real external tool | `SECRETS_UNAVAILABLE`, no record results, wrong-keyfile/missing-db behavior | Intentional cross-layer coverage | Real-tool behavior requires a real owner |

Removed or merged in this pilot (each verified by defect injection):

| Removed case | Former layer | Final owner |
| --- | --- | --- |
| `buildSecretRequirements` full-registry assertion | Unit (mocked service) | Integration `registry.listAll` assertion + E2E empty-scope check |
| Filtered domain without declaration | Unit (mocked service) | Integration filtered-domain + E2E filtered-domain |
| Invalid declaration result | Unit (mocked service) | Integration `VALIDATION_ERROR` + E2E invalid declaration |
| Keeps successful domains when one is missing | Unit (mocked service) | Integration "keeps other results when one domain is missing" |
| Backend unavailable during `checkAll` | Unit (mocked service) | E2E CLI-unavailable + service unit "stops when backend is unavailable" |
| Configuration failure before registry inspection | Unit (mocked service) | E2E corrupted check + service unit config hint |
| `secret list` sorting/ordering | Unit (mocked service) | Integration sorted JSON entries |
| `secret list` backend-construction failure | Unit (mocked service) | Integration corrupted list + E2E not-configured list |
| `secret config` show saved configuration equality | Unit handler | Integration rendered saved configuration |
| Probe failure leaves the file unchanged | Unit handler | Integration probe-failure case |
| `--no-verify` skips backend construction | Unit handler | Integration `--no-verify` write |
| Clear idempotence and preservation | Unit handler | Integration idempotent clear + config-store unit + E2E invalid-section clear |
| Dispatcher renders check failure with exit 1 | Output-layer generic dispatch test | `renderSecretCheckFailureOutcome` unit test + integration missing-domain case (render + exit) |
| Dispatcher renders config-set confirmation | Output-layer generic dispatch test | Renderer `renderSecretConfigSet` + integration `--no-verify` |
| E2E human secret list | Earlier E2E suite | Coverage restored by `tests/e2e/secret-list.test.ts` human-format case; renderer lines + integration sorted JSON remain cheaper owners |
| E2E empty-database list | E2E (real vault) | Renderer empty message + integration empty backend + keepassxc integration empty database |
| E2E human check readiness | E2E (real vault) | Renderer `renderSecretCheckSuccess` + integration human check |
| E2E missing required field of an existing record | E2E (real vault) | Renderer missing-field formatting + service unit field mapping + keepassxc integration missing field |
| E2E missing record JSON | E2E (real vault) | Integration missing-domain mapping + service unit checkAll |
| E2E human config set/show/clear | E2E | Renderer config renderers + integration human config cases |
| E2E real-vault wrong keyfile | E2E (real vault) | Integration probe-failure + keepassxc integration wrong keyfile |

## Capture status derivation

Pilot: `capture status` (task 3.x). Covered by
`tests/integration/cli/meta/capture/status.test.ts` with a real workspace on
disk, and by the unit derivation tests in
`tests/unit/cli/meta/capture/lib/capture-state.test.ts`.

| Failure mode | Owner | Layer and collaboration | Assertion responsibility | Class | Retention rationale |
| --- | --- | --- | --- | --- | --- |
| Individual artifact predicates (evidence/command/manifest/README/context/validation) return the wrong status or reason | Unit `derive*` tests | Pure functions | Predicate truth table, including missing/empty/whitespace/TODO branches | Intentional cross-layer coverage | Integration cannot enumerate the pure branches cheaply; the unit owner isolates predicate defects. |
| Workspace files are read, parsed, and composed into artifact states with the wrong wiring (e.g. manifest mismatch not propagated, fingerprint computed from the wrong base directory) | Integration `computeCaptureStatus` tests | `computeCaptureStatus` with a real `.websculpt` tree, real template writers, real fingerprint hashing | End-to-end derivation from files, including invalid manifest JSON and stale fingerprint | Expensive placement | Same rule-level defects; the CLI adds no distinct failure mode for these branches. |
| CLI argument mapping, JSON serialization shape, `NOT_FOUND` translation with exit 1, and `capture validate` → `capture status` persistence across processes | E2E `capture status` tests | Built CLI process | Representative user journey, serialization contract, exit behavior, cross-process validation record | Intentional cross-layer coverage | Only process-level owner of argv handling, output envelope, and persisted validation records. |
| Shared status fixture diverges from `capture new` output | E2E fixture-equivalence test | Built CLI process plus template writers | Byte-level draft/evidence equality and normalized metadata equality | Missing coverage | Prevents a cheaper fixture from silently describing a workspace the product cannot create. |

## Scope filtering and persistence

Pilot scope: `scope init|add|show|remove|destroy` and scoped
`command list`/`command domains`. Rule-level behavior moved to
`tests/integration/cli/engine/scope.test.ts` over real scanned builtin commands,
real temporary `.websculpt` trees, and the real mutation handlers. E2E retains
process wiring for the same commands and `capture finalize` auto-append.

| Failure mode | Owner | Layer and collaboration | Assertion responsibility | Class | Retention rationale |
| --- | --- | --- | --- | --- | --- |
| Ancestor walk returns the wrong scope (first match, nested precedence, root stop) | Integration `findScope` tests | Real directory tree | Nearest scope from nested directories and nested scopes | Expensive placement | Previously asserted only through CLI process launches |
| Whitelist filtering drops or keeps the wrong commands, includes stale entries, or falls back incorrectly for absent/invalid scope files | Integration `filterCommandsByScope` over real scanned commands | Pure filter plus real filesystem reads | Full visibility fallback, empty scope, stale entries, builtin inclusion, malformed shape | Expensive placement | Independent of command-entry process behavior |
| Domain filtering applied before scope selection, or `--all` bypassed incorrectly | Integration `buildCommandListResult` / `buildCommandDomainsResult` | Pure result builders over scoped command sets | Domain-after-scope ordering, exact domain match, unique sorted domains | Expensive placement | Same defect class with no process-specific failure |
| Scope mutations (init/add/remove/destroy) write the wrong whitelist, lose idempotence, or mishandle missing/duplicate scopes | Integration scope handler tests | Real handlers plus real files | Config round-trip, idempotent add/remove, `NO_SCOPE_FOUND`, `SCOPE_ALREADY_EXISTS`, directory cleanup | Expensive placement | Handler-level paths use the real filesystem |
| CLI option/argument mapping, JSON/human serialization, exit codes, and `capture finalize` scope auto-append | E2E `scope` tests | Built CLI process | Representative journeys across all scope commands and one finalize journey | Intentional cross-layer coverage | Only process-level owner of argv parsing and output envelopes |

## Capture authoring commands

Pilot scope: `capture new|validate|finalize|import|restore`. Rule-level behavior
moved to `tests/integration/cli/meta/capture/*.test.ts` with real handlers,
isolated homes, real fingerprints, and real workspace files. E2E keeps one
cross-process journey per command plus error translation.

| Failure mode | Owner | Layer and collaboration | Assertion responsibility | Class | Retention rationale |
| --- | --- | --- | --- | --- | --- |
| Workspace templates, runtime variants, name rules, and conflict warnings | Integration `new` tests | Real handler, real command scan, real files | Template bytes, runtime normalization, reserved/invalid names, user/builtin conflicts | Expensive placement | Each case previously cost a CLI process |
| Validation record content, fingerprint, failure persistence, manifest mismatch, undeclared credential read | Integration `validate` tests | Real handler, real draft files, real validation rules | Persisted record fields and error translation | Expensive placement | Same defects without process startup |
| Finalize gates (missing/failed/stale validation, evidence audit, incomplete artifacts) and install/overwrite behavior | Integration `finalize` tests | Real handler, isolated home, real installation core | Pre-install rejection reasons, installed files, backup of overwrites, workspace preservation | Expensive placement | Installation rules are filesystem behavior |
| Import backup/precedence/name derivation/EVIDENCE_MISSING/runtime entry file | Integration `import` tests | Real handler, isolated home, real installed commands | Workspace synthesis, backup snapshot, synthetic validation record, naming rules | Expensive placement | Previously only reachable through process entry |
| Restore rollback, builtin override removal, idempotence, error codes | Integration `restore` tests | Real handler, isolated home, real backup files | Installed file replacement/removal and index rebuild | Expensive placement | The process adds no distinct failure mode |
| CLI argument mapping, serialization, exit codes, and one cross-process journey per command | E2E capture files | Built CLI process | Import → validate → finalize → restore and representative error journeys | Intentional cross-layer coverage | Only process-level owner of argv and output envelopes |
| Shared capture fixture diverges from product output | E2E fixture-equivalence test | Built CLI plus template writers | Byte-level and normalized-marker equality | Missing coverage | Guards every integration test using the fixture |

## Command authoring and transfer

Pilot scope: `command draft|create|validate|import|export`. Rule-level behavior
moved to `tests/integration/cli/meta/command/*.test.ts` using the filesystem
cores extracted from the handlers (`installCommandFromSource`,
`importCommandPackage`) with explicit target directories.

| Failure mode | Owner | Layer and collaboration | Assertion responsibility | Class | Retention rationale |
| --- | --- | --- | --- | --- | --- |
| Draft file set, runtime templates, `--param` prefill, reserved domains, force behavior | Integration `draft` tests | Real handler and draft directory | File bytes, prefill, refusal/overwrite | Expensive placement | No process-specific failure |
| Create validation, identity injection, reserved domains, overwrite, stale-file removal | Integration `create` tests | Real install core with explicit `commandsDir` | Installed manifest/files and rejection reasons | Expensive placement | Handlers were only reachable through CLI |
| Validate L1-L3 aggregation, preflight vs install simulation, credential declarations, reserved domains | Integration `validate` tests | Real validation rules and real packages | Error/warning aggregation and codes | Expensive placement | Pure validation behavior |
| Import package structure, index consistency, dry-run, skip/overwrite, atomic validation abort, partial-write reporting | Integration `import` tests | Real import core with explicit target and staging roots | Planned/actual statuses and absence of side effects | Expensive placement | Filesystem and package rules |
| Export identifier resolution, target protection, evidence warning | Integration `export` tests | Real export core with explicit directories | Exported package contents and error codes | Expensive placement | No process-specific failure |
| Install-to-home wiring, registry-index rebuild, audit log, CLI option mapping, serialization, exit codes | E2E command files | Built CLI process | One journey per command plus error translation | Intentional cross-layer coverage | Only process-level owner of installation wiring and argv |
| Direct installed-command fixture diverges from `command create` | E2E fixture-equivalence test | Built CLI plus real install core | Installed file equality and discovery after index removal | Missing coverage | Guards every test that installs a command as setup |



## Explore assessment

Pilot extension: `explore assess`. Rule-level audit behavior moved to
`tests/integration/cli/meta/explore/assess.test.ts`; the pure `auditTrace`
truth table stays in `tests/unit/cli/meta/explore/lib/explore-audit.test.ts`.

| Failure mode | Owner | Layer and collaboration | Assertion responsibility | Class | Retention rationale |
| --- | --- | --- | --- | --- | --- |
| Audit branches (missing/empty headings, verified-URL and guide.md keyword gaps, candidate subsection completeness, ambiguous candidate) | Unit `auditTrace` tests | Pure function | Predicate truth table for every branch | Intentional cross-layer coverage | Cheapest owner of the branch matrix |
| Handler wiring: workspace lookup, persistence to `explore.yaml`, candidate/captureEligible derivation, audit-gap payload and error codes | Integration `handleExploreAssess` tests | Real handler, real `.websculpt` tree, real YAML persistence | Persisted assessment and returned envelope per branch | Expensive placement | Previously each branch cost a CLI process |
| CLI argument mapping, JSON envelope, exit codes, NOT_FOUND translation | E2E `explore assess` tests | Built CLI process | Representative pass, audit-gap failure, and NOT_FOUND journeys | Intentional cross-layer coverage | Only process-level owner of argv and output |

## Registry index lifecycle

Pilot scope: the `registry index` scenarios in the former
`tests/e2e/command-registry.test.ts`. Rule-level behavior moved to
`tests/integration/cli/engine/registry-index.test.ts` with injected index/USER
paths and real temporary command trees; the pure drift predicate stays in
`tests/unit/cli/engine/registry.test.ts`. The retained list, show/help, and
execution journeys live in the split E2E files and are recorded below.

| Failure mode | Owner | Layer and collaboration | Assertion responsibility | Class | Retention rationale |
| --- | --- | --- | --- | --- | --- |
| Index generation, version recording, reuse, rebuild on user change, builtin drift, stale `appVersion`, corruption recovery, lazy eviction | Integration `createCommandRegistry` / `rebuildIndex` / `readIndex` tests | Real index file, real builtin/user command trees, injected roots | Written index contents, `generatedAt` transitions, cache eviction results | Expensive placement | Each scenario previously cost several CLI launches |
| Drift predicate details (field, order, runtime, shadowing) | Unit `hasBuiltinRegistryDrift` tests | Pure function | Every drift condition | Intentional cross-layer coverage | Cheapest owner of the predicate truth table |
| Startup load through packaged paths, index generation on first invocation, rebuild after `command remove`, corruption recovery through the CLI, and `NOT_FOUND` when removing a command deleted behind the CLI's back | E2E `registry index` tests | Built CLI process | Representative process-level index journeys | Intentional cross-layer coverage | Only process-level owner of startup wiring and argv |
| `command list`/`command domains` scope, domain, and `--all` composition, ordering, and human/JSON serialization | E2E `command-registry-list.test.ts` | Built CLI process over real scanned command trees | Exact visible set, ordering, domain filtering, human count header | Intentional cross-layer coverage | Only process-level owner of argv composition and output envelopes |
| Contract cards, effective parameter types, declared credentials, and the domain help trailer | E2E `command-registry-show-help.test.ts` | Built CLI plus command renderer and Commander help | Exact JSON fields and human sections | Intentional cross-layer coverage | Renderer units cannot prove CLI option mapping or help integration |
| User command execution, parameter coercion, boolean/default handling, and the execution record | E2E `command-registry-execution.test.ts` | Built CLI plus daemon execution | Process exit, JSON envelope, `log.jsonl` record | Intentional cross-layer coverage | Only process-level owner of execution wiring and the daemon round-trip |
| Direct installed-command fixture matches `command create` and stays discoverable without an index | E2E `command-registry-execution.test.ts` (fixture equivalence) | Built CLI plus real install core | File-set equality plus byte equality for the manifest and entry file; discovery after index removal | Missing coverage | Guards the setup fixture used by registry and secret tests |
