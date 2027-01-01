# WebSculpt CLI Command Reference

This document is the reference manual for the WebSculpt CLI, covering the usage, parameters, output contracts, and known limitations of all Meta commands. For the extension command authoring spec, see the documentation under `skills/websculpt-capture`.

WebSculpt CLI is the entry point for command discovery, execution, and management. It provides the same interface for both human users and AI agents. Core capabilities fall into two categories:

- **Meta commands**: Manage the CLI itself and the command library, such as installing, creating, and uninstalling commands.
- **Extension commands**: Reusable information-retrieval workflows that encapsulate the logic of "how to fetch information from a specific website or API." First explored and captured by AI, they can be reused directly afterwards without repeatedly consuming tokens.

## 1. Command Classification and Resolution Rules

### 1.1 Classification

| Classification | Location | Description |
|------|------|------|
| **Meta** | Built into the system | Manage the CLI itself and the command library, e.g. `config init`, `command list`, `scope show` |
| **Builtin** | `src/cli/builtin/` | Default capabilities or examples distributed with the project |
| **User** | `~/.websculpt/commands/` | Custom workflows captured by users or AI during specific tasks; can override builtin |

### 1.2 Lookup Priority

When `websculpt <domain> <action>` is entered, the system resolves it in the following priority:

1. **User** — highest priority, allows overriding builtin commands with the same name
2. **Builtin** — default implementation built into the project

**Key rules**:

- Meta commands (`capture`, `command`, `config`, `daemon`, `explore`, `scope`, `secret`, `skill`) are registered at the system level and do not participate in extension command scanning, so they cannot be overridden by User or Builtin commands.
- Conflicts between User and Builtin are resolved in favor of User.

## 2. Extension Command Structure

An extension command consists of the following files:

| File | Responsibility | Required |
|------|------|----------|
| `manifest.json` | Metadata: describes command purpose, runtime, parameter list, etc. | Yes |
| `command.js` (or runtime-specific entry) | Execution logic: actual information-retrieval code | Yes |
| `README.md` | Caller-facing documentation: parameter descriptions, return values, usage examples | No (warning if missing) |
| `context.md` | Fixer-facing context: background, reuse value, page structure, failure signals | No (warning if missing) |
| `evidence.md` | Exploration evidence: verified URLs, selectors, failure signals, etc. (copied on capture path finalize) | No (not present on path A) |

**Directory structure**:

```
~/.websculpt/commands/<domain>/<action>/
  ├── manifest.json
  ├── command.js
  ├── README.md
  ├── context.md
  └── evidence.md
```

Builtin commands are physically located at `src/cli/builtin/<domain>/<action>/`, with the same structure as User commands.

**Invocation logic**:

When `websculpt <domain> <action>` is entered, the system finds the corresponding command directory according to priority, reads `manifest.json` to understand parameters and runtime, then loads the entry file for execution.

**Creation paths**

Extension commands can be created through two paths:

| Path | Command series | Draft location | Characteristics |
|------|---------|---------|------|
| **A: Direct creation** | `command draft / validate / create` | `.websculpt-drafts/` | Manual authoring or scripted scenarios; full control over the workflow |
| **B: Capture workflow** | `capture new / status / validate / finalize` | `.websculpt/captures/<name>/draft/` | Agent-driven; additionally requires `evidence.md` and state machine progression; reuses `command` validation and installation underneath, adding evidence auditing and draft fingerprint tamper-proofing |

`~/.websculpt/commands/` is the system's formal archive; only commands that pass validation can enter it. The `manifest.json` in the draft stage does not inject `id`/`domain`/`action`; during installation, CLI parameters are authoritative and forcibly injected.

**`manifest.json` key fields**:

| Field | Type | Description |
|------|------|------|
| `description` | `string` | Command purpose, required and cannot be an empty string |
| `runtime` | `string` | `node` (default), `browser`, `shell`, `python` |
| `parameters` | `array` | Parameter list, elements are `{ name, required?, default?, description?, type? }`. `type` accepts only `"string"` or `"boolean"`; when omitted, the value option `--name <value>` is preserved; `"boolean"` registers a valueless flag, and an omitted flag reaches the handler as `"false"`; other `type` values return `INVALID_PARAM_TYPE` |
| `prerequisites` | `string[]` | Optional, command-specific prerequisite descriptions |
| `requiresBrowser` | `boolean` | Whether a browser environment is required; must be `true` for `browser` runtime, must be `false` for other runtimes |
| `authRequired` | `string` | Optional, whether the command requires login/authentication: `"required"`, `"not-required"`, `"unknown"` (default) |
| `secrets` | `object` | Optional, declares the credential fields the command needs to read: `{ required?: string[], optional?: string[] }` |

