# WebSculpt Authentication and Credentials

::: info Implementation status
The credential capabilities delivered by the KeePassXC auto-login change — `websculpt secret list/check`, `ctx.secrets`, account/password auto-login, and secret redaction — are implemented. Manual login (`--wait`, `MANUAL_LOGIN_REQUIRED`), `ctx.waitUntil()`, `ctx.clearDomainStorage()`, and `logout` belong to a follow-up change and are not implemented yet.
:::

> This document is intended for WebSculpt users and AI agents. It describes the design boundaries of multi-platform login-state management, daily usage, environment preparation, the authentication command interface and authoring rules, and the CLI error-code contract. Implementers should also see the runtime decisions and key-scenario rules already settled in [`Auth-Design.md`](./Auth-Design.md).

---

## 1. Positioning and Design Boundaries

WebSculpt reuses the login state of an already-open browser, but over long-term use login states expire and re-login is needed when switching machines. Writing account credentials into scripts or command lines, however, exposes plaintext to logs and AI context.

This design solves both problems with **unified authentication commands + external password-vault isolation**: platforms that support automatic login renew silently, platforms that require manual verification such as QR code or SMS support foreground completion, and plaintext passwords stay inside the local runtime throughout.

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
| **QR code / SMS / strong risk control** | Zhihu, Xiaohongshu, Douyin, Bilibili, Weibo | Returns that manual login is required immediately by default; `--wait` enters foreground waiting | No |
| **Login-free** | arXiv, Hacker News (read-only) | No `login` or `logout` command is provided | No |

### 2.3 QR Code and Foreground Completion (`--wait`)

For QR code, SMS code, or slider risk-control platforms, the `login` command supports the optional `--wait` flag to distinguish background automatic invocation from foreground manual completion:

- **Return immediately by default** (`websculpt xiaohongshu login`): intended for background automatic invocation. After opening the login page and confirming manual intervention is required, the tab is closed immediately and an error indicating manual login is required is returned.
- **Foreground wait mode** (`websculpt xiaohongshu login --wait`): intended for interactive completion. The command keeps running and polls the login state; after the QR scan or verification completes, it closes the tab automatically and returns `loggedIn: true`.
- **Reclamation on abnormal exit**: if a timeout occurs, `Ctrl+C` is pressed, or the browser tab is closed manually during the foreground wait, the runtime immediately aborts the wait, reclaims the tab, and returns an error indicating manual login is required.

> **Not yet implemented:** `--wait` and the `MANUAL_LOGIN_REQUIRED` interaction contract are delivered by the follow-up manual-login change. This section describes the target user contract.

### 2.4 Daily Usage Flow

Daily capture executes business commands directly and only enters the authentication flow when not logged in or a session has expired:

1. Run a business command (e.g. `websculpt github list-notifications`). If not logged in or the session has expired, the command returns `AUTH_REQUIRED` or `AUTH_EXPIRED`.
2. Run the platform's `websculpt <domain> login`:
   - Account/password or SSO platforms complete login silently and return success.
   - QR code or risk-control platforms return `MANUAL_LOGIN_REQUIRED` and the login page URL.
3. If `MANUAL_LOGIN_REQUIRED` is returned, run `websculpt <domain> login --wait` to open the login page and finish automatically after the QR scan or verification.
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

1. **Install and create a vault**: install KeePassXC (make sure `keepassxc-cli` is available in the terminal `PATH`), and create a new `.kdbx` vault dedicated to automation.
2. **Unlock with a keyfile only**: when setting up unlock credentials, leave the master password empty, check the keyfile option and generate a `.keyx`, and store it separately from and back up the `.kdbx`:

   ![KeePassXC keyfile unlock settings](../assets/keepass-keyfile-en.svg)

3. **Enter accounts by command domain**: under the root directory or a custom group (e.g. `WebSculpt`), create one entry per platform, with the title matching the command domain `domain` (names must be unique within the directory), and fill in the username, password, and optional TOTP secret:

   ![KeePassXC dedicated vault structure](../assets/keepass-vault-en.svg)

### 3.3 Write Configuration and Verify

Add a `secrets` field to `~/.websculpt/config.json`, keeping the existing `version` field (`group` is an optional group name; when omitted, the root directory is searched):

```json
{
  "version": "1",
  "secrets": {
    "backend": "keepassxc",
    "database": "/path/to/websculpt.kdbx",
    "unlock": "keyfile",
    "keyfile": "/path/to/websculpt.keyx",
    "group": "WebSculpt"
  }
}
```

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

Path rules:

- `database` and `keyfile` must be absolute paths or start with `~`; relative paths are rejected.
- `executable` is optional and must be the absolute path to `keepassxc-cli`; when omitted, it is resolved from `PATH`.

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

### 4.2 Runtime Utility Interface (`ctx`)

Browser commands use the optional fourth parameter `ctx` to access authentication utilities provided by the runtime, remaining compatible with existing three-parameter scripts:

```js
export default async (page, params, cwd, ctx) => {
  // Read a credential field of the current domain ("username" | "password" | "totp")
  const value = await ctx.secrets.get(field);

  // Poll until check() returns a truthy value (default timeout 120 seconds)
  // Returns { ok: true, value } or { ok: false, reason: "timeout" | "aborted" | "page_closed" }
  const res = await ctx.waitUntil(check, { timeoutMs: 120000, intervalMs: 1000 });

  // Clear cookies, localStorage, and sessionStorage for the given site domains
  await ctx.clearDomainStorage(["github.com", ".github.com"]);
};
```

