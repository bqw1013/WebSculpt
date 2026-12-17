# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.4.3] - 2026-12-17

### Added

- Authentication and credential support: manual login session lifecycle (`login --wait` with cooperative cancel), KeePassXC credential auto-login, credential declarations across CLI surfaces, and execution-scoped credential redaction.
- `websculpt secret` config commands (`show` / `set` / `clear`) with atomic config writes and cross-platform `keepassxc-cli` detection.
- `websculpt-secret` skill (zh/en) plus auth references wired into the other built-in skills.

### Changed

- `auth clearDomainStorage` leaves cookies untouched by default.
- Command import writes are failure-safe: commands are staged in a work directory and committed by rename, with backup/restore on overwrite.
- Docs site now builds with VitePress (Node) instead of MkDocs (Python/uv): `npm run docs:dev` / `docs:build` / `docs:preview` replace the old `docs:serve`; site configuration lives in `docs/.vitepress/`.
- Test suite runtime optimized via layer migration and built-artifact e2e tests.

### Removed

- `mkdocs.yml`, `pyproject.toml`, and `docs/stylesheets/`; the Python docs toolchain is no longer required.

## [0.4.2] - 2026-10-22

### Added

- Promoted `devto` (9 commands) and `wikipedia` (12 commands) from user commands to builtin commands; the builtin library now covers **26 platforms / 185 commands**. README.md and README_zh.md platform tables updated accordingly.
- `finishedAt` timestamp added to command execution metadata, shared with the `log.jsonl` entry time.
- MkDocs Material docs site with zh/en i18n, plus generated SVG diagrams.

### Changed

- Skills docs remove the repair circuit breaker, enforce serial browser execution, and adopt the closed error-code standard.

## [0.4.1] - 2026-08-31

### Fixed

- Daemon browser attach now connects to the fixed local CDP endpoint.
- Build sets executable permission on the CLI entry after `tsc`.

## [0.4.0] - 2026-08-24

### Added

- Expanded the builtin command library from 7 commands to 164 commands across 24 platforms (github, huggingface, hackernews, arxiv, reddit, producthunt, stocktwits, medium, twitch, techcrunch, quora, spotify, youtube, vimeo, dailymotion, pinterest, techmeme, substack, kickstarter, facebook, instagram, plus the existing bilibili, weibo, zhihu). Commands whose primary behavior reproduces copyrighted media or bypasses platform access controls are excluded; open-access downloads (e.g. `arxiv/download-paper`) are included.
- Added an integration test (`tests/integration/cli/meta/builtin-validation.test.ts`) that statically validates every command under `src/cli/builtin/` with L1-L3 checks, enforcing the library quality gate in CI.
- Documented the builtin command library (platforms and command counts) in `README.md` and `README_zh.md`.

### Changed

- `github get-trending` now runs on the `browser` runtime against the real GitHub trending page instead of the node Search-API approximation; the `--period` parameter is replaced by `--since` (and `--language`).
- Replaced superseded builtin commands with their improved user versions: `hackernews/get-top` → `get-front-page`, `reddit/get-hot` → `get-feed`, `arxiv/search-papers` → `search`. The old command names no longer exist.

## [0.3.0] - 2026-06-12

### Changed

- **Breaking**: Renamed the browser automation runtime identifier from `playwright-cli` to `browser` across the entire framework. The `playwright-cli` shell binary and `@playwright/cli` npm package names remain unchanged.

### Fixed

- Registry index now correctly rebuilds when a builtin command's `runtime` field changes, preventing stale cached values from causing runtime mis-dispatch.

## [0.1.0] - 2026-05-01

### Added

- Initial open-source release of the WebSculpt CLI framework.
- Supported runtimes: `node` and `playwright-cli`.
- Command lifecycle: `draft`, `validate`, `create`, and execution.
- L1-L3 validation pipeline for command packages (structure, compliance, contract).
- Registry index caching via `~/.websculpt/registry-index.json` for fast command discovery.
- Built-in meta commands: `command`, `config`, `skill`.
- Command precipitation workflow with mandatory proposal and human confirmation.
- Playwright CLI access layer with behavioral constraints and connection guides.
- Exploration strategy documentation for multi-tool orchestration.

### Known Limitations

- `shell` and `python` runtimes are reserved but not yet executable.
- Self-healing loop is designed but not automated (no periodic checks or version diffing).
- Configuration system generates `~/.websculpt/config.json` but no business logic consumes it yet.
- No log rotation or cleanup for `~/.websculpt/log.jsonl`.
- `skill status` lacks a `--format json` output mode.
- Command precipitation proposals exist only in the interaction context; no persistent storage.
