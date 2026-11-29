/**
 * Regression test for the city-overview fleet summary (AGT-009).
 *
 * Bug: onFleetUpdate() only refreshed the inspector when a project was
 * selected, so the overview panel (nothing selected) was never invalidated by
 * fleet changes. It permanently kept whatever it rendered before the first
 * fleet poll: zero `.fleet-summary` elements and an Attention list without any
 * agent-derived warnings — while orbs, the ⚠ badge and the per-project
 * inspector all showed the fleet correctly.
 *
 * The view class needs `obsidian` (unavailable under Node), so the module is
 * mocked with just enough surface for the module graph to evaluate, and the
 * view instance is built via Object.create() with a fake inspector panel that
 * implements Obsidian's HTMLElement helpers (createDiv/createSpan/createEl/…).
 */
import { describe, it, expect, vi } from 'vitest';
import { LIVE_MS } from '../src/monitors/AgentRegistry';

const notices = vi.hoisted(() => vi.fn());

interface FakeButton {
  setButtonText(text: string): FakeButton;
  onClick(callback: () => unknown): void;
}

vi.mock('obsidian', () => {
  // Callable-or-constructible stub per export, so `class X extends Modal` and
  // plain calls like `normalizePath(p)` both evaluate under Node.
  const stub = () =>
    function Stub(this: unknown) {
      return undefined;
    };
  return {
    ItemView: stub(),
    WorkspaceLeaf: stub(),
    App: stub(),
    Notice: function Notice(message: string) { notices(message); },
    TFile: stub(),
    TFolder: stub(),
    Menu: stub(),
    Modal: stub(),
    FuzzySuggestModal: stub(),
    Setting: class {
      row: FakeEl;
      constructor(parent: FakeEl) { this.row = parent.createDiv({ cls: 'setting-item' }); }
      setName(text: string) { this.row.text = text; return this; }
      addButton(configure: (button: FakeButton) => void) {
        const el = this.row.createEl('button', { cls: 'setting-button' });
        configure({
          setButtonText(text) { el.text = text; return this; },
          onClick(callback) { el.click = callback; },
        });
        return this;
      }
    },
    Plugin: stub(),
    PluginSettingTab: stub(),
    FileSystemAdapter: stub(),
    moment: stub(),
    normalizePath: (p: string) => p,
    debounce: (fn: unknown) => fn,
    Platform: { isWin: true, isMacOS: false, isLinux: false },
  };
});

import { HypernovumView } from '../src/views/HypernovumView';
import HypernovumPlugin from '../src/main';
import { DEFAULT_SETTINGS } from '../src/settings/SettingsTab';
import { AgentRegistry } from '../src/monitors/AgentRegistry';
import type { AgentPresence } from '../src/monitors/ActivityMonitor';
import type { ProjectData } from '@hypernovum/core';
import { SceneManager } from '@hypernovum/core';

/** Minimal stand-in for Obsidian's extended HTMLElement API used by the inspector. */
class FakeEl {
  children: FakeEl[] = [];
  cls: string;
  text: string;
  tag: string;
  attr?: Record<string, string>;
  hidden = false;
  click?: () => unknown;
  classList = { toggle: () => {}, add: () => {}, remove: () => {} };

  constructor(tag = 'div', opts?: { cls?: string; text?: string; attr?: Record<string, string> }) {
    this.tag = tag;
    this.cls = opts?.cls ?? '';
    this.text = opts?.text ?? '';
    this.attr = opts?.attr;
  }
  createDiv(opts?: { cls?: string; text?: string; attr?: Record<string, string> }): FakeEl {
    const el = new FakeEl('div', opts);
    this.children.push(el);
    return el;
  }
  createSpan(opts?: { cls?: string; text?: string }): FakeEl {
    const el = new FakeEl('span', opts);
    this.children.push(el);
    return el;
  }
  createEl(tag: string, opts?: { cls?: string; text?: string }): FakeEl {
    const el = new FakeEl(tag, opts);
    this.children.push(el);
    return el;
  }
  empty(): void {
    this.children = [];
  }
  appendText(): void {}
  addEventListener(event: string, listener: () => unknown): void {
    if (event === 'click') this.click = listener;
  }
  setAttribute(): void {}
  /** Depth-first search over class names. */
  findAll(cls: string): FakeEl[] {
    const out: FakeEl[] = [];
    const walk = (el: FakeEl) => {
      if (el.cls.split(' ').includes(cls)) out.push(el);
      el.children.forEach(walk);
    };
    walk(this);
    return out;
  }
}

