#!/usr/bin/env node

/**
 * claude-nonstop — Multi-account switching + Slack remote access for Claude Code.
 *
 * Run `claude-nonstop help` for usage.
 */

import { spawn, execFileSync } from 'child_process';
import { createInterface } from 'readline';
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync, renameSync, appendFileSync } from 'fs';
import { homedir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { addAccount, removeAccount, getAccounts, ensureDefaultAccount, validateAccountName, setAccountPriority, clearAccountPriority, CONFIG_DIR, DEFAULT_CLAUDE_DIR } from '../lib/config.js';
import { consolidateAccounts, COMPONENTS } from '../lib/consolidate.js';
import {
  loadStrict,
  saveStrict,
  mergeOwnedHookMatchers,
  removeOwnedHooks,
  SettingsParseError,
  ProtectedKeysError,
} from '../lib/settings-io.js';
import { makeTable } from '../lib/table.js';
import { readCredentials, isTokenExpired, deleteKeychainEntry } from '../lib/keychain.js';
import { checkAllUsage, checkUsage, fetchProfile } from '../lib/usage.js';
import { pickBestAccount, pickByPriority } from '../lib/scorer.js';
import { run } from '../lib/runner.js';
import { reauthAccount, reauthExpiredAccounts, silentRefresh } from '../lib/reauth.js';
import { isMacOS } from '../lib/platform.js';
import { installService, uninstallService, restartService, getServiceStatus, isServiceInstalled, LOG_PATH } from '../lib/service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROJECT_ROOT = join(__dirname, '..');

const args = process.argv.slice(2);
const command = args[0];

// Auto-detect default account once at startup. A corrupt account registry
// aborts the CLI (fail closed) instead of silently rewriting the registry.
try {
  ensureDefaultAccount();
} catch (err) {
  if (err instanceof SettingsParseError) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
  throw err;
}

switch (command) {
  case 'add':
    await cmdAdd(args.slice(1));
    break;

  case 'onboard':
    await cmdOnboard();
    break;

  case 'remove':
    await cmdRemove(args.slice(1));
    break;

  case 'list':
    await cmdList();
    break;

  case 'status':
    await cmdStatus();
    break;

  case 'setup':
    await cmdSetup(args.slice(1));
    break;

  case 'webhook':
    await cmdWebhook(args.slice(1));
    break;

  case 'hooks':
    await cmdHooks(args.slice(1));
    break;

  case 'uninstall':
    await cmdUninstall(args.slice(1));
    break;

  case 'reauth':
    await cmdReauth();
    break;

  case 'update':
    await cmdUpdate();
    break;

  case 'resume':
    await cmdResume(args.slice(1));
    break;

  case 'use':
    await cmdUse(args.slice(1));
    break;

  case 'set-priority':
    await cmdSetPriority(args.slice(1));
    break;

  case 'consolidate':
    await cmdConsolidate(args.slice(1));
    break;

  case 'init':
    cmdInit(args[1]);
    break;

  case 'help':
  case '--help':
  case '-h':
    printHelp();
    break;

  case undefined:
    // No command given — default to running Claude
    await cmdRun([]);
    break;

  default:
    // Unknown command — treat as args to run (e.g. `claude-nonstop -p "fix bug"`)
    await cmdRun(args);
    break;
}

// ─── Commands ──────────────────────────────────────────────────────────────────

/**
 * Register a new account profile and run browser OAuth for it, then check it
 * isn't a duplicate organization of an existing account.
 *
 * Shared by `cmdAdd` and the guided `cmdOnboard` wizard. Returns a result
 * object instead of calling process.exit, so callers decide how to handle
 * partial failures (the wizard retries; `add` exits).
 *
 * @param {string} name - Profile name (already validated by addAccount).
 * @param {object} [opts]
 * @param {string} [opts.email] - Pre-populate the login email page.
 * @returns {Promise<{ok: boolean, reason?: string, configDir: string,
 *   profile?: object, duplicateName?: string}>}
 */
async function registerAndAuth(name, { email } = {}) {
  const configDir = addAccount(name);
  console.log(`Account "${name}" registered.`);
  console.log(`Config directory: ${configDir}`);
  console.log('');
  console.log('Opening browser for login...');
  console.log('');

  // Use `claude auth login` for browser-based OAuth.
  // Strip CLAUDECODE env var so this works when called from inside a Claude Code session.
  const authEnv = { ...process.env, CLAUDE_CONFIG_DIR: configDir };
  delete authEnv.CLAUDECODE;

  const authArgs = ['auth', 'login'];
  if (email) authArgs.push('--email', email);

  await new Promise((resolve) => {
    const child = spawn('claude', authArgs, {
      env: authEnv,
      stdio: 'inherit',
    });

    child.on('close', () => resolve());
    child.on('error', (err) => {
      console.error(`Failed to launch Claude Code: ${err.message}`);
      console.error('Make sure "claude" is installed and in your PATH.');
      resolve();
    });
  });

  // Verify credentials were saved
  const creds = readCredentials(configDir);
  if (!creds.token) {
    return { ok: false, reason: 'no-credentials', configDir };
  }

  console.log('');
  console.log(`Account "${name}" authenticated. Checking for duplicates...`);

  // Duplicate detection: identity is the ORGANIZATION, not the email.
  // One email can own multiple orgs — e.g. an enterprise email that, per
  // company policy, has both an enterprise org and a personal Max plan org —
  // each a distinct subscription with its own quota. We key on
  // organization.uuid; only when org info is unavailable do we fall back to
  // email so older/edge tokens still get some duplicate protection.
  const newProfile = await fetchProfile(creds.token);
  const newIdentity = newProfile.orgId || newProfile.email;
  if (newIdentity) {
    const existingAccounts = getAccounts().filter(a => a.name !== name);
    const existingProfiles = await Promise.all(existingAccounts.map(async (a) => {
      const existingCreds = readCredentials(a.configDir);
      if (!existingCreds.token) return { ...a, identity: null, profile: null };
      const profile = await fetchProfile(existingCreds.token);
      return { ...a, identity: profile.orgId || profile.email, profile };
    }));

    const duplicate = existingProfiles.find(a => a.identity && a.identity === newIdentity);
    if (duplicate) {
      removeAccount(name);
      return { ok: false, reason: 'duplicate', configDir, profile: newProfile, duplicateName: duplicate.name };
    }
  }

  return { ok: true, configDir, profile: newProfile };
}

async function cmdAdd(args) {
  const name = args[0];
  if (!name) {
    console.error('Usage: claude-nonstop add <name>');
    console.error('Example: claude-nonstop add work');
    process.exit(1);
  }

  try {
    const result = await registerAndAuth(name);

    if (!result.ok) {
      if (result.reason === 'no-credentials') {
        console.log('');
        console.log(`Warning: No credentials found for "${name}".`);
        console.log(`You can login later by running: CLAUDE_CONFIG_DIR="${result.configDir}" claude auth login`);
        return;
      }
      if (result.reason === 'duplicate') {
        const label = formatOrgLabel(result.profile);
        console.error(`\nError: "${name}" (${label}) is the same organization as "${result.duplicateName}".`);
        console.error('Each account must be a different Claude organization (org).');
        console.error('Tip: if you meant a different org under the same email, pick that org in the browser sign-in.');
        console.error(`Removed "${name}".`);
        process.exit(1);
      }
      process.exit(1);
    }

    console.log(`Account "${name}" added successfully.`);
    const addedLabel = formatOrgLabel(result.profile);
    if (addedLabel) console.log(`Identity: ${addedLabel}`);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}

async function cmdRemove(args) {
  const name = args[0];
  if (!name) {
    console.error('Usage: claude-nonstop remove <name>');
    process.exit(1);
  }

  try {
    removeAccount(name);
    console.log(`Account "${name}" removed.`);
    console.log('Note: Credentials in Keychain and config directory were not deleted.');
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}

async function cmdReauth() {
  const accounts = getAccounts();

  if (accounts.length === 0) {
    console.log('No accounts registered.');
    return;
  }

  // Check which accounts have expired tokens
  console.log('Checking account credentials...\n');

  const accountsWithTokens = accounts.map(a => {
    const creds = readCredentials(a.configDir);
    return { ...a, token: creds.token, expiresAt: creds.expiresAt, error: creds.error };
  });

  const withTokens = accountsWithTokens.filter(a => a.token);
  const noTokens = accountsWithTokens.filter(a => !a.token);

  // Pre-check: tokens expired per keychain expiresAt
  const localExpired = withTokens.filter(a => isTokenExpired({ expiresAt: a.expiresAt }));

  // Check usage API for remaining accounts that have non-expired tokens
  const toCheck = withTokens.filter(a => !isTokenExpired({ expiresAt: a.expiresAt }));
  let expired = [...noTokens, ...localExpired];
  if (toCheck.length > 0) {
    const withUsage = await checkAllUsage(toCheck);
    for (const a of withUsage) {
      if (a.usage?.error) {
        expired.push(a);
      }
    }
  }

  if (expired.length === 0) {
    console.log('All accounts are authenticated and working.');
    return;
  }

  console.log(`Found ${expired.length} account(s) needing re-authentication:\n`);
  for (const a of expired) {
    const reason = a.token
      ? (isTokenExpired({ expiresAt: a.expiresAt }) ? 'token expired' : `API error (${a.usage?.error || 'unknown'})`)
      : (a.error || 'no credentials');
    console.log(`  ${a.name}: ${reason}`);
  }
  console.log('');

  // First pass: try silent refresh for accounts that have tokens
  let successCount = 0;
  const stillExpired = [];
  const silentCandidates = expired.filter(a => a.token);

  if (silentCandidates.length > 0) {
    console.log('Attempting silent token refresh...');
    for (const account of silentCandidates) {
      if (await silentRefresh(account)) {
        console.log(`  ${account.name}: refreshed`);
        successCount++;
      } else {
        stillExpired.push(account);
      }
    }
    // Add accounts with no token (need browser login)
    stillExpired.push(...expired.filter(a => !a.token));
    console.log('');
  } else {
    stillExpired.push(...expired);
  }

  // Second pass: browser-based re-auth for remaining accounts
  for (let i = 0; i < stillExpired.length; i++) {
    console.log(`[${i + 1}/${stillExpired.length}]`);
    const success = await reauthAccount(stillExpired[i]);
    if (success) successCount++;
    console.log('');
  }

  console.log(`Re-authentication complete. ${successCount}/${expired.length} account(s) refreshed.`);
  console.log('Run "claude-nonstop status" to verify.');
}

async function cmdUpdate() {
  // Check if installed from a local git repo or from npm
  function isClaudeNonstopRepo(dir) {
    try {
      if (!existsSync(join(dir, 'package.json'))) return false;
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      if (pkg.name !== 'claude-nonstop') return false;
      execFileSync('git', ['rev-parse', '--git-dir'], { cwd: dir, stdio: 'pipe' });
      return true;
    } catch { return false; }
  }

  const home = process.env.HOME || '';
  const candidates = [
    join(home, 'code', 'claude-nonstop'),
    join(home, 'src', 'claude-nonstop'),
    join(home, 'projects', 'claude-nonstop'),
    join(home, 'dev', 'claude-nonstop'),
    join(home, 'repos', 'claude-nonstop'),
  ];

  const repoDir = candidates.find(isClaudeNonstopRepo);

  if (repoDir) {
    console.log(`Updating from local repo: ${repoDir}\n`);

    try {
      const remotes = execFileSync('git', ['remote'], { cwd: repoDir, encoding: 'utf8', stdio: 'pipe' }).trim();
      if (remotes) {
        console.log(`Tip: Run "cd ${repoDir} && git pull" first to get the latest changes.\n`);
      }
    } catch {}

    console.log('Reinstalling from source...');
    try {
      const tgz = execFileSync('npm', ['pack'], { cwd: repoDir, encoding: 'utf8', stdio: 'pipe' }).trim();
      const tgzPath = join(repoDir, tgz);
      execFileSync('npm', ['install', '-g', tgzPath], { cwd: repoDir, encoding: 'utf8', stdio: 'pipe' });
      console.log(`  Installed ${tgz}`);
    } catch (err) {
      console.error(`  npm install failed: ${err.message}`);
      process.exit(1);
    }
  } else {
    console.log('Updating from npm...\n');
    try {
      const output = execFileSync('npm', ['install', '-g', 'claude-nonstop@latest'], { encoding: 'utf8', stdio: 'pipe' });
      console.log(output.trim());
    } catch (err) {
      console.error(`  npm install failed: ${err.message}`);
      process.exit(1);
    }
  }

  // Reinstall hooks to pick up any new/changed hook types
  console.log('\nReinstalling hooks...');
  installHooksToAllProfiles();

  // postinstall handles webhook restart, but verify
  if (isMacOS() && isServiceInstalled()) {
    console.log('\nWebhook service restarted by postinstall.');
  }

  console.log('\nUpdate complete.');
}

async function cmdList() {
  const accounts = getAccounts();

  if (accounts.length === 0) {
    console.log('No accounts registered.');
    console.log('Run "claude-nonstop add <name>" to register an account.');
    return;
  }

  console.log('Accounts:\n');

  // Read credentials and fetch profiles in parallel
  const enriched = await Promise.all(accounts.map(async (account) => {
    const creds = readCredentials(account.configDir);
    const profile = creds.token ? await fetchProfile(creds.token) : { name: null, email: null };
    return { ...account, creds, profile };
  }));

  for (const entry of enriched) {
    const status = entry.creds.token ? 'authenticated' : 'not authenticated';
    const userInfo = formatUserInfo(entry.profile);
    const priLabel = entry.priority != null ? ` (priority: ${entry.priority})` : '';
    console.log(`  ${entry.name}${userInfo}${priLabel}`);
    console.log(`    Config: ${entry.configDir}`);
    console.log(`    Status: ${status}`);
    console.log('');
  }
}

async function cmdStatus() {
  const accounts = getAccounts();

  if (accounts.length === 0) {
    console.log('No accounts registered.');
    return;
  }

  console.log('Checking usage for all accounts...\n');

  // Read credentials for all accounts
  const accountsWithTokens = accounts.map(a => {
    const creds = readCredentials(a.configDir);
    return { ...a, token: creds.token };
  });

  const authenticated = accountsWithTokens.filter(a => a.token);
  const unauthenticated = accountsWithTokens.filter(a => !a.token);

  if (authenticated.length > 0) {
    // Fetch usage and profiles in parallel
    let [withUsage, profiles] = await Promise.all([
      checkAllUsage(authenticated),
      Promise.all(authenticated.map(a => fetchProfile(a.token))),
    ]);

    // Silent refresh: retry accounts with auth errors (401 expired, 403 revoked)
    const rejected = withUsage.filter(a =>
      a.usage?.error === 'HTTP 401' || a.usage?.error === 'HTTP 403'
    );
    if (rejected.length > 0) {
      for (const account of rejected) {
        if (await silentRefresh(account)) {
          // Re-read token and retry usage check
          const creds = readCredentials(account.configDir);
          if (creds.token) {
            account.token = creds.token;
            account.usage = await checkUsage(creds.token);
            // Re-fetch profile with refreshed token
            const profile = await fetchProfile(creds.token);
            const idx = authenticated.findIndex(a => a.name === account.name);
            if (idx !== -1) profiles[idx] = profile;
          }
        }
      }
    }

    // Merge profiles into usage results
    const profileMap = Object.fromEntries(authenticated.map((a, i) => [a.name, profiles[i]]));

    // Find best account for display
    const best = pickBestAccount(withUsage);
    const bestName = best?.account?.name;

    // Sort by priority (unranked last), then name, for a stable dashboard.
    const ordered = [...withUsage].sort((a, b) => {
      const ap = a.priority ?? Infinity;
      const bp = b.priority ?? Infinity;
      if (ap !== bp) return ap - bp;
      return a.name.localeCompare(b.name);
    });

    const modelLimitName = ordered.map((a) => a.usage?.modelLimitName).find(Boolean) || 'Model';

    const columns = [
      { header: 'Account', width: 16, align: 'left' },
      { header: 'Email · Org [tier]', width: 26, align: 'left' },
      { header: 'Priority', width: 8, align: 'center' },
      { header: '5-hour', width: 13, align: 'left' },
      { header: '7-day', width: 7, align: 'left' },
      { header: `${modelLimitName} wk`, width: 12, align: 'left' },
      { header: 'Resets', width: 14, align: 'left' },
    ];

    const rows = ordered.map((account) => {
      const isBest = account.name === bestName;
      const acctCell = account.name + (isBest ? '\n← best' : '');
      const identity = formatAccountIdentity(profileMap[account.name] || {});
      const priCell = account.priority != null ? String(account.priority) : '—';
      const u = account.usage;

      let fiveHour, sevenDay, modelWeekly, resets;
      if (u.error) {
        fiveHour = '⚠️ error';
        sevenDay = '—';
        modelWeekly = '—';
        resets = String(u.error);
      } else if (u.meterType === 'spend') {
        const used = formatSpendAmount(u.spendUsedMinor, u.spendCurrency, u.spendExponent);
        if (u.spendLimitMinor == null) {
          fiveHour = `spend: unlimited (${used})`;
        } else {
          const limit = formatSpendAmount(u.spendLimitMinor, u.spendCurrency, u.spendExponent);
          fiveHour = `spend ${u.spendPercent}% (${used} / ${limit})`;
        }
        sevenDay = '—';
        modelWeekly = '—';
        resets = u.spendResetsAt ? formatAbsoluteReset(u.spendResetsAt) : '—';
      } else {
        fiveHour = `${usageDot(u.sessionPercent)} ${u.sessionPercent}%`;
        sevenDay = `${usageDot(u.weeklyPercent)} ${u.weeklyPercent}%`;
        modelWeekly = u.modelLimitPercent != null
          ? `${usageDot(u.modelLimitPercent)} ${u.modelLimitPercent}%`
          : '—';
        const parts = [];
        if (u.sessionResetsAt) parts.push(`session ${shortDur(u.sessionResetsAt)}`);
        if (u.weeklyResetsAt) parts.push(`weekly ${shortDur(u.weeklyResetsAt, true)}`);
        resets = parts.length ? parts.join(' · ') : '—';
      }

      return [acctCell, identity, priCell, fiveHour, sevenDay, modelWeekly, resets];
    });

    console.log(makeTable(columns, rows));
    console.log('');
  }

  if (unauthenticated.length > 0) {
    console.log('  Not authenticated:');
    for (const account of unauthenticated) {
      console.log(`    ${account.name} (${account.configDir})`);
    }
    console.log('');
  }
}

async function cmdRun(claudeArgs) {
  // Extract --remote-access flag (consume it, don't pass to claude)
  const remoteAccessIdx = claudeArgs.indexOf('--remote-access');
  const remoteAccess = remoteAccessIdx !== -1;
  if (remoteAccess) {
    claudeArgs.splice(remoteAccessIdx, 1);
  }

  // Extract --account / -a flag (consume it, don't pass to claude)
  const requestedAccount = extractAccountFlag(claudeArgs);

  // Handle tmux bootstrapping for remote access
  if (remoteAccess) {
    const { isInsideTmux, generateSessionName, reexecInTmux } = await import('../lib/tmux.js');

    if (!isInsideTmux()) {
      const sessionName = generateSessionName();
      console.error(`[claude-nonstop] Creating tmux session "${sessionName}"...`);
      reexecInTmux(sessionName, process.argv);
      return; // reexecInTmux calls process.exit, but just in case
    }

    // Inside tmux — inject --dangerously-skip-permissions if not already present
    if (!claudeArgs.includes('--dangerously-skip-permissions')) {
      claudeArgs.push('--dangerously-skip-permissions');
    }

    // Append formatting instruction for Slack readability
    if (!claudeArgs.includes('--append-system-prompt')) {
      claudeArgs.push(
        '--append-system-prompt',
        'Your responses are relayed to a Slack channel. Structure output for readability: use short paragraphs, bullet points, and bold headers (## Header). Separate sections with blank lines. Keep summaries concise — prefer a few clear bullets over long prose.'
      );
    }
  }

  const accounts = getAccounts();

  if (accounts.length === 0) {
    console.error('No accounts registered. Run "claude-nonstop add <name>" first.');
    process.exit(1);
  }

  // Read credentials for all accounts
  let accountsWithCreds = accounts.map(a => {
    const creds = readCredentials(a.configDir);
    return { ...a, token: creds.token, expiresAt: creds.expiresAt };
  });

  // Pre-flight: detect expired tokens and offer re-auth
  const expiredPreFlight = accountsWithCreds.filter(a =>
    !a.token || (a.expiresAt && isTokenExpired({ expiresAt: a.expiresAt }))
  );

  if (expiredPreFlight.length > 0 && !remoteAccess) {
    const refreshed = await reauthExpiredAccounts(expiredPreFlight);
    if (refreshed.length > 0) {
      // Re-read credentials for refreshed accounts
      accountsWithCreds = accounts.map(a => {
        const creds = readCredentials(a.configDir);
        return { ...a, token: creds.token, expiresAt: creds.expiresAt };
      });
    }
  }

  const authenticated = accountsWithCreds.filter(a => a.token);

  if (authenticated.length === 0) {
    console.error('No authenticated accounts. Run "claude-nonstop add <name>" to add and authenticate an account.');
    process.exit(1);
  }

  // Check usage and pick best account
  let selectedAccount;

  if (requestedAccount) {
    // Explicit --account flag — use it directly, skip usage check
    selectedAccount = authenticated.find(a => a.name === requestedAccount);
    if (!selectedAccount) {
      console.error(`Error: Account "${requestedAccount}" not found or not authenticated.`);
      console.error(`Authenticated accounts: ${authenticated.map(a => a.name).join(', ')}`);
      process.exit(1);
    }
    console.error(`[claude-nonstop] Using requested account "${selectedAccount.name}"`);
  } else if (authenticated.length === 1) {
    // Only one account — use it directly (skip usage check)
    selectedAccount = authenticated[0];
    console.error(`[claude-nonstop] Using account "${selectedAccount.name}"`);
  } else {
    // Multiple accounts — check usage and pick best
    console.error('[claude-nonstop] Checking usage across accounts...');
    const withUsage = await checkAllUsage(authenticated);

    // Check if any authenticated accounts have API auth errors (expired or revoked)
    const apiExpired = withUsage.filter(a =>
      a.usage?.error === 'HTTP 401' || a.usage?.error === 'HTTP 403'
    );
    if (apiExpired.length > 0 && !remoteAccess) {
      const refreshed = await reauthExpiredAccounts(apiExpired);
      if (refreshed.length > 0) {
        // Re-read credentials and re-check usage for refreshed accounts
        const updatedAccounts = accounts.map(a => {
          const creds = readCredentials(a.configDir);
          return { ...a, token: creds.token };
        }).filter(a => a.token);
        const updatedUsage = await checkAllUsage(updatedAccounts);
        // Merge: replace stale entries with refreshed ones
        for (const updated of updatedUsage) {
          const idx = withUsage.findIndex(a => a.name === updated.name);
          if (idx !== -1) withUsage[idx] = updated;
          else withUsage.push(updated);
        }
      }
    }

    // Only use priority sorting when at least one account has a priority set
    const hasPriorities = withUsage.some(a => a.priority != null);
    const best = pickBestAccount(withUsage, undefined, { usePriority: hasPriorities });

    if (best) {
      selectedAccount = best.account;
      console.error(`[claude-nonstop] Selected "${selectedAccount.name}" (${best.reason})`);
    } else {
      // Fallback to first authenticated account
      selectedAccount = authenticated[0];
      console.error(`[claude-nonstop] Defaulting to "${selectedAccount.name}"`);
    }
  }

  // Run with auto-switching
  await run(claudeArgs, selectedAccount, accounts, { remoteAccess });
}

async function cmdResume(resumeArgs) {
  // Extract --remote-access flag (consume it, don't pass to claude)
  const remoteAccessIdx = resumeArgs.indexOf('--remote-access');
  const remoteAccess = remoteAccessIdx !== -1;
  if (remoteAccess) {
    resumeArgs.splice(remoteAccessIdx, 1);
  }

  // Extract --account / -a flag (consume it, don't pass to claude)
  const requestedAccount = extractAccountFlag(resumeArgs);

  // Handle tmux bootstrapping for remote access
  if (remoteAccess) {
    const { isInsideTmux, generateSessionName, reexecInTmux } = await import('../lib/tmux.js');

    if (!isInsideTmux()) {
      const sessionName = generateSessionName();
      console.error(`[claude-nonstop] Creating tmux session "${sessionName}"...`);
      reexecInTmux(sessionName, process.argv);
      return;
    }
  }

  const accounts = getAccounts();
  if (accounts.length === 0) {
    console.error('No accounts registered. Run "claude-nonstop add <name>" first.');
    process.exit(1);
  }

  // Find session across all profiles
  const { findSessionAcrossProfiles, findLatestSessionAcrossProfiles, migrateSessionByHash } = await import('../lib/session.js');

  const sessionIdArg = resumeArgs.find(a => !a.startsWith('-'));
  let found;

  if (sessionIdArg) {
    console.error(`[claude-nonstop] Searching for session ${sessionIdArg}...`);
    found = findSessionAcrossProfiles(accounts, sessionIdArg);
    if (!found) {
      console.error(`Error: Session "${sessionIdArg}" not found in any account.`);
      process.exit(1);
    }
  } else {
    console.error('[claude-nonstop] Searching for most recent session in this project...');
    found = findLatestSessionAcrossProfiles(accounts, process.cwd());
    if (!found) {
      console.error('Error: No sessions found for this project in any account.');
      process.exit(1);
    }
  }

  const sessionId = sessionIdArg || found.sessionId;
  console.error(`[claude-nonstop] Found session ${sessionId} in account "${found.account.name}"`);

  // Build claude args
  const claudeArgs = ['--resume', sessionId];
  if (remoteAccess && !claudeArgs.includes('--dangerously-skip-permissions')) {
    claudeArgs.push('--dangerously-skip-permissions');
  }

  // Read credentials and pick best account (same as cmdRun)
  let accountsWithCreds = accounts.map(a => {
    const creds = readCredentials(a.configDir);
    return { ...a, token: creds.token, expiresAt: creds.expiresAt };
  });

  const expiredPreFlight = accountsWithCreds.filter(a =>
    !a.token || (a.expiresAt && isTokenExpired({ expiresAt: a.expiresAt }))
  );

  if (expiredPreFlight.length > 0 && !remoteAccess) {
    const refreshed = await reauthExpiredAccounts(expiredPreFlight);
    if (refreshed.length > 0) {
      accountsWithCreds = accounts.map(a => {
        const creds = readCredentials(a.configDir);
        return { ...a, token: creds.token, expiresAt: creds.expiresAt };
      });
    }
  }

  const authenticated = accountsWithCreds.filter(a => a.token);
  if (authenticated.length === 0) {
    console.error('No authenticated accounts. Run "claude-nonstop add <name>" to add and authenticate an account.');
    process.exit(1);
  }

  // Pick best account
  let selectedAccount;

  if (requestedAccount) {
    // Explicit --account flag — use it directly, skip usage check
    selectedAccount = authenticated.find(a => a.name === requestedAccount);
    if (!selectedAccount) {
      console.error(`Error: Account "${requestedAccount}" not found or not authenticated.`);
      console.error(`Authenticated accounts: ${authenticated.map(a => a.name).join(', ')}`);
      process.exit(1);
    }
    console.error(`[claude-nonstop] Using requested account "${selectedAccount.name}"`);
  } else if (authenticated.length === 1) {
    selectedAccount = authenticated[0];
    console.error(`[claude-nonstop] Using account "${selectedAccount.name}"`);
  } else {
    console.error('[claude-nonstop] Checking usage across accounts...');
    const withUsage = await checkAllUsage(authenticated);

    const apiExpired = withUsage.filter(a =>
      a.usage?.error === 'HTTP 401' || a.usage?.error === 'HTTP 403'
    );
    if (apiExpired.length > 0 && !remoteAccess) {
      const refreshed = await reauthExpiredAccounts(apiExpired);
      if (refreshed.length > 0) {
        const updatedAccounts = accounts.map(a => {
          const creds = readCredentials(a.configDir);
          return { ...a, token: creds.token };
        }).filter(a => a.token);
        const updatedUsage = await checkAllUsage(updatedAccounts);
        for (const updated of updatedUsage) {
          const idx = withUsage.findIndex(a => a.name === updated.name);
          if (idx !== -1) withUsage[idx] = updated;
          else withUsage.push(updated);
        }
      }
    }

    const hasPriorities = withUsage.some(a => a.priority != null);
    const best = pickBestAccount(withUsage, undefined, { usePriority: hasPriorities });

    if (best) {
      selectedAccount = best.account;
      console.error(`[claude-nonstop] Selected "${selectedAccount.name}" (${best.reason})`);
    } else {
      selectedAccount = authenticated[0];
      console.error(`[claude-nonstop] Defaulting to "${selectedAccount.name}"`);
    }
  }

  // Migrate session to selected account if it lives in a different profile
  if (found.account.configDir !== selectedAccount.configDir) {
    console.error(`[claude-nonstop] Migrating session from "${found.account.name}" to "${selectedAccount.name}"...`);
    const result = migrateSessionByHash(found.account.configDir, selectedAccount.configDir, found.cwdHash, sessionId);
    if (!result.success) {
      console.error(`[claude-nonstop] Migration failed: ${result.error}`);
      console.error(`[claude-nonstop] Falling back to source account "${found.account.name}"`);
      selectedAccount = found.account;
    }
  }

  await run(claudeArgs, selectedAccount, accounts, { remoteAccess });
}

// ─── Use & Priority Commands ────────────────────────────────────────────────

async function cmdUse(useArgs) {
  const flag = useArgs[0];

  // No args — show current active profile
  if (!flag) {
    const current = process.env.CLAUDE_CONFIG_DIR;
    if (current) {
      const accounts = getAccounts();
      const match = accounts.find(a => a.configDir === current);
      const label = match ? match.name : 'unknown';
      console.error(`Current: ${label} (${current})`);
    } else {
      console.error(`Current: default (${DEFAULT_CLAUDE_DIR})`);
    }
    return;
  }

  // --unset — revert to default
  if (flag === '--unset') {
    // stdout: eval-friendly command; stderr: human message
    console.log('unset CLAUDE_CONFIG_DIR');
    console.error(`Reverted to default account (${DEFAULT_CLAUDE_DIR})`);
    return;
  }

  // --best — pick lowest utilization (no priority)
  if (flag === '--best') {
    const accounts = getAccounts();
    const accountsWithCreds = accounts.map(a => {
      const creds = readCredentials(a.configDir);
      return { ...a, token: creds.token };
    });
    const authenticated = accountsWithCreds.filter(a => a.token);

    if (authenticated.length === 0) {
      console.error('Error: No authenticated accounts.');
      process.exit(1);
    }

    const withUsage = await checkAllUsage(authenticated);
    const best = pickBestAccount(withUsage);

    if (!best) {
      console.error('Error: No suitable accounts found.');
      process.exit(1);
    }

    console.log(`export CLAUDE_CONFIG_DIR='${best.account.configDir}'`);
    console.error(`Switched to "${best.account.name}" (${best.reason})`);
    return;
  }

  // --priority — pick by priority hierarchy (98% threshold)
  if (flag === '--priority') {
    const accounts = getAccounts();
    const accountsWithCreds = accounts.map(a => {
      const creds = readCredentials(a.configDir);
      return { ...a, token: creds.token };
    });
    const authenticated = accountsWithCreds.filter(a => a.token);

    if (authenticated.length === 0) {
      console.error('Error: No authenticated accounts.');
      process.exit(1);
    }

    const withUsage = await checkAllUsage(authenticated);
    const best = pickByPriority(withUsage);

    if (!best) {
      console.error('Error: No suitable accounts found.');
      process.exit(1);
    }

    console.log(`export CLAUDE_CONFIG_DIR='${best.account.configDir}'`);
    console.error(`Switched to "${best.account.name}" (${best.reason})`);
    return;
  }

  // Explicit account name
  const name = flag;
  const accounts = getAccounts();
  const account = accounts.find(a => a.name === name);

  if (!account) {
    console.error(`Error: Account "${name}" not found.`);
    console.error(`Available accounts: ${accounts.map(a => a.name).join(', ')}`);
    process.exit(1);
  }

  const creds = readCredentials(account.configDir);
  if (!creds.token) {
    console.error(`Warning: Account "${name}" is not authenticated. Run "claude-nonstop reauth" first.`);
  }

  console.log(`export CLAUDE_CONFIG_DIR='${account.configDir}'`);
  console.error(`Switched to "${account.name}" (${account.configDir})`);
}

async function cmdSetPriority(priorityArgs) {
  const name = priorityArgs[0];
  const priorityStr = priorityArgs[1];

  if (!name) {
    console.error('Usage: claude-nonstop set-priority <account> <number>');
    console.error('       claude-nonstop set-priority <account> clear');
    console.error('Example: claude-nonstop set-priority main 1');
    process.exit(1);
  }

  try {
    if (priorityStr === 'clear' || priorityStr === undefined) {
      if (priorityStr === 'clear') {
        clearAccountPriority(name);
        console.log(`Priority cleared for "${name}".`);
      } else {
        console.error('Usage: claude-nonstop set-priority <account> <number>');
        console.error('       claude-nonstop set-priority <account> clear');
        process.exit(1);
      }
    } else {
      const priority = parseInt(priorityStr, 10);
      if (isNaN(priority)) {
        console.error('Error: Priority must be a positive integer.');
        process.exit(1);
      }
      setAccountPriority(name, priority);
      console.log(`Priority for "${name}" set to ${priority}.`);
    }
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}

// ─── Shell alias helpers (route `claude` -> `claude-nonstop`) ────────────────

/** Best-guess interactive shell rc file for the current user. */
function detectShellRc() {
  const shell = process.env.SHELL || '';
  if (shell.includes('zsh')) return join(homedir(), '.zshrc');
  if (shell.includes('bash')) return join(homedir(), '.bashrc');
  // macOS default shell is zsh.
  return join(homedir(), '.zshrc');
}

/** Display path with $HOME collapsed to ~ for friendlier messages. */
function tildify(p) {
  const home = homedir();
  return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
}

/** True if an active (non-commented) `alias claude=...claude-nonstop` line exists. */
function claudeAliasPresent(rcPath) {
  if (!existsSync(rcPath)) return false;
  return readFileSync(rcPath, 'utf-8').split('\n').some((line) => {
    const t = line.trim();
    if (t.startsWith('#')) return false;
    return /^alias\s+claude=.*claude-nonstop/.test(t);
  });
}

/**
 * Append `alias claude='claude-nonstop'` to the shell rc so that typing
 * `claude` in an interactive shell routes through account switching. This is
 * safe: claude-nonstop spawns the real `claude` binary via PATH (not the
 * alias), and aliases only affect interactive shells, never scripts.
 * Returns 'added' or 'already-present'.
 */
function ensureClaudeAlias(rcPath) {
  if (claudeAliasPresent(rcPath)) return 'already-present';
  const block = `\n# Added by claude-nonstop onboard — route \`claude\` through account switching\nalias claude='claude-nonstop'\n`;
  appendFileSync(rcPath, block);
  return 'added';
}

// ─── Onboard (guided multi-account setup, priority-ordered) ──────────────────

/**
 * Guided, priority-ordered multi-account onboarding.
 *
 * Walks the user through adding accounts one at a time from priority 1 to N.
 * It deliberately does NOT ask for an organization name — the org is chosen in
 * the browser during sign-in, and most users don't know their org name. It asks
 * once up front whether any account is enterprise/SSO so it can tailor the
 * reminders, and after every successful sign-in it reminds the user to LOG OUT
 * of the claude.ai browser tab before the next account — otherwise the next
 * OAuth silently reuses the current session and the user can't pick a different
 * account (or, for enterprise, re-choose the organization).
 */
async function cmdOnboard() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q) => new Promise((resolve) => rl.question(q, (a) => resolve(a.trim())));
  const isYes = (a) => ['y', 'yes'].includes(a.toLowerCase());
  const isNo = (a) => ['n', 'no'].includes(a.toLowerCase());

  try {
    console.log('claude-nonstop — guided multi-account onboarding');
    console.log('Accounts are added in PRIORITY ORDER (priority 1 = most preferred).');
    console.log('');

    // Offer to anchor the already-authenticated default account at priority 1.
    let startPriority = 1;
    const def = getAccounts().find(a => a.configDir === DEFAULT_CLAUDE_DIR);
    if (def && readCredentials(def.configDir).token) {
      const ans = await ask(`Found existing account "${def.name}". Make it priority 1? [Y/n] `);
      if (ans === '' || isYes(ans)) {
        setAccountPriority(def.name, 1);
        console.log(`  "${def.name}" set to priority 1.`);
        startPriority = 2;
      }
    }

    // Ask once, up front, whether any account is enterprise/SSO.
    const enterprise = isYes(await ask('Will any account be an enterprise / SSO account? [y/N] '));

    // Offer the `claude` -> `claude-nonstop` alias so account switching kicks in
    // automatically whenever the user starts a Claude Code session.
    const rcPath = detectShellRc();
    const aliasAns = await ask(`Add \`alias claude='claude-nonstop'\` to ${tildify(rcPath)} so \`claude\` always uses account switching? [Y/n] `);
    if (aliasAns === '' || isYes(aliasAns)) {
      const outcome = ensureClaudeAlias(rcPath);
      if (outcome === 'already-present') {
        console.log('  Alias already present — skipping.');
      } else {
        console.log(`  Added. Run \`source ${tildify(rcPath)}\` or open a new terminal for it to take effect.`);
      }
    }

    const count = parseInt(await ask('How many accounts do you want to add now? '), 10);
    if (!Number.isInteger(count) || count < 1) {
      console.error('Error: enter a positive whole number.');
      process.exit(1);
    }

    console.log('');
    if (enterprise) {
      console.log('Enterprise/SSO: you will choose the organization in the browser for each sign-in.');
    }
    console.log('After each sign-in you will be reminded to LOG OUT of the claude.ai tab before');
    console.log('the next account, so each account can be a different login.');
    console.log('');

    for (let i = 0; i < count; i++) {
      const priority = startPriority + i;
      console.log(`──────── Priority ${priority} ────────`);

      let name = '';
      while (!name) {
        const candidate = await ask(`Profile name for priority ${priority} (letters, numbers, -, _): `);
        try {
          validateAccountName(candidate);
        } catch (err) {
          console.error(`  ${err.message}`);
          continue;
        }
        if (getAccounts().some(a => a.name === candidate)) {
          console.error(`  Account "${candidate}" already exists — pick another name.`);
          continue;
        }
        name = candidate;
      }

      const email = await ask('Login email (optional — press Enter to skip): ');

      console.log('');
      console.log(`A browser will open to sign in for priority ${priority} ("${name}").`);
      console.log('Sign in as the account you want at this priority.');
      if (enterprise) console.log('When prompted, choose the correct organization.');
      await ask('Press Enter to open the browser...');

      const result = await registerAndAuth(name, { email: email || undefined });

      if (!result.ok) {
        if (result.reason === 'duplicate') {
          const label = formatOrgLabel(result.profile);
          console.error(`  "${name}" (${label}) is the same organization as "${result.duplicateName}". Removed it.`);
          console.error('  If you meant a different account/org, LOG OUT of claude.ai first, then retry.');
        } else {
          console.error(`  Sign-in did not complete for "${name}".`);
          console.error(`  You can retry later with: claude-nonstop add ${name}`);
        }
        const retry = await ask('  Retry this priority now? [y/N] ');
        if (isYes(retry)) { i--; }
        console.log('');
        continue;
      }

      setAccountPriority(name, priority);
      const label = formatOrgLabel(result.profile);
      console.log(`✅ "${name}" authenticated and set to priority ${priority}${label ? ` — ${label}` : ''}.`);

      const last = i === count - 1;
      if (!last) {
        console.log('');
        console.log('⚠️  BEFORE THE NEXT ACCOUNT: switch to your browser, open the claude.ai tab,');
        console.log('   and LOG OUT (then close the tab). Otherwise the next sign-in reuses this');
        console.log(`   session and you cannot choose a different account${enterprise ? ' or organization' : ''}.`);
        let ready = '';
        while (!isYes(ready)) {
          ready = await ask('   Type "y" once you have logged out and are ready for the next account: ');
          if (isNo(ready)) console.log('   Take your time — log out of the claude.ai tab first.');
        }
      }
      console.log('');
    }

    console.log('Onboarding complete. Verify with: claude-nonstop status');
    console.log('Then mirror your config to every account with: claude-nonstop consolidate');
  } finally {
    rl.close();
  }
}

// ─── Consolidate (mirror default config into other accounts) ─────────────────

async function cmdConsolidate(consolidateArgs) {
  let from = 'default';
  let dryRun = false;
  let writeCanonical = false;
  let allowProtected = false;
  const only = [];
  const components = new Set(COMPONENTS);

  const skipFlags = {
    '--no-skills': 'skills',
    '--no-plugins': 'plugins',
    '--no-claude-md': 'claudeMd',
    '--no-mcp': 'mcp',
    '--no-settings': 'settings',
  };

  for (let i = 0; i < consolidateArgs.length; i++) {
    const a = consolidateArgs[i];
    if (a === '--from') {
      from = consolidateArgs[++i];
      if (!from) {
        console.error('Error: --from requires an account name.');
        process.exit(1);
      }
    } else if (a === '--dry-run' || a === '-n') {
      dryRun = true;
    } else if (a === '--write-canonical') {
      writeCanonical = true;
    } else if (a === '--allow-protected') {
      allowProtected = true;
    } else if (skipFlags[a]) {
      components.delete(skipFlags[a]);
    } else if (a === '--help' || a === '-h') {
      console.log(`Usage: claude-nonstop consolidate [accounts...] [options]

Mirror a source account's config into other account profiles so every account
behaves identically. Skills, plugins, and CLAUDE.md are symlinked (single source
of truth); MCP servers and settings (permissions, hooks, env) are copied.
Only the mcpServers block is read from the source's .claude.json — OAuth
identity, history, and per-service auth stay isolated per account.

Arguments:
  [accounts...]     Limit to these target accounts (default: all non-default)

Options:
  --from <name>     Source account to mirror (default: default)
  --dry-run, -n     Show what would change without writing
  --no-skills       Skip the skills symlink
  --no-plugins      Skip the plugins symlink
  --no-claude-md    Skip the CLAUDE.md symlink
  --no-mcp          Skip copying MCP servers
  --no-settings     Skip merging settings.json
  --write-canonical Also write through settings symlinked to a shared canonical file
  --allow-protected Permit changes to protected keys (permissions, enabledPlugins,
                    hooks referencing ~/.agents/)`);
      return;
    } else if (a.startsWith('-')) {
      console.error(`Unknown flag: ${a}`);
      process.exit(1);
    } else {
      only.push(a);
    }
  }

  try {
    const result = consolidateAccounts({
      from,
      only: only.length ? only : null,
      components: [...components],
      dryRun,
      writeCanonical,
      allowProtected,
    });

    if (result.targets.length === 0) {
      console.log('No target accounts to consolidate (need at least one non-default account).');
      return;
    }

    console.log(`${dryRun ? '[dry-run] ' : ''}Consolidating from "${result.source}" into: ${result.targets.join(', ')}\n`);
    for (const r of result.reports) {
      console.log(`  ${r.account}`);
      for (const [comp, info] of Object.entries(r.components)) {
        console.log(`    ${comp.padEnd(9)} ${info.action}`);
      }
    }
    console.log(`\n${dryRun ? 'Dry run complete — no changes made.' : 'Consolidation complete.'}`);

    const hadErrors = result.reports.some(r =>
      Object.values(r.components).some(c => c.error)
    );
    if (hadErrors) {
      console.error('Some targets were aborted — nothing was written for them. See errors above.');
      process.exitCode = 1;
    }
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}

// ─── Init (shell integration) ───────────────────────────────────────────────

function cmdInit(shell) {
  if (!shell || !['bash', 'zsh'].includes(shell)) {
    console.error('Usage: claude-nonstop init <bash|zsh>');
    console.error('');
    console.error('Add this to your shell config:');
    console.error('  # ~/.bashrc');
    console.error('  eval "$(claude-nonstop init bash)"');
    console.error('  # ~/.zshrc');
    console.error('  eval "$(claude-nonstop init zsh)"');
    process.exit(1);
  }

  // Output a shell function that wraps `claude-nonstop use` with eval.
  // stdout has export/unset commands, stderr has human-readable messages.
  // The wrapper captures stdout, evals it, and lets stderr pass through naturally.
  console.log(`
claude-nonstop() {
  if [ "\$1" = "use" ] && [ \$# -gt 1 ]; then
    local shell_code
    shell_code="\$(command claude-nonstop "\$@")"
    local exit_code=\$?
    if [ \$exit_code -eq 0 ] && [ -n "\$shell_code" ]; then
      eval "\$shell_code"
    fi
    return \$exit_code
  else
    command claude-nonstop "\$@"
  fi
}
`.trim());
}

// ─── Setup & Hooks Commands ─────────────────────────────────────────────────

async function cmdSetup(setupArgs = []) {
  if (setupArgs.includes('--help') || setupArgs.includes('-h') || setupArgs.includes('help')) {
    console.log(`
claude-nonstop setup — Configure Slack remote access

Usage:
  claude-nonstop setup                           Interactive setup (prompts for tokens)
  claude-nonstop setup --bot-token <tok> --app-token <tok>   Non-interactive
  claude-nonstop setup --from-env                Read tokens from environment

Options:
  --bot-token <tok>        Slack bot token (xoxb-...)
  --app-token <tok>        Slack app token (xapp-...)
  --from-env               Read SLACK_BOT_TOKEN, SLACK_APP_TOKEN from environment
  --invite-user-id <id>    Auto-invite your Slack user to session channels
  --channel-id <id>        Slack channel ID for single-channel mode
  --allowed-users <ids>    Comma-separated Slack user IDs allowed to send commands
  --channel-prefix <p>     Prefix for channel names (default: cn)
  --default-tmux-session <name>  Default tmux session for single-channel/DM mode

When --bot-token and --app-token are provided (or --from-env), setup runs
non-interactively. On macOS, setup also installs the webhook as a launchd service.
`.trim());
    return;
  }

  console.log('claude-nonstop Slack Remote Access Setup\n');

  const { flags, fromEnv } = parseSetupFlags(setupArgs);

  let botToken, appToken, channelId, allowedUsers, inviteUserId, channelPrefix, defaultTmux;

  if (fromEnv || (flags.botToken && flags.appToken)) {
    // Non-interactive mode: read from env vars and/or CLI flags
    if (fromEnv) {
      botToken = flags.botToken || process.env.SLACK_BOT_TOKEN || '';
      appToken = flags.appToken || process.env.SLACK_APP_TOKEN || '';
      channelId = flags.channelId || process.env.SLACK_CHANNEL_ID || '';
      allowedUsers = flags.allowedUsers || process.env.SLACK_ALLOWED_USERS || '';
      inviteUserId = flags.inviteUserId || process.env.SLACK_INVITE_USER_ID || '';
      channelPrefix = flags.channelPrefix || process.env.SLACK_CHANNEL_PREFIX || 'cn';
      defaultTmux = flags.defaultTmuxSession || process.env.DEFAULT_TMUX_SESSION || '';
      console.log('Reading configuration from environment variables...');
    } else {
      botToken = flags.botToken;
      appToken = flags.appToken;
      channelId = flags.channelId || '';
      allowedUsers = flags.allowedUsers || '';
      inviteUserId = flags.inviteUserId || '';
      channelPrefix = flags.channelPrefix || 'cn';
      defaultTmux = flags.defaultTmuxSession || '';
      console.log('Using tokens from CLI flags...');
    }
  } else {
    // Interactive mode (default)
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const ask = (q, defaultVal = '') => new Promise((resolve) => {
      const prompt = defaultVal ? `${q} [${defaultVal}]: ` : `${q}: `;
      rl.question(prompt, (answer) => resolve(answer.trim() || defaultVal));
    });

    console.log('Enter your Slack app tokens.');
    console.log('Bot Token: Slack app > OAuth & Permissions (starts with xoxb-)');
    console.log('App Token: Slack app > Basic Information > App-Level Tokens (starts with xapp-)\n');

    botToken = await ask('SLACK_BOT_TOKEN (xoxb-...)');
    appToken = await ask('SLACK_APP_TOKEN (xapp-...)');
    channelId = await ask('SLACK_CHANNEL_ID (optional, for single-channel mode)', '');
    allowedUsers = await ask('SLACK_ALLOWED_USERS (comma-separated user IDs, empty = all)', '');
    inviteUserId = await ask('SLACK_INVITE_USER_ID (auto-invite to session channels)', '');
    channelPrefix = await ask('SLACK_CHANNEL_PREFIX', 'cn');
    defaultTmux = await ask('DEFAULT_TMUX_SESSION (for single-channel/DM mode, optional)', '');

    rl.close();
  }

  // Validate required tokens
  if (!botToken || !botToken.startsWith('xoxb-')) {
    console.error('Invalid bot token. Must start with xoxb-');
    process.exit(1);
  }

  if (!appToken || !appToken.startsWith('xapp-')) {
    console.error('Invalid app token. Must start with xapp-');
    process.exit(1);
  }

  // Write .env
  const envContent = `# claude-nonstop Slack Configuration
SLACK_BOT_TOKEN=${botToken}
SLACK_APP_TOKEN=${appToken}
SLACK_CHANNEL_ID=${channelId}
SLACK_ALLOWED_USERS=${allowedUsers}
SLACK_INVITE_USER_ID=${inviteUserId}
SLACK_CHANNEL_PREFIX=${channelPrefix}
DEFAULT_TMUX_SESSION=${defaultTmux}
`;

  const envDir = CONFIG_DIR;
  if (!existsSync(envDir)) mkdirSync(envDir, { recursive: true });
  const envPath = join(envDir, '.env');
  // Atomic write with restrictive permissions (contains Slack tokens)
  const envTmp = join(envDir, `.env.${process.pid}.${Date.now()}.tmp`);
  writeFileSync(envTmp, envContent, { mode: 0o600 });
  renameSync(envTmp, envPath);
  console.log(`\nWrote ${envPath}`);

  // Install hooks
  console.log('\nInstalling Claude Code hooks into all profiles...\n');
  installHooksToAllProfiles();

  // Auto-install launchd service on macOS
  if (isMacOS()) {
    console.log('\nInstalling webhook as launchd service...');
    try {
      installService();
      console.log('  Webhook service installed and started.');
      console.log(`  Logs: ${LOG_PATH}`);
    } catch (err) {
      console.warn(`  Warning: Could not install service: ${err.message}`);
      console.warn('  You can install it manually with: claude-nonstop webhook install');
    }
  }

  console.log('\nSetup complete! Next steps:');
  if (isMacOS()) {
    console.log('  1. Check webhook status: claude-nonstop webhook status');
    console.log('  2. Run with remote:      claude-nonstop --remote-access');
  } else {
    console.log('  1. Start the webhook:    claude-nonstop webhook');
    console.log('     (or set up a systemd service for auto-restart)');
    console.log('  2. Run with remote:      claude-nonstop --remote-access');
  }
}

async function cmdWebhook(subArgs = []) {
  const subcommand = subArgs[0];

  switch (subcommand) {
    case 'install':
      cmdWebhookInstall();
      break;

    case 'uninstall':
      cmdWebhookUninstall();
      break;

    case 'restart':
      cmdWebhookRestart();
      break;

    case 'status':
      cmdWebhookStatus();
      break;

    case 'logs':
      cmdWebhookLogs();
      break;

    case undefined:
      // No subcommand — show usage
      console.log('Usage:');
      console.log('  claude-nonstop webhook              Run webhook in foreground');
      console.log('  claude-nonstop webhook install      Install as launchd service (macOS)');
      console.log('  claude-nonstop webhook uninstall    Remove launchd service');
      console.log('  claude-nonstop webhook restart      Restart the service');
      console.log('  claude-nonstop webhook status       Show service status');
      console.log('  claude-nonstop webhook logs         Tail the webhook log');
      console.log('');
      console.log('To run in foreground (for debugging): claude-nonstop webhook start');
      break;

    case 'start':
      // Explicit foreground mode
      cmdWebhookForeground();
      break;

    default:
      console.error(`Unknown webhook subcommand: ${subcommand}`);
      console.error('Run "claude-nonstop help" for usage information.');
      process.exit(1);
  }
}

function cmdWebhookForeground() {
  const webhookPath = join(PROJECT_ROOT, 'remote', 'start-webhook.cjs');
  const child = spawn('node', [webhookPath], { stdio: 'inherit' });

  child.on('error', (err) => {
    console.error(`Failed to start webhook: ${err.message}`);
    process.exit(1);
  });

  child.on('close', (code) => {
    process.exit(code || 0);
  });

  // Forward signals
  process.on('SIGINT', () => child.kill('SIGINT'));
  process.on('SIGTERM', () => child.kill('SIGTERM'));
}

function cmdWebhookInstall() {
  if (!isMacOS()) {
    console.error('Service management is only supported on macOS (launchd).');
    console.error('On Linux, use systemd or run "claude-nonstop webhook" in a screen/tmux session.');
    process.exit(1);
  }

  try {
    installService();
    console.log('Webhook service installed and started.');
    console.log(`  Service: claude-nonstop-slack`);
    console.log(`  Logs:    ${LOG_PATH}`);
    console.log('');
    console.log('The webhook will start automatically on login and restart on failure.');
    console.log('Use "claude-nonstop webhook status" to check status.');
  } catch (err) {
    console.error(`Failed to install service: ${err.message}`);
    process.exit(1);
  }
}

function cmdWebhookUninstall() {
  if (!isMacOS()) {
    console.error('Service management is only supported on macOS (launchd).');
    process.exit(1);
  }

  try {
    uninstallService();
    console.log('Webhook service stopped and removed.');
  } catch (err) {
    console.error(`Failed to uninstall service: ${err.message}`);
    process.exit(1);
  }
}

function cmdWebhookRestart() {
  if (!isMacOS()) {
    console.error('Service management is only supported on macOS (launchd).');
    process.exit(1);
  }

  if (!isServiceInstalled()) {
    console.error('Webhook service is not installed. Run "claude-nonstop webhook install" first.');
    process.exit(1);
  }

  try {
    restartService();
    console.log('Webhook service restarted.');
  } catch (err) {
    console.error(`Failed to restart service: ${err.message}`);
    process.exit(1);
  }
}

function cmdWebhookStatus() {
  if (!isMacOS()) {
    console.log('Service management is only supported on macOS (launchd).');
    console.log('Check webhook manually: ps aux | grep start-webhook');
    return;
  }

  const status = getServiceStatus();

  if (!status.installed) {
    console.log('Webhook service: not installed');
    console.log('Run "claude-nonstop webhook install" to install.');
    return;
  }

  console.log(`Webhook service: installed`);
  console.log(`  Status:  ${status.running ? 'running' : 'stopped'}`);
  if (status.pid) {
    console.log(`  PID:     ${status.pid}`);
  }
  console.log(`  Logs:    ${LOG_PATH}`);
}

function cmdWebhookLogs() {
  if (!existsSync(LOG_PATH)) {
    console.error(`No log file found at ${LOG_PATH}`);
    console.error('The webhook service may not have been started yet.');
    process.exit(1);
  }

  const child = spawn('tail', ['-f', LOG_PATH], { stdio: 'inherit' });

  child.on('error', (err) => {
    console.error(`Failed to tail logs: ${err.message}`);
    process.exit(1);
  });

  child.on('close', (code) => {
    process.exit(code || 0);
  });

  process.on('SIGINT', () => child.kill('SIGINT'));
  process.on('SIGTERM', () => child.kill('SIGTERM'));
}

async function cmdHooks(args) {
  const subcommand = args[0];
  const writeCanonical = args.includes('--write-canonical');
  const allowProtected = args.includes('--allow-protected');

  if (subcommand === 'install') {
    installHooksToAllProfiles({ writeCanonical, allowProtected });
  } else if (subcommand === 'status') {
    showHooksStatus();
  } else {
    console.log('Usage:');
    console.log('  claude-nonstop hooks install   Install hooks into all profile settings');
    console.log('    --write-canonical            Also write through settings symlinked to a shared canonical file');
    console.log('    --allow-protected            Permit changes to protected keys (permissions, enabledPlugins, ~/.agents hooks)');
    console.log('  claude-nonstop hooks status    Show hook status for all profiles');
  }
}

function getHookCommand(hookType) {
  const hookScript = join(PROJECT_ROOT, 'remote', 'hook-notify.cjs');
  const typeArg = {
    'Stop': 'completed',
    'SessionStart': 'session-start',
    'PostToolUse': 'tool-use',
    'PreToolUse': 'waiting-for-input',
  }[hookType];
  return `node "${hookScript}" ${typeArg}`;
}

function installHooksToAllProfiles({ writeCanonical = false, allowProtected = false } = {}) {
  const accounts = getAccounts();
  const hookScript = join(PROJECT_ROOT, 'remote', 'hook-notify.cjs');

  if (!existsSync(hookScript)) {
    console.error(`Hook script not found: ${hookScript}`);
    process.exit(1);
  }

  const hookTypes = ['Stop', 'SessionStart', 'PostToolUse', 'PreToolUse'];
  let installed = 0;
  let failed = 0;

  for (const account of accounts) {
    const settingsPath = join(account.configDir, 'settings.json');

    // Strict load: a corrupt settings.json ABORTS this account. It is never
    // treated as empty/minimal — a wholesale rewrite from a fallback object
    // is exactly how a canonical settings file gets wiped.
    let loaded;
    try {
      loaded = loadStrict(settingsPath);
    } catch (err) {
      if (err instanceof SettingsParseError) {
        console.error(`  ERROR (${account.name}): ${err.message}`);
        failed++;
        continue;
      }
      throw err;
    }

    const settings = structuredClone(loaded.data);
    if (!settings.hooks || typeof settings.hooks !== 'object') settings.hooks = {};

    for (const hookType of hookTypes) {
      const command = getHookCommand(hookType);
      const hookEntry = {
        type: 'command',
        command,
      };
      // SessionStart needs a timeout since it makes API calls
      if (hookType === 'SessionStart') {
        hookEntry.timeout = 10;
      }
      // PostToolUse runs async so it doesn't block Claude's agentic loop
      if (hookType === 'PostToolUse') {
        hookEntry.timeout = 15;
      }
      // PreToolUse for waiting-for-input needs a timeout for Slack API calls
      if (hookType === 'PreToolUse') {
        hookEntry.timeout = 15;
      }

      const matcher = { matcher: '', hooks: [hookEntry] };
      // PreToolUse only fires for tools that pause Claude for user input
      if (hookType === 'PreToolUse') {
        matcher.matcher = 'ExitPlanMode|AskUserQuestion';
      }
      // PostToolUse and PreToolUse must not block Claude Code
      if (hookType === 'PostToolUse' || hookType === 'PreToolUse') {
        matcher.async = true;
      }

      // Replace only entries owned by this exact hook script path (previous
      // installs from this prefix). Foreign hooks — including ones that merely
      // share the hook-notify.cjs basename at a different path — and empty
      // placeholder matchers are left untouched.
      settings.hooks[hookType] = mergeOwnedHookMatchers(
        settings.hooks[hookType],
        matcher,
        hookScript
      );
    }

    try {
      const res = saveStrict(settingsPath, settings, {
        prior: loaded,
        configDir: account.configDir,
        command: 'hooks-install',
        writeCanonical,
        allowProtected,
      });
      if (res.written) {
        installed++;
        console.log(`  Installed hooks: ${account.name} (${settingsPath})`);
      } else {
        // no-op / symlinked-to-canonical skips are not failures
        if (res.reason === 'no-op (already up to date)') installed++;
        console.log(`  ${account.name}: ${res.reason}`);
      }
    } catch (err) {
      if (err instanceof ProtectedKeysError) {
        console.error(`  ERROR (${account.name}): ${err.message}`);
        failed++;
        continue;
      }
      throw err;
    }
  }

  console.log(`\nHooks installed for ${installed}/${accounts.length} profile(s).`);
  if (failed > 0) {
    console.error(`${failed} profile(s) were skipped due to errors — nothing was written for them.`);
    process.exitCode = 1;
  }
}

function showHooksStatus() {
  const accounts = getAccounts();
  const hookTypes = ['Stop', 'SessionStart', 'PostToolUse', 'PreToolUse'];

  for (const account of accounts) {
    console.log(`\n  ${account.name} (${account.configDir})`);
    const settingsPath = join(account.configDir, 'settings.json');

    if (!existsSync(settingsPath)) {
      console.log('    No settings.json found');
      continue;
    }

    try {
      const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));

      for (const hookType of hookTypes) {
        const hooks = settings.hooks?.[hookType];
        if (!hooks) {
          console.log(`    ${hookType}: not configured`);
          continue;
        }

        const hasOurHook = hooks.some(m =>
          m.hooks?.some(h => h.command?.includes('hook-notify.cjs'))
        );
        console.log(`    ${hookType}: ${hasOurHook ? 'installed' : 'missing (other hooks present)'}`);
      }
    } catch {
      console.log('    Error reading settings.json');
    }
  }
  console.log('');
}

// ─── Uninstall ──────────────────────────────────────────────────────────────────

async function cmdUninstall(uninstallArgs = []) {
  const force = uninstallArgs.includes('--force');

  if (!force) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise((resolve) => {
      rl.question('This will remove claude-nonstop completely. Continue? [y/N] ', resolve);
    });
    rl.close();

    if (answer.toLowerCase() !== 'y') {
      console.log('Aborted.');
      return;
    }
  }

  // 1. Stop and remove launchd service
  if (isMacOS() && isServiceInstalled()) {
    console.log('Stopping webhook service...');
    try {
      uninstallService();
      console.log('  Webhook service removed.');
    } catch (err) {
      console.warn(`  Warning: ${err.message}`);
    }
  }

  // 2. Remove our hooks from all profiles' settings.json
  console.log('Removing hooks from settings...');
  removeHooksFromAllProfiles();

  // 3. Remove keychain credentials for non-default accounts
  const accounts = getAccounts();
  const keychainAccounts = accounts.filter(a => a.configDir !== DEFAULT_CLAUDE_DIR);
  if (keychainAccounts.length > 0) {
    console.log('Removing keychain credentials...');
    for (const account of keychainAccounts) {
      const result = deleteKeychainEntry(account.configDir);
      if (result.deleted) {
        console.log(`  ${account.name}: removed`);
      } else if (result.error) {
        console.warn(`  ${account.name}: warning: ${result.error}`);
      } else {
        console.log(`  ${account.name}: not found (already clean)`);
      }
    }
  }

  // 4. Remove ~/.claude-nonstop/ directory
  if (existsSync(CONFIG_DIR)) {
    console.log(`Removing ${CONFIG_DIR}...`);
    rmSync(CONFIG_DIR, { recursive: true, force: true });
    console.log('  Config directory removed.');
  }

  // 5. npm unlink
  console.log('Unlinking CLI...');
  try {
    const child = spawn('npm', ['unlink', '--global', 'claude-nonstop'], { stdio: 'pipe' });
    const exitCode = await new Promise((resolve) => child.on('close', resolve));
    if (exitCode === 0) {
      console.log('  CLI unlinked.');
    } else {
      console.warn('  Warning: npm unlink exited with code', exitCode);
      console.warn('  You may need to run "npm unlink -g claude-nonstop" manually.');
    }
  } catch {
    console.warn('  Warning: npm unlink failed. You may need to run "npm unlink -g claude-nonstop" manually.');
  }

  console.log('\nclaude-nonstop has been uninstalled.');
}