| Method | Use case | Runtime guarantees |
| :--- | :--- | :--- |
| `ctx.secrets.get(field)` | Account/password auto-login | Unlocks the vault only on first call; `password` / `totp` in output and exceptions are automatically redacted to `***` (`username` is preserved) |
| `ctx.waitUntil(check, options?)` | Interactive waiting such as QR scan | Uniformly watches timeout, `Ctrl+C`, and manual page close; closes the tab on any exit path |
| `ctx.clearDomainStorage(domains)` | `logout` local session cleanup | Clears only the passed site domains; does not affect other platforms or shared primary accounts |

> **Not yet implemented:** `ctx.waitUntil()` and `ctx.clearDomainStorage()` are delivered by the follow-up manual-login and session-lifecycle change. `ctx.secrets` is implemented by the current change.

### 4.3 Typical Command Examples

The following examples show the basic structure of `auth-status`, account/password `login`, QR code `login (--wait)`, and `logout` (`checkAuthStatus` in `login` is the login-state detection logic reused by each platform). The `--wait` and `logout` examples belong to a follow-up change and are not implemented yet.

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
  // If a 2FA page appears, call await ctx.secrets.get("totp") as needed
  return { loggedIn: true, account: user };
};
```

```js [QR code login (--wait)]
// manifest.json declares wait in parameters (default: "false")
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
  await ctx.clearDomainStorage(["github.com", ".github.com"]);
  return { loggedOut: true };
};
```

:::

### 4.4 Authoring and Acceptance Rules

Follow these points when authoring authentication commands:

- **Check credentials before writing an account/password `login`**: run `websculpt secret check <domain>` first to confirm the vault records are ready; if the vault is missing or records are incomplete, fill them in KeePassXC before testing.
- **`auth-status` should not judge login by cookies**: prefer a lightweight user-info API or a protected page to verify the login state, avoiding false negatives from guest cookies.
- **`logout` must not sign out shared primary accounts**: for platforms such as YouTube that share a session with a primary account, clear only this platform's site domain; do not sign out the shared primary account such as Google.

Complete four minimal acceptance checks before delivery:

1. When not logged in, `auth-status` returns `loggedIn: false` (without throwing).
2. Running `login` twice in a row succeeds both times, and the second run returns directly (without re-filling the form or waiting).
3. No plaintext password appears in any output or log.
4. After `logout`, only this platform's login state is invalidated; other logged-in platforms are unaffected.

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

   If any platform records or required fields are not yet entered, `secret check` lists the missing items; fill them in KeePassXC following the prompts.

::: warning Browser sessions cannot be copied across systems
Browser login state (cookies) is bound to the current system key and a profile cannot be copied directly across operating systems. When changing machines across systems, sync only the `.kdbx` vault; the browser session must be rebuilt on the new machine (account/password platforms can be restored automatically with `<domain>/login`).
:::

---

## 6. Credential Command and Error Code Reference

For script integration and troubleshooting, the following summarizes the structured output and unified error codes of `websculpt secret`.

### 6.1 `websculpt secret` Commands

Adding, editing, and deleting credentials is done in the KeePassXC client; the CLI provides the following two read-only commands. They output text by default; prefix the subcommand with `-f json` to output JSON:

| Command | Purpose | Check scope |
| :--- | :--- | :--- |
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
    "message": "KeePassXC CLI \"keepassxc-cli\" was not found. Install KeePassXC, ensure it is on PATH, or set secrets.executable."
  }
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

### 6.2 Unified Error Codes

The following errors are all authentication or environment state problems; handle them per the suggested action and retry (business commands blocked by the site or by a CAPTCHA still return `BLOCKED`):

| Error code | Source | Trigger | Suggested action |
| :--- | :--- | :--- | :--- |
| `AUTH_REQUIRED` / `AUTH_EXPIRED` | Business capture commands | Detected not logged in or session expired | Call `<domain>/login` (without `--wait`) to renew |
| `MANUAL_LOGIN_REQUIRED` | `<domain>/login` | QR code, SMS, slider, Magic Link encountered, or `--wait` did not complete | Show `loginUrl`, or run `websculpt <domain> login --wait` to wait for the scan |
| `SECRETS_UNAVAILABLE` | Commands that need credentials | `secrets` not configured, `keepassxc-cli` missing, or `.kdbx` / `.keyx` unreadable or unable to unlock | Run `websculpt secret check` and fix the environment per the prompts |
| `SECRET_NOT_FOUND` | Commands that need credentials | The vault unlocks normally, but the corresponding `domain` record is missing, a field is missing, or a duplicate title conflicts | Add the record or remove duplicates in KeePassXC |

Extended command failure output example (`MANUAL_LOGIN_REQUIRED` and its extension fields belong to a follow-up change and are not implemented yet):

```json
{
  "success": false,
  "command": "xiaohongshu/login",
  "error": {
    "code": "MANUAL_LOGIN_REQUIRED",
    "message": "This platform requires a manual QR scan to log in",
    "loginUrl": "https://www.xiaohongshu.com/"
  },
  "meta": {
    "duration": 1240,
    "finishedAt": "2026-06-01T08:01:00.000Z"
  }
}
```