function proj(path: string, over: Partial<ProjectData> = {}): ProjectData {
  return {
    path,
    title: path.replace(/\.md$/, ''),
    status: 'active',
    priority: 'medium',
    category: 'web-apps',
    lastModified: Date.now(),
    ...over,
  } as ProjectData;
}

function presence(over: Partial<AgentPresence> = {}): AgentPresence {
  return {
    id: 's1',
    name: 'Claude Code',
    agentType: 'claude',
    state: 'editing',
    tool: 'Edit',
    file: 'src/a.ts',
    action: 'Edit src/a.ts',
    hookSchema: 2,
    writer: 3,
    lastPing: Date.now(),
    sessionStart: Date.now() - 60_000,
    legacy: false,
    ...over,
  } as AgentPresence;
}

/** A view instance with only the state onFleetUpdate/updateInspector need. */
function makeOverviewView(projects: ProjectData[]) {
  const view = Object.create(HypernovumView.prototype) as Record<string, unknown>;
  const panel = new FakeEl('div', { cls: 'hypernovum-project-inspector' });

  view.inspectorPanel = panel;
  view.inspectorSignature = '';
  view.allProjects = projects;
  view.filteredProjects = projects;
  view.projects = projects;
  view.fleetSessions = [];
  view.warnings = [];
  view.projectDirFindings = new Map();
  view.missingProjectFolders = new Set();
  const plugin = {
    agentFeaturesEnabled: true,
    settings: { notifyOnNeedsInput: true } as { notifyOnNeedsInput: boolean; hookUpgradeDismissedSchema?: number },
    installHeartbeatHooks: vi.fn(),
    saveSettings: vi.fn(),
    updateWaitingCount: vi.fn(),
  };
  view.plugin = plugin;
  view.conflicts = [];
  view.conflictProjects = [];
  view.structuralEdges = [];
  view.degradedCount = 0;
  view.lastConflictRun = 0;
  view.lastAgentSig = '';
  view.visualLayer = 'status';
  view.vaultFallback = false;
  view.traceResult = null;
  view.attentionBadge = null;
  view.searchQuery = '';
  view.agentRegistry = new AgentRegistry(() => projects[0]?.path ?? null);
  // Nothing selected — the overview branch.
  view.interactionStore = { getState: () => ({ selectedPath: null }) };
  view.sceneManager = {
    updateAgentPresence: () => {},
    setConflicts: () => {},
    setAttentionLens: () => {},
    showLinkArcs: () => {},
    setEdgeVisibleTypes: () => {},
    dispose: () => {},
  };
  view.refreshEdges = () => {};
  view.updateConnectedPaths = () => {};
  view.updateAttentionBadge = () => {};
  return { view: view as unknown as { [k: string]: unknown }, panel, plugin };
}

type FleetUpdate = { onFleetUpdate(agents: AgentPresence[]): void };
type Inspector = { updateInspector(force?: boolean): void };

it('opens list mode without probing WebGL or starting the city render loop', async () => {
  const { view, plugin } = makeOverviewView([]);
  view.sceneManager = null;
  const content = { empty: vi.fn(), addClass: vi.fn() };
  view.containerEl = { children: [null, content], removeClass: vi.fn() };
  Object.assign(plugin, {
    ensureConsent: vi.fn(),
    takePendingCameraState: vi.fn(),
    settings: { ...plugin.settings, viewMode: 'list' },
  });
  const openProjectList = vi.fn();
  view.openProjectList = openProjectList;
  const renderGating = vi.fn();
  view.setupRenderGating = renderGating;
  const webgl = vi.spyOn(SceneManager, 'isWebGLAvailable');
  try {
    await (view as unknown as HypernovumView).onOpen();
    expect(openProjectList).toHaveBeenCalledExactlyOnceWith(content);
    expect(webgl).not.toHaveBeenCalled();
    expect(renderGating).not.toHaveBeenCalled();
  } finally {
    webgl.mockRestore();
  }
});

