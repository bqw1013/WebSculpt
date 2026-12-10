---
name: websculpt-secret
description: Load when storing website credentials for WebSculpt automated login, configuring, migrating, or troubleshooting the local KeePassXC vault and platform credential entries, or handling `SECRETS_UNAVAILABLE`, `SECRET_NOT_FOUND`, or `SECRETS_CHECK_RECOMMENDED`.
---

# WebSculpt Secret

Some sites require login before data collection. Over long-term use, sessions expire and machine migrations require signing in again, so WebSculpt needs to handle login and session renewal automatically. Passing credentials in command arguments or chat messages would expose plaintext secrets in conversation context and logs.

To prevent this, WebSculpt isolates credentials in a local KeePassXC vault: at runtime it consumes the vault read-only, keeping plaintext credentials inside the local vault and out of chat and CLI arguments.

---

## 1. Diagnose and Route

Only username/password platforms need the vault. If the user's target only uses QR code login, SMS verification, SSO, or no login, explain that no vault setup is needed and stop.

Once password-based login is confirmed, inspect the current configuration and, if configured, verify the vault and required entries:

```bash
websculpt -f json secret config        # Returns configured: false when unset; errors if config is corrupted
websculpt -f json secret check         # Run when configured to verify unlock and required credentials
```

Route based on the result (explain the status to the user in plain language without exposing internal flags like `configured: false`):

- **All passed (`success: true`)** → Finish if there are no new platforms to set up; if the user wants to prepare entries for new platforms, jump to **3. Populate Platform Entries and Verify**
- **Not configured (`configured: false`)** → Go to **2. Connect or Create a Vault**
- **`SECRETS_UNAVAILABLE`** → Fix according to the error: if the config is corrupted, run `websculpt secret config clear` first and then go to **2. Connect or Create a Vault**; if unlocking fails, check whether a master password was accidentally set or the keyfile does not match, reassure the user that clearing the master password on a dedicated vault will not delete existing entries or require rebuilding the vault, and re-verify once saved
- **`SECRET_NOT_FOUND`** → The vault is ready; jump directly to **3. Populate Platform Entries and Verify**

---

## 2. Connect or Create a Vault

Background auto-login cannot prompt for a master password, and a personal password vault should never have its master password removed. WebSculpt therefore uses a **dedicated vault** with no master password—a local pair of files where `.kdbx` stores encrypted platform credentials and `.keyx` acts as the keyfile for automatic unlocking.

First check whether KeePassXC (`keepassxc-cli`) is installed on this machine. If it is missing, ask the user to download and install it, remind them to come back once installed without creating a vault in the app first, and continue once ready:

- **Already has a qualifying dedicated vault** (for example, migrated from another machine) → Jump directly to **2. Bind to WebSculpt**
- **No dedicated vault yet** → Confirm whether the user prefers **you to create it** or **creating it themselves**, then proceed to step 1; if the user has already stated a preference, follow that branch directly without pitching the other option

### 1. Create a Dedicated Vault

Either way, settle on the file locations and group using these defaults (avoid the current code repository directory):

| Setting | Default | Notes |
|---|---|---|
| Database `.kdbx` | `~/websculpt-vault/websculpt.kdbx` | Under the user's home directory |
| Keyfile `.keyx` | `~/.websculpt/websculpt.keyx` | Stored in a separate directory from `.kdbx` |
| Group `group` | `WebSculpt` (optional) | Leave empty to use root; must match the bound config |

> **Communicating with the user**: If the user is unfamiliar with KeePassXC, briefly explain these concepts in everyday terms (password vault, keyfile, folder), and show concrete home-directory paths for their current OS instead of raw `~/`.

#### Create It for the User

Present all three defaults above in one message for the user to confirm or adjust—do not split them across multiple turns. Once confirmed, generate the `.keyx` keyfile using a method appropriate for the current OS, then use `keepassxc-cli` to create the passwordless `.kdbx` database and group.

#### User Creates It