function removeHooksFromAllProfiles() {
  // Remove hooks from all known profile settings AND the default ~/.claude
  const accounts = getAccounts();

  // Collect all settings.json paths (profiles + default)
  const settingsPaths = accounts.map(a => join(a.configDir, 'settings.json'));

  // Also check default ~/.claude/settings.json if not already in accounts
  const defaultSettings = join(DEFAULT_CLAUDE_DIR, 'settings.json');
  if (!settingsPaths.includes(defaultSettings)) {
    settingsPaths.push(defaultSettings);
  }

  const hookScript = join(PROJECT_ROOT, 'remote', 'hook-notify.cjs');
  const configDirs = new Map(settingsPaths.map(p => [p, dirname(p)]));

  for (const settingsPath of settingsPaths) {
    // Strict load: a corrupt settings.json is SKIPPED with a warning — never
    // parsed leniently, never rewritten from an empty fallback.
    let loaded;
    try {
      loaded = loadStrict(settingsPath);
    } catch (err) {
      if (err instanceof SettingsParseError) {
        console.warn(`  Skipped (unparseable): ${err.message}`);
        continue;
      }
      throw err;
    }
    if (!loaded.exists || !loaded.data.hooks) continue;

    // Remove only entries owned by this exact hook script path. Containers
    // (hook-type arrays, the hooks object) are deleted only when OUR removal
    // emptied them — pre-existing empty placeholders are left alone.
    const { data: settings, modified } = removeOwnedHooks(
      loaded.data,
      ['Stop', 'SessionStart', 'PostToolUse', 'PreToolUse'],
      hookScript
    );
    if (!modified) continue;

    try {
      const res = saveStrict(settingsPath, settings, {
        prior: loaded,
        configDir: configDirs.get(settingsPath),
        command: 'uninstall',
      });
      if (res.written) {
        console.log(`  Removed hooks: ${settingsPath}`);
      } else {
        console.log(`  ${settingsPath}: ${res.reason}`);
      }
    } catch (err) {
      if (err instanceof ProtectedKeysError) {
        console.error(`  ERROR: ${err.message}`);
        continue;
      }
      throw err;
    }
  }
}