it('disposes the city scene and disconnects both view observers when closing', async () => {
  const { view } = makeOverviewView([]);
  const scene = { dispose: vi.fn() };
  const visibility = { disconnect: vi.fn() };
  const framing = { disconnect: vi.fn() };
  Object.assign(view, { sceneManager: scene, visibilityObserver: visibility, framingObserver: framing });
  await (view as unknown as HypernovumView).onClose();
  expect(scene.dispose).toHaveBeenCalledOnce();
  expect(visibility.disconnect).toHaveBeenCalledOnce();
  expect(framing.disconnect).toHaveBeenCalledOnce();
  expect(view.sceneManager).toBeNull();
});

it('matches a list-mode session, computes its warning, and reports waiting without the scene', () => {
  notices.mockClear();
  const app = proj('app.md', { title: 'Project App', projectDir: '/projects/app' });
  const { view, plugin } = makeOverviewView([app]);
  const updateProjectList = vi.fn();
  view.sceneManager = null;
  view.updateProjectList = updateProjectList;
  view.conflictProjects = [app];
  const resolvePath = view.resolveAgentProjectPath as (presence: AgentPresence) => string | null;
  view.agentRegistry = new AgentRegistry((entry) => resolvePath.call(view, entry));
  const fleet = view as unknown as FleetUpdate;
  fleet.onFleetUpdate([]);
  fleet.onFleetUpdate([presence({ cwd: '/projects/app/src', state: 'waiting' })]);
  expect(view.fleetSessions).toMatchObject([{ projectPath: 'app.md', state: 'waiting' }]);
  expect(view.warnings).toEqual(expect.arrayContaining([
    expect.objectContaining({ projectPath: 'app.md', type: 'agent-waiting' }),
  ]));
  expect(updateProjectList).toHaveBeenCalledTimes(2);
  expect(plugin.updateWaitingCount).toHaveBeenLastCalledWith(1);
  expect(notices).toHaveBeenCalledExactlyOnceWith('Claude Code needs input - Project App');
});

it('shows actionable unmatched rows with folder tooltips and keeps them stable across pings', () => {
  const { view, panel, plugin } = makeOverviewView([]);
  const fleet = view as unknown as FleetUpdate;
  const createProjectFromFolder = vi.fn();
  const pickProjectForFolder = vi.fn();
  view.createProjectFromFolder = createProjectFromFolder;
  view.pickProjectForFolder = pickProjectForFolder;
  const now = Date.now();
  const folder = 'C:/example/My Project';
  const entries = [
    presence({ state: 'waiting', cwd: folder, lastPing: now }),
    presence({ id: 's2', state: 'idle', lastPing: now }),
    ...Array.from({ length: 5 }, (_, i) => presence({ id: `extra-${i}`, cwd: '/extra', lastPing: now })),
    presence({ id: 'complete', state: 'complete', lastPing: now }),
    presence({ id: 'stale', lastPing: now - LIVE_MS - 10_000 }),
  ];
  const section = (title: string) =>
    panel.findAll('inspector-section').find((el) => el.children[0].text === title)!;

  fleet.onFleetUpdate(entries);
  const unassigned = section('Unassigned agents');
  const rows = unassigned.findAll('unassigned-agent-row');
  expect(rows).toHaveLength(6);
  expect(unassigned.children.at(-1)?.text).toBe('+1 more');
  expect(rows[0].children[0].text).toBe('Claude Code: Needs input');
  expect(rows[0].children[1]).toMatchObject({ text: 'My Project', attr: { title: folder } });
  expect(rows[1].children.map((el) => el.text)).toEqual(['Claude Code: Your turn', 'unknown folder']);

  const reviewRows = section('Review and decisions').findAll('unassigned-agent-row');
  const buttons = reviewRows[0].children[2].children;
  expect(buttons.map((el) => el.text)).toEqual(['Make this a building', 'Attach to existing project']);
  buttons[0].click?.();
  buttons[1].click?.();
  expect(createProjectFromFolder).toHaveBeenCalledWith(folder, true);
  expect(pickProjectForFolder).toHaveBeenCalledWith(folder);

  fleet.onFleetUpdate(entries.map((entry) => ({ ...entry, lastPing: entry.lastPing + 1000 })));
  expect(section('Unassigned agents')).toBe(unassigned);
  fleet.onFleetUpdate([{ ...entries[0], cwd: '/new-parent/My Project' }, ...entries.slice(1)]);
  expect(section('Unassigned agents').findAll('unassigned-agent-row')[0].children[1].attr)
    .toEqual({ title: '/new-parent/My Project' });

  plugin.agentFeaturesEnabled = false;
  fleet.onFleetUpdate(entries);
  expect(section('Unassigned agents')).toBeUndefined();
  expect(section('Review and decisions').findAll('inspector-actions')).toHaveLength(0);
});

