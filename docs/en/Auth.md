# WebSculpt Authentication and Credentials

> This document is intended for WebSculpt users and AI agents. It describes the design boundaries of multi-platform login-state management, daily usage, environment preparation, the authentication command interface and authoring rules, and the CLI error-code contract.

---

## 1. Positioning and Design Boundaries

WebSculpt reuses the login state of an already-open browser, but over long-term use login states expire and re-login is needed when switching machines. Writing account credentials into scripts or command lines, however, exposes plaintext to logs and AI context.

This design solves both problems with **unified authentication commands + external password-vault isolation**: platforms that support automatic login renew silently, platforms that require manual verification such as QR code or SMS support interactive waiting, and plaintext passwords stay inside the local runtime throughout.

![WebSculpt authentication and credential isolation boundary](../assets/auth-boundary-en.svg)

Core division of responsibilities:

- **Independent per-platform management**: each platform provides three **authentication commands** — `<domain>/auth-status`, `<domain>/login`, and `<domain>/logout` — under its command domain `domain` (e.g. `github`, `zhihu`). Business capture commands stay purely read-only.
- **Platform logic separated from the runtime**: the login steps of each platform live in the corresponding command; the runtime uniformly provides credential isolation, output redaction, and tab reclamation.

---

## 2. Authentication Mechanisms and Daily Usage

Each platform's login state is managed by three authentication commands: `auth-status`, `login`, and `logout`. Because login methods vary greatly across sites, actual behavior changes with the authentication shape.

### 2.1 The Three Authentication Commands

Platform commands output JSON directly by default (including the duration and completion time `meta`). The roles of the three authentication commands and their typical `data` returns are as follows:

| Command | Role | State convention | Typical `data` return |
| :--- | :--- | :--- | :--- |
| `<domain>/auth-status` | Read-only check of whether the current browser session is valid | Not being logged in is a normal result and also returns `success: true` | `{ "loggedIn": false }` |
| `<domain>/login` | Establish or renew the platform session | Checks status first; returns success directly when already logged in | `{ "loggedIn": true, "account": "alice" }` |
| `<domain>/logout` | Perform server-side logout and clean up this platform's storage | Returns success directly when not logged in | `{ "loggedOut": true }` |

Complete JSON output example (`websculpt github login`):

```json
{
  "success": true,
  "command": "github/login",
  "data": {
    "loggedIn": true,
    "account": "alice"
  },
  "meta": {
    "duration": 3180,
    "finishedAt": "2026-06-01T08:00:05.000Z"
  }
}
```

### 2.2 Five Authentication Shapes

The same `<domain>/login` command behaves differently on platforms with different login mechanisms, which fall into five categories:

| Authentication shape | Typical platforms | `login` behavior | Requires password vault |
| :--- | :--- | :--- | :--- |
| **SSO one-click login** | Medium, Product Hunt | One click completes via the already logged-in Google / GitHub primary account in the browser | No |
| **Account credentials (+ optional 2FA)** | GitHub, Reddit | Reads the current `domain` credentials and TOTP code, submits automatically, and verifies the login state | Yes |
| **Email Magic Link** | Substack | Prefers the platform's SSO; falls back to manual login when no SSO is available | No |
| **QR code / SMS / strong risk control** | Zhihu, Xiaohongshu, Douyin, Bilibili, Weibo | Returns that manual login is required immediately by default; `--wait` waits for manual verification | No |
| **Login-free** | arXiv, Hacker News (read-only) | No `login` or `logout` command is provided | No |

### 2.3 QR Code and Interactive Waiting (`--wait`)

For QR code, SMS code, or slider risk-control platforms, the `login` command supports the boolean `--wait` parameter to distinguish immediate return from waiting for manual verification:

- **Return immediately by default** (`websculpt xiaohongshu login`): after opening the login page and confirming manual intervention is required, the tab is closed immediately and an error indicating manual login is required is returned.
- **Wait mode** (`websculpt xiaohongshu login --wait`): opens the login page and keeps waiting. Complete the QR scan or verification in the page; the command then finishes automatically, reclaims the tab, and returns `loggedIn: true`.
- **Reclamation on timeout or manual close**: if a timeout occurs or the browser tab is closed manually during the wait, the runtime immediately aborts the wait, reclaims the tab, and returns `MANUAL_LOGIN_REQUIRED` with `reason: "timeout"` or `"page_closed"`.
- **Cancellation (`Ctrl+C`)**: the first `Ctrl+C` requests a cooperative cancel; the command returns `reason: "aborted"` and the CLI exits with code `130`. A second `Ctrl+C` exits immediately, while the daemon still performs bounded tab cleanup after the disconnect.