`secrets.required` and `secrets.optional` allow only `username`, `password`, and `totp`, and the same field must not appear in both groups; only `browser` runtime commands can declare `secrets`. Undeclared fields cannot be read via `ctx.secrets`; see [`Auth.md`](./Auth.md#_4-1-declare-credential-dependencies-manifest-json) for details.

`id`, `domain`, and `action` are system-maintained fields, automatically injected by `command create`, and do not need to be filled in during the draft stage. `requiresBrowser` is automatically derived by `command draft` and `capture new` based on the selected runtime, and usually does not need to be manually modified.

## 3. Output Format and Global Options

### Extension commands

Execution results are output in JSON by default, facilitating programmatic and AI consumption; both success and failure include structured fields (such as `success`, `data`, `error`, `code`, `meta`, etc.).

An extension command that fails (`success: false`) exits with code `1`; a successful command (including an empty result with `success: true`) exits with code `0`. A failure `error` keeps only the unified code, message, and allowlisted extension fields (such as `domain`/`field` for `SECRET_NOT_FOUND` and `loginUrl`/`reason` for `MANUAL_LOGIN_REQUIRED`). When `login --wait` is cooperatively cancelled by the first `Ctrl+C`, it returns `MANUAL_LOGIN_REQUIRED` with `reason: "aborted"` and the process exit code is `130`; a run cancelled by the caller through the daemon `cancel` protocol returns `COMMAND_CANCELLED` (the CLI itself sends a cancel only for `login --wait`).

### Meta commands

Default output is human-readable text (such as concise lists, status prompts), and can be switched to structured JSON via global options:

Meta commands also exit with code `1` on failure.

```bash
websculpt --format json <meta-command>    # or -f json
```

## 4. Meta Command Reference

### 4.1 `config`

#### `config init`

Initialize the `~/.websculpt` directory structure, including configuration, command library, and log files.

```bash
websculpt config init
```

> **Credential config:** Use `websculpt secret config set` to write the `secrets` field in `config.json` that locates the KeePassXC database for browser commands that read credentials and for `websculpt secret` commands; when it is missing, those commands fail with `SECRETS_UNAVAILABLE`.

---

### 4.2 `daemon`

Manage the background browser daemon process. Extension commands with `browser` runtime are actually executed by this daemon.

#### `daemon status`

Query daemon health and resource status.

```bash
websculpt daemon status
```

**Output fields**

| Field | Description |
|------|------|
| `pid` | Process ID |
| `uptime` | Uptime in seconds |
| `healthy` | Overall health status |
| `degraded` | Whether the latest memory sample reached the warning threshold; unrelated to execution-count restarts |
| `browser.connected` | Whether the browser is connected |
| `browser.lazy` | Whether this daemon instance has never attempted a browser connection |
| `browser.pages` | Current number of open tabs |
| `sessions.active` | Current number of active sessions |
| `sessions.max` | Maximum concurrent sessions |
| `sessions.total` | Cumulative executions since this daemon instance started |
| `resources.rssMB` | Process RSS memory in MB |
| `resources.heapUsedMB` / `heapTotalMB` | Used and total V8 heap memory in MB |
| `limits` | Effective timeout, concurrency, page, memory, and execution-count limits |

JSON mode returns the complete `limits` object, including the 500/800/1200 MB memory thresholds and the consecutive-sample count for the Limit threshold. Human mode currently displays command timeout, maximum sessions, maximum pages, and the execution-count restart threshold; use JSON mode to inspect the complete memory limits.

**Key behaviors**

- Returns error `DAEMON_NOT_RUNNING` when the daemon is not running
- Returns error `DAEMON_UNREACHABLE` when the daemon is running but the health endpoint is unreachable or its health response has an invalid structure

---

#### `daemon logs [--lines <n>]`

Display recent entries from the daemon log file.

```bash
websculpt daemon logs [--lines <n>]
```

| Option | Description |
|------|------|
| `--lines <n>` | Number of lines to display, default 50 |

Returns error `NO_LOGS_AVAILABLE` when the log does not exist or cannot be read.

---

#### `daemon start`

Start the background daemon (if not already running).

```bash
websculpt daemon start
```

Returns a prompt when already running and healthy; does not start duplicate instances.

---

#### `daemon restart`

Restart the background daemon. Performs a graceful stop first, waits 500ms, then starts a new instance to ensure the OS releases sockets and other resources.

```bash
websculpt daemon restart
```

---

#### `daemon stop`

Stop the running daemon process.

```bash
websculpt daemon stop
```

**Key behaviors**

- Sends a graceful stop request to the daemon and waits for the process to exit
- If the process does not respond, performs a force kill and cleans up state files
- Returns "Daemon was not running" when the target process does not exist

Returns `DAEMON_STOP_FAILED` on failure (only when the process resists force termination).

---

### 4.3 `command`

#### `command list [<domain>]`

List available extension commands in the current environment, annotated with source (builtin / user).

By default, if a `.websculpt/scope.json` exists in the current working directory or any ancestor directory, only whitelisted commands are returned; when no scope is found, all commands are returned. Use `--all` to bypass scope filtering.

When the `[domain]` positional argument is given, an exact-match domain filter is applied after scope filtering, listing only commands under that domain. `--all` bypasses only the scope filter, not the domain filter. An unknown domain returns an empty list (exit code 0) without an error.

```bash
websculpt command list [<domain>] [--all]
```

| Argument/Option | Description |
|------|------|
| `[domain]` | Optional; list only commands of the given domain (exact match) |
| `--all` | Show all commands, ignoring the scope whitelist |

---

#### `command domains`

List all domains in the currently visible command set, deduplicated and sorted alphabetically.

Scope-constrained by default: the domain list is derived from the command set after scope filtering, so domains declared in the scope whitelist without an installed command do not appear in the output. Use `--all` to bypass scope filtering and list every domain in the registry.

```bash
websculpt command domains [--all]
```

| Option | Description |
|------|------|
| `--all` | Show all domains, ignoring the scope whitelist |

**Output**

- human: count header + comma-separated list (wrapped), e.g. `Domains (7):`
- JSON: `{ "success": true, "domains": ["bilibili", "zhihu", ...] }`

---

#### `command draft`

Generate a compliant command skeleton directory.

```bash
websculpt command draft <domain> <action> [options]
```

| Option | Description |
|------|------|
| `--runtime <rt>` | `node` (default), `browser`, `shell`, `python` |
| `--to <path>` | Output directory (default `.websculpt-drafts/<domain>-<action>/`) |
| `--param <spec>` | Pre-declare parameters (repeatable), e.g. `name:required`, `limit:default=10` |
| `--force` | Overwrite existing draft directory |

**Key behaviors**

- Reserved domains (`command`, `config`, `skill`, `daemon`, `capture`, `scope`, `explore`, `secret`) return error `RESERVED_DOMAIN`; target directory already exists without `--force` returns error `ALREADY_EXISTS`
- Generates `manifest.json` (without `id`/`domain`/`action`), entry file, `README.md`, `context.md`
- `shell`/`python` runtimes trigger `RUNTIME_NOT_EXECUTABLE` warning (not executable)

> **Limitation:** Only outputs deterministic templates; does not perform L1-L3 validation; call `command validate` for pre-flight checks after modification.

---

#### `command create`

Create a user-defined command from a directory and install it to `~/.websculpt/commands/<domain>/<action>/`.

```bash
websculpt command create <domain> <action> --from-dir <path> [options]
```

| Option | Description |
|------|------|
| `--from-dir <path>` | Source directory path (**required**) |
| `--force` | Overwrite existing command with the same name |

**Key behaviors**

- Reserved domains return error `RESERVED_DOMAIN`; existing command without `--force` returns error `ALREADY_EXISTS`
- Uses CLI parameters as authoritative, forcibly overwrites/injects manifest `id`/`domain`/`action`
- Performs L1-L3 layered validation; failure prevents disk write; no `--skip-validation` option

> **Limitation:** `shell` and `python` runtimes currently cannot be actually executed.

---

#### `command validate`

Pre-flight check of command package compliance; validates only, does not write to disk.

```bash
websculpt command validate --from-dir <path> [domain] [action]
```

**Key behaviors**

- **Without `[domain] [action]`**: validates manifest self-consistency + L2 compliance + L3 contract; warns when `id`/`domain`/`action` are missing (`create` will inject them)
- **With `[domain] [action]`**: additionally validates the complete state after injection (including consistency), simulating the disk-write preview of `create`
- A statically identifiable `ctx.secrets.get("...")` read in a browser command that is not declared in `manifest.secrets.required` / `optional` returns `UNDECLARED_SECRET`; dynamic reads are enforced only at runtime. See [`Auth.md`](./Auth.md#_4-1-declare-credential-dependencies-manifest-json) for the full boundary
- Validation failure returns `VALIDATION_ERROR` and a details list; passing with warnings returns `success: true` with `warnings`

---

#### `command show`

View the full contract card for an extension command, including metadata, parameters, runtime prerequisites, and asset integrity.

```bash
websculpt command show <domain> <action> [options]
```

| Option | Description |
|------|------|
| `--include-readme` | Append the raw `README.md` from the command directory to the output |

**Output fields**

| Field | Description |
|------|------|
| `id` / `domain` / `action` | Command identity |
| `description` | Command purpose |
| `runtime` | Execution runtime |
| `source` | Source (`builtin` / `user`) |
| `parameters` | Full parameter contract (including `required`, `type`, `default`, `description`) |
| `prerequisites` | Merged prerequisites (system-level + command-level) |
| `secrets` | Credential dependency declaration (`required` / `optional`); omitted when undeclared |

**Key behaviors**

- Returns error `NOT_FOUND` when the command does not exist
- `prerequisites` automatically merges runtime system prerequisites with `manifest.prerequisites`
- When `secrets` is declared, human output adds a credential section showing the fields by `required` / `optional`, with an empty group as `-`; JSON preserves the declaration unchanged
- Human parameter rows show the parameter type; parameters without `type` render as `string`
- Credential output contains declaration metadata only and never reads or displays credential values
- `--include-readme` is opt-in: `README.md` is not read by default

---

#### `command remove`

Uninstall a user-defined command, deleting the `<domain>/<action>/` directory, and automatically cleaning up the parent directory when the domain is empty.

```bash
websculpt command remove <domain> <action>
```

**Key behaviors**

- Cannot delete builtin commands (returns error `CANNOT_REMOVE_BUILTIN`)
- Returns error `NOT_FOUND` when the target command does not exist
- Rebuilds the registry index after deletion

---

#### `command export`

Export currently visible extension commands into a portable directory package, suitable for sharing across WebSculpt installations or versioning via Git.

```bash
websculpt command export [identifiers...] --to <dir> [--force]
```

| Option | Description |
|------|------|
| `--to <dir>` | Target directory for the export package (**required**) |
| `--force` | Overwrite non-empty target directory |

| Argument (positional) | Description |
|------|------|
| `[identifiers...]` | Optional, commands to export. Can mix domains and commands: `domain` (all commands in that domain) or `domain/action` (single command). Omitting exports all visible commands |

**Export package structure**

```
<dir>/
  ├── index.json          ← commands array
  └── commands/
      └── <domain>/
          └── <action>/
              ├── manifest.json
              ├── command.js
              ├── README.md      (if present)
              ├── context.md     (if present)
              └── evidence.md    (if present)
```

**Key behaviors**

- Exports the effective runtime view after user-over-builtin resolution (equivalent to `command list --all`, unaffected by scope whitelist)
- Returns error `NO_COMMANDS_MATCHED` when no commands match the given identifiers
- Returns error `DIRECTORY_NOT_EMPTY` when the target directory exists and is non-empty without `--force`; `--force` clears the target directory before writing
- When exported commands contain `evidence.md`, the result includes an `EVIDENCE_INCLUDED` warning reminding users to review content before sharing

---

#### `command import`

Install commands from an export package into the local user command library.

```bash
websculpt command import --from <dir> [--force] [--dry-run]
```

| Option | Description |
|------|------|
| `--from <dir>` | Path to the export package directory (**required**) |
| `--force` | Overwrite existing user commands with the same name |
| `--dry-run` | Validate and report conflicts without writing any files or modifying the registry |

**Key behaviors**

- Requires a `commands/` subdirectory inside the package; otherwise returns error `MISSING_COMMANDS_DIR`
- If `index.json` exists, its `commands` array must exactly match the actual directories under `commands/`; otherwise returns error `INDEX_MISMATCH`
- If `index.json` does not exist, import discovers commands by scanning `commands/` directly
- Runs L1–L3 layered validation on all commands before writing: any validation failure aborts the entire import with zero side effects, returning `VALIDATION_ERROR` with per-command error details
- Reserved domain commands (`command`, `config`, `skill`, `daemon`, `capture`, `scope`, `explore`, `secret`) are rejected during validation
- Existing user commands: skipped by default (status `skipped`), overwritten with `--force` (status `overwritten`)
- A new version is fully written before it replaces the old one; a failed commit leaves the old version intact and restores it when possible
- A batch stops after the first write failure: completed commands keep their actual status, the failing command is marked `failed`, and unprocessed commands are marked `not_attempted`; the response includes the complete `results`, with `success: false` and the top-level code `IMPORT_ERROR`
- When restoring the previous version fails, the failed entry carries `recoveryPath` pointing at the preserved copy
- After a successful non-dry-run import that actually installed or overwrote a command declaring credential fields, the result carries a `SECRETS_CHECK_RECOMMENDED` warning recommending `websculpt secret check`; it appears in both JSON and human output, and the import never accesses the vault
- `--dry-run` performs no writes and does not rebuild the registry index

**Result status per command**

| Status | Description |
|------|------|
| `installed` | Newly installed command |
| `overwritten` | Existing command replaced via `--force` |
| `skipped` | Existing command skipped (no `--force`) |
| `failed` | Command whose write failed, with `error: { code, message }`; includes `recoveryPath` when restoring the previous version failed |
| `not_attempted` | Command not executed because an earlier write failed |

---

### 4.4 `explore`

Manage the explore workspace, providing filesystem authenticity and CLI hard constraints for the Agent's exploration phase.

```bash
websculpt explore new <name> --intent <intent> [--force]
websculpt explore assess <name>
```

| Subcommand | Purpose |
|--------|------|
| `new` | Create workspace, generate `explore.yaml` and `trace.md` templates |
| `assess` | Audit structural integrity and safety rules of `trace.md`, write results to `explore.yaml` |

**Options**

| Option | Description |
|------|------|
| `--intent <intent>` | Required for `new`, description of the exploration target |
| `--force` | `new` overwrites existing workspace |

**Key behaviors**

- `explore new` requires names to match `^[a-z0-9-]+$`, otherwise returns error `INVALID_EXPLORE_NAME`
- Returns error `EXPLORE_ALREADY_EXISTS` when workspace already exists without `--force`
- `explore assess` returns error `NOT_FOUND` when workspace does not exist
- Returns error `EXPLORE_AUDIT_FAILED` when `trace.md` is missing
- Audit logic: L1 (5 mandatory H2 headings) → L2 (content non-empty) → L3 (keyword safety rules) → Assessment H3 subsection integrity check

---

### 4.5 `capture`

Manage the command capture workspace, converting verified information-retrieval paths into reusable extension commands.

```bash
websculpt capture new <name> --domain <domain> --action <action> --runtime <runtime> [--force]
websculpt capture import <domain> <action> [--name <name>]
websculpt capture restore <workspace-name>
websculpt capture status <name>
websculpt capture validate <name>
websculpt capture finalize <name> [--force]
```

| Subcommand | Purpose |
|--------|------|
| `new` | Create workspace, generate `capture.yaml`, `evidence.md`, and `draft/` skeleton |
| `import` | Reverse-import an installed command into a capture workspace for modification or maintenance |
| `restore` | Restore an installed command from the workspace's `backup/` snapshot taken at `capture import` time |
| `status` | Query workspace status, returning completion of 6 artifacts, `readyToFinalize`, and `next.action` |
| `validate` | Pre-flight check draft compliance; writes `validation.json` with fingerprint on success |
| `finalize` | Install into the command library; only executable when `status` returns `readyToFinalize: true` |

**Options**

| Option | Description |
|------|------|
| `--domain <domain>` | Required for `new`, target command domain |
| `--action <action>` | Required for `new`, target command action |
| `--runtime <runtime>` | Required for `new`, `node` / `browser` / `shell` / `python` |
| `--name <name>` | Optional for `import`, custom workspace name (defaults to `<domain>-<action>-<YYMMDD>`, with automatic `-1`, `-2` suffix on collision) |
| `--force` | For `new`, overwrite existing workspace; for `finalize`, overwrite existing user command |

**Key behaviors**

- `import` lookup priority: User > Builtin; the imported command must contain `evidence.md`, otherwise returns error `EVIDENCE_MISSING`
- On successful `import`, the original command is copied to the workspace's `backup/` directory and `sourceType` (`user` or `builtin`) is recorded in `capture.yaml`
- `restore` rolls back according to `sourceType`: for user commands, `backup/` overwrites the installation directory; for builtin commands, the user override is removed so the builtin becomes effective again
- When the workspace does not exist, `sourceType` is missing, or `backup/` is missing, `restore` returns `NOT_FOUND`, `WORKSPACE_NOT_RESTORABLE`, or `BACKUP_NOT_FOUND` respectively
- On successful `import`, all artifacts are pre-set to `done`; `capture status` returns `nextAction: finalize` immediately
- After modifying draft files in an imported workspace, the fingerprint becomes stale and `validation` regresses to `blocked`; re-run `validate → finalize --force`

For detailed state machine and validation logic, see [`Capture.md`](./Capture.md).

---

### 4.6 `skill`

#### `skill install`

Install built-in WebSculpt skills into agent directories.

```bash
websculpt skill install [name] [options]
```

| Parameter | Description |
|------|------|
| `name` | Optional, specify a single skill name (e.g. `capture`, `explore`, `scope`); omit to install all built-in skills |

| Option | Description |
|------|------|
| `-g, --global` | Install to the global agent directory |
| `-a, --agents <agents>` | Specify target agents, comma-separated (`claude`, `codex`, `agents`, `workbuddy`, `all`) |
| `--from <path>` | Explicitly specify the skill source directory, overriding automatic detection |
| `--lang <lang>` | Language version: `en` (default) or `zh` |
| `--force` | Overwrite existing installation |

**Key behaviors**

- Default local scope; automatically scans for existing agent directories under the current directory; returns error `AGENT_DIRS_NOT_FOUND` if none exist
- Without `--force`, skips if the target already exists (`skipped`)
- Reports results per agent + skill (`installed` / `skipped` / `replaced`)

---

#### `skill uninstall`

Remove WebSculpt skills from agent directories.

```bash
websculpt skill uninstall [name] [options]
```

| Parameter | Description |
|------|------|
| `name` | Optional, specify a single skill name (e.g. `capture`, `explore`, `scope`); omit to remove all `websculpt-*` skills |

| Option | Description |
|------|------|
| `-g, --global` | Uninstall from the global agent directory |
| `-a, --agents <agents>` | Specify target agents |

**Key behaviors**

- Default local scope
- Reports results per agent + skill (`removed` / `not_found`)
- Exits with code 1 if all targets report `not_found`

---

#### `skill status`

View the skill installation status of each agent.

```bash
websculpt skill status
```

**Key behaviors**

- Groups by agent, reports installation status per skill (`installed` / `not installed`) and effective scope (`local` / `global`)
- Local installation takes precedence over global

---

### 4.7 `scope`

Manage project-level command visibility. By maintaining a `scope.json` whitelist in the current directory, control which extension commands appear in `command list`, `command domains`, and CLI help. For `command list <domain>`, the domain filter is applied after scope filtering; `--all` on both commands bypasses only the scope filter.

```bash
websculpt scope init
websculpt scope destroy
websculpt scope show
websculpt scope add <identifier>
websculpt scope remove <identifier>
```

| Subcommand | Purpose |
|--------|------|
| `init` | Initialize a scope in the current directory (creates `.websculpt/scope.json`) |
| `destroy` | Destroy the scope in the current directory |
| `show` | Display the active scope configuration and whitelist validity |
| `add` | Add a command to the whitelist; `identifier` can be `domain/action` or `domain` (bulk-adds all commands in that domain) |
| `remove` | Remove a command from the whitelist; supports `domain/action` or `domain` (bulk-removes all commands in that domain) |

#### `scope init`

Initialize a scope in the current directory.

```bash
websculpt scope init
```

**Key behaviors**

- Creates `.websculpt/scope.json` in the current directory (whitelist starts empty)
- Returns error `SCOPE_ALREADY_EXISTS` if a scope already exists

---

#### `scope destroy`

Destroy the scope in the current directory.

```bash
websculpt scope destroy
```

**Key behaviors**

- Only deletes `.websculpt/scope.json` in the current directory; does not affect ancestor scopes
- Returns error `NO_SCOPE_FOUND` if no scope exists

---

#### `scope show`

Display the active scope configuration.

```bash
websculpt scope show
```

**Key behaviors**

- Traverses upward from the current directory and displays the nearest `scope.json` whitelist along with the availability status (`valid`) of each command
- Returns a message when no scope is configured: "No scope configured in this directory. All commands are visible."

---

#### `scope add <identifier>`

Add a command to the active scope whitelist.

```bash
websculpt scope add <identifier>
```

| Parameter | Description |
|------|------|
| `identifier` | `domain/action` or `domain` (bulk-adds all existing commands in that domain) |

**Key behaviors**

- Operates on the **nearest** scope found by upward traversal
- Returns error `NO_SCOPE_FOUND` when no scope exists
- Duplicate commands are automatically deduplicated

---

#### `scope remove <identifier>`

Remove a command from the active scope whitelist.

```bash
websculpt scope remove <identifier>
```

| Parameter | Description |
|------|------|
| `identifier` | `domain/action` or `domain` (bulk-removes all commands in that domain) |

**Key behaviors**

- Operates on the **nearest** scope found by upward traversal
- Returns error `NO_SCOPE_FOUND` when no scope exists

---

### 4.8 `secret`

Manage the KeePassXC connection configuration, credential self-checks, and inventory queries. Credentials themselves are entered in the KeePassXC client; `secret` does not write to the vault. For the full contract, see [`Auth.md`](./Auth.md#_6-credential-command-and-error-code-reference).

#### `secret config`

Show the current KeePassXC connection configuration without printing credential values.

```bash
websculpt secret config
websculpt -f json secret config
```

**Output**

- human: one line each for `backend`, `unlock`, `database`, `keyfile`, and optional `group` and `executable`; when unconfigured, prints `secrets: not configured` with setup guidance
- JSON: `{ "success": true, "configured": true, "config": { ... } }`, or `{ "success": true, "configured": false }` when unconfigured

---

#### `secret config set`

Write or incrementally update the `secrets` configuration in `~/.websculpt/config.json`. Stored paths are always absolute.

```bash
# First configuration
websculpt secret config set --database ~/vault/websculpt.kdbx --keyfile ~/vault/websculpt.keyx

# Later adjustments (an existing configuration is required)
websculpt secret config set --group WebSculpt
websculpt secret config set --clear-group
websculpt secret config set --clear-executable --no-verify   # falls back to PATH; skips verification when no CLI is on PATH

# Save now, verify later
websculpt secret config set --database ~/vault/websculpt.kdbx --keyfile ~/vault/websculpt.keyx --no-verify
```

| Parameter | Description |
|------|------|
| `--database <path>` | `.kdbx` path; required for the first configuration |
| `--keyfile <path>` | `.keyx` path; required for the first configuration |
| `--group <name>` | Optional group name; mutually exclusive with `--clear-group` |
| `--executable <path>` | `keepassxc-cli` path; mutually exclusive with `--clear-executable` |
| `--clear-group` | Remove the saved `group` |
| `--clear-executable` | Remove the saved `executable` and skip automatic detection for this call |
| `--no-verify` | Skip the pre-write file check and KeePassXC probe |

**Key behaviors**

- The first configuration adds `backend: "keepassxc"` and `unlock: "keyfile"` and initializes `"version": "1"` when the file is missing; later calls merge only the provided fields (except an automatically detected `executable`).
- `--database`, `--keyfile`, and `--executable` accept `~` and relative paths, which are converted to absolute paths before writing; other configuration fields are preserved.
- When no `--executable` is given and none is configured, detection checks `PATH` first and then platform install locations: the KeePassXC directories under Program Files, Program Files (x86), and `%LOCALAPPDATA%\Programs` on Windows; `/Applications/KeePassXC.app/Contents/MacOS`, `/opt/homebrew/bin`, and `/usr/local/bin` on macOS; `/usr/bin`, `/usr/local/bin`, and `/snap/bin` on Linux. A successful result includes `detectedExecutable`.
- By default the command checks file readability and runs a KeePassXC probe (keyfile-only unlock; validates the group when one is configured); a failure returns `SECRETS_UNAVAILABLE` and leaves the original file untouched.
- After `--clear-executable`, the configuration falls back to `PATH`; if `keepassxc-cli` is not on `PATH`, the default probe fails without writing, so combine it with `--no-verify`.
- `--no-verify` validates only parameters, merged structure, and paths before writing and marks the result with `verified: false`; automatic detection still runs.
- Mutually exclusive parameters, a corrupted configuration, or a write failure all abort without leaving a partial configuration.

---

#### `secret config clear`

Idempotently remove the `secrets` field while preserving other settings; an already unconfigured file also succeeds. Only a valid JSON object is required, so a structurally invalid `secrets` section can be removed directly; corrupted JSON returns `SECRETS_UNAVAILABLE` without touching the file.

```bash
websculpt secret config clear
```

---

#### `secret list`

List the domains and field names entered in the password vault, without outputting any field values. Outputs human-readable text by default; `-f json` outputs structured results.

```bash
websculpt secret list
websculpt -f json secret list
```

**Output**

- human: one line per domain, in the form `<domain>: <field-names>`
- JSON: `{ "success": true, "backend": "keepassxc", "entries": [{ "domain": "github", "fields": ["username", "password", "totp"] }] }`

Results are sorted by domain lexicographically, and fields are output in the fixed order `username`, `password`, `totp`.

---

#### `secret check [domain]`

Verify that the credential backend is available and reconcile the `secrets.required` fields declared by effective commands.

```bash
websculpt secret check
websculpt secret check github
```

| Argument | Description |
|------|------|
| `[domain]` | Optional; check only the unique entry with the same title for the given domain and its declared required fields |

**Check scope**

- When `domain` is omitted, check the complete effective registry; this is **not** affected by the current project scope filter. See [`Auth.md`](./Auth.md#_6-credential-command-and-error-code-reference) for the full scope and output contract.
- When `domain` is given, check the unique entry with the same title in the vault; if any effective command declares required fields for that domain, validate those fields as well.

**Key behaviors**

- When a domain's record or required fields are missing, continue checking other domains and finally return `SECRET_NOT_FOUND`; `results` keeps per-domain status and includes the `missing` field list when applicable.
- When the vault is unavailable (not configured, invalid `secrets` configuration, `keepassxc-cli` missing, or `.kdbx` / `.keyx` unreadable or unable to unlock), stop checking and return `SECRETS_UNAVAILABLE`.
- When an effective command contains an invalid `secrets` declaration (illegal field, duplicate declaration, or wrong structure), return `VALIDATION_ERROR` and point at the corresponding command; when `domain` is given, only that domain's declarations are validated.
- Returns `success: true` only when all checks pass; a missing `optional` field does not cause failure.

---

## 5. Usage Examples

### 5.1 Invoke a builtin command

```bash
websculpt github get-trending
```

### 5.2 View help

Use `--help` to view global help or help for a specific command.

```bash
websculpt --help
websculpt github --help
websculpt github get-trending --help
```

---

### 5.3 Creating an extension command: two paths compared

Using the creation of the `mysite fetch` command as an example. Both paths ultimately install to `~/.websculpt/commands/mysite/fetch/`, with an identical command package structure.

**Path A: Direct creation (`command` series)**

Suitable for manual authoring or scenarios with clear requirements.

```bash
# 1. Generate skeleton
websculpt command draft mysite fetch --runtime browser --param url:required

# 2. Edit business logic under .websculpt-drafts/mysite-fetch/

# 3. Pre-flight check and install
websculpt command validate --from-dir .websculpt-drafts/mysite-fetch/ mysite fetch
websculpt command create mysite fetch --from-dir .websculpt-drafts/mysite-fetch/
```

**Path B: Capture workflow (`capture` series)**

Suitable for agent-driven workflows, requiring recorded exploration evidence and step-by-step progression through a state machine.

```bash
# 1. Create workspace
websculpt capture new mysite-fetch --domain mysite --action fetch --runtime browser

# 2. Status-driven loop: proceed step by step according to next.action returned by capture status
websculpt capture status mysite-fetch   # → fill-evidence
# Edit evidence.md
websculpt capture status mysite-fetch   # → fill-command
# Edit draft/command.js
# ... continue according to status until finalize

# 3. Validate and install
websculpt capture validate mysite-fetch
websculpt capture finalize mysite-fetch
```

**Path C: Reverse import (`capture import`)**

Suitable for modifying or maintaining existing commands. Reconstructs a capture workspace from the command library, preserving the original `evidence.md` with draft files pre-filled from the installed version.

```bash
# 1. Reverse import
websculpt capture import mysite fetch --name mysite-maintain

# 2. Modify draft/ files...

# 3. Validate and install (re-validation required after modification)
websculpt capture status mysite-maintain    # → validate (if draft was modified)
websculpt capture validate mysite-maintain
websculpt capture finalize mysite-maintain --force

# 4. If the repair fails, roll back to the snapshot taken at import time
websculpt capture restore mysite-maintain
```

### 5.4 Invoke and uninstall

```bash
# Invoke
websculpt mysite fetch --url https://example.com

# View all installed commands
websculpt command list

# Uninstall
websculpt command remove mysite fetch
```

## 6. Logging Rules

Extension command execution results are appended to `~/.websculpt/log.jsonl`; Meta commands are not logged. There is currently no automatic cleanup or rotation mechanism.