// ─── Helpers ───────────────────────────────────────────────────────────────────

function parseSetupFlags(args) {
  const flags = {};
  let fromEnv = false;

  const flagMap = {
    '--bot-token': 'botToken',
    '--app-token': 'appToken',
    '--channel-id': 'channelId',
    '--allowed-users': 'allowedUsers',
    '--invite-user-id': 'inviteUserId',
    '--channel-prefix': 'channelPrefix',
    '--default-tmux-session': 'defaultTmuxSession',
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (arg === '--from-env') {
      fromEnv = true;
      continue;
    }

    // Handle --flag=value
    const eqIdx = arg.indexOf('=');
    if (eqIdx !== -1) {
      const key = arg.substring(0, eqIdx);
      const value = arg.substring(eqIdx + 1);
      if (flagMap[key]) {
        flags[flagMap[key]] = value;
        continue;
      }
    }

    // Handle --flag value
    if (flagMap[arg] && i + 1 < args.length) {
      flags[flagMap[arg]] = args[i + 1];
      i++;
      continue;
    }
  }

  return { flags, fromEnv };
}

/**
 * Extract --account <name> or -a <name> from args array.
 * Splices the flag and value out of the array in-place.
 * Returns the account name string, or null if not specified.
 */
function extractAccountFlag(args) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--account' || args[i] === '-a') {
      if (i + 1 >= args.length || args[i + 1].startsWith('-')) {
        console.error(`Error: ${args[i]} requires an account name.`);
        process.exit(1);
      }
      const name = args[i + 1];
      args.splice(i, 2);
      return name;
    }
  }
  return null;
}

