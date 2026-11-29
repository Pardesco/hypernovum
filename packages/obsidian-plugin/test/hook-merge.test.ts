import { describe, expect, it } from 'vitest';
import { buildClaudeHookJson, buildCodexHooksJson } from '../src/utils/heartbeatDocs';
import { CURRENT_HOOK_SCHEMA } from '../src/utils/hookConfigVersion';
import { hasOurHooks, mergeHooks, removeHooks, validateHookPaths } from '../src/utils/hookMerge';

const paths = { vaultPath: '/vault with spaces', scriptPath: '/vault with spaces/.hypernovum/heartbeat.js' };
const hooks = buildClaudeHookJson(paths);
const alien = { type: 'command', command: 'echo keep' };
const legacy = { type: 'command', command: 'node "X:\\vault\\.hypernovum\\heartbeat.js" --hook' };

describe('hook merge', () => {
  it.each([null, '', '  \n'])('creates a hook-only document from %j', (existing) => {
    const result = mergeHooks(existing, hooks, paths);
    expect(result).toMatchObject({ ok: true, changed: true, text: hooks + '\n' });
  });

  it('keeps key order, unrelated entries, and the original indentation and line endings', () => {
    const existing = JSON.stringify({
      flag: true,
      hooks: { Stop: [{ matcher: 'one', hooks: [alien, legacy] }, { marker: 'keep' }], Custom: [alien] },
      last: 'keep',
    }, null, '\t').replace(/\n/g, '\r\n') + '\r\n';
    const result = mergeHooks(existing, hooks, paths);
    if (!result.ok) throw new Error(result.reason);
    expect(result.text).toMatch(/^\{\r\n\t"flag"/);
    expect(result.text).toMatch(/\r\n$/);
    const parsed = JSON.parse(result.text);
    expect(Object.keys(parsed)).toEqual(['flag', 'hooks', 'last']);
    expect(Object.keys(parsed.hooks).slice(0, 3)).toEqual(['Stop', 'Custom', 'SessionStart']);
    expect(parsed.hooks.Stop.slice(0, 2)).toEqual([{ matcher: 'one', hooks: [alien] }, { marker: 'keep' }]);
    expect(parsed.hooks.Custom).toEqual([alien]);
    expect(parsed.hooks.Stop[2]).toEqual(JSON.parse(hooks).hooks.Stop[0]);
    expect(result.summary).toContain('Replace Stop hook');
    expect(mergeHooks(result.text, hooks, paths)).toEqual({
      ok: true, changed: false, summary: [], text: result.text,
    });
  });

  it('reports the oldest schema across owned commands in both slash styles', () => {
    const mixed = JSON.stringify({ hooks: { Stop: [legacy, { commandWindows: paths.scriptPath + ' --hooks=2' }, alien] } });
    expect(hasOurHooks(mixed)).toEqual({ present: true, schema: 1 });
    const result = mergeHooks(mixed, hooks, paths);
    if (!result.ok) throw new Error(result.reason);
    expect(hasOurHooks(result.text)).toEqual({ present: true, schema: CURRENT_HOOK_SCHEMA });
    expect(hasOurHooks(JSON.stringify({ hooks: { Stop: [alien] } }))).toEqual({ present: false, schema: null });
  });

  it('round-trips unrelated settings and drops emptied events and hooks objects', () => {
    const existing = JSON.stringify({ hooks: { Stop: [{ hooks: [alien] }] }, flags: ['keep'] }, null, 2) + '\n';
    const install = mergeHooks(existing, buildCodexHooksJson(paths), paths);
    if (!install.ok) throw new Error(install.reason);
    expect(removeHooks(install.text)).toMatchObject({ changed: true, text: existing });
    expect(removeHooks(existing)).toMatchObject({ changed: false, text: existing });
    expect(removeHooks(hooks)).toMatchObject({ changed: true, text: '{}\n' });
  });

  it.each(['{', 'null', '[]', '42', '{"hooks":null}', '{"hooks":[]}', '{"hooks":{"Stop":{}}}'])(
    'refuses invalid JSON or shape %s',
    (existing) => {
      expect(mergeHooks(existing, hooks, paths)).toMatchObject({ ok: false, reason: expect.any(String) });
      expect(removeHooks(existing)).toMatchObject({ ok: false, reason: expect.any(String) });
      expect(hasOurHooks(existing)).toEqual({ present: false, schema: null });
    },
  );

  it.each(['"', '`', '$', '\r', '\n'])('rejects unsafe path character %j', (character) => {
    const vaultPath = { ...paths, vaultPath: paths.vaultPath + character };
    const scriptPath = { ...paths, scriptPath: paths.scriptPath + character };
    expect(validateHookPaths(vaultPath)).toMatchObject({ ok: false, reason: expect.stringContaining('Vault path') });
    expect(validateHookPaths(scriptPath)).toMatchObject({ ok: false, reason: expect.stringContaining('Script path') });
    expect(mergeHooks(null, hooks, scriptPath)).toMatchObject({ ok: false });
    expect(validateHookPaths(paths)).toEqual({ ok: true });
  });

  it('survives corrupt and unusual event entries and preserves unrelated JSON', () => {
    const unusual = [null, true, false, 42, 'text', [], {}, { hooks: null }, { hooks: [null, alien] }];
    for (let i = 0; i < 128; i++) {
      const entries = unusual.filter((_, j) => (i >> (j % 7)) & 1);
      const existing = JSON.stringify({ hooks: { Stop: entries, ['__proto__']: [alien] } }, null, 2) + '\n';
      const install = mergeHooks(existing, hooks, paths);
      if (!install.ok) throw new Error(install.reason);
      // An empty Stop array has no unrelated entries to preserve on removal.
      const expected = entries.length ? JSON.parse(existing) : { hooks: { ['__proto__']: [alien] } };
      const removed = removeHooks(install.text);
      if (!removed.ok) throw new Error(removed.reason);
      expect(JSON.parse(removed.text)).toEqual(expected);
      const corrupt = existing.slice(0, i % (existing.length - 2) + 1);
      if (corrupt.trim()) expect(mergeHooks(corrupt, hooks, paths).ok).toBe(false);
    }
  });
});