it('offers note actions in the city overview without a parsed project', () => {
  const { view, panel } = makeOverviewView([]);
  const openLinkText = vi.fn();
  view.app = { workspace: { openLinkText } };
  view.projectDirFindings = new Map([['broken.md', {}]]);
  (view as unknown as FleetUpdate).onFleetUpdate([]);
  expect(panel.findAll('warning-proj').map((el) => el.text)).toEqual(['broken.md']);
  const buttons = panel.findAll('warning-action');
  expect(buttons.map((el) => el.text)).toEqual(['Fix quoting', 'Open note']);
  buttons[1].click?.();
  expect(openLinkText).toHaveBeenCalledWith('broken.md', '', false);
});

describe('city overview fleet summary (AGT-009 regression)', () => {
  it('a fleet update renders the fleet summary while nothing is selected', () => {
    const projects = [proj('app.md')];
    const { view, panel } = makeOverviewView(projects);

    // Boot order in the real view: the overview renders once from applyView()
    // BEFORE the first fleet poll arrives.
    (view as unknown as Inspector).updateInspector();
    expect(panel.findAll('fleet-summary')).toHaveLength(0);

    // First fleet poll lands with nothing selected.
    (view as unknown as FleetUpdate).onFleetUpdate([presence()]);

    const summary = panel.findAll('fleet-summary');
    expect(summary).toHaveLength(1);
    expect(summary[0].text).toBe('1 active · 0 waiting · 0 conflicts');
  });

  it('a session state change re-renders the overview summary', () => {
    const projects = [proj('app.md')];
    const { view, panel } = makeOverviewView(projects);
    (view as unknown as Inspector).updateInspector();

    const now = Date.now();
    (view as unknown as FleetUpdate).onFleetUpdate([presence({ lastPing: now })]);
    expect(panel.findAll('fleet-summary')[0].text).toBe('1 active · 0 waiting · 0 conflicts');

    // Same session, but pings stopped past the live window → §10 age ladder puts it in
    // 'stale'; the overview must follow without any selection happening.
    (view as unknown as FleetUpdate).onFleetUpdate([presence({ lastPing: now - (LIVE_MS + 30_000) })]);
    expect(panel.findAll('fleet-summary')[0].text).toBe('0 active · 0 waiting · 0 conflicts');
  });

  it('agent-derived warnings reach the overview Attention list', () => {
    const projects = [proj('app.md')];
    const { view, panel } = makeOverviewView(projects);
    (view as unknown as Inspector).updateInspector();
    expect(panel.findAll('warning-row')).toHaveLength(0);

    // A stale agent is a §11 warning — it must appear without a selection.
    (view as unknown as FleetUpdate).onFleetUpdate([
      presence({ lastPing: Date.now() - (LIVE_MS + 30_000) }),
    ]);
    const rows = panel.findAll('warning-row');
    expect(rows.length).toBeGreaterThan(0);
  });

  it('a re-ping with no displayed change does NOT rebuild the panel', () => {
    const projects = [proj('app.md')];
    const { view, panel } = makeOverviewView(projects);
    (view as unknown as Inspector).updateInspector();

    const now = Date.now();
    (view as unknown as FleetUpdate).onFleetUpdate([presence({ lastPing: now })]);
    const firstRender = panel.findAll('fleet-summary')[0];

    // Heartbeat re-ping: same session, same state, fresher lastPing. The panel
    // must not be torn down (that churn drops clicks and text selection).
    (view as unknown as FleetUpdate).onFleetUpdate([presence({ lastPing: now + 4000 })]);
    expect(panel.findAll('fleet-summary')[0]).toBe(firstRender);
  });

  it('shows one upgrade row, keeps it stable across pings and persists dismissal', async () => {
    const { view, panel, plugin } = makeOverviewView([proj('app.md')]);
    const fleet = view as unknown as FleetUpdate;
    const legacy = presence({ hookSchema: 1 });
    fleet.onFleetUpdate([legacy, { ...legacy, id: 's2' }]);
    const rows = panel.findAll('setting-item');
    expect(rows).toHaveLength(1);
    expect(rows[0].text).toBe('Agent hooks are out of date');
    fleet.onFleetUpdate([{ ...legacy, lastPing: legacy.lastPing + 1000 }, { ...legacy, id: 's2' }]);
    expect(panel.findAll('setting-item')[0]).toBe(rows[0]);

    const buttons = rows[0].findAll('setting-button');
    await buttons.find((button) => button.text === 'Update hooks')?.click?.();
    expect(plugin.installHeartbeatHooks).toHaveBeenCalledOnce();
    await buttons.find((button) => button.text === 'Dismiss')?.click?.();
    expect(plugin.settings.hookUpgradeDismissedSchema).toBe(2);
    expect(plugin.saveSettings).toHaveBeenCalledOnce();
    expect(panel.findAll('setting-item')).toHaveLength(0);
  });

  it('refreshes on upgrade eligibility changes and hides the row without consent', () => {
    const { view, panel, plugin } = makeOverviewView([proj('app.md')]);
    const fleet = view as unknown as FleetUpdate;
    const legacy = presence({ hookSchema: 1 });
    plugin.settings.hookUpgradeDismissedSchema = 1;
    fleet.onFleetUpdate([legacy]);
    expect(panel.findAll('setting-item')).toHaveLength(1);
    fleet.onFleetUpdate([{ ...legacy, hookSchema: 2 }]);
    expect(panel.findAll('setting-item')).toHaveLength(0);
    plugin.agentFeaturesEnabled = false;
    fleet.onFleetUpdate([legacy]);
    expect(panel.findAll('setting-item')).toHaveLength(0);
  });

  it('shows the review states in priority order and retains rows within an age bucket', () => {
    const { view, panel } = makeOverviewView([proj('app.md')]);
    const fleet = view as unknown as FleetUpdate;
    const now = 60_000_000;
    const entries = [
      presence({ id: 'end', name: 'End', state: 'complete', lastPing: now }),
      presence({ id: 'idle', name: 'Idle', state: 'idle', lastPing: now - 7_200_000 }),
      presence({ id: 'blocked', name: 'Blocked', state: 'blocked', lastPing: now }),
      presence({ id: 'wait', name: 'Wait', state: 'waiting', lastPing: now - 59_000 }),
    ];
    const readRows = () => {
      const section = panel.findAll('inspector-section').find((el) => el.children[0].text === 'Review and decisions');
      return section?.findAll('dep-row') ?? [];
    };
    const clock = vi.spyOn(Date, 'now');
    try {
      clock.mockReturnValue(now);
      fleet.onFleetUpdate(entries);
      const rows = readRows();
      expect(rows.map((row) => row.children[0].text)).toEqual([
        'Wait: Needs input · 0 min', 'Blocked: Blocked - resolve the blocker',
        'Idle: Your turn · 2 h', 'End: Ended - verify the result',
      ]);
      expect(panel.findAll('fleet-summary')[0].text).toBe('1 active · 1 waiting · 1 your turn · 0 conflicts');
      clock.mockReturnValue(now + 500);
      fleet.onFleetUpdate(entries);
      expect(readRows()[0]).toBe(rows[0]);
      clock.mockReturnValue(now + 1000);
      fleet.onFleetUpdate(entries);
      expect(readRows()[0].children[0].text).toBe('Wait: Needs input · 1 min');
    } finally {
      clock.mockRestore();
    }
  });

  it('seeds the first wait, reports re-entry once and resets the status count on close', async () => {
    notices.mockClear();
    const { view, plugin } = makeOverviewView([proj('app.md', { title: 'Project App' })]);
    const fleet = view as unknown as FleetUpdate;
    const waiting = presence({ state: 'waiting' });
    fleet.onFleetUpdate([waiting]);
    expect(plugin.updateWaitingCount).toHaveBeenLastCalledWith(1);
    expect(notices).not.toHaveBeenCalled();
    fleet.onFleetUpdate([{ ...waiting, state: 'idle' }]);
    expect(plugin.updateWaitingCount).toHaveBeenLastCalledWith(0);
    fleet.onFleetUpdate([waiting]);
    fleet.onFleetUpdate([waiting]);
    expect(notices).toHaveBeenCalledExactlyOnceWith('Claude Code needs input - Project App');
    await (view as unknown as HypernovumView).onClose();
    expect(plugin.updateWaitingCount).toHaveBeenLastCalledWith(0);
  });

  it('tracks waiting with notices disabled and clears the status count without consent', () => {
    notices.mockClear();
    const { view, plugin } = makeOverviewView([]);
    const fleet = view as unknown as FleetUpdate;
    const waiting = presence({ state: 'waiting', cwd: 'example\\folder' });
    fleet.onFleetUpdate([]);
    plugin.settings.notifyOnNeedsInput = false;
    fleet.onFleetUpdate([waiting]);
    expect(plugin.updateWaitingCount).toHaveBeenLastCalledWith(1);
    plugin.settings.notifyOnNeedsInput = true;
    fleet.onFleetUpdate([waiting]);
    expect(notices).not.toHaveBeenCalled();
    fleet.onFleetUpdate([]);
    fleet.onFleetUpdate([waiting]);
    expect(notices).toHaveBeenCalledExactlyOnceWith('Claude Code needs input - folder');
    plugin.agentFeaturesEnabled = false;
    fleet.onFleetUpdate([waiting]);
    expect(plugin.updateWaitingCount).toHaveBeenLastCalledWith(0);
    expect(notices).toHaveBeenCalledTimes(1);
  });
});

