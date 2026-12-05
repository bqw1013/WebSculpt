# WebSculpt Authentication Implementation Design Decisions

::: info Document status
This document records the settled implementation decisions for the authentication and credential capabilities. Account/password auto-login, manual login (`--wait`), `ctx.clearDomainStorage()`, `logout`, two-channel cancellation, and the session lifecycle are implemented; real-browser storage verification and controlled-site acceptance are recorded in 7.10 and 7.11, and the real-terminal two-stage `Ctrl+C` acceptance is complete (7.12; the verification method for the second-press branch is described there). For the user- and AI-agent-facing command contract see [`Auth.md`](./Auth.md); this document is for implementers and explains the decision background, runtime boundaries, and key-scenario choices.
:::

## 1. Goals and Non-Goals

The goal of the first version is: under the premise of **trusted local commands**, reuse the browser session, provide automatic login for account/password platforms, and prevent credentials from accidentally entering CLI output and AI context through ordinary return values, exceptions, or logs.

The first version explicitly does not do:

- a credential sandbox that defends against malicious commands;
- an npm implementation route for KDBX / Argon2 / TOTP;
- a resident unlock service or a daemon-wide plaintext credential cache;
- write capabilities such as creating or editing KeePassXC databases;
- other backends such as OS password managers, Bitwarden, or 1Password;
- per-platform multi-account switching;
- data-erasure guarantees for all tabs and all storage media.

## 2. Execution Background

The CLI and daemon are two processes. The CLI receives commands and outputs results; the daemon connects to the existing browser and executes `browser` runtime commands.

The data path of account/password login is:

```text
User / AI Agent
    │
    ▼
CLI ──local IPC without credentials──► daemon
                                          │
                                          ▼
                                    platform login command
                                          │ ctx.secrets.get()
                                          ▼
                                   keepassxc-cli subprocess
                                          │
                                          ▼
                                     .kdbx + .keyx
```

`keepassxc-cli` unlocks the entire vault in a short-lived subprocess, and the daemon receives only the fields the current command needs. The platform command then fills the password into the web page. Whether the official CLI or an npm library is used, the plaintext password of the selected account ultimately enters the login command; the official CLI approach narrows **where the entire vault is decrypted**; it does not eliminate the plaintext password itself.

## 3. Decision Summary

| ID | Decision | Conclusion |
| :--- | :--- | :--- |
| D01 | Security boundary | Trusted commands + accidental-leak prevention, no malicious-command sandbox |
| D02 | KeePassXC enablement scope | Enabled on demand only for account/password credential reads and `secret` commands |
| D03 | KDBX read implementation | Use the official `keepassxc-cli`; introduce no KDBX / Argon2 / TOTP npm dependencies |
| D04 | Credential process and cache | Read within the daemon, not via CLI IPC; single-command cache only |
| D05 | Output redaction | Covers own structured output and logs; does not promise to prevent active exfiltration |
| D06 | Error extension fields | Passed by an error-code allowlist; arbitrary Error properties are not forwarded |
| D07 | Foreground wait and cancellation | 120 seconds by default; close the login page directly; serialize auth writes per domain |
| D08 | `logout` cleanup target | Ensure the platform login state is invalidated; no guarantee of erasing data from all tabs |
| D09 | Configuration rules | Strict parsing; absolute paths or `~`; explicit CLI path allowed |
| D10 | Record and field rules | Field allowlist, exact match within the group, duplicate-title conflicts |
| D11 | Login-state detection | Must not treat an exception as logged-out without clear evidence; no implicit auto-login |

## 4. Settled Decisions

### D01: Trusted Commands and Accidental-Leak Prevention

**Background**: Extension commands are JavaScript executed in the same process as the daemon and can use Node.js built-in modules. Once a command obtains a password, it can technically print it, write it to a file, or send it to the network. Output redaction cannot fully block these behaviors.

**Decision**:

- The first version treats commands as trusted local code; importing third-party commands carries the same trust premise as installing local programs.
- The runtime is responsible for declarative reads, short-term holding, and structured-exit redaction.
- Documentation must not claim that commands run in a password sandbox, nor promise to defend against active malicious exfiltration.
- The command authoring rules prohibit printing, returning, throwing, or persisting credentials.

### D02: KeePassXC Fully Enabled On Demand

**Background**: Login-free, SSO, QR code, and existing valid sessions do not need the password vault. If the daemon forces KeePassXC initialization at startup, unrelated platforms would also depend on the password vault environment.

**Decision**:

- KeePassXC is not a global precondition for WebSculpt or the daemon.
- `auth-status`, `logout`, SSO, Magic Link, and QR code login do not trigger KeePassXC.
- Account/password `login` must check the login state first; when already logged in it succeeds directly without reading the vault.
- Only the first `ctx.secrets.get()` and `websculpt secret list/check` trigger backend initialization and CLI invocation.
- Only when credentials are actually read does a missing configuration or CLI return `SECRETS_UNAVAILABLE`.
- The KeePassXC desktop application does not need to stay running; it is still used to create and maintain the vault, while the CLI is a runtime read dependency.

### D03: Use the Official `keepassxc-cli`

