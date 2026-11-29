import { randomUUID } from 'crypto';
import * as fs from 'fs';
import { homedir } from 'os';
import * as path from 'path';
import { buildClaudeHookJson, buildCodexHooksJson, type HeartbeatPaths } from './heartbeatDocs';
import { mergeHooks, removeHooks, type HookMergeResult } from './hookMerge';

export const PROJECT_HOOKS = {
  claude: { name: 'Claude Code', file: '.claude/settings.local.json', build: buildClaudeHookJson },
  codex: { name: 'Codex CLI', file: '.codex/hooks.json', build: buildCodexHooksJson },
};
export type HookAgent = keyof typeof PROJECT_HOOKS;
export type HookOperation = 'install' | 'remove';
export type HookPreview = {
  agent: HookAgent;
  target: string;
  before: string | null;
  result: HookMergeResult;
  tracked: boolean;
};

export function isHookAgent(command: string): command is HookAgent {
  return command === 'claude' || command === 'codex';
}

function statIfPresent(file: string): fs.Stats | undefined {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}

function isInside(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative === '' || !(relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative));
}

function projectTarget(projectDir: string, agent: HookAgent): string {
  const root = fs.realpathSync.native(projectDir);
  const target = path.join(root, PROJECT_HOOKS[agent].file);
  const globalDirs = [
    path.join(homedir(), '.claude'), path.join(homedir(), '.codex'),
    process.env.CLAUDE_CONFIG_DIR, process.env.CODEX_HOME,
  ];
  for (const dir of globalDirs) {
    if (!dir) continue;
    const resolved = path.resolve(dir);
    if (isInside(resolved, target) ||
        (statIfPresent(resolved) && isInside(fs.realpathSync.native(resolved), target))) {
      throw new Error('Choose a project folder outside global agent configuration.');
    }
  }
  const folder = statIfPresent(path.dirname(target));
  if (folder && !folder.isDirectory()) throw new Error('The hook folder must be a regular directory.');
  const file = statIfPresent(target);
  if (file && !file.isFile()) throw new Error('The hook file must be a regular file.');
  return target;
}

export function readProjectHooks(projectDir: string, agent: HookAgent): { target: string; before: string | null } {
  const target = projectTarget(projectDir, agent);
  const before = statIfPresent(target) ? fs.readFileSync(target, 'utf8') : null;
  return { target, before };
}

export function previewProjectHooks(
  projectDir: string, agent: HookAgent, operation: HookOperation, paths: HeartbeatPaths | null,
): HookPreview {
  try {
    const { target, before } = readProjectHooks(projectDir, agent);
    const result = operation === 'remove' ? removeHooks(before) : paths
      ? mergeHooks(before, PROJECT_HOOKS[agent].build(paths), paths)
      : { ok: false as const, reason: 'Heartbeat hooks need a local vault folder.' };
    return { agent, target, before, result, tracked: false };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      agent, target: path.join(projectDir, PROJECT_HOOKS[agent].file),
      before: null, result: { ok: false, reason }, tracked: false,
    };
  }
}

/** Apply only the preview the user approved. A stale preview requires a new confirmation. */
export function writeProjectHooks(projectDir: string, preview: HookPreview): 'written' | 'stale' {
  const { agent, before, result, target } = preview;
  if (!result.ok || !result.changed) throw new Error('No hook changes to write.');
  const matchesPreview = () => {
    const current = readProjectHooks(projectDir, agent);
    return current.target === target && current.before === before;
  };
  if (!matchesPreview()) return 'stale';
  const folder = path.dirname(target);
  fs.mkdirSync(folder, { recursive: true });
  if (!matchesPreview()) return 'stale';
  const temporary = path.join(folder, `.hypernovum-hooks-${randomUUID()}.tmp`);
  const mode = statIfPresent(target)?.mode ?? 0o600;
  const fd = fs.openSync(temporary, 'wx', mode);
  try {
    try {
      fs.writeFileSync(fd, result.text, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    if (!matchesPreview()) return 'stale';
    fs.renameSync(temporary, target);
    return 'written';
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}
