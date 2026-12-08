# Authentication Command Contract

> Applicable when capturing `auth-status`, `login`, `logout`, or `browser` runtime commands that declare `secrets`. Use alongside `browser-contract.md`; base runtime rules are not repeated here.

## 1. The Three Authentication Commands

Each platform's login state is managed by three standalone commands—`auth-status`, `login`, and `logout`—while business capture commands focus only on data acquisition. Because none of the three requires a pre-existing login, set `authRequired` to `"not-required"` in `manifest.json`.

| Command | Role | Returned `data` | Key Conventions |
|------|------|------------|---------|
| `<domain>/auth-status` | Read-only check of whether the current session is valid | `{ loggedIn: boolean, account?: string }` | Return `loggedIn: false` normally when not logged in without throwing; throw on page-structure or detection failures (e.g., `DRIFT_DETECTED`) instead of returning `loggedIn: false`; do not judge login solely by cookies |
| `<domain>/login` | Establish or renew the platform session | `{ loggedIn: true, account?: string }` | Check state first and return success directly when already logged in (no form fill, no wait, no vault read); same-domain `login`/`logout` calls are serialized automatically by the runtime |
| `<domain>/logout` | Perform server-side logout and clear platform storage | `{ loggedOut: true }` | Return success directly when already logged out; throw if cleanup fails instead of returning false success; never sign out shared primary accounts such as Google (omit `logout` if sessions cannot be split) |

## 2. `ctx` Authentication Utilities

When implementing the commands above, the runtime provides three dedicated utilities via the fourth argument `ctx`—credential reads for account/password `login`, interactive waiting for QR/risk-control `login --wait`, and domain storage cleanup for `logout` (platforms that reuse a browser primary account via SSO do not need them):

| Utility | Purpose | Key Constraints |
|------|------|---------|
| `await ctx.secrets.get(field)` | Read a declared `username`, `password`, or `totp` field for the current `domain` | Unlocks the vault only on first call; returns `undefined` for missing `optional` fields; `totp` returns a live 6-digit code. **Never** print, return, write to disk, or embed secrets in error messages |
| `await ctx.waitUntil(check, options?)` | Poll until QR scan or manual verification completes (defaults: `timeoutMs: 120000`, `intervalMs: 1000`) | Runs an immediate first check; returns `{ ok: true, value }` or `{ ok: false, reason: "timeout" \| "aborted" \| "page_closed" }`. Exceptions thrown by `check` propagate unchanged—do not swallow detection errors as `null` |
| `await ctx.clearDomainStorage(domains, options?)` | Clear locatable-origin `localStorage` and current-page `sessionStorage` for the given domains; optionally clear cookies via `{ cookies: ["name"] }` or `{ cookies: true }` | Leaves cookies untouched by default (to avoid wiping anti-bot cookies such as Cloudflare's); pass `cookies` explicitly only when testing shows auth cookies remain after server-side logout (exact domain match) |

## 3. Reference Patterns

Below are common authentication command patterns, where `checkAuthStatus` is an internal helper reusing the platform's `auth-status` logic (define it inside `command.js`; do not import `auth-status` across commands). SSO `login` is straightforward and can be composed directly from the contracts above.

### Account/Password Login (with Optional 2FA)

```js
const status = await checkAuthStatus(page);
if (status.loggedIn) return { loggedIn: true, account: status.account };

const user = await ctx.secrets.get("username");
const pass = await ctx.secrets.get("password");
// ... fill and submit the form
if (page.url().includes("/two-factor")) {
  const totp = await ctx.secrets.get("totp");
  if (totp) await page.fill("#app_totp", totp);
}
// Wait for navigation and re-verify login state before returning success; throw MANUAL_LOGIN_REQUIRED or BLOCKED on CAPTCHA/challenges without attempting to bypass them
const verified = await checkAuthStatus(page);
if (!verified.loggedIn) {
  const err = new Error("[EXEC_FAILED] Session was not established after login submission");
  err.code = "EXEC_FAILED";
  throw err;
}
return { loggedIn: true, account: verified.account ?? user };
```

### QR Code / Risk-Control Login (`--wait`)

Declare `{ "name": "wait", "type": "boolean" }` in `manifest.json`. For `MANUAL_LOGIN_REQUIRED`, IPC allowlists only `loginUrl` and `reason` as extension fields:

```js
const status = await checkAuthStatus(page);
if (status.loggedIn) return { loggedIn: true, account: status.account };

const loginUrl = "https://example.com/login";
await page.goto(loginUrl);
if (params.wait !== "true") {
  const err = new Error("[MANUAL_LOGIN_REQUIRED] Manual verification is required for this platform");
  err.code = "MANUAL_LOGIN_REQUIRED";
  err.loginUrl = loginUrl;
  throw err;
}

const res = await ctx.waitUntil(async () => {
  const s = await checkAuthStatus(page);
  return s.loggedIn ? s : null;
}, { timeoutMs: 120000 });

if (!res.ok) {
  const err = new Error("[MANUAL_LOGIN_REQUIRED] Manual verification did not complete");
  err.code = "MANUAL_LOGIN_REQUIRED";
  err.loginUrl = loginUrl;
  err.reason = res.reason;
  throw err;
}
return { loggedIn: true, account: res.value.account };
```

### Logout (`logout`)

```js
await page.goto("https://example.com/logout");
await page.click("button[type=submit]");
// Clears localStorage / sessionStorage by default; pass { cookies: ["sid"] } only if auth-status still returns true
await ctx.clearDomainStorage(["example.com"]);
return { loggedOut: true };
```

## 4. Pre-Authoring Check and Post-Installation Testing

Authentication commands depend on the local vault or live login state and typically take few parameters; follow these rules alongside `SKILL.md`'s capture workflow:

- **Before authoring an account/password `login`**: run `websculpt secret check <domain>` to confirm the local vault record is ready; if the vault or fields are missing, load `websculpt-secret` to guide setup before testing.
- **Authoring order and session protection**: prefer capturing in the order `auth-status` → `login` → `logout`. Before testing branches that sign out an existing session, confirm recovery is possible (notify the user first for QR platforms) and restore login state afterward if needed.
- **Post-installation testing**: cover state and branch scenarios instead of the standard "multiple parameter combinations":
  - `auth-status`: returns `loggedIn: false` when logged out (no throw); returns `loggedIn: true` when logged in; throws on detection failure.
  - `login` (account/password or SSO): succeeds when logged out; running twice in a row returns directly on the second run (no form fill or vault read); no plaintext password in output or logs.
  - `login` (QR / risk-control): returns `MANUAL_LOGIN_REQUIRED` with `loginUrl` immediately without `--wait`; with `--wait` (started in the background), covers scan success as well as timeout/page-close/cancellation exits.
  - `logout`: invalidates both local state and the old server-side session; repeated calls succeed idempotently; other logged-in platforms and shared primary accounts remain unaffected.