**Background**: An npm library can provide a structured API and remove the runtime CLI dependency, but it decrypts the entire vault into the WebSculpt process and introduces responsibility for format, key derivation, and TOTP compatibility.

**Decision**:

- Use the `keepassxc-cli` bundled with KeePassXC, invoked via `spawn` / `execFile` argument arrays with `shell: false`.
- Do not introduce KDBX, Argon2, or TOTP dependencies such as `kdbxweb`, `kdbx-wasm`, `hash-wasm`, `otpauth`, or `otplib`.
- Use the CLI's keyfile-only unlock, per-field reads, and native TOTP capability; do not implement TOTP ourselves.
- Look up the CLI from `PATH` by default; allow an explicit path via `secrets.executable`.
- Concentrate all process invocation, output parsing, version differences, and error mapping in a single backend adapter; platform commands must not launch KeePassXC directly.
- Do not use a long-lived interactive KeePassXC shell; the fields needed by one command are read in a single credential-loading flow.

**Alternatives evaluated during selection (2026-12-05)**:

| Option | Conclusion at the time |
| :--- | :--- |
| `kdbxweb` | A mature base library used by KeeWeb, but the latest npm release dates to 2021, and KDBX4 Argon2 requires the caller to fill in the gap |
| `@keenext/kdbxweb` | Actively maintained with several compatibility fixes, but still requires DOM, Argon2, and TOTP components; the fork and KeeNext are still relatively new |
| `kdbx-wasm` | Zero-dependency and supports the formats needed for keyfile-only, but supports only KDBX4, is relatively new, uses a synchronous decryption path in Node, and still needs separate TOTP |
| `@hazae41/kdbx` | A lower-level API; existing documentation is insufficient to confirm the compatibility cost with KeePassXC keyfiles and entries |
| `@varlock/keepass-plugin` | Valuable as a reference for both file and CLI modes, but it is a Varlock plugin, not a general embedding API |

If the npm route is reconsidered in the future, the full implications of decrypting the entire vault inside the daemon, KDF blocking, and KeePassXC TOTP compatibility must be re-evaluated; do not merely replace the read function.

### D04: Read Credentials in the Daemon, Single-Command Cache Only

**Background**: Browser commands actually run in the daemon. If the CLI reads the password first and forwards it, the plaintext propagation path expands; if the daemon caches for the long term, one unlock becomes long-term plaintext holding.

**Decision**:

- Credentials for browser commands are read inside the daemon; the CLI never touches passwords.
- IPC between the CLI and daemon carries only commands, parameters, and non-sensitive configuration — never passwords, TOTP, or vault contents.
- The daemon reads configuration on each command execution, so configuration changes take effect without restarting the daemon.
- The credential cache lives on the single command's `ctx`, loading the current domain and declared fields on first read.
- Repeated reads of the same field within one command reuse the result without launching the subprocess again.
- TOTP is generated by KeePassXC when the command actually requests it, with no cross-command cache.
- After the command ends, credential references are dropped; no unlocked database or plaintext credential is retained for subsequent commands.
- No promise of physical memory erasure of JavaScript strings — only a promise not to actively cache long-term.

### D05: Unified Redaction at Structured Exits

**Background**: Passwords may leak through return values, exceptions, `log.jsonl`, `daemon.log`, or raw CLI stderr. Cleaning only the final stdout is insufficient to protect an AI that subsequently reads the logs.

**Decision**:

- Perform exact replacement of the `password` and `totp` values actually read in this execution, with auxiliary identification of obvious secret field names.
- Command `data` is converted to the JSON structure that crosses IPC before redaction, so public fields of class instances and `toJSON()` results are covered as well.
- Cover the extension command's `data`, `error`, execution logs, daemon error logs, and the backend adapter's error output.
- `username` is preserved per the user contract and is not redacted as a secret.
- KeePassXC raw stdout/stderr does not enter AI context directly; only adapter-normalized and redacted diagnostics are output.
- Accept the minor risk that replacing short TOTP values may accidentally hit the same six digits in results.
- Redaction is an accidental-leak prevention measure, not a complete defense against a command's `console.log`, file writes, encoding conversions, or network egress.
- Async work that a command creates and detaches from the current execution context bypasses the execution-scoped redactor if it raises a daemon-level `unhandledRejection` / `uncaughtException`; this belongs to the D01 trust boundary and is not treated as a defensible leak path.

### D06: Structured Errors Carry Only Allowlisted Fields

**Background**: `MANUAL_LOGIN_REQUIRED` needs to pass `loginUrl` and `reason` from the daemon back to the CLI, but forwarding arbitrary Error properties expands the leak surface.

**Decision**:

- IPC and final execution results must preserve error extension fields and must not drop them to only `code/message` in intermediate layers.
- `MANUAL_LOGIN_REQUIRED` allows only `loginUrl` and `reason`.
- `SECRET_NOT_FOUND` allows only safe locating information such as `domain` and `field`, never field values.
- `SECRETS_UNAVAILABLE` allows only redacted environment diagnostics.
- Other errors default to only `code/message`; new extension fields must be explicitly added to the allowlist.
- After the vault unlocks, missing records, duplicate titles, or missing required fields return `SECRET_NOT_FOUND`; configuration, CLI, file, unlock, timeout, and unexpected-output problems return `SECRETS_UNAVAILABLE`.

