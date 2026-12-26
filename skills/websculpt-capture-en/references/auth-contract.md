# Authentication Command Contract

> Applicable when capturing `auth-status`, `login`, `logout`, or `browser` runtime commands that declare `secrets`. Use alongside `browser-contract.md`; base runtime rules are not repeated here.

## 1. The Three Authentication Commands

Each platform's login state is managed by three standalone commands—`auth-status`, `login`, and `logout`—while business capture commands focus only on data acquisition. Because none of the three requires a pre-existing login, set `authRequired` to `"not-required"` in `manifest.json`.

| Command | Role | Returned `data` | Key Conventions |
|------|------|------------|---------|
| `<domain>/auth-status` | Read-only check of whether the current session is valid | `{ loggedIn: boolean, account?: string }` | Omit `account` by default (return values are written to execution logs, avoiding PII leakage) and return it only when the caller explicitly needs it; return `loggedIn: false` normally when not logged in without throwing; classify failures by navigation HTTP status first (403 → `BLOCKED`, 429 → `RATE_LIMITED`, 5xx → `UPSTREAM_ERROR`) before structural drift, never disguising errors or blocks as `loggedIn: false`; rely on mutually exclusive page structure or an official status API (distinguishing business codes), not cookies, title, or URL alone |
| `<domain>/login` | Establish or renew the platform session | `{ loggedIn: true, account?: string }` | Check state first and return success idempotently regardless of parameters when already logged in (no form fill, no wait, no vault read); throw `DRIFT_DETECTED` when login-state detection is ambiguous or contradictory instead of blindly navigating to fill credentials; perform at most one automatic attempt per invocation—throw `MANUAL_LOGIN_REQUIRED` on risk-control, CAPTCHA, or manual-intervention cases and `EXEC_FAILED` on failed credential submission, never retrying inside the command; same-domain `login`/`logout` calls are serialized automatically by the runtime |
| `<domain>/logout` | Perform server-side logout and clear platform storage | `{ loggedOut: true }` | Return success idempotently and continue clearing storage when already logged out or if the session expired before clicking; throw if cleanup fails instead of returning false success; never sign out shared primary accounts such as Google (omit `logout` if sessions cannot be isolated; if it must be provided, only clear the platform's own domain session and explicitly state in docs and manifest that it is a local logout that does not sign out the primary account) |

## 2. Multi-Method Login Parameters

When a platform provides multiple login entry points, include the actually available methods and third-party providers under `--method` and `--provider` to expose a uniform command surface; single-entry platforms may omit `--method`. Neither `auth-status` nor `logout` accepts these parameters.

- **`--method` (`string`, optional)**: Allowed values are `password` / `sso` / `sms` / `qr` / `email`—**do not define `auto`**. When omitted, use the `default` declared in `manifest.json`; each invocation takes exactly one path and **must not** fall back automatically to another method on failure. Once a specific method is selected, automatically switch to its corresponding login view.
- **`--provider` (`string`, optional, applies only to `--method sso`)**: Used when a platform offers multiple third-party auth providers (e.g. `google` / `github` / `apple`), defaulting to the `default` in `manifest.json`; supports `manual` (open the login page only for the user to choose). When a specific provider is passed, automatically navigate to that provider's authorization page; **must not** fall back automatically to another provider on failure; for unsupported values, throw `INVALID_PARAM` listing `supported providers: ...`.
- **`--wait` (`type: "boolean"`)**: Keep the page open and wait for manual completion; explicitly pass `timeoutMs: 300000` (5 minutes, overriding the 120s engine default) in command code. **Reserve `MANUAL_LOGIN_REQUIRED` / `--wait` strictly for steps that genuinely require human secrets or verification** (manual password/2FA entry, CAPTCHA/sliders/anti-bot challenges, QR scans, SMS/email codes, or third-party SSO consent); for these methods without `--wait`, only open the login page and return `MANUAL_LOGIN_REQUIRED` with `loginUrl`.
- **Credentials and error handling**:
  - On multi-entry platforms, only `password` depends on vault credentials while other methods do not; declare `manifest.secrets` under `optional` and validate by `--method` in command code so non-password methods are not blocked by vault checks.
  - When `--method password` is missing credentials, throw `AUTH_REQUIRED` from the command (do not throw the runtime error `SECRET_NOT_FOUND`), and include `supported methods: ...` plus a runnable retry command in the error message.
  - For unsupported `--method` values, throw `INVALID_PARAM` listing `supported methods: ...`.

## 3. `ctx` Authentication Utilities

When implementing the commands above, the runtime provides three dedicated utilities via the fourth argument `ctx`—credential reads for account/password `login`, interactive waiting for QR/risk-control `login --wait`, and domain storage cleanup for `logout` (platforms that reuse a browser primary account via SSO do not need them):

| Utility | Purpose | Key Constraints |
|------|------|---------|
| `await ctx.secrets.get(field)` | Read a declared `username`, `password`, or `totp` field for the current `domain` | Unlocks the vault only on first call; returns `undefined` for missing `optional` fields; `totp` returns a live 6-digit code. **Never** print, return, write to disk, or embed secrets in error messages |
| `await ctx.waitUntil(check, options?)` | Poll until QR scan or manual verification completes (engine defaults: `timeoutMs: 120000`, `intervalMs: 1000`; for manual `--wait`, explicitly pass `{ timeoutMs: 300000, intervalMs: 2000 }`) | Runs an immediate first check; returns `{ ok: true, value }` or `{ ok: false, reason: "timeout" \| "aborted" \| "page_closed" }`. Exceptions thrown by `check` propagate unchanged—do not swallow detection errors as `null` |
| `await ctx.clearDomainStorage(domains, options?)` | Clear locatable-origin `localStorage` and current-page `sessionStorage` for the given domains; optionally clear cookies via `{ cookies: ["name"] }` or `{ cookies: true }` | Leaves cookies untouched by default (to avoid wiping anti-bot cookies such as Cloudflare's); pass `cookies` explicitly only when testing shows auth cookies remain after server-side logout (exact domain match); **never** use `{ cookies: true }` on Cloudflare- or anti-bot-protected sites |

## 4. Implementation Guidelines and Reference Patterns

General implementation guidelines:

- **Form and logout interaction**: Operate real visible UI—clear input fields before typing (to prevent browser password-manager autofill concatenation), treat `username` as an opaque identifier, click the real page submit button (preserving hidden CSRF tokens), and do not actively check "remember me". For `logout`, prefer clicking a visible menu item or reading the live `href` from the page (never hardcode or concatenate URLs with session tokens, and never write them to logs or error messages). When an interaction triggers a POST navigation, tolerate navigation/context-destruction errors and verify the final target state.
- **Light humanization and SSO boundaries**: Account/password typing and on-site login/logout clicks may add light humanization (the 2-second budget covers only artificial random pauses and must not compress functional waits such as page rendering or hydration) to look like a real user; when SSO opens a popup or new page, track only the newly opened page without touching the user's existing tabs; if a third-party account chooser shows only a single signed-in account (no ambiguity), auto-clicking it to continue is allowed; hand off to manual login upon reaching multi-account selection, a signed-out third-party prompt, 2FA/CAPTCHA/risk-control checks, or an OAuth permission consent page (**never auto-approve third-party OAuth permission consent, and never perform automated mouse/input actions on the `--wait` manual path**).
- **Risk controls, modals, and intermediate pages**: Presence of a risk-control element in the DOM does not mean it is active—judge by actual visibility and whether it blocks the flow (e.g., ignore persistent hidden CAPTCHA iframes); hand off via `MANUAL_LOGIN_REQUIRED` on CAPTCHA, sliders, or Cloudflare challenges without retrying or bypassing. **Routine UI interactions**—such as dismissing cookie banners, onboarding/announcement or recoverable alert modals, checking terms boxes, or switching login-method tabs—**must be handled by code**, never treated as manual intervention or handed off to `--wait`; non-verification failures such as form validation errors or unexpected error dialogs should throw `EXEC_FAILED` or `DRIFT_DETECTED` with the on-page message. During `--wait` polling, tolerate cross-origin, callback, or challenge intermediate pages (`checkAuthStatus` returns `null` to keep waiting rather than throwing `DRIFT_DETECTED`), and document that the user must complete verification in the same page opened by the daemon.

Below are common authentication command patterns, where `checkAuthStatus` is an internal helper reusing the platform's `auth-status` logic (define it inside `command.js`; do not import `auth-status` across commands). SSO `login` is straightforward and can be composed directly from the contracts above.

### Account/Password Login (with Optional 2FA)

```js
const status = await checkAuthStatus(page);
if (status.loggedIn) return { loggedIn: true };

const user = await ctx.secrets.get("username");
const pass = await ctx.secrets.get("password");
// ... clear inputs first, then fill with light humanization and click the page submit button
if (page.url().includes("/two-factor")) {
  const totp = await ctx.secrets.get("totp");
  if (totp) await page.fill("#app_totp", totp);
}
// Wait for navigation and re-verify login state before returning success; throw MANUAL_LOGIN_REQUIRED on CAPTCHA/challenges without retrying or bypassing
const verified = await checkAuthStatus(page);
if (!verified.loggedIn) {
  const err = new Error("[EXEC_FAILED] Session was not established after login submission");
  err.code = "EXEC_FAILED";
  throw err;
}
return { loggedIn: true };
```

### QR Code / SMS / Email / Risk-Control Login (`--wait`)

Declare `{ "name": "wait", "type": "boolean" }` in `manifest.json`. For `MANUAL_LOGIN_REQUIRED`, IPC allowlists only `loginUrl` and `reason` as extension fields:

```js
const status = await checkAuthStatus(page);
if (status.loggedIn) return { loggedIn: true };

const loginUrl = "https://example.com/login";
await page.goto(loginUrl);
if (params.wait !== "true") {
  const err = new Error("[MANUAL_LOGIN_REQUIRED] Manual verification is required for this platform");
  err.code = "MANUAL_LOGIN_REQUIRED";
  err.loginUrl = loginUrl;
  throw err;
}

const res = await ctx.waitUntil(async () => {
  const s = await checkAuthStatus(page); // Return null on cross-origin or intermediate pages to keep waiting
  return s?.loggedIn ? { loggedIn: true } : null;
}, { timeoutMs: 300000, intervalMs: 2000 });

if (!res.ok) {
  const err = new Error("[MANUAL_LOGIN_REQUIRED] Manual verification did not complete");
  err.code = "MANUAL_LOGIN_REQUIRED";
  err.loginUrl = loginUrl;
  err.reason = res.reason;
  throw err;
}
return res.value;
```

### Logout (`logout`)

```js
await page.goto("https://example.com/logout");
await page.click("button[type=submit]");
// After confirming logged-out state, clear localStorage / sessionStorage by default; pass { cookies: ["sid"] } only if auth cookies still remain
await ctx.clearDomainStorage(["example.com"]);
return { loggedOut: true };
```

## 5. Authoring Order and Post-Installation Testing

Authentication commands depend on the local vault or live login state and typically take few parameters; follow these rules alongside `SKILL.md`'s capture workflow:

- **Before authoring an account/password `login`**: run `websculpt secret check <domain>` to confirm the local vault record is ready (note that this only verifies entry and field existence, not password validity); if the vault or fields are missing, load `websculpt-secret` to guide setup before testing.
- **Authoring and publishing order**: write the state-detection logic first, and choose publishing order based on the browser's current login state—**when logged in, publish `logout` → `login` → `auth-status`; when logged out, publish `login` → `logout` → `auth-status`**—so each command produces the verification state for the next, minimizing manual switches and login-state churn.
- **Test orchestration and risk control**:
  - Record the initial login state before testing and define the end state and recovery path; before testing branches that sign out an existing session, confirm recovery is possible (notify the user first for QR/SMS platforms) and restore login state afterward as needed.
  - **Control auth-state switching frequency**: leave a 1–3 minute interval between a live `logout` and `login` on the same platform (use the upper end for strict anti-bot sites); on failure, challenge, or rate limit, stop consecutive retries immediately and wait for diagnosis or cooldown instead of rapidly toggling login state. For multi-method login, run all side-effect-free branches automatically first (no-wait, missing credentials, invalid `--method`), then run a single live `--wait` only after the user confirms they are ready (QR codes are one-time login credentials—never write them to logs, command output, or shared channels).
  - Never submit fake credentials to trigger error branches; if the main page or core API hits 403 or a CAPTCHA block, pause automated retries and let the user intervene or cool down before continuing.
- **Post-installation testing**: cover state and branch scenarios instead of the standard "multiple parameter combinations":
  - `auth-status`: returns `loggedIn: false` when logged out (no throw); returns `loggedIn: true` when logged in; throws the appropriate error code on blocks or detection failures.
  - `login` (account/password or SSO): succeeds when logged out; running twice in a row returns directly on the second run (no form fill or vault read); no plaintext password in output or logs.
  - `login` (QR / SMS / email / risk-control): returns `MANUAL_LOGIN_REQUIRED` with `loginUrl` immediately without `--wait`; with `--wait` (started in the background), covers manual completion as well as timeout/page-close/cancellation exits.
  - `logout`: invalidates both local state and the old server-side session; repeated calls succeed idempotently; other logged-in platforms, anti-bot cookies, and shared primary accounts remain unaffected.