function printHelp() {
  console.log(`
claude-nonstop — Multi-account switching + Slack remote access for Claude Code

Usage:
  claude-nonstop                       Run Claude (best account, auto-switching)
  claude-nonstop -p "prompt"           One-shot prompt
  claude-nonstop status                Show usage across all accounts
  claude-nonstop --remote-access       Run with tmux + Slack channels

Commands:
  status               Show usage with progress bars and reset times
  add <name>           Add a new Claude account
  onboard              Guided multi-account setup in priority order (asks about
                         enterprise/SSO; reminds you to log out between sign-ins)
  remove <name>        Remove an account
  list                 List accounts with auth status
  reauth               Re-authenticate expired accounts
  resume [id]          Resume most recent session, or a specific one by ID
  init <bash|zsh>      Shell integration (add to ~/.bashrc or ~/.zshrc):
                         eval "$(claude-nonstop init bash)"
  use [name|flag]      Switch active account for current shell (Agent SDK, etc.)
                         use <name>       Explicit account
                         use --best       Lowest utilization (ignores priority)
                         use --priority   Highest priority under 98% usage
                         use --unset      Revert to default ~/.claude
                         use              Show current active account
  set-priority <name> <n>  Set account priority (1 = highest). Use "clear" to remove.
  consolidate [accts]  Mirror default's MCP/skills/plugins/settings into other accounts
                         (skills/plugins/CLAUDE.md symlinked; MCP + settings copied)
                         Run \`consolidate --help\` for flags (--from, --dry-run, --no-*)
  setup                Configure Slack remote access
  webhook              Webhook service management
  hooks                Hook management
  update               Update to latest version
  uninstall            Remove claude-nonstop completely

Options:
  -a, --account <name>    Use a specific account
  --remote-access         Run in tmux with Slack channels

All other arguments are passed through to \`claude\`.
Run \`setup --help\`, \`webhook\`, or \`hooks\` for subcommand details.
`.trim());
}