### D07: `--wait`, Cancellation, and Authentication Concurrency

**Background**: The CLI waits for the daemon, and the daemon waits for the web page state. If `Ctrl+C` terminates only the CLI, a background wait and a login tab may remain.

**Decision**:

- `login --wait` waits 120 seconds by default and does not offer infinite waiting; it is still bounded by the daemon's overall command timeout.
- A successful QR scan, timeout, user cancellation, and manual tab close all end the wait.
- The dedicated login tab is closed directly on every exit path and does not return to the ordinary page pool.
- `login` and `logout` for the same domain execute serially; `auth-status` remains read-only.
- The first `Ctrl+C` performs a cooperative cancellation: stop waiting, reclaim the tab, and return `MANUAL_LOGIN_REQUIRED` with `reason: "aborted"`.
- The CLI process exit code for cooperative cancellation is `130`; a second `Ctrl+C` may force exit immediately.
- Timeout and manual page close use `reason: "timeout"` and `reason: "page_closed"` respectively.

Implementation notes (2026-12-05):

- `wait` is a valueless manifest parameter with `type: "boolean"`; an omitted flag reaches the handler as `"false"`.
- The executor records cancellation at the queued, preparing, handler, cleanup, and settled stages. Cooperative cancellation and disconnect use independent channels and map to `MANUAL_LOGIN_REQUIRED` (aborted) / `COMMAND_CANCELLED` / `CLIENT_DISCONNECTED`; a business error that already settled is never overwritten based on signal state.
- The first `Ctrl+C` sends `cancel` on the same connection and keeps waiting for the structured result; explicit cancellation stops the client from replaying the request against a fresh daemon and also stops the daemon's stale-connection retry. The second `Ctrl+C` exits immediately with 130, and the socket close triggers the daemon's disconnect channel.
- Authentication page closure is bounded by the smaller of 5 seconds and the remaining overall deadline; a rejected or hung close returns a cleanup error or records a redacted log entry but never holds the active session and same-domain lock indefinitely.

### D08: `logout` Targets Login-State Invalidation

**Background**: Cookies are stored by domain, localStorage by origin, and sessionStorage is also isolated by tab. A single domain argument cannot naturally be equivalent to thoroughly erasing all storage.

**Decision**:

- Perform server-side platform logout and clear cookies and locatable local storage that clearly belong to this platform.
- The core acceptance criterion is that this platform's login state is invalidated while other platforms and shared primary accounts are unaffected.
- Do not promise to clear all sessionStorage in all the user's existing tabs, and do not describe `logout` as absolute data erasure.
- Cookie domains and storage origins are handled separately in the implementation; do not assume they share the same matching rule.
- Platforms such as YouTube that share a primary account must not sign out or clear shared sessions such as Google.

Implementation notes (2026-12-05):

- Cookies are cleared exactly by the supplied domain string; host-only `github.com` and `.github.com` are independent targets, with no leading-dot merging or suffix matching.
- localStorage uses `Storage.clearDataForOrigin` on a **page-level** CDP session with `storageTypes` set only to `local_storage`. On Chrome 158 the browser-level session returns `Internal error` for this command, so the page-level session is used (see 7.10).
- sessionStorage is cleared inside one `page.evaluate` task after checking `location.protocol` and `location.hostname`; navigating to a control site is never cleared.
- `login` and `logout` share the `auth-write:<domain>` queue key; ordinary commands and different domains do not enter that lock.

### D09: Strict Configuration and Unified Paths

**Background**: The CLI and daemon may have different working directories; if a corrupt configuration is treated as empty, it produces a misleading "not configured" error.

**Decision**:

- Parse the `secrets` configuration strictly; a corrupt or wrongly typed configuration must not silently fall back to an empty configuration.
- Configuration unavailability is classified as `SECRETS_UNAVAILABLE`, and diagnostics must not contain credential content.
- `database` and `keyfile` support absolute paths and `~`; the first version rejects relative paths to avoid inconsistent interpretation between the CLI and daemon.
- `secrets.executable` is an optional absolute path to the CLI; when omitted, it is looked up from `PATH`.
- The first version accepts only `keepassxc` for `backend` and only `keyfile` for `unlock`.

### D10: Record, Field, and `secret check` Rules

**Decision**:

- `secrets.required` / `secrets.optional` allow only `username`, `password`, and `totp`, and the same field must not appear in both groups.
- When `secrets` is not declared, `ctx.secrets` is not injected; undeclared fields cannot be read.
- `required`: a missing record, duplicate title, or empty field is `SECRET_NOT_FOUND`; an `optional` miss returns `undefined`.
- Search only in the root directory or the direct children of the configured `group`; do not recursively search other groups.
- Domain and record titles use exact matching, with no case folding or fuzzy matching; a duplicate title in the same directory is a conflict.
- `secret check` checks the complete effective command registry, unaffected by project scope filtering; after User overrides Builtin, only effective commands are checked.
- When `domain` is omitted, merge the `required` fields of all effective commands by domain; when `domain` is given, check the unique entry with the same title and the declared required fields.
- `secret list/check` outputs only domains, field names, and status, never field values.

