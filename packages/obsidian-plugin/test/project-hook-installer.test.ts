import { beforeEach, describe, expect, it, vi } from 'vitest';
import type HypernovumPlugin from '../src/main';
import { ProjectHookInstaller } from '../src/utils/ProjectHookInstaller';
import type { HookChoice } from '../src/modals/ProjectHooksModal';
import type { HookPreview } from '../src/utils/projectHookFiles';

const mocks = vi.hoisted(() => ({
  save: vi.fn(), modal: vi.fn(), notice: vi.fn(), probe: vi.fn(), git: vi.fn(),
  read: vi.fn(), preview: vi.fn(), write: vi.fn(), script: vi.fn(),
}));

vi.mock('obsidian', () => ({ Notice: class { constructor(text: string) { mocks.notice(text); } } }));
vi.mock('../src/modals/ProjectHooksModal', () => ({
  ProjectHooksModal: class {
    constructor(
      _app: unknown, previews: HookPreview[], operation: string, node: boolean, first: boolean,
      stale: boolean, finish: (choice: HookChoice) => void,
    ) {
      mocks.modal(previews, operation, node, first, stale, finish);
    }
    open() {}
  },
}));
vi.mock('../src/monitors/GitActivityCollector', () => ({ gitExec: mocks.git }));
vi.mock('../src/utils/HeartbeatInstaller', () => ({ heartbeatPaths: () => ({}), installHeartbeatScript: mocks.script }));
vi.mock('../src/utils/commandProbe', () => ({ probeCommand: mocks.probe }));
vi.mock('../src/utils/projectHookFiles', async (original) => ({
  ...(await original<typeof import('../src/utils/projectHookFiles')>()),
  readProjectHooks: mocks.read, previewProjectHooks: mocks.preview, writeProjectHooks: mocks.write,
}));

const preview: HookPreview = {
  agent: 'claude', target: '/project/.claude/settings.local.json', before: null,
  result: { ok: true, changed: true, text: '{}', summary: ['Add Stop hook'] }, tracked: false,
};

function setup(enabled = true) {
  const plugin = { agentFeaturesEnabled: enabled, settings: {}, saveSettings: mocks.save };
  return { plugin, installer: new ProjectHookInstaller(plugin as unknown as HypernovumPlugin) };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.probe.mockResolvedValue(true);
  mocks.git.mockResolvedValue(null);
  mocks.read.mockReturnValue({ before: null });
  mocks.preview.mockImplementation(() => ({ ...preview }));
  mocks.write.mockReturnValue('written');
});

describe('project hook installer', () => {
  it('skips outside reads, probes, notices and previews when consent is off', async () => {
    const { installer } = setup(false);
    installer.status('/project', ['claude']);
    await installer.offerOnLaunch('/project', 'Project.md', 'claude');
    await installer.run('/project', 'install', ['claude']);
    for (const mock of [mocks.read, mocks.probe, mocks.git, mocks.preview, mocks.notice, mocks.modal]) {
      expect(mock).not.toHaveBeenCalled();
    }
  });

  it('checks tracked files, caches the Node probe and blocks install without Node', async () => {
    const { installer } = setup();
    mocks.probe.mockResolvedValue(false);
    mocks.git.mockResolvedValue('.claude/settings.local.json');
    mocks.modal.mockImplementation((previews: HookPreview[], _op, _node, _first, _stale, finish) => finish(previews[0]));
    await installer.run('/project', 'install', ['claude']);
    await installer.run('/project', 'install', ['claude']);
    expect(mocks.probe).toHaveBeenCalledExactlyOnceWith('node');
    expect(mocks.git).toHaveBeenCalledWith('/project', ['ls-files', '--error-unmatch', '--', '.claude/settings.local.json']);
    expect(mocks.modal).toHaveBeenCalledWith(
      [expect.objectContaining({ tracked: true })], 'install', false, false, false, expect.any(Function),
    );
    expect(mocks.script).not.toHaveBeenCalled();
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it('shows a fresh preview after a stale write and invalidates the status cache', async () => {
    const { installer } = setup();
    mocks.preview.mockReturnValueOnce({ ...preview }).mockReturnValueOnce({ ...preview, before: '{"new":true}' });
    mocks.write.mockReturnValueOnce('stale');
    mocks.modal.mockImplementation((previews: HookPreview[], _op, _node, _first, _stale, finish) => finish(previews[0]));
    installer.status('/project', ['claude']);
    installer.status('/project', ['claude']);
    expect(mocks.read).toHaveBeenCalledTimes(1);
    await installer.run('/project', 'install', ['claude']);
    expect(mocks.modal).toHaveBeenLastCalledWith(
      [expect.objectContaining({ before: '{"new":true}' })], 'install', true, false, true, expect.any(Function),
    );
    expect(mocks.write).toHaveBeenCalledTimes(2);
    installer.status('/project', ['claude']);
    expect(mocks.read).toHaveBeenCalledTimes(2);
  });

  it('persists dismissal for one note and allows the other project to see the offer', async () => {
    const { plugin, installer } = setup();
    mocks.modal.mockImplementation((_previews, _op, _node, _first, _stale, finish) => finish('dismiss'));
    await installer.offerOnLaunch('/project', 'Projects/First.md', 'claude');
    expect(plugin.settings).toEqual({ hookOfferDismissedProjects: ['Projects/First.md'] });
    await installer.offerOnLaunch('/project', 'Projects/First.md', 'claude');
    expect(mocks.modal).toHaveBeenCalledTimes(1);
    await installer.offerOnLaunch('/other', 'Projects/Second.md', 'codex');
    expect(mocks.preview).toHaveBeenLastCalledWith('/other', 'codex', 'install', expect.anything());
    expect(mocks.save).toHaveBeenCalledTimes(2);
  });

  it('rechecks consent after confirm and skips the write', async () => {
    const { plugin, installer } = setup();
    mocks.modal.mockImplementation((previews: HookPreview[], _op, _node, _first, _stale, finish) => {
      plugin.agentFeaturesEnabled = false;
      finish(previews[0]);
    });
    await installer.run('/project', 'install', ['claude']);
    expect(mocks.script).not.toHaveBeenCalled();
    expect(mocks.write).not.toHaveBeenCalled();
    expect(mocks.notice).not.toHaveBeenCalled();
  });
});