it('owns one status bar item, reveals the attention lens, and hides the count on disable and unload', async () => {
  const { view } = makeOverviewView([]);
  const commandSetLayer = vi.fn();
  view.commandSetLayer = commandSetLayer;
  const rightSplit = { expand: vi.fn() };
  const item = {
    textContent: '',
    hidden: false,
    setAttribute: vi.fn(),
    setText(text: string) { this.textContent = text; },
    empty() { this.textContent = ''; },
    show() { this.hidden = false; },
    hide() { this.hidden = true; },
  };
  const handlers = new Map<string, () => void>();
  const addStatusBarItem = vi.fn(() => item);
  const plugin = Object.assign(Object.create(HypernovumPlugin.prototype) as HypernovumPlugin, {
    settings: { ...DEFAULT_SETTINGS, agentFeaturesConsent: 'granted' },
    app: {
      workspace: {
        getLeavesOfType: () => [{ view, getRoot: () => rightSplit }],
        rightSplit,
      },
    },
    loadSettings: vi.fn(),
    saveData: vi.fn(),
    registerView: vi.fn(),
    addStatusBarItem,
    registerDomEvent: (_el: HTMLElement, event: string, run: () => void) => handlers.set(event, run),
    addRibbonIcon: vi.fn(),
    addCommand: vi.fn(),
    addSettingTab: vi.fn(),
    activateView: vi.fn(),
  });
  await plugin.onload();
  expect(addStatusBarItem).toHaveBeenCalledOnce();
  expect(item.hidden).toBe(true);
  plugin.updateWaitingCount(1);
  expect(item.textContent).toBe('1 waiting');
  expect(item.hidden).toBe(false);
  handlers.get('click')?.();
  await vi.waitFor(() => expect(commandSetLayer).toHaveBeenCalledWith('attention'));
  expect(rightSplit.expand).toHaveBeenCalledOnce();
  plugin.settings.vaultMode = true;
  await plugin.saveSettings();
  expect(item.hidden).toBe(true);
  expect(item.textContent).toBe('');
  plugin.settings.vaultMode = false;
  plugin.updateWaitingCount(2);
  plugin.onunload();
  expect(item.hidden).toBe(true);
  expect(item.textContent).toBe('');
});