### D11: Login-State Detection and Auto-Login Boundaries

**Decision**:

- `auth-status` returns `loggedIn: false` only with clear evidence such as a login redirect, 401, or a platform-equivalent signal.
- Network errors, page structure changes, and detection failures must report an error and must not be misjudged as logged out, which would trigger repeated login.
- After a business command returns `AUTH_REQUIRED` / `AUTH_EXPIRED`, the caller explicitly runs `<domain>/login`; the runtime does not log in implicitly.
- `AUTH_EXPIRED` is used only when the platform can distinguish session expiry; otherwise `AUTH_REQUIRED` is used, and no extra historical state is persisted for this.

## 5. Key-Scenario Trigger Table

| Scenario | Invokes `keepassxc-cli`? | Expected behavior |
| :--- | :--- | :--- |
| Command does not declare `secrets` | No | `ctx.secrets` is not injected |
| Any platform's `auth-status` | No | Read-only check; exceptions do not masquerade as logged out |
| `login` detects already logged in | No | Returns `loggedIn: true` directly |
| SSO one-click login | No | Reuses the browser primary account |
| Magic Link | No | Prefers SSO; otherwise enters the manual-login contract |
| QR code `login` without `--wait` | No | Returns `MANUAL_LOGIN_REQUIRED` and `loginUrl`; reclaims the tab |
| QR code `login --wait` | No | Foreground polling; all exit paths uniformly reclaim the tab |
| Account/password login and not yet logged in | **Yes, on first `get()`** | Reads only the declared fields of the current domain |
| Account/password login requests TOTP | **Yes, on demand** | Uses KeePassXC native TOTP generation |
| Optional TOTP not configured | Can read other fields | `get("totp")` returns `undefined`; the platform command decides what to do |
| Required field or record missing | Yes, attempts to read | Returns `SECRET_NOT_FOUND` |
| Duplicate title | Yes, attempts to read | Returns `SECRET_NOT_FOUND`; does not arbitrarily pick one |
| Backend not configured, CLI missing, or unable to unlock | Yes, attempts to initialize | Returns `SECRETS_UNAVAILABLE`; does not affect unrelated platforms |
| `logout` | No | Server-side logout and clears this platform's session |
| `secret list/check` | **Yes** | The CLI process calls the adapter directly, bypassing the browser daemon |
| Modify `secrets` configuration | Takes effect on next need | Does not require restarting the daemon |
| Business command returns `AUTH_REQUIRED` | No | Waits for the caller to explicitly run `login` |
| First `Ctrl+C` during `--wait` | No | Cooperative cancellation, `reason: "aborted"`, exit code 130 |

## 6. KeePassXC Subprocess Constraints

When implementing the adapter, observe the following:

- Use argument arrays; do not concatenate shell commands and do not place passwords in command-line arguments.
- In keyfile-only mode, explicitly disable the password key and do not wait for interactive master-password input.
- The subprocess must have a timeout, stdout/stderr size limits, and cancellation-termination logic.
- Unexpected exit codes, output formats, or version behaviors are classified as backend unavailability and must not be misreported as "record does not exist".
- Raw output may remain only inside the adapter; logs and exceptions keep only normalized, redacted information.
- `secret list/check` and the daemon share the same adapter semantics but instantiate it in their own processes, without sharing plaintext caches.
- `show -a` returns attributes line by line and cannot reliably represent values containing newlines; when the adapter sees more lines than requested fields it reports `SECRETS_UNAVAILABLE` instead of silently truncating a password.

## 7. KeePassXC Feasibility Experiment Record (2026-12-05)

### 7.1 Experiment Scope and Environment

The experiment verified only the underlying capabilities most likely to overturn the official CLI choice; it did not verify the not-yet-implemented WebSculpt integration. All runs used a dedicated test vault, fake usernames, fake passwords, and a public test TOTP secret; no real account credentials were read.

- Operating system: Windows, executing commands via Git Bash.
- KeePassXC: `2.8.0`; both `keepassxc` and `keepassxc-cli` are available from `PATH`.
- Test assets: `.tmp/auth-experiment/`, used only for local experiments and not part of the product implementation.
- Test vault: the `.kdbx` was unlocked only with a `.keyx`; no master password was ever set.

### 7.2 Executed Verification and Results