Give the user only these concise steps, and explicitly note to keep encryption and all other wizard options at their defaults:

1. Open KeePassXC to create a new database and save `.kdbx` at the chosen path.
2. On the credentials step, **leave the master password empty**, enable keyfile, and generate `.keyx`.
3. Create the group if needed, then send you both file paths and the group name (or run step 2 to bind it themselves).

If the target password-based platforms are already known, screen them per Chapter 3 and include the exact `domain` list here so the user can enter credentials in the same GUI session and avoid an extra round-trip.

### 2. Bind to WebSculpt

Never edit `~/.websculpt/config.json` manually; always write and verify through the CLI:

```bash
websculpt secret config set --database <path> --keyfile <path> --group <name>  # Initial bind; --group is optional
websculpt secret config set --group <name>                                     # Incremental single-field update
```

After binding, run `websculpt -f json secret check`: if any entries are missing, proceed to the next chapter; if all checks pass, ask whether the user wants to prepare entries for any password-based platform—continue to the next chapter if yes, otherwise finish.

---

## 3. Populate Platform Entries and Verify

Do not pre-create entries for every platform after setting up the vault. Add entries on demand only when existing password-based commands are missing credentials or when the user asks to enable password login for specific platforms. Because WebSculpt matches entries strictly by command `domain`, manual creation is prone to casing typos or wrong groups—so by default you verify the exact `domain` names and create empty placeholders first, then hand off to the user to fill in credentials in the GUI.

### 1. Screen Platforms and Confirm the List

1. **Exclude unsupported platforms**: Only create entries for confirmed password-based platforms. Exclude platforms that rely on QR codes, SMS verification, heavy anti-bot checks, SSO, or no login, and never suggest creating entries for them.
2. **Verify exact `domain` names and deduplicate**: For missing credentials on existing commands, use the missing list from `websculpt -f json secret check`; for user-requested platforms with existing commands, check `manifest.json` or `websculpt command domains`; for platforms without recorded commands yet, agree on an exact `domain` name and remind the user to keep the exact casing when recording commands later. Finally, run `websculpt -f json secret list` to inspect existing entries—never call `keepassxc-cli show` to read secret values—and skip any entry that already exists.
3. **Get user confirmation before writing**: Present the screened `domain` list to the user and wait for approval before proceeding.

### 2. Create Empty Placeholder Entries

> **Prevent overwrites**: Before writing placeholders with `keepassxc-cli`, remind the user to **close this database in KeePassXC GUI**. The GUI does not hot-reload external edits and will overwrite newly created entries when saved.

- Create empty entries directly under the configured `group` (or root if omitted) using the confirmed `domain` names—no nested subgroups, exact case sensitivity, and no plaintext credentials written.
- If the user prefers creating entries themselves in the GUI (or chose to create the vault themselves earlier), skip this step and pass the target group name and exact `domain` list directly to the next step.

### 3. Guide the User to Enter Credentials and Save

Real usernames, passwords, and TOTP secrets must always be entered by the user in KeePassXC GUI. Never ask for, accept, or write plaintext credentials via CLI:

1. Open the `.kdbx` file; **leave the master password empty and select `.keyx`** to unlock.
2. Under the target group, open (or create with exact case-sensitive titles) each `domain` entry and fill in single-line `username` and `password` (plus `totp` if 2FA is enabled).
3. **Save the database** and let you know when ready for verification.

### 4. Verify

After the user saves, verify the vault—finish once all checks return `ok`:

```bash
websculpt secret check [domain]        # Omit domain to check all required platforms; specify domain to check one
```

> Note: `secret check` only verifies that the entry and fields exist, not that the password value itself is correct; actual credential validity must be confirmed during live login testing.

---

- Always check `--help` for full flags and behavior before invoking `websculpt secret` or `keepassxc-cli` subcommands.
- Load `websculpt-capture` or `websculpt-maintain` to write or fix `<domain>/auth-status`, `login`, and `logout` auth commands; load `websculpt-library` to import or export command packages.
