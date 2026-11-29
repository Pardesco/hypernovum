import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { spawn } from 'child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectData } from '@hypernovum/core';
import { HypernovumView } from '../src/views/HypernovumView';
import { launchChoices, type LaunchAgent } from '../src/utils/agentRoster';

vi.mock('obsidian', () => ({
  ItemView: class {},
  Modal: class {},
  FuzzySuggestModal: class {},
  FileSystemAdapter: class {},
  Notice: vi.fn(function Notice() {}),
  Platform: { isWin: true },
}));

vi.mock('child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('child_process')>(),
  spawn: vi.fn(),
}));

interface LaunchView {
  launchAgentForProject(project: ProjectData, dir: string, agent?: LaunchAgent): Promise<void>;
  launchAgentInFolder(dir: string, agent?: LaunchAgent): Promise<void>;
}

const settings = { agentName: 'Claude Code', agentCommand: 'claude' };
const project = { title: 'Sample project', path: 'Sample.md' } as ProjectData;
const [, codex] = launchChoices(settings, { claude: true, codex: true });
const offerOnLaunch = vi.fn();
let dir: string | undefined;

function viewFor(vaultBase: string, agentFeaturesEnabled: boolean): LaunchView {
  return Object.assign(Object.create(HypernovumView.prototype) as LaunchView, {
    plugin: { settings, agentFeaturesEnabled, projectHooks: { offerOnLaunch } },
    app: { vault: { adapter: {} } },
    vaultBase,
    allProjects: [project],
    projectDirOf: () => vaultBase,
  });
}

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
  vi.resetAllMocks();
});

describe('agent launch handoff', () => {
  it.each(['project', 'folder'] as const)('passes the selected agent to the %s launch and writes its name before spawning', async (kind) => {
    const folder = dir = mkdtempSync(path.join(tmpdir(), 'hypernovum-agent-launch-'));
    const view = viewFor(folder, true);
    vi.mocked(spawn).mockImplementationOnce(() => {
      expect(offerOnLaunch).toHaveBeenCalledExactlyOnceWith(folder, project.path, 'codex');
      expect(readFileSync(path.join(folder, '.hypernovum', 'SETUP.md'), 'utf8'))
        .toContain('**Launched agent:** Codex CLI');
      const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
      queueMicrotask(() => child.emit('spawn'));
      return child as ReturnType<typeof spawn>;
    });

    if (kind === 'project') await view.launchAgentForProject(project, folder, codex);
    else await view.launchAgentInFolder(folder, codex);

    expect(spawn).toHaveBeenCalledOnce();
    expect(spawn).toHaveBeenCalledWith('wt.exe', expect.arrayContaining([
      expect.stringMatching(/^codex "Read \.hypernovum\/SETUP\.md/),
    ]), expect.anything());
    expect(settings.agentCommand).toBe('claude');
  });

  it('skips both launch paths when consent is withheld', async () => {
    const folder = dir = mkdtempSync(path.join(tmpdir(), 'hypernovum-agent-launch-'));
    const view = viewFor(folder, false);
    await view.launchAgentForProject(project, folder, codex);
    await view.launchAgentInFolder(folder, codex);
    expect(offerOnLaunch).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(() => readFileSync(path.join(folder, '.hypernovum', 'SETUP.md'))).toThrow();
  });
});