| Verification item | Actual operation | Result and conclusion |
| :--- | :--- | :--- |
| Create a keyfile-only vault | `keepassxc-cli db-create --set-key-file <keyx> --decryption-time 100 <kdbx>` | Success; no master password, Windows PIN, or desktop confirmation appeared. This version's minimum decryption-time parameter is 100ms |
| Create a group and entry | Used `mkdir` and `add --generate` to create a fake `WebSculpt/github` entry | Success; fully non-interactive throughout |
| Read username and password | `show -q -k <keyx> --no-password -a username -a password <kdbx> WebSculpt/github` | Success; returned the two fields line by line in declaration order, without a master password |
| Omit `--no-password` | Provided only the keyfile and set stdin to no input | Failed immediately; the implementation must explicitly disable the password key and cannot rely on the database having no master password to skip implicitly |
| TOTP generation | Imported an entry with a public `otpauth://` configuration and ran `show ... -a username -a password -t` | Success; returned the username, fake password, and current six-digit code in order, without additional TOTP dependencies |
| Desktop application independence | Confirmed no `keepassxc.exe` process existed before reading | Success; the CLI does not depend on the KeePassXC desktop application being open or unlocked |
| Read while Windows is locked | Ran a background delayed CLI command that only reads `username`, with the user keeping `Win+L` locked during execution | Success; returned the fake username. Locking does not block keyfile-only credential reads and does not require re-entering a PIN |
| Missing record | Ran `show` against a nonexistent entry | Exit code 1 with a diagnostic that the entry could not be found; can be classified as a missing record after a successful unlock |
| Wrong or missing keyfile | Read using another test vault's keyfile and a nonexistent keyfile path respectively | Both failed; in silent mode only exit code 1 was observed, so the adapter still needs file pre-checks and full error mapping |
| Duplicate entry in the same group | Ran `add` with the same name again in the same group | KeePassXC refused to create it; the normal CLI flow does not produce duplicates in the same group, but the adapter still keeps conflict defenses |

The first locking experiment was not counted because the machine was not actually locked during its run; the second run was confirmed by the user to have been locked throughout the probe and passed.

### 7.3 Risks Already Ruled Out by the Experiment

- The official CLI cannot read a keyfile-only database non-interactively.
- Every read requires launching and manually unlocking the KeePassXC desktop application.
- TOTP requires an additional npm library to generate.
- Windows locking necessarily blocks background credential reads.
- Omitting the master-password parameter can reliably skip the interactive prompt.

These results support continuing with the official `keepassxc-cli`; there is no need to reopen the npm KDBX selection for these issues.

### 7.4 Boundaries of the Experiment Conclusion

These results **do not mean that complete automatic login has been verified**, nor that all KeePassXC environments are covered:

- Only Windows + KeePassXC 2.8.0 was verified; other versions, macOS, and Linux were not.
- Only a newly created keyfile-only dedicated vault was verified; existing databases protected by a master password were not, and the latter cannot be read password-free via `--no-password`.
- The vault was initially created with the CLI; the GUI empty-master-password + keyfile flow was later verified in 7.8.
- The locking verification initially covered only credential reads; Chrome / CDP browser automation while locked was verified separately in 7.7.
- The complete recovery flow after shutdown/restart, sleep, or hibernation was not verified.
- The product implementation of `ctx.secrets`, the daemon adapter, redaction, and `secret list/check` was not verified at experiment time; it is covered by the output-contract review in 7.5 and the controlled end-to-end acceptance in 7.6.
- Account/password filling, TOTP submission, CAPTCHA, and other risk-control branches were not verified on a real website at that time; 7.9 later covered real-site credentials and the CAPTCHA branch, while real-site TOTP remains uncovered.

Therefore, subsequent high-value experiments should target risks that could change the automation promise rather than repeat the routine call chain: prioritize browser automation while locked and an account/password + TOTP login on a real website.

### 7.5 Supplementary Review Before Implementation (2026-12-05)

Before writing the adapter and execution-path code, the output contract was re-verified with a dedicated keyfile-only test vault:

| Verification item | Actual operation | Result and conclusion |
| :--- | :--- | :--- |
| Default `show` summary and TOTP | Ran default `show` and `show --all` on an entry containing an `otp` attribute | The default summary does not contain `otp`; `show --all` outputs `otp: otpauth://...`. Field detection must rely on `--all`, not guess from the default summary |
| TOTP generation | `show ... -t` | Returns the current 6-digit code with exit code 0; no extra TOTP dependency is needed |
| Nonexistent `otp` attribute | Ran `show -a otp` on an entry without TOTP | Exit code 1 with an unknown-attribute message; the adapter therefore uses `--all` first to determine whether a TOTP configuration exists |
| Empty static field | Created an entry with an empty password and ran `show -a username -a password` | Outputs two lines, the second empty (CRLF on Windows). Parsing must preserve the empty line by position and strip `\r` |
| Static field order with TOTP | `show -a username -a password` | Returns line by line in `-a` argument order, usable for reading in declaration order |
| Error classification | Missing entry, wrong keyfile, missing keyfile, missing database | All fail with exit code 1. The adapter must first `ls` successfully to prove the database unlocks, then classify subsequent `show` failures as unavailable rather than missing records |

The two items that required manual cooperation were subsequently covered: browser automation while Windows is locked in 7.7, and KeePassXC GUI vault creation in 7.8.

### 7.6 Controlled Login-Page End-to-End Acceptance (2026-12-05)

The compiled `dist` was used to exercise the real path `node dist/cli/index.js → daemon → browser handler`. The script lives at `tests/e2e/manual/run-secret-login-acceptance.mjs` and can be reproduced with:

```bash
npm run build
node tests/e2e/manual/run-secret-login-acceptance.mjs
```

Environment: Windows 11, Node.js 22, KeePassXC 2.8.0 (`keepassxc-cli` on PATH). When port 9222 is free the script launches a headless Chrome and closes it at the end. The vault, keyfile, fake account, and password are generated at run time in an isolated temporary HOME; the password is random and the TOTP secret is the public RFC test secret, so no real credential is used.

Result: all 34 checks passed.

