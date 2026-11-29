import { describe, expect, it } from 'vitest';
import { defaultAgentSettings, launchChoices, resolveDefaultAgent } from '../src/utils/agentRoster';

const claude = { name: 'Claude Code', command: 'claude' };
const codex = { name: 'Codex CLI', command: 'codex' };
const codexSettings = { agentName: codex.name, agentCommand: codex.command };
const custom = { name: 'My agent', command: 'my-agent --interactive' };
const customSettings = { agentName: custom.name, agentCommand: custom.command };

describe('agent launch roster', () => {
  it('preserves existing defaults, saved labels, and custom commands', () => {
    expect(resolveDefaultAgent({ agentName: '', agentCommand: '' })).toEqual(claude);
    expect(resolveDefaultAgent({ ...codexSettings, agentName: 'My Codex' }))
      .toEqual({ ...codex, name: 'My Codex' });
    expect(resolveDefaultAgent(customSettings)).toEqual(custom);
  });

  it('offers just the default until detection is available', () => {
    expect(launchChoices(codexSettings)).toEqual([codex]);
    expect(launchChoices(codexSettings, {})).toEqual([codex]);
    expect(launchChoices(codexSettings, { claude: undefined, codex: undefined })).toEqual([codex]);
  });

  it('puts the detected default first, then other detected builtins in roster order', () => {
    expect(launchChoices(codexSettings, { agy: true, claude: true, codex: true })).toEqual([
      codex,
      claude,
      { name: 'Antigravity CLI', command: 'agy' },
    ]);
  });

  it('omits builtins that were not detected, even when configured as the default', () => {
    expect(launchChoices(codexSettings, { claude: true, codex: false })).toEqual([claude]);
    expect(launchChoices(codexSettings, { claude: false, codex: true })).toEqual([codex]);
    expect(launchChoices(codexSettings, { claude: false, codex: false, agy: false })).toEqual([{ name: "Codex CLI", command: "codex" }]);
  });

  it('includes a configured custom command once without probing it', () => {
    expect(launchChoices(customSettings, { claude: true, codex: false, agy: false })).toEqual([custom, claude]);
  });

  it('preserves a legacy custom command when a builtin becomes the default and lists it last', () => {
    const settings = defaultAgentSettings(customSettings, codex);
    expect(resolveDefaultAgent(settings)).toEqual(codex);
    expect(launchChoices(settings)).toEqual([codex]);
    expect(launchChoices(settings, { claude: true, codex: true })).toEqual([codex, claude, custom]);
    expect(launchChoices(settings, { claude: false, codex: false })).toEqual([custom]);
  });
});