### 2.4 Daily Usage Flow

Daily capture executes business commands directly and only enters the authentication flow when not logged in or a session has expired:

1. Run a business command (e.g. `websculpt github list-notifications`). If not logged in or the session has expired, the command returns `AUTH_REQUIRED` or `AUTH_EXPIRED`.
2. Run the platform's `websculpt <domain> login`:
   - Account/password or SSO platforms complete login silently and return success.
   - QR code or risk-control platforms return `MANUAL_LOGIN_REQUIRED` and the login page URL.
3. If `MANUAL_LOGIN_REQUIRED` is returned, start `websculpt <domain> login --wait`, complete the QR scan or verification in the opened page, and let the command finish automatically.
4. Once login is restored, re-run the original business command.

---

## 3. Environment Preparation

The authentication flow above depends on two local prerequisites: a browser session that carries the login state, and a KeePassXC password vault for automatic login of account/password platforms.

::: details Why choose KeePassXC keyfile mode by default?
- **Simple dependency chain**: depends only on `keepassxc-cli` and a local `.keyx` file, with no need to adapt to OS-specific system password managers.
- **Cross-platform consistency**: no system authorization dialogs on Windows, macOS, or Linux (including servers without a desktop environment), so desktop and server behavior is uniform.
- **Supports TOTP and is easy to migrate**: natively generates 6-digit two-factor TOTP codes in real time; the `.kdbx` vault is independent of the browser session and can be synced across machines.

Future extensions may support the OS-native credential manager, KeePassXC master-password-managed mode, Bitwarden / 1Password CLI adapters, and per-platform multi-account switching.
:::

### 3.1 Prepare the Browser Session

WebSculpt does not open a fresh blank browser each time; it connects directly to the Chrome or Edge you run daily and reuses its **browser profile** — the user directory where the browser persistently stores cookies and login state.