- Account/password plus optional TOTP login succeeded, and the login page tab was closed afterwards (0 remaining).
- A second login still succeeded after the keyfile was removed and only requested `/whoami`, proving the vault is not read when already logged in.
- A command without a `secrets` declaration still ran with a corrupted configuration and a missing keyfile.
- Two concurrent logins for the same domain produced exactly one form submission; the second started about 2.9 seconds after the first completed.
- CLI stdout/stderr, `log.jsonl`, and `daemon.log` contained no random password, TOTP, or `otpauth://` URI.

Not covered: real third-party-site account/password plus TOTP login (requires the user's real account); the branch that reuses an existing browser on 9222 (the port was free, so the launch branch ran); macOS/Linux.

### 7.7 Browser Automation Under Windows Lock (2026-12-05)

Method: launched Chrome 158 with an isolated `--user-data-dir` and CDP (`127.0.0.1:9333`), started a local login page, triggered the lock with `rundll32 user32.dll,LockWorkStation`, confirmed the locked state via the `LogonUI.exe` process, then used CDP to navigate, fill, submit, and verify login state while the screen was locked.

Result: success. After lock confirmation, filling and submitting took about 234 ms, the submission returned `ok`, and `/whoami` returned `loggedIn: true`. The script is `tests/e2e/manual/run-lock-screen-probe.mjs`; it writes `.tmp/lock-screen-result.json` at run time and never records real credentials.

Boundary: only Windows 11 + Chrome 158 + a local controlled page were verified; other browsers, other operating systems, and real-site risk-control branches while locked are not covered. This verification was performed after the auto-login runtime code was written (a different order than task 1.1 originally planned), and it found no failure of the core capability.

### 7.8 KeePassXC GUI Vault Creation (2026-12-05)

Method: created a database in the KeePassXC 2.8.0 GUI without entering a master password, added a randomly generated key file through "Add additional protection…", and saved it as `.kdbx`; then created group `WebSculpt` and entry `github` with a fake username and password.

Result: `keepassxc-cli ls -q -k <keyx> --no-password <kdbx>` listed `WebSculpt/` (exit code 0); `show -q -k <keyx> --no-password -a username -a password` returned the fake username and password in order (exit code 0); the call without a keyfile failed immediately (exit code 1) without prompting for a master password.

Conclusion: a database created in the GUI with an empty master password and key file only can be read non-interactively by the CLI, matching the CLI-created behavior. The test vault is under `.tmp/gui-vault/`, contains fake credentials only, and is not committed. GUI wording and flow differences in other KeePassXC versions were not verified.

### 7.9 Real-Website Credential Login (2026-12-05)

Site: Hacker News (`news.ycombinator.com`); account/password only, no TOTP support. Used the user's real browser (Chrome 158.0.8127.108, CDP `127.0.0.1:9222`), a real account, and a keyfile-only test vault to run the real path `websculpt hackernews login`.

Result: the first login read the credentials from the vault and submitted them successfully; after moving the keyfile away, a second login still succeeded with `via: "existing-session"` and did not read the vault; the login tab was closed afterwards (0 remaining); CLI output, `log.jsonl`, and `daemon.log` contained no password.

Risk-control branch: when the same account submitted credentials from a fresh headless Chrome profile, HN returned "Validation required." with an embedded Google reCAPTCHA and login did not complete; the runtime does not attempt to bypass CAPTCHA and returns a failure instead of claiming success. Reusing the user's trusted browser did not trigger CAPTCHA.

Boundary: HN does not support TOTP, so this only covers the real-site credential path; real-site TOTP remains unverified. The environment also exposed a listening-address issue: a Chrome 158 instance started with `--remote-debugging-port=9222` may listen only on `[::1]:9222`, while the daemon uses `127.0.0.1:9222`; adding `--remote-debugging-address=127.0.0.1` to the shortcut restored connectivity.

### 7.10 Real-Browser Storage Probe (2026-12-05)

Script: `node tests/e2e/manual/run-auth-storage-probe.mjs`. Environment: Windows 11, Chrome 158.0.8127.108 (reusing 9222); the controlled hosts `target.localhost` and `control.localhost` resolve to loopback. All 14 checks passed.

- A host-only Cookie has domain `target.localhost`; a `Domain=target.localhost` Cookie has `.target.localhost`. Clearing the bare domain removes only the host-only Cookie, and clearing the leading-dot domain removes only the domain Cookie.
- A browser-level CDP session returns `Internal error` from `Storage.clearDataForOrigin(origin, "local_storage")`; a page-level CDP session clears localStorage successfully.
- On this build the `local_storage` clear also empties the current page's same-origin sessionStorage; the page-level clear remains as designed, and additionally clearing the current page's sessionStorage does not violate the boundary.
- The sessionStorage guard checks protocol and hostname inside one `page.evaluate` task: the matching page is cleared; after navigating to the control host the same guard returns false and the control page's sessionStorage survives.
- The CDP session detaches successfully in `finally`.

Boundary: localStorage was not seeded on a real HTTPS origin (the controlled page is HTTP and covers the current-page-origin branch); construction of the canonical HTTPS origin is covered by unit tests. Other Chrome versions may support browser-level sessions; the implementation does not depend on that behavior.

### 7.11 Controlled Manual Login and Logout Acceptance (2026-12-05)

Script: `node tests/e2e/manual/run-auth-lifecycle-acceptance.mjs`. The real path is the compiled `node dist/cli/index.js → daemon → browser handler`; the controlled site uses three independent Cookie domains: `target.localhost`, `control.localhost`, and `idp.localhost`. All 42 checks passed.

- Immediate return: `login` returns `MANUAL_LOGIN_REQUIRED` with `loginUrl` and closes the login tab.
- Wait success: `login --wait` keeps the login page open, returns `loggedIn: true` after a simulated scan, and closes the tab.
- Timeout and manual close: return `reason: "timeout"` and `"page_closed"` respectively, with no residual tabs.
- Direct disconnect: after forcibly ending a waiting CLI, the daemon reclaims the page boundedly and a later ordinary command still runs (session and same-domain lock released).
- An `auth-status` detection failure returns an error instead of a false `loggedIn: false`.
- Same-domain `login` / `logout` serialize: logout does not reach the server while login waits; after login settles, logout executes exactly once.
- `logout`: replaying the old target session credential is rejected; the control platform and shared IdP old sessions are still accepted; target host-only and domain Cookies plus current-page localStorage/sessionStorage are all cleared; repeated logout is idempotent without another server call; invalid storage targets return an error; an inseparable shared account does not report false success; 0 residual tabs.
- No KeePassXC read occurs at any point (the commands declare no `secrets`).

Boundary: the scan is simulated by injecting a controlled-site Cookie over CDP rather than a real third-party platform; only Windows + Chrome 158 is covered; real-terminal `Ctrl+C` is not included.

### 7.12 Real-Terminal Two-Stage Ctrl+C (2026-12-05, Windows 11)

Environment: Windows 11 + PowerShell, the compiled `node dist/cli/index.js`, and a daemon sharing the Chrome 158 browser session.

- Console signal probe: `node tests/e2e/manual/run-sigint-probe.mjs` passed 7/7. The first CTRL_C reaches the running child, which keeps running; the second CTRL_C exits it immediately with code 130, and the child socket then closes.
- First `Ctrl+C`: pressing once while a temporary `localtest/login --wait` command waited in a real terminal. `log.jsonl` records `MANUAL_LOGIN_REQUIRED` with `reason: "aborted"` (about 4.3 seconds), the daemon log records the same error, the authentication tab closes, and the CLI exits with code 130.
- Reclamation: a non-waiting command for the same domain succeeded within 170 ms right after the cancellation; `sessions.active` in `daemon status` returned to 0, and no test tabs remained in the browser.
- Second `Ctrl+C`: when pressed twice in the same real run, the first press settled first (the daemon returned aborted) and the process exited before the second press, so that run did not reach the forced-exit branch. That branch is covered by two independent pieces of evidence: the real-console probe above (the second event makes the process exit immediately with 130 and closes its socket), and a handler-level check (the first SIGINT aborts the wait, the second calls `process.exit(130)`; the child printed `first-aborted=true` and exited with code 130).

Boundary: with a healthy daemon the first cancellation normally completes first, so the second press serves as the forced exit when the daemon is unresponsive; the CLI-level second press and the daemon were not observed together in one real run.

## 8. Uncovered and Follow-up Verification Items

The following items are not part of this change's delivered scope or still require later environment verification:

1. The minimum supported KeePassXC version, and the `show` field and TOTP output formats in other versions.
2. Keyfile-only non-interactive behavior on macOS, Linux, and headless Linux environments.
3. Complete error classification and exit-code mapping for missing records, duplicate titles, wrong keyfiles, missing files, and similar scenarios.
4. The actual GUI flow for creating an empty-master-password + keyfile database per the user documentation (covered by 7.8).
5. Whether the existing Chrome / CDP can complete filling, submission, and state detection of a controlled login page while Windows is locked (covered by 7.7).
6. An account/password + TOTP login on one representative real website, to confirm risk-control branches and the platform-command maintenance cost (the account/password part is covered by 7.9 on Hacker News; Hacker News does not support TOTP, so real-site TOTP remains uncovered).
7. Consistency between the actual cleanup capability for cookies, localStorage, and sessionStorage and the `logout` acceptance criteria (covered by 7.10 and 7.11; a canonical HTTPS origin and real third-party platforms remain uncovered).
8. End-to-end cancellation behavior among CLI `Ctrl+C`, socket disconnect, and daemon tab reclamation (disconnect and cooperative cancellation are covered by the bounded cleanup in 7.11; real-terminal two-stage `Ctrl+C` is complete, see 7.12).
9. Recovery behavior of the daemon and browser connection after shutdown/restart, sleep, or hibernation.

Item 3 is addressed in this change by locating entries before reading values; item 6's account/password part is covered by 7.9, while real-site TOTP remains uncovered.

If verification finds that the official CLI cannot satisfy the settled user contract, first record a new decision in this document, then change the implementation route.

## 9. Support Matrix

| Dimension | Status | Notes |
| :--- | :--- | :--- |
| Windows 11 + KeePassXC 2.8.0 (CLI, keyfile-only) | Verified baseline | Credential reads, field order, empty fields, TOTP generation, and error exit codes have been measured |
| Credential reads while Windows is locked | Verified | A background read-only command returned a fake username while the user was locked |
| Local controlled login page: account/password + TOTP auto-login | Verified (2026-12-05) | Real CLI→daemon→browser path, all 34 checks passed: login, second run without vault access, tab closed, same-domain serialization, no plaintext in logs |
| Browser automation while Windows is locked | Verified (2026-12-05) | Isolated Chrome + CDP and a local login page; filling, submission, and state detection completed after LogonUI confirmed the lock |
| KeePassXC GUI vault creation (empty master password + keyfile) | Verified (2026-12-05) | A GUI-created empty-master-password + keyfile database can list groups and read fields via the CLI non-interactively; omitting the keyfile fails immediately |
| Other KeePassXC versions | Not covered | No minimum version is declared, and the compatibility range has not been verified |
| macOS / Linux / headless Linux | Not covered | Implemented only against cross-platform code constraints; not measured |
| Existing databases protected by a master password | Not supported | The first version supports keyfile-only unlock only |
| Real-website account/password login | Verified (2026-12-05, Hacker News) | Real browser and real account: credential login succeeded, the second login reused the session without reading the vault; a fresh headless profile triggered CAPTCHA and the runtime did not bypass it; Hacker News does not support TOTP, so real-site TOTP remains uncovered |
| Manual login, `--wait`, `logout` | Verified (2026-12-05, controlled site) | Real CLI→daemon→browser path, 42 checks passed: immediate return, wait success, timeout, manual close, disconnect cleanup, login/logout serialization, server revocation and old-credential replay, Cookie/storage clearing, platform isolation, idempotent logout; real-terminal two-stage `Ctrl+C` is complete (7.12) |

## 10. Implementation Change Split Plan

> This section records the split rationale and acceptance boundary; both changes are implemented. See 7.6–7.12 for status and verification records.

The authentication and credential capabilities are split into two serial OpenSpec changes, divided vertically by independently acceptable user capabilities rather than horizontally by internal modules such as CLI and daemon. The first change establishes account/password auto-login; the second completes manual login and session logout.

### 10.1 Change One: KeePassXC Credentials and Auto-Login

**Goal**: After configuring the password vault, account/password platforms can actually complete automatic login, and passwords and TOTP do not enter structured output or logs.

Includes:

- Strict `secrets` configuration parsing and the KeePassXC CLI adapter.
- `secrets.required` / `secrets.optional` declaration and validation in `manifest.json`.
- `websculpt secret list/check`.
- Daemon-side `ctx.secrets.get()`: read only on first call, field permissions, single-command cache, and on-demand TOTP generation.
- Credentials do not pass through IPC between the CLI and daemon.
- `SECRET_NOT_FOUND`, `SECRETS_UNAVAILABLE`, and safe error extension-field propagation.
- Complete redaction of command results, errors, CLI logs, and daemon logs.
- Basic guarantees needed for auto-login, such as tab reclamation and per-domain login serialization.

Does not include:

- `ctx.waitUntil()` and `--wait` for QR code login.
- The complete interaction contract of `MANUAL_LOGIN_REQUIRED`.
- Cooperative `Ctrl+C` cancellation during waiting.
- `ctx.clearDomainStorage()` and the complete `logout` lifecycle.

**Independent acceptance**:

1. `secret list/check` can detect missing records, missing fields, and an unavailable vault.
2. Using a dedicated test vault and a controlled login page, a real browser command completes account/password and optional TOTP login.
3. When already logged in, re-running does not call KeePassXC; ordinary commands that do not declare credentials do not depend on KeePassXC.
4. Passwords and TOTP do not appear in results, errors, CLI logs, or daemon logs.

This change delivers not just an internal adapter but an actually usable account/password auto-login capability.

### 10.2 Change Two: Manual Login and Session Lifecycle

**Goal**: Platforms that cannot log in automatically with account/password can still reliably complete manual re-login and logout.

Includes:

- The success, timeout, tab-close, and cancellation semantics of `ctx.waitUntil()` and `login --wait`.
- Allowlisted propagation of `loginUrl` / `reason` for `MANUAL_LOGIN_REQUIRED`.
- Cooperative cancellation on the first `Ctrl+C` with exit code 130; a second `Ctrl+C` may force exit.
- Daemon wait termination and tab reclamation after a socket disconnect.
- Direct closing of the login page on all exit paths, without returning to the ordinary page pool.
- Serial execution of `login` and `logout` for the same domain.
- `ctx.clearDomainStorage()` combined with platform server-side logout.
- Complete command authoring and acceptance contracts for `auth-status`, `login`, and `logout`.

**Independent acceptance**:

1. Using a controlled test page to simulate QR scanning: success after manual confirmation, and timeout, page close, and `Ctrl+C` all exit without residual tabs.
2. Without configuring KeePassXC, QR code, SSO, and Magic Link flows remain usable.
3. After logout, the target platform's login state is invalidated while other platforms and shared primary accounts are unaffected.

Change two depends on change one at the code level, but its functional acceptance does not require the password vault and can independently verify manual login and session lifecycle. The two changes were implemented in that order.
