# claude-nonstop

Node.js >=22 plain-JS CLI (no TypeScript) providing multi-account Claude Code switching and Slack remote access (`DESIGN.md` for architecture; fork of `rchaz/claude-nonstop`).

## Architecture & Module Split (Hard Boundary)

- **ESM (`.js`):** `bin/claude-nonstop.js` and `lib/` (`config.js`, `runner.js`, `usage.js`, `scorer.js`, `keychain.js`, `session.js`, `service.js`, `tmux.js`, `platform.js`, `reauth.js`, `consolidate.js`, `settings-io.js`, `hooks.js`).
- **CJS (`.cjs`):** `remote/` (`hook-notify.cjs`, `webhook.cjs`, `start-webhook.cjs`, `channel-manager.cjs`, `paths.cjs`, `load-env.cjs`). **NEVER convert `remote/*.cjs` to ESM or add ESM imports** — Claude Code spawns hooks as standalone Node processes.
- **Three execution contexts:** (1) CLI process (`bin/` + `lib/`, spawns Claude via `node-pty`), (2) long-lived Slack Socket Mode daemon (`remote/start-webhook.cjs`, launchd plist `~/Library/LaunchAgents/claude-nonstop-slack.plist`), (3) short-lived hook processes (`remote/hook-notify.cjs`, must start fast and exit quickly). They share NO memory — IPC is file-based (`~/.claude-nonstop/data/channel-map.json`) + `tmux` only.
- **Path SSOT:** ESM imports `CONFIG_DIR` / `DEFAULT_CLAUDE_DIR` / `PROFILES_DIR` from `lib/config.js`; CJS imports `CONFIG_DIR` / `ENV_PATH` / `DATA_DIR` / `CHANNEL_MAP_PATH` from `remote/paths.cjs`. Never hardcode `~/.claude-nonstop/` or store runtime state/secrets in the repo (never create `remote/data/`).

## Commands

```bash
npm run check               # node --check across bin/, lib/, remote/, scripts/
npm test                    # unit tests
npm run test:integration    # integration tests
npm run test:security       # security tests
npm run test:all            # full suite
claude-nonstop hooks status # verify hook wiring after hook changes
```

`node-pty` is a native dependency (requires Xcode CLT on macOS / `build-essential` on Linux).

## Security Rules (Non-Negotiable)

- Never use `exec()`/`execSync()` with string interpolation — always `execFile`/`execFileSync` with argument arrays.
- Always validate account names via `validateAccountName()` (`lib/config.js`) before building file paths.
- Always attach `AbortController` timeouts to `fetch` calls.
- Always use atomic writes (write temp + rename; `lib/settings-io.js` for non-destructive settings I/O) on shared JSON files (`config.json`, `channel-map.json`, `settings.json`).
- Never log OAuth (`sk-ant-*`) or Slack (`xoxb-*`, `xapp-*`) tokens; keep `.env` in `~/.claude-nonstop/.env` only.
- Truncate tmux relays to `MAX_TMUX_MESSAGE_LENGTH` (4096).

## Non-Obvious Invariants

- **Rate-limit detection:** Use only the strict `RATE_LIMIT_PATTERN` regex in `runner.js` — never add generic substring matching (false-positives on conversational text).
- **Preemption watcher (`scorer.js` `pickPreemptAccount`):** Controlled by `CLAUDE_NONSTOP_PREEMPT_INTERVAL_MS` (default `300000`, `0` disables) and `CLAUDE_NONSTOP_PREEMPT_THRESHOLD` (default `90`, kept below `PRIORITY_THRESHOLD` 98); preemptive swaps do not count against swap budget.
- **Startup & cleanup:** `loadConfig()` creates dirs only — call `ensureDefaultAccount()` separately to detect `~/.claude`. Keep signal `cleanup()` in `runner.js` idempotent via the `cleaned` flag.
- **Docs sync:** Update the dependency graph in `DESIGN.md` when adding modules under `lib/` or `remote/`.