function formatUserInfo({ name, email, orgName, orgType } = {}) {
  const who = name && email ? `${name} — ${email}` : (name || email || '');
  const org = formatOrgSuffix({ orgName, orgType });
  const inner = [who, org].filter(Boolean).join(' · ');
  return inner ? ` (${inner})` : '';
}

/** Human-readable org suffix, e.g. "Speak [enterprise]". */
function formatOrgSuffix({ orgName, orgType } = {}) {
  if (!orgName) return '';
  const t = orgType ? orgType.replace(/^claude_/, '') : '';
  return t ? `${orgName} [${t}]` : orgName;
}

/** Full identity label for add/dedup messages, e.g. "sj@x.com · Speak [enterprise]". */
function formatOrgLabel({ email, orgName, orgType } = {}) {
  const org = formatOrgSuffix({ orgName, orgType });
  return [email, org].filter(Boolean).join(' · ');
}

/** Traffic-light dot for a window utilization percent. */
function usageDot(percent) {
  if (percent == null) return '';
  if (percent >= 90) return '\ud83d\udd34';
  if (percent >= 70) return '\ud83d\udfe1';
  return '\ud83d\udfe2';
}

/** Short relative duration until an ISO timestamp, e.g. "3h 7m" (or "142h" hours-only). */
function shortDur(iso, hoursOnly = false) {
  if (!iso) return null;
  const ms = new Date(iso).getTime() - Date.now();
  if (isNaN(ms)) return null;
  if (ms <= 0) return 'now';
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  if (hoursOnly) return `${h}h`;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/**
 * Compact account identity for the dashboard, e.g. "alice@example.com \u00b7 Acme
 * [enterprise]" or "bob@example.com [max]". Drops the auto-generated
 * "<email>'s Organization" name since it adds no information.
 */
function formatAccountIdentity({ email, orgName, orgType } = {}) {
  const tier = orgType ? orgType.replace(/^claude_/, '') : '';
  const auto = email ? `${email}'s Organization` : '';
  let s = email || '';
  if (orgName && orgName !== auto) s += ` \u00b7 ${orgName}`;
  if (tier) s += ` [${tier}]`;
  return s.trim() || '\u2014';
}


/**
 * Render an absolute reset datetime in US Pacific time. The monthly spend reset
 * is a fixed UTC instant (00:00 on the 1st), which the claude.ai UI shows in
 * Pacific — 5:00 PM PDT in summer, 4:00 PM PST in winter. Using a real IANA
 * zone (not a fixed offset) keeps the DST abbreviation correct year-round.
 * e.g. "Jun 30, 5:00 PM PDT".
 */
function formatAbsoluteReset(isoString) {
  try {
    const date = new Date(isoString);
    if (isNaN(date.getTime())) return isoString;
    return new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      month: 'short', day: 'numeric',
      hour: 'numeric', minute: '2-digit',
      timeZoneName: 'short',
    }).format(date);
  } catch {
    return isoString;
  }
}

/**
 * Format a minor-unit amount (e.g. cents) as a currency string using the
 * payload's own exponent, so non-USD / non-2-decimal currencies render right.
 * e.g. (64913, 'USD', 2) -> "$649.13"; (5000, 'JPY', 0) -> "¥5000".
 */
function formatSpendAmount(amountMinor, currency = 'USD', exponent = 2) {
  if (typeof amountMinor !== 'number') return '—';
  const exp = typeof exponent === 'number' ? exponent : 2;
  const major = amountMinor / Math.pow(10, exp);
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: currency || 'USD',
      minimumFractionDigits: exp,
      maximumFractionDigits: exp,
    }).format(major);
  } catch {
    // Unknown currency code — fall back to a plain number with the code.
    return `${major.toFixed(exp)} ${currency || ''}`.trim();
  }
}