1. **Enable remote debugging**: launch Chrome or Edge, open `chrome://inspect/#remote-debugging` in the address bar, allow remote debugging, and keep the browser running. WebSculpt then connects to that browser automatically (see [`Daemon.md`](./Daemon.md#_4-1-browser-connection) for connection fault tolerance and reconnection).
2. **Pre-login primary accounts (optional)**: many platforms support "sign in with Google / GitHub" (i.e. SSO single sign-on). Log in manually to your primary accounts in that browser in advance, and these platforms can be reused with one click without configuring a password vault.

### 3.2 Create and Populate a Dedicated KeePassXC Vault

If you only use login-free, SSO, or QR code platforms, preparing the browser is enough; if account/password auto-login is involved, use the local offline password manager [KeePassXC](https://keepassxc.org/) to hold accounts:

1. **Install and create a vault**: install KeePassXC. If `keepassxc-cli` is not on `PATH`, the configuration step detects common install locations automatically, or you can set `--executable`. Create a new `.kdbx` vault dedicated to automation. The desktop app is only needed to create and maintain entries; it does not need to stay open for daily logins.
2. **Unlock with a keyfile only**: when setting up unlock credentials, leave the master password empty (existing vaults protected by a master password are not supported yet), check the keyfile option and generate a `.keyx`, and store it separately from and back up the `.kdbx`:

   ![KeePassXC keyfile unlock settings](../assets/keepass-keyfile-en.svg)

3. **Enter accounts by command domain**: under the root directory or a custom group (e.g. `WebSculpt`), create one entry per platform, with the title matching the command domain `domain` (names must be unique within the directory), and fill in the username and password; if the site has 2FA enabled, use **Set up TOTP** on the entry to store the site's TOTP secret:

   ![KeePassXC dedicated vault structure](../assets/keepass-vault-en.svg)

### 3.3 Configure and Verify the KeePassXC Connection

Use `websculpt secret config set` to write the `secrets` field in `~/.websculpt/config.json` instead of editing JSON by hand:

```bash
websculpt secret config set \
  --database /path/to/websculpt.kdbx \
  --keyfile /path/to/websculpt.keyx
```

The first configuration must provide both `--database` and `--keyfile`; add `--group <name>` when records are not in the root directory, or `--executable <path>` when `keepassxc-cli` is not on `PATH`.

By default the command confirms the files are readable and the vault unlocks with the keyfile only (and that the configured group exists when one is set) before writing; a failed check leaves the existing configuration untouched. When the vault files are not ready yet, add `--no-verify` to save the configuration first and verify it later with `websculpt secret check`. To inspect or clear:

```bash
websculpt secret config          # Read-only view; never prints credential values
websculpt secret config clear    # Remove the secrets field, preserving other settings
```

For all parameters and behaviors, see [`CLI.md`](./CLI.md#_4-8-secret).

After configuration, run the self-check command to confirm the vault unlocks and account records are complete:

```text
$ websculpt secret list
github: username, password, totp
reddit: username, password

$ websculpt secret check
backend: keepassxc (ready)
  github: ok
  reddit: ok
```

Configuration notes:

- Paths written by the CLI are always absolute; when editing the file by hand, `database` and `keyfile` must be absolute paths or start with `~`, and relative paths are rejected.
- `executable` is optional; when omitted it is resolved from `PATH`, and a missing CLI triggers platform install-location detection with an actionable configuration suggestion.
- Changes to `secrets` take effect on the next credential read without restarting the daemon.

---

## 4. Authentication Command Interface and Authoring

Once the local environment is ready, you can generate or author `auth-status`, `login`, and `logout` commands for a target platform. Each command consists of the metadata `manifest.json` and the entry script `command.js`, and authentication scenarios have a matching interface in each.

### 4.1 Declare Credential Dependencies (`manifest.json`)

A command that needs to read the password vault declares the required fields via `secrets` in `manifest.json`; the runtime grants read permission only for declared fields:

```jsonc
{
  "id": "github-login",
  "domain": "github",                     // matches the KeePassXC entry with the same title
  "action": "login",
  "description": "Log in to GitHub using configured credentials",
  "runtime": "browser",
  "requiresBrowser": true,
  "authRequired": "not-required",
  "secrets": {
    "required": ["username", "password"], // required fields
    "optional": ["totp"]                  // optional fields
  }
}
```

| Declaration state | `secret check` (reconciles the vault by `domain`) | `ctx.secrets.get` |
| :--- | :--- | :--- |
| **`required`** | Missing record, duplicate title, or empty field is reported as missing | Throws `SECRET_NOT_FOUND` when unreadable |
| **`optional`** | Empty is not treated as missing | Returns `undefined` when unreadable |
| **Undeclared** | Not checked | No read permission (`ctx.secrets` is not injected when `secrets` is absent) |

Command validation statically checks literal `ctx.secrets.get("...")` calls against `secrets` and returns `UNDECLARED_SECRET` for undeclared fields; dynamic forms are authorized at runtime.

Commands that need a valueless switch (such as the manual-login `wait`) declare `type` explicitly in `parameters`:

```jsonc
"parameters": [
  { "name": "wait", "type": "boolean", "description": "Wait for manual verification" }
]
```

- `type` accepts only `"string"` or `"boolean"` (other values return `INVALID_PARAM_TYPE`); when omitted, the parameter behaves as a value option (`--name <value>`).
- An omitted `type: "boolean"` parameter reaches the handler as `"false"`; if `default` is declared, it must be a JSON boolean.

### 4.2 Runtime Utility Interface (`ctx`)

Browser commands use the optional fourth parameter `ctx` to access authentication utilities provided by the runtime, remaining compatible with existing three-parameter scripts:

```js
export default async (page, params, cwd, ctx) => {
  // Read a credential field of the current domain ("username" | "password" | "totp"; totp returns a live 6-digit code)
  const value = await ctx.secrets.get(field);

  // Poll until check() returns a truthy value (default timeout 120 seconds)
  // Returns { ok: true, value } or { ok: false, reason: "timeout" | "aborted" | "page_closed" }
  const res = await ctx.waitUntil(check, { timeoutMs: 120000, intervalMs: 1000 });

  // Clears localStorage and current-page sessionStorage by default (leaves cookies untouched)
  await ctx.clearDomainStorage(["github.com"]);
  // If auth cookies remain after server-side logout, remove them by name (or pass cookies: true)
  await ctx.clearDomainStorage(["github.com", ".github.com"], { cookies: ["user_session"] });
};
```

| Method | Use case | Runtime guarantees |
| :--- | :--- | :--- |
| `ctx.secrets.get(field)` | Account/password auto-login | Unlocks the vault only on first call; `password` / `totp` in output and exceptions are automatically redacted to `***` (`username` is preserved) |
| `ctx.waitUntil(check, options?)` | Interactive waiting such as QR scan | Immediate first check without overlapping checks; watches timeout, cooperative cancellation, and manual close. The wait itself does not close the page; the executor closes `login` tabs on every exit path |
| `ctx.clearDomainStorage(domains, options?)` | `logout` local session cleanup | Clears `localStorage` and current-page `sessionStorage` by default; removes specific cookies on demand via `options.cookies` to avoid wiping anti-bot passes while leaving other platforms and shared primary accounts untouched |

Additional boundaries:

- `timeoutMs` and `intervalMs` in `ctx.waitUntil()` must be finite positive numbers; exceptions thrown by `check` propagate unchanged and are never converted into logged-out, timeout, or closed-page results.
- When clearing cookies, `ctx.clearDomainStorage()` treats Cookie domains case-insensitively (`github.com` and `.github.com` are independent targets); IndexedDB and Service Workers are not cleared, and invalid input fails before any storage is modified.

### 4.3 Typical Command Examples

The following examples show the basic structure of `auth-status`, account/password `login`, QR code `login (--wait)`, and `logout` (`checkAuthStatus` in `login` is the login-state detection logic reused by each platform).

::: code-group

```js [auth-status]
// Read-only check; returns loggedIn: false normally when not logged in, without throwing
export default async (page, params, cwd, ctx) => {
  await page.goto("https://github.com/settings/profile", { waitUntil: "domcontentloaded" });
  if (page.url().includes("/login")) {
    return { loggedIn: false };
  }
  const account = await page.locator('meta[name="user-login"]').getAttribute("content");
  return account ? { loggedIn: true, account } : { loggedIn: false };
};
```

```js [Account/password login]
// manifest.json declares secrets: { required: ["username", "password"], optional: ["totp"] }
export default async (page, params, cwd, ctx) => {
  const status = await checkAuthStatus(page);
  if (status.loggedIn) return { loggedIn: true, account: status.account };

  const user = await ctx.secrets.get("username");
  const pass = await ctx.secrets.get("password");
  await page.goto("https://github.com/login");
  await page.fill("#login_field", user);
  await page.fill("#password", pass);
  await page.click("input[type=submit]");
  // If a 2FA page appears, fetch the live 6-digit code on demand (returns undefined if not configured)
  if (page.url().includes("/two-factor")) {
    const totp = await ctx.secrets.get("totp");
    if (totp) await page.fill("#app_totp", totp);
  }
  return { loggedIn: true, account: user };
};
```

```js [QR code login (--wait)]
// manifest.json declares { "name": "wait", "type": "boolean" } in parameters; an omitted flag is "false" in the handler
export default async (page, params, cwd, ctx) => {
  const status = await checkAuthStatus(page);
  if (status.loggedIn) return { loggedIn: true, account: status.account };

  const loginUrl = "https://www.xiaohongshu.com/";
  await page.goto(loginUrl);
  if (params.wait !== "true") {
    const err = new Error("[MANUAL_LOGIN_REQUIRED] This platform requires a manual QR scan to log in");
    err.code = "MANUAL_LOGIN_REQUIRED";
    err.loginUrl = loginUrl; // extra fields are written verbatim into the error of the output JSON
    throw err;
  }

  const res = await ctx.waitUntil(
    async () => {
      const s = await checkAuthStatus(page);
      return s.loggedIn ? s : null;
    },
    { timeoutMs: 120000 },
  );
  if (!res.ok) {
    const err = new Error("[MANUAL_LOGIN_REQUIRED] QR code login did not complete");
    err.code = "MANUAL_LOGIN_REQUIRED";
    err.loginUrl = loginUrl;
    err.reason = res.reason;
    throw err;
  }
  return { loggedIn: true, account: res.value.account };
};
```

```js [logout]
export default async (page, params, cwd, ctx) => {
  await page.goto("https://github.com/logout");
  await page.click("button[type=submit]");
  await ctx.clearDomainStorage(["github.com"]);
  return { loggedOut: true };
};
```

:::

### 4.4 Authoring and Acceptance Rules

Follow these points when authoring authentication commands:

- **Check credentials before writing an account/password `login`**: run `websculpt secret check <domain>` first to confirm the vault records are ready; if the vault is missing or records are incomplete, fill them in KeePassXC before testing.
- **`auth-status` should not judge login by cookies**: prefer a lightweight user-info API or a protected page to verify the login state, avoiding false negatives from guest cookies. A missing account metadata element (e.g. `meta[name="user-login"]`) is a page-structure or detection failure and must return an error, not `loggedIn: false`.
- **`logout` must not sign out shared primary accounts**: for platforms such as YouTube that share a session with a primary account, clear only this platform's site domain; do not sign out the shared primary account such as Google. Return `loggedOut: true` only when the target platform can independently revoke its session; when a shared session cannot be split, do not provide `logout` or return an explicit unsupported error.
- **Cleanup failures must not be reported as success**: when server-side logout has run but local Cookie or storage cleanup fails, `logout` must return an error; already performed server revocation and partial local cleanup are not transactionally rolled back.

Complete the following minimal acceptance checks before delivery:

1. When not logged in, `auth-status` returns `loggedIn: false` (without throwing); detection failures return an error instead of `loggedIn: false`.
2. Running `login` twice in a row succeeds both times, and the second run returns directly (without re-filling the form or waiting).
3. `login --wait` finishes and reclaims the tab on scan success, timeout, manual close, and the first `Ctrl+C`; the first `Ctrl+C` returns `reason: "aborted"` with exit code `130`.
4. No plaintext password appears in any output or log.
5. After `logout`, only this platform's login state is invalidated, the old session credential is rejected by the server, and other logged-in platforms and shared primary accounts are unaffected.

---

## 5. Cross-Machine Migration and Sharing

Command assets and credential data are strictly separated. When changing devices or sharing a command library with others, complete the migration in three steps:

1. **Export the command package** (contains only command code and metadata, no credential data):

   ```bash
   websculpt command export --to ./commands-bundle
   ```

2. **Prepare the password vault in the target environment**: when moving to a new machine yourself, sync the `.kdbx` and `.keyx` to the new machine through a secure channel and configure `~/.websculpt/config.json`; when sharing with others, the other party simply uses their own local password vault.

3. **Import commands and reconcile credentials**:

   ```bash
   websculpt command import --from ./commands-bundle
   websculpt secret check
   ```

   If any platform records or required fields are not yet entered, `secret check` lists the missing items; fill them in KeePassXC following the prompts. When a non-dry-run import actually installs or overwrites a command that declares credentials, the CLI also returns a `SECRETS_CHECK_RECOMMENDED` reminder to run the same check.

::: warning Browser sessions cannot be copied across systems
Browser login state (cookies) is bound to the current system key and a profile cannot be copied directly across operating systems. When changing machines across systems, sync only the `.kdbx` vault; the browser session must be rebuilt on the new machine (account/password platforms can be restored automatically with `<domain>/login`).
:::

---

## 6. Credential Command and Error Code Reference

For script integration and troubleshooting, the following summarizes the structured output and unified error codes of `websculpt secret`.

### 6.1 `websculpt secret` Commands

Adding, editing, and deleting credentials is done in the KeePassXC client; the CLI provides configuration management and read-only reconciliation commands. They output text by default; prefix the subcommand with `-f json` to output JSON:

| Command | Purpose | Check scope / notes |
| :--- | :--- | :--- |
| `websculpt secret config` | Show the current KeePassXC connection configuration | Returns `configured: false` when unconfigured; never prints credential values |
| `websculpt secret config set` | Write the initial `secrets` configuration or merge an update | Parameters, mutually exclusive options, and verification behavior are documented in [`CLI.md`](./CLI.md#_4-8-secret) |
| `websculpt secret config clear` | Idempotently remove the `secrets` configuration | Preserves other fields; a structurally invalid `secrets` section in valid JSON can be removed directly |
| `websculpt secret check [domain]` | Check whether the vault unlocks and whether platform account records are complete | When `domain` is omitted, check against the `secrets.required` of effective commands in the complete registry (not filtered by the active project scope); when `domain` is given, check the unique entry with the same title (also validating required fields when a command declares them) |
| `websculpt secret list` | List the platforms and fields entered in the vault | Outputs only `domain` and field names |

`secret check` returns `success: true` only when the vault is available and all checks pass. Typical JSON outputs are as follows:

::: code-group

```json [secret check missing records]
{
  "success": false,
  "backend": "keepassxc",
  "error": {
    "code": "SECRET_NOT_FOUND",
    "message": "Missing required credentials for 1 domain: reddit"
  },
  "results": [
    { "domain": "github", "status": "ok" },
    { "domain": "reddit", "status": "missing", "code": "SECRET_NOT_FOUND", "missing": ["username", "password"] }
  ]
}
```

```json [secret check vault unavailable]
{
  "success": false,
  "error": {
    "code": "SECRETS_UNAVAILABLE",
    "message": "KeePassXC CLI \"keepassxc-cli\" was not found on PATH. Install KeePassXC or run \"websculpt secret config set --executable <path>\"."
  }
}
```

```json [secret config set]
{
  "success": true,
  "config": {
    "backend": "keepassxc",
    "unlock": "keyfile",
    "database": "/path/to/websculpt.kdbx",
    "keyfile": "/path/to/websculpt.keyx",
    "executable": "/usr/bin/keepassxc-cli"
  },
  "verified": true,
  "detectedExecutable": "/usr/bin/keepassxc-cli"
}
```

```json [secret list]
{
  "success": true,
  "backend": "keepassxc",
  "entries": [
    { "domain": "github", "fields": ["username", "password", "totp"] },
    { "domain": "reddit", "fields": ["username", "password"] }
  ]
}
```

:::

When reading credentials (`secret list` / `secret check`), the `SECRETS_UNAVAILABLE` message distinguishes five diagnostics: not configured, invalid configuration, CLI not found, unreadable database/keyfile, and unlock failure, each with a matching repair direction. These errors carry only `code` and `message` and never pass through KeePassXC's raw output. `secret config set` argument and write errors use the same code, with the message describing the problem directly.

### 6.2 Unified Error Codes

The following errors relate to authentication, environment, or CLI↔daemon connection state; handle them per the suggested action and retry (business commands blocked by the site or by a CAPTCHA still return `BLOCKED`):

| Error code | Source | Trigger | Suggested action |
| :--- | :--- | :--- | :--- |
| `AUTH_REQUIRED` / `AUTH_EXPIRED` | Business capture commands | Detected not logged in or session expired | Call `<domain>/login` (without `--wait`) to renew |
| `MANUAL_LOGIN_REQUIRED` | `<domain>/login` | QR code, SMS, slider, Magic Link, or `--wait` did not complete (`reason` is `timeout`, `aborted`, or `page_closed`) | Show `loginUrl`, or run `websculpt <domain> login --wait` to wait for the scan |
| `COMMAND_CANCELLED` | daemon (protocol-level `cancel`) | The caller cooperatively cancels a run other than `login --wait` via `cancel`; the CLI itself sends a cancel only for `login --wait` | Retry as needed; a cancelled `login --wait` returns `MANUAL_LOGIN_REQUIRED` with `reason: "aborted"` |
| `CLIENT_DISCONNECTED` | daemon | The caller's connection closed and the command was forcibly terminated | Reconnect and retry; the daemon releases the session and same-domain lock after bounded cleanup |
| `SECRETS_UNAVAILABLE` | Commands that need credentials | `secrets` not configured or invalid, `keepassxc-cli` missing, or `.kdbx` / `.keyx` unreadable or unable to unlock | Fix the configuration with `websculpt secret config set` per the message, or re-check the environment with `websculpt secret check` |
| `SECRET_NOT_FOUND` | Commands that need credentials | The vault unlocks normally, but the corresponding `domain` record is missing, a field is missing, or a duplicate title conflicts | Add the record or remove duplicates in KeePassXC |

Extended command failure output example (`reason` is present only when a manual wait did not complete):

```json
{
  "success": false,
  "command": "xiaohongshu/login",
  "error": {
    "code": "MANUAL_LOGIN_REQUIRED",
    "message": "This platform requires a manual QR scan to log in",
    "loginUrl": "https://www.xiaohongshu.com/",
    "reason": "timeout"
  },
  "meta": {
    "duration": 1240,
    "finishedAt": "2026-06-01T08:01:00.000Z"
  }
}
```
