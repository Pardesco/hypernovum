import * as fs from 'fs';
import { homedir, tmpdir } from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hasOurHooks } from '../src/utils/hookMerge';
import { previewProjectHooks, writeProjectHooks } from '../src/utils/projectHookFiles';

const paths = { vaultPath: '/vault', scriptPath: '/vault/.hypernovum/heartbeat.js' };
let project: string;

beforeEach(() => {
  project = fs.mkdtempSync(path.join(tmpdir(), 'hypernovum-hooks-'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(project, { recursive: true, force: true });
});

describe('project hook files', () => {
  it.each(['claude', 'codex'] as const)('writes and removes confirmed %s hooks in the project', (agent) => {
    const install = previewProjectHooks(project, agent, 'install', paths);
    expect(fs.existsSync(path.dirname(install.target))).toBe(false);
    expect(writeProjectHooks(project, install)).toBe('written');
    expect(hasOurHooks(fs.readFileSync(install.target, 'utf8')).present).toBe(true);
    expect(previewProjectHooks(project, agent, 'install', paths).result).toMatchObject({ changed: false });
    expect(writeProjectHooks(project, previewProjectHooks(project, agent, 'remove', null))).toBe('written');
    expect(fs.readFileSync(install.target, 'utf8')).toBe('{}\n');
    expect(fs.readdirSync(path.dirname(install.target))).toEqual([path.basename(install.target)]);
  });

  it('discards a stale preview and preserves a concurrent edit', () => {
    const install = previewProjectHooks(project, 'claude', 'install', paths);
    fs.mkdirSync(path.dirname(install.target));
    fs.writeFileSync(install.target, '{"changed":true}');
    expect(writeProjectHooks(project, install)).toBe('stale');
    expect(fs.readFileSync(install.target, 'utf8')).toBe('{"changed":true}');
    const refreshed = previewProjectHooks(project, 'claude', 'install', paths);
    expect(refreshed.before).toBe('{"changed":true}');
    expect(refreshed.result).toMatchObject({ ok: true, text: expect.stringContaining('"changed": true') });
  });

  it('refuses invalid JSON without replacing it', () => {
    const target = path.join(project, '.codex', 'hooks.json');
    fs.mkdirSync(path.dirname(target));
    fs.writeFileSync(target, '{bad');
    const install = previewProjectHooks(project, 'codex', 'install', paths);
    expect(install.result).toMatchObject({ ok: false });
    expect(() => writeProjectHooks(project, install)).toThrow();
    expect(fs.readFileSync(target, 'utf8')).toBe('{bad');
  });

  it('blocks home config and custom global agent configuration directories', () => {
    expect(previewProjectHooks(homedir(), 'claude', 'install', paths).result).toMatchObject({
      ok: false, reason: expect.stringContaining('global agent configuration'),
    });
    vi.stubEnv('CODEX_HOME', path.join(project, '.codex'));
    expect(previewProjectHooks(project, 'codex', 'install', paths).result).toMatchObject({
      ok: false, reason: expect.stringContaining('global agent configuration'),
    });
  });

  it('refuses a redirected hook directory', () => {
    const outside = path.join(project, 'other');
    const nested = path.join(project, 'picked');
    fs.mkdirSync(outside);
    fs.mkdirSync(nested);
    fs.symlinkSync(outside, path.join(nested, '.claude'), 'junction');
    expect(previewProjectHooks(nested, 'claude', 'install', paths).result).toMatchObject({
      ok: false, reason: expect.stringContaining('regular directory'),
    });
    expect(fs.readdirSync(outside)).toEqual([]);
  });
});
