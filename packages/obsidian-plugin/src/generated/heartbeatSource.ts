// GENERATED FILE — DO NOT EDIT.
// Source: scripts/heartbeat.js
// Regenerate: npm run gen:heartbeat
//
// Embedded so the plugin can write a working heartbeat script into the user's
// vault. See scripts/gen-heartbeat-source.mjs for why.

/** Short content hash of scripts/heartbeat.js — used to detect a stale copy in a vault. */
export const HEARTBEAT_SOURCE_SHA = 'b984f57a6dfa';

/** Verbatim contents of scripts/heartbeat.js. */
export const HEARTBEAT_SOURCE = `#!/usr/bin/env node
/**
 * Hypernovum Heartbeat Script — v2 (fleet-safe)
 *
 * Called by Claude Code (or any agent) hooks to signal presence to Hypernovum.
 * Each SESSION owns exactly one snapshot file, written atomically:
 *
 *     <vault>/.hypernovum/agents/<sessionId>.json
 *
 * Because every session writes only its own file (tmp + atomic rename), any
 * number of concurrent agents coexist without clobbering each other. The plugin
 * polls this directory.
 *
 * Usage — from a Claude Code hook (preferred). \`--hook\` reads the hook's stdin
 * JSON for session_id / tool_name / cwd, so nothing needs interpolating:
 *
 *   node heartbeat.js --vault="/path/to/vault" --hook --name="Claude Code" --agent-type=claude
 *
 * Usage — by hand or from a wrapper, passing values explicitly:
 *   node heartbeat.js --vault="/path/to/vault" --id="my-session" \\
 *        --name="Claude Code" --agent-type=claude --cwd="/path/to/my-app" \\
 *        --state=editing --action="Edit src/x.ts" --tool=Edit --file=src/x.ts
 *
 *   node heartbeat.js --vault="/path/to/vault" --id="my-session" --stop
 *
 * Every ping in one session must carry the SAME --id (or --hook, which supplies
 * the real session_id) so it updates one snapshot file. Without either, a
 * best-effort id is derived from pid+start, which is NOT stable across separate
 * invocations — each hook call is a fresh process, so it would create one orb per
 * ping.
 *
 * NOTE: Claude Code hooks do NOT provide $CLAUDE_SESSION_ID or $TOOL_NAME
 * environment variables. Use --hook rather than trying to interpolate those.
 *
 * Args (all optional except --vault):
 *   --vault           vault root (or env HYPERNOVUM_PATH / OBSIDIAN_VAULT)
 *   --hook            read session_id/tool_name/cwd from the hook's stdin JSON,
 *                     and derive state from hook_event_name
 *   --hooks=2         hook configuration version (defaults to 1 in hook mode)
 *   --id              stable session id (supplied automatically by --hook)
 *   --name            display name, e.g. "Claude Code"
 *   --agent-type      claude | codex | agy | custom
 *   --cwd             the agent's working directory. The plugin checks it FIRST,
 *                     against each project's resolved projectDir, so it is the
 *                     most reliable way to attach a session to a project — it
 *                     works even when the project's title differs from its
 *                     folder name. --hook fills it from the hook payload.
 *   --project         project name or path hint (cwd basename by convention);
 *                     matched against project titles when --cwd doesn't match
 *   --state           starting|planning|reading|editing|running|testing|
 *                     reviewing|thinking|waiting|idle|blocked|complete|failed
 *   --action          human phrase, e.g. "Editing cart.ts"
 *   --tool            tool name (Edit/Read/Bash/…) — used to infer state
 *   --file            most recent file (project-relative preferred)
 *   --session-start   epoch ms the session began (defaults to first-seen)
 *   --branch          working-tree branch snapshot (optional)
 *   --dirty-at-start  "true" if the tree was dirty when the session began
 *   --stop            mark this session complete (file remains, pruned at 24h)
 *
 * Claude Code Hook example (~/.claude/settings.json) — see SETUP.md for the
 * full hook configuration.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const SCHEMA_VERSION = 2;
const WRITER_REVISION = 3;
const STATES = new Set([
  'starting', 'planning', 'reading', 'editing', 'running', 'testing',
  'reviewing', 'thinking', 'waiting', 'idle', 'blocked', 'complete', 'failed',
]);
const INPUT_NOTIFICATIONS = new Set([
  'permission_prompt', 'agent_needs_input', 'elicitation_dialog', 'elicitation_url_dialog',
]);
const PRUNE_AGE_MS = 24 * 60 * 60 * 1000; // sibling snapshots older than this are removed

// --- Argument parsing: supports both --key=value and --key value ---
function parseArgs(argv) {
  const params = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const body = arg.slice(2);
    const eq = body.indexOf('=');
    if (eq >= 0) {
      params[body.slice(0, eq)] = body.slice(eq + 1);
    } else {
      // --key value  OR  bare flag (--stop)
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        params[body] = next;
        i++;
      } else {
        params[body] = true;
      }
    }
  }
  return params;
}

// --- Small stable hash for id fallback ---
function hashString(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

function toBool(v) {
  return v === true || v === 'true' || v === '1';
}

function strOrNull(v) {
  return v && v !== true ? String(v) : null;
}

function strOrUndef(v) {
  return v && v !== true ? String(v) : undefined;
}

// --- Atomic write: tmp file in the same dir, then rename over the target ---
function writeAtomic(targetPath, contents) {
  const dir = path.dirname(targetPath);
  // NB: the tmp name must NOT end in .json — the plugin lists *.json and would
  // otherwise read this half-written file as a phantom duplicate agent.
  const tmp = path.join(dir, \`.tmp-\${process.pid}-\${hashString(targetPath)}.tmp\`);
  fs.writeFileSync(tmp, contents);
  try {
    fs.renameSync(tmp, targetPath);
  } catch (err) {
    // Rename can transiently fail on Windows/cloud-synced FS if a reader holds
    // the handle — fall back to a direct write and clean the tmp.
    try {
      fs.writeFileSync(targetPath, contents);
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* ignore ENOENT */ }
    }
  }
}

// --- Prune stale sibling snapshots (best-effort; races are tolerated) ---
function pruneStale(agentsDir, selfFile, now) {
  let entries;
  try {
    entries = fs.readdirSync(agentsDir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    const full = path.join(agentsDir, name);
    if (full === selfFile) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
      const lastPing = Number(parsed.lastPing) || 0;
      if (now - lastPing > PRUNE_AGE_MS) fs.unlinkSync(full);
    } catch {
      // Unparseable/torn/gone — ignore (another writer may be renaming it).
    }
  }
}

const SESSION_LOG_PRUNE_MS = 7 * 24 * 60 * 60 * 1000; // JSONL logs older than 7d pruned

/** Did any sampled field change between the prior snapshot and the new one? */
function sampledChange(prior, snap) {
  return !prior ||
    prior.project !== snap.project ||
    prior.tool !== snap.tool ||
    prior.file !== snap.file ||
    prior.state !== snap.state;
}

/**
 * Append-only session event log (§7.5b). Events: session-start (first ping),
 * ping (only when a sampled field changed), stop. Single writer per session, so
 * fs.appendFileSync of a <4KB line is atomic enough.
 */
function logSessionEvent(vaultPath, snap, prior, isStop, now) {
  const kind = isStop ? 'stop' : (!prior ? 'session-start' : (sampledChange(prior, snap) ? 'ping' : null));
  if (!kind) return; // unchanged ping — sampled out

  const sessionsDir = path.join(vaultPath, '.hypernovum', 'sessions');
  try {
    fs.mkdirSync(sessionsDir, { recursive: true });
  } catch {
    return;
  }

  const event = {
    t: now,
    sessionId: snap.sessionId,
    kind,
    name: snap.name,
    project: snap.project ?? undefined,
    // Lets the plugin tie the digest to a project by folder, not just name.
    cwd: snap.cwd ?? undefined,
    state: snap.state,
    tool: snap.tool ?? undefined,
    file: snap.file ?? undefined,
  };

  try {
    fs.appendFileSync(path.join(sessionsDir, \`\${snap.sessionId}.jsonl\`), JSON.stringify(event) + '\\n');
  } catch { /* non-fatal */ }

  pruneSessionLogs(sessionsDir, now);
}

/** Remove session JSONL files whose last line is older than 7 days. */
function pruneSessionLogs(sessionsDir, now) {
  let entries;
  try {
    entries = fs.readdirSync(sessionsDir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.endsWith('.jsonl')) continue;
    const full = path.join(sessionsDir, name);
    try {
      const stat = fs.statSync(full);
      if (now - stat.mtimeMs > SESSION_LOG_PRUNE_MS) fs.unlinkSync(full);
    } catch { /* ignore */ }
  }
}

/**
 * Read a Claude Code hook payload from stdin.
 *
 * Hooks do NOT get \`$CLAUDE_SESSION_ID\` or \`$TOOL_NAME\` environment variables —
 * the only env vars exposed are $CLAUDE_PROJECT_DIR, $CLAUDE_PLUGIN_ROOT,
 * $CLAUDE_ENV_FILE and $CLAUDE_CODE_REMOTE. Everything else arrives as a single
 * JSON object on stdin:
 *
 *   { session_id, transcript_path, cwd, permission_mode, hook_event_name,
 *     tool_name?, tool_input?, tool_result?, reason? }
 *
 * Returns null when there is no readable JSON payload (e.g. run by hand).
 */
function readHookPayload() {
  try {
    // fd 0 blocks until EOF, which is what we want: the hook runner closes stdin.
    const raw = fs.readFileSync(0, 'utf8');
    if (!raw || !raw.trim()) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Pull the target file out of a PreToolUse/PostToolUse \`tool_input\`.
 *
 * Field name varies by tool: Edit/Write/Read use \`file_path\`, NotebookEdit uses
 * \`notebook_path\`, and some tools just use \`path\`.
 */
function fileFromToolInput(toolInput) {
  if (!toolInput || typeof toolInput !== 'object') return null;
  for (const key of ['file_path', 'notebook_path', 'path', 'filePath']) {
    const value = toolInput[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

/**
 * Project-relative paths are what the plugin's conflict detector compares, so
 * strip the working directory when the file sits inside it. Anything outside is
 * passed through untouched.
 */
function relativeIfInside(filePath, cwd) {
  if (!cwd) return filePath;
  try {
    const rel = path.relative(cwd, filePath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return filePath;
    return rel.split(path.sep).join('/');
  } catch {
    return filePath;
  }
}

/**
 * Fold a hook payload into the parsed CLI params.
 */
function applyHookPayload(params) {
  const payload = readHookPayload();
  if (!payload) return params;

  const merged = { ...params };
  if (merged.id === undefined && payload.session_id) merged.id = String(payload.session_id);
  if (merged.tool === undefined && payload.tool_name) merged.tool = String(payload.tool_name);

  // Recorded verbatim: the plugin matches it against each project's resolved
  // directory, which works even when a project's title differs from its folder
  // name (basename matching alone missed those entirely). main() derives the
  // project name from it when none was given.
  const cwd = payload.cwd ? String(payload.cwd) : null;
  if (cwd && merged.cwd === undefined) merged.cwd = cwd;

  // The touched file lives in tool_input, and it is what drives same-file conflict
  // detection between concurrent agents. Without it every hook ping reported
  // file: null and conflicts could never fire.
  if (merged.file === undefined) {
    const file = fileFromToolInput(payload.tool_input);
    if (file) merged.file = relativeIfInside(file, cwd);
  }

  // Old pasted configs passed --stop on Stop/SubagentStop. The event wins
  // over that flag for these two events because the parent session is still open.
  const event = payload.hook_event_name;
  if (event === 'Stop' || event === 'SubagentStop') delete merged.stop;
  if (event === 'SessionEnd') merged.stop = true;
  if (merged.state === undefined && !merged.stop) {
    switch (event) {
      case 'SessionStart': merged.state = 'starting'; break;
      case 'UserPromptSubmit': merged.state = 'thinking'; break;
      case 'PermissionRequest': merged.state = 'waiting'; break;
      case 'PostToolUse': break; // Plain tool ping clears an approved permission request.
      case 'Stop': merged.state = 'idle'; break;
      case 'SubagentStop': merged.preserveActivity = true; break;
      case 'Notification':
        if (INPUT_NOTIFICATIONS.has(payload.notification_type)) merged.state = 'waiting';
        else if (payload.notification_type === 'idle_prompt') merged.state = 'idle';
        else return null;
        break;
    }
  }

  // Keep the last activity available for a subsequent SessionEnd.
  if (event === 'Stop') merged.keepLastActivity = true;

  return merged;
}

/**
 * Process id of the agent itself, so the plugin can tell when it is gone.
 *
 * Claude Code sets CLAUDE_PID for its hooks. Other agents started from inside
 * Claude Code inherit it, so trust it only for Claude's own hook pings.
 */
function agentPid(params) {
  if (!params.hook || params['agent-type'] !== 'claude') return undefined;
  const pid = Number(process.env.CLAUDE_PID);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

function main(params) {
  if (params.state !== undefined && !STATES.has(params.state)) {
    console.error('Hypernovum heartbeat: ignoring unknown --state.');
    delete params.state;
  }

  // --hook: pull session_id / tool_name / cwd from the hook's stdin JSON.
  if (params.hook) params = applyHookPayload(params);
  if (!params) return;

  // Project defaults to the basename of the working directory — the convention
  // the plugin matches against project titles and folder names. This used to
  // happen only on the --hook path, so a hand or wrapper ping with --cwd and no
  // --project logged sessions with no project at all, and the inspector's
  // "Last session" digest could never find them (AGT-011).
  if (params.project === undefined && strOrNull(params.cwd)) {
    const base = path.basename(String(params.cwd).replace(/[\\\\/]+$/, ''));
    if (base) params.project = base;
  }

  const vaultPath = params.vault || process.env.HYPERNOVUM_PATH || process.env.OBSIDIAN_VAULT;
  if (!vaultPath) {
    throw new Error('No vault path. Use --vault="/path/to/vault" or set HYPERNOVUM_PATH.');
  }

  const now = Date.now();
  const sessionStart = Number(params['session-start']) || now;
  const sessionId = params.id && params.id !== true
    ? String(params.id)
    : \`local-\${hashString(\`\${process.pid}:\${sessionStart}\`)}\`;

  const agentsDir = path.join(vaultPath, '.hypernovum', 'agents');
  fs.mkdirSync(agentsDir, { recursive: true });

  // Keep agent presence out of git. The vault-root .hypernovum/ dir is distinct
  // from any per-project .hypernovum/ dir; write a broad ignore if absent.
  const gitignorePath = path.join(vaultPath, '.hypernovum', '.gitignore');
  try {
    if (!fs.existsSync(gitignorePath)) fs.writeFileSync(gitignorePath, '*\\n');
  } catch { /* non-fatal */ }

  const snapshotFile = path.join(agentsDir, \`\${sessionId}.json\`);

  // Read the prior snapshot once — used to preserve sessionStart and to sample
  // session-log events (only log when something actually changed).
  let prior = null;
  try {
    prior = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
  } catch { /* first ping */ }

  let effectiveStart = sessionStart;
  if (!params['session-start'] && prior && Number(prior.sessionStart) > 0) {
    effectiveStart = Number(prior.sessionStart);
  }

  const state = params.stop
    ? 'complete'
    : params.preserveActivity ? prior?.state : strOrUndef(params.state);

  // Identity is sticky across pings; per-ping activity is not.
  //
  // Lifecycle pings can omit activity. Keep it on turn/session end for the
  // completed orb and session log, and on subagent stop for tool inference.
  const keepLastActivity = params.stop || params.keepLastActivity || params.preserveActivity;
  const inheritActivity = (value, priorValue) =>
    value ?? (keepLastActivity ? priorValue ?? null : value);

  const hookVersion = Number(params.hooks);
  const snapshot = {
    version: SCHEMA_VERSION,
    hookSchema: params.hook ? (Number.isSafeInteger(hookVersion) && hookVersion > 0 ? hookVersion : 1) : undefined,
    writer: WRITER_REVISION,
    agentPid: agentPid(params),
    /** A process id or restart time only means something on this computer. */
    host: \`\${process.platform}:\${os.hostname()}\`,
    runtimeTerminalId: strOrUndef(process.env.HC_TERMINAL_ID),
    sessionId,
    name: strOrUndef(params.name) ?? (prior && prior.name ? prior.name : 'Agent'),
    agentType: strOrUndef(params['agent-type']) ?? (prior ? prior.agentType : undefined),
    project: inheritActivity(strOrNull(params.project), prior?.project),
    /** Agent working directory — matched against resolved project dirs by the plugin. */
    cwd: strOrNull(params.cwd) ?? (prior ? prior.cwd ?? null : null),
    state,
    outcome: 'unverified',
    action: inheritActivity(strOrNull(params.action), prior?.action),
    tool: inheritActivity(strOrNull(params.tool), prior?.tool),
    file: inheritActivity(strOrNull(params.file), prior?.file),
    sessionStart: effectiveStart,
    lastPing: now,
    branch: strOrUndef(params.branch) ?? (prior ? prior.branch : undefined),
    dirtyAtStart: params['dirty-at-start'] !== undefined
      ? toBool(params['dirty-at-start'])
      : (prior ? prior.dirtyAtStart : undefined),
    stoppedAt: params.stop ? now : params.preserveActivity ? prior?.stoppedAt : undefined,
  };

  writeAtomic(snapshotFile, JSON.stringify(snapshot, null, 2));

  pruneStale(agentsDir, snapshotFile, now);

  // Append a sampled session-log event (SES-001).
  logSessionEvent(vaultPath, snapshot, prior, !!params.stop, now);

  if (params.stop && !params.hook) {
    console.log(\`Hypernovum: session \${sessionId} stopped (outcome unverified)\`);
  }
  // Silent success for hook usage otherwise.
}

const params = parseArgs(process.argv.slice(2));
try {
  main(params);
} catch (err) {
  console.error('Hypernovum heartbeat error:', err.message);
  // A telemetry failure must never interrupt the agent's hook.
  if (!params.hook) process.exitCode = 1;
}
`;
