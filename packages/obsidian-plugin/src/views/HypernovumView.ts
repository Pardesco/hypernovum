import { ItemView, WorkspaceLeaf, App, Notice, TFile, Menu, Modal, Setting, debounce, setIcon } from 'obsidian';
import { existsSync, statSync } from 'fs';
import * as path from 'path';
import { SceneManager, BinPacker, BuildingRaycaster, KeyboardNav, createInteractionStore, freeRectAvoiding } from '@hypernovum/core';
import type { ProjectData, BlockPosition, RaycastHit, GraphEdge, EdgeType, TraceImpactResult, CameraState, ScreenRect } from '@hypernovum/core';
import { agentStateLabel, collectImpact, ORB_COLORS } from '@hypernovum/core';
import { DependencyScanner } from '../monitors/DependencyScanner';
import { resolveProjectRef, type DependencyScanResult } from '../monitors/dependencyMatch';
import { SessionReader } from '../monitors/SessionReader';
import { resolveDigestProjectPath, type SessionDigest } from '../monitors/sessionDigest';
import { filterProjects } from '../utils/projectFilter';
import { buildListModel, renderProjectList, replaceListContent } from './projectList';
import { buildFleetOverview, renderFleetOverview } from './fleetOverview';
import { buildCrew, iconButton, nextLabel, nextNeedingUser, renderCrew, renderWindows } from './gameHud';
import { projectListBadges } from './projectListSignals';
import { ProjectParser } from '../parsers/ProjectParser';
import { ProjectDirRepairModal } from '../modals/ProjectDirRepairModal';
import type { ProjectDirFinding } from '../utils/frontmatterDoctor';
import { MetadataExtractor } from '../parsers/MetadataExtractor';
import { ActivityMonitor, type ActivityStatus, type AgentPresence } from '../monitors/ActivityMonitor';
import { AgentRegistry, type AgentSession } from '../monitors/AgentRegistry';
import { needsHookUpgrade } from '../monitors/hookUpgrade';
import { diffNeedsInput, needsInputMessages } from '../monitors/needsInput';
import { reviewAgeFor } from '../monitors/reviewQueue';
import { resolveAgentProjectPath, type SessionLocation } from '../monitors/sessionMatch';
import { ProjectNotePicker } from '../modals/ProjectNotePicker';
import { CURRENT_HOOK_SCHEMA } from '../utils/hookConfigVersion';
import { probeCommand } from '../utils/commandProbe';
import type { HookAgent, HookOperation } from '../utils/projectHookFiles';
import { detectConflicts, type ConflictRecord } from '../monitors/ConflictDetector';
import {
  computeWarnings,
  topWarningPerProject,
  warningBadgeCount,
  topSeverityByProject,
  type WarningItem,
  type WarningSeverity,
} from '../monitors/WarningAggregator';
import { BUILT_IN_LENSES, presetToState } from '../utils/lensPresets';
import { asString, type Json } from '../utils/json';
import type { LensPreset } from '../settings/SettingsTab';
import { GitActivityCollector } from '../monitors/GitActivityCollector';
import { TerminalLauncher } from '../utils/TerminalLauncher';
import { configuredCustomAgent, defaultAgentSettings, KNOWN_AGENTS, launchChoices, resolveDefaultAgent, type AgentDetection, type LaunchAgent } from '../utils/agentRoster';
import { mapLimit } from '../utils/concurrency';
import { generateAgentContext } from '../utils/AgentContext';
import { getVaultBasePath, heartbeatPaths } from '../utils/HeartbeatInstaller';
import {
  DIR_SOURCE_LABEL,
  resolveProjectDir,
  samePath,
  type ResolvedProjectDir,
} from '../utils/projectPaths';
import { createBinaryVaultFile, resolveOutputPath, uniqueOutputName } from '../utils/vaultFiles';
import { projectFolderNote } from '../utils/projectFolderNote';
import type { HudCollapsed, HypernovumSettings } from '../settings/SettingsTab';
import type HypernovumPlugin from '../main';

export const VIEW_TYPE = 'hypernovum-view';

type VisualLayer = 'status' | 'git' | 'tasks' | 'recency' | 'stack' | 'attention';
const VISUAL_LAYERS: readonly VisualLayer[] = ['status', 'attention', 'git', 'tasks', 'recency', 'stack'];

/** Scan views in dock order; keys 1-6 follow this order. */
const LENSES: Record<VisualLayer, { label: string; icon: string; title: string }> = {
  status: { label: 'Status', icon: 'building-2', title: 'Status and priority' },
  attention: { label: 'Attention', icon: 'siren', title: 'Needs attention' },
  git: { label: 'Git', icon: 'git-branch', title: 'Git activity' },
  tasks: { label: 'Tasks', icon: 'list-checks', title: 'Task progress' },
  recency: { label: 'Recency', icon: 'flame', title: 'Last touched' },
  stack: { label: 'Stack', icon: 'layers', title: 'Tech stack' },
};

/** Coerce a persisted/legacy layer id to a live one ('memory' was dropped in 0.5). */
function toVisualLayer(value: unknown): VisualLayer {
  return VISUAL_LAYERS.includes(value as VisualLayer) ? (value as VisualLayer) : 'status';
}

interface DirectoryDialog {
  showOpenDialog(options: {
    properties: Array<'openDirectory' | 'createDirectory'>;
    title: string;
  }): Promise<{ canceled: boolean; filePaths: string[] }>;
}

/** Dim slate for buildings with no data in the active scan mode */
const NO_DATA_COLOR = 0x39415c;

/** Task completion ramp: danger red → amber → quest-complete green */
const TASK_RAMP = [0xff3355, 0xffaa22, 0x22ff88];

/** Recency thermal ramp: white-hot (today) → cold blue (60d+) */
const RECENCY_RAMP = [0xffe9a8, 0xff8844, 0xcc4477, 0x5f3a9e, 0x22335c];

/** Canonical colors for common stacks; anything else gets a stable hashed hue */
const STACK_COLORS: Record<string, number> = {
  typescript: 0x3f8fd6,
  javascript: 0xf7df1e,
  python: 0x4b8bbe,
  rust: 0xf74c00,
  go: 0x00add8,
  react: 0x61dafb,
  vue: 0x42b883,
  svelte: 0xff3e00,
  astro: 0xff5d01,
  node: 0x6cc24a,
  'node.js': 0x6cc24a,
  'three.js': 0x9c88ff,
  threejs: 0x9c88ff,
  'c#': 0x9b4f96,
  godot: 0x478cbf,
  unity: 0xd8d8d8,
  blender: 0xf5792a,
  swift: 0xf05138,
  kotlin: 0x7f52ff,
};

function lerpHex(a: number, b: number, t: number): number {
  const r = Math.round(((a >> 16) & 255) + (((b >> 16) & 255) - ((a >> 16) & 255)) * t);
  const g = Math.round(((a >> 8) & 255) + (((b >> 8) & 255) - ((a >> 8) & 255)) * t);
  const bl = Math.round((a & 255) + ((b & 255) - (a & 255)) * t);
  return (r << 16) | (g << 8) | bl;
}

function rampHex(stops: number[], t: number): number {
  const clamped = Math.min(Math.max(t, 0), 1);
  const seg = clamped * (stops.length - 1);
  const i = Math.min(Math.floor(seg), stops.length - 2);
  return lerpHex(stops[i], stops[i + 1], seg - i);
}

function hslToHex(h: number, s: number, l: number): number {
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return (Math.round(f(0) * 255) << 16) | (Math.round(f(8) * 255) << 8) | Math.round(f(4) * 255);
}

function stackColor(name: string): number {
  const key = name.trim().toLowerCase();
  if (STACK_COLORS[key] !== undefined) return STACK_COLORS[key];
  let hash = 0;
  for (let i = 0; i < key.length; i++) {
    hash = (hash * 31 + key.charCodeAt(i)) | 0;
  }
  const hue = ((hash % 360) + 360) % 360;
  return hslToHex(hue, 0.65, 0.55);
}

function hexCss(hex: number): string {
  return `#${hex.toString(16).padStart(6, '0')}`;
}

/** Colored legend swatch. The glow colour is data-derived, so it stays in JS. */
function appendLegendChip(parent: HTMLElement, color: string): HTMLElement {
  const chip = parent.createSpan({ cls: 'legend-chip' });
  chip.setCssProps({
    '--hypernovum-legend-color': color,
    '--hypernovum-legend-glow': `${color}88`,
  });
  return chip;
}

function appendLegendItem(parent: HTMLElement, color: string, text: string): HTMLElement {
  const item = parent.createDiv({ cls: 'legend-item' });
  appendLegendChip(item, color);
  item.appendText(text);
  return item;
}

function appendOption(select: HTMLSelectElement, value: string, text: string): HTMLOptionElement {
  return select.createEl('option', { text, attr: { value } });
}

/**
 * True when the path exists AND is a directory. `existsSync` alone matched files
 * too, so a note called `Thing` next to `Thing.md` could be handed back as a
 * project "directory".
 */
function isDirectory(absolutePath: string): boolean {
  try {
    return statSync(absolutePath).isDirectory();
  } catch {
    return false;
  }
}

/** Markers that make a directory a project root in its own right. */
const PROJECT_ROOT_MARKERS = [
  '.git',
  'package.json',
  'pyproject.toml',
  'Cargo.toml',
  'go.mod',
  'pom.xml',
  'build.gradle',
  'Gemfile',
  'composer.json',
  '.hypernovum',
];

/**
 * True when the directory looks like a project of its own.
 *
 * Used to reject a plain notes folder as a project directory: without it, every
 * note in `Projects/` resolved to `Projects/` itself and unrelated projects shared
 * one repo's Git data and one agent working directory.
 */
function isProjectRoot(absolutePath: string): boolean {
  return PROJECT_ROOT_MARKERS.some((marker) => existsSync(path.join(absolutePath, marker)));
}

export class HypernovumView extends ItemView {
  private plugin: HypernovumPlugin;
  private sceneManager: SceneManager | null = null;
  private closed = false;
  private scanRevision = 0;
  private updateProjectList?: (now: number) => void;
  private listOverview?: HTMLElement;
  private parser: ProjectParser;
  private binPacker: BinPacker;
  private metadataExtractor: MetadataExtractor | null = null;
  private raycaster: BuildingRaycaster | null = null;
  private keyboardNav: KeyboardNav | null = null;
  private activityMonitor: ActivityMonitor | null = null;
  private detectedMap?: AgentDetection;
  /** Live agent session registry (§10 lifecycle), fed by the fleet monitor */
  private agentRegistry = new AgentRegistry((p) => this.resolveAgentProjectPath(p));
  /** Latest registry snapshot — drives orbs, inspector Agents section, conflicts */
  private fleetSessions: AgentSession[] = [];
  private waitingIds?: ReadonlySet<string>;
  /** Latest deterministic conflicts (recomputed, throttled) */
  private conflicts: ConflictRecord[] = [];
  private lastConflictRun = 0;
  /** Latest §11 warnings + the count of unreadable data files this poll */
  private warnings: WarningItem[] = [];
  private projectDirFindings = new Map<string, ProjectDirFinding>();
  private missingProjectFolders = new Set<string>();
  private degradedCount = 0;
  private attentionBadge: HTMLElement | null = null;
  private presetSelect: HTMLSelectElement | null = null;
  private gitCollector = new GitActivityCollector();
  private projects: ProjectData[] = [];
  private allProjects: ProjectData[] = [];
  /** True when the vault has no project notes and the city is showing notes instead. */
  private vaultFallback = false;
  private fallbackBanner: HTMLElement | null = null;
  private fallbackFrontmatterAction: HTMLButtonElement | null = null;
  private filteredProjects: ProjectData[] = [];
  /** Single source of truth for selection/hover/move-mode (shared with SceneManager) */
  private interactionStore = createInteractionStore();

  /** Selected project resolved from the store — paths survive rebuilds, objects don't */
  private get selectedProject(): ProjectData | null {
    const path = this.interactionStore.getState().selectedPath;
    if (!path) return null;
    return this.allProjects.find((p) => p.path === path) ?? null;
  }
  private searchQuery = '';
  private statusFilter = 'all';
  private priorityFilter = 'all';
  private categoryFilter = 'all';
  private visualLayer: VisualLayer = 'status';
  /** Active edge types (EDG-006). Default: agents on, structural edges off. */
  private edgeTypes = new Set<EdgeType>(['agent-working-on']);
  /** Structural edges (backlink/blocked-by/depends-on), recomputed on rebuild. */
  private structuralEdges: GraphEdge[] = [];
  private depScanner = new DependencyScanner();
  private depScan = new Map<string, DependencyScanResult>();
  /** allProjects with projectDir resolved to absolute — for conflict normalization */
  private conflictProjects: ProjectData[] = [];
  private edgeChips: HTMLButtonElement[] = [];
  private sessionReader = new SessionReader();
  /** Active trace-impact overlay result (IMP-002), null when not tracing. */
  private traceResult: TraceImpactResult | null = null;
  private inspectorPanel: HTMLElement | null = null;
  private statusSelect: HTMLSelectElement | null = null;
  private prioritySelect: HTMLSelectElement | null = null;
  private categorySelect: HTMLSelectElement | null = null;
  private lensButtons = new Map<VisualLayer, HTMLButtonElement>();
  private dockEl: HTMLElement | null = null;
  private searchInput: HTMLInputElement | null = null;
  private summaryEl: HTMLElement | null = null;
  private emptyStateEl: HTMLElement | null = null;
  private crewPanel: HTMLElement | null = null;
  private crewList: HTMLElement | null = null;
  private crewSummary: HTMLElement | null = null;
  private crewToggle: HTMLButtonElement | null = null;
  private crewSignature = '';
  private nextButton: HTMLButtonElement | null = null;
  /** The session "Next" last visited, so repeated presses walk the queue. */
  private lastVisitedSession: string | null = null;
  private resourceValues = new Map<string, HTMLElement>();
  private filterButton: HTMLButtonElement | null = null;
  private legendEl: HTMLElement | null = null;
  private lastQuestCounts = new Map<string, number>();
  /** Absolute vault path, or null when the vault isn't on a local filesystem. */
  private vaultBase: string | null = null;
  /**
   * Resolved working directory per project note path, recomputed each rebuild.
   * `null` means "couldn't determine one" — previously this silently became the
   * vault root, which handed every project the vault's Git stats.
   */
  private projectDirs = new Map<string, ResolvedProjectDir | null>();
  /**
   * Hash of the last inspector render. The fleet poller ticks every 500ms and
   * used to rebuild the whole panel unconditionally, which dropped clicks and
   * killed text selection.
   */
  private inspectorSignature: string | null = null;
  private pendingProjectFocus: { notePath: string; folder: string; requiresAgentFeatures: boolean } | null = null;
  private activityStreamPath: string | null = null;
  /**
   * Cached last-session digests. Reading them walks a directory and parses JSONL,
   * which must not happen on every inspector render.
   */
  private sessionDigestCache = new Map<string, { at: number; digest: SessionDigest | null }>();
  private static readonly SESSION_DIGEST_TTL_MS = 10_000;
  /** Observes whether the leaf is on screen — gates the render loop. */
  private visibilityObserver: IntersectionObserver | null = null;

  constructor(leaf: WorkspaceLeaf, app: App, plugin: HypernovumPlugin) {
    super(leaf);
    this.plugin = plugin;
    this.parser = new ProjectParser(app);
    this.binPacker = new BinPacker();
  }

  get settings(): HypernovumSettings {
    return this.plugin.settings;
  }

  getViewType(): string {
    return VIEW_TYPE;
  }

  getDisplayText(): string {
    return 'Hypernovum';
  }

  getIcon(): string {
    return 'box';
  }

  async onOpen(): Promise<void> {
    // A leaf restored at startup arrives here without going through
    // activateView(), so this is the backstop that guarantees a consent choice
    // exists before anything below can touch the filesystem or spawn a process.
    await this.plugin.ensureConsent();
    if (this.closed) return;
    this.detectedMap = undefined;

    // Add CSS class for vault mode styling
    if (this.settings.vaultMode) {
      this.containerEl.addClass('vault-mode');
    } else {
      this.containerEl.removeClass('vault-mode');
    }
    const container = this.containerEl.children[1] as HTMLElement;
    container.empty();
    container.addClass('hypernovum-container');

    if (this.settings.viewMode === 'list') {
      this.plugin.takePendingCameraState();
      await this.openProjectList(container);
      return;
    }

    // Fail visibly rather than showing a black rectangle when WebGL is off
    // (hardware acceleration disabled, blocklisted GPU, remote session).
    if (!SceneManager.isWebGLAvailable()) {
      await this.renderWebGLUnavailable(container);
      return;
    }

    // Non-null only when this view replaces one reloaded for a setting change.
    const restoredCamera = this.plugin.takePendingCameraState();

    // Initialize 3D scene with save callback and settings
    this.sceneManager = new SceneManager(container, {
      savedPositions: this.settings.blockPositions,
      onSaveLayout: (positions) => {
        void this.saveLayout(positions);
      },
      settings: this.settings,
      interactionStore: this.interactionStore,
      initialCamera: restoredCamera,
      // The Auto quality probe can switch wide lines off (GFX-009): re-pack.
      onRequestRebuild: () => this.rebuildCity(),
    });

    this.addCommandPanel(container);
    // The crew panel exists only when the agent layer is actually enabled
    // (vault mode off AND first-run consent granted).
    if (this.plugin.agentFeaturesEnabled) {
      this.addCrewPanel(container);
      this.addNextButton(container);
    } else {
      container.addClass('vault-mode-active');
      // The background context menu is registered AFTER the raycaster (below), so
      // its `defaultPrevented` check can actually see a building/orb hit.
    }
    this.addInspectorPanel(container);
    this.addScanDock(container);
    this.addEmptyState(container);
    this.addShortcutsPanel(container);
    const showHud = iconButton(container, 'eye', 'Show HUD', 'hv-show-hud');
    showHud.addEventListener('click', () => this.toggleHud());

    // Set up raycaster for click-to-navigate
    this.raycaster = new BuildingRaycaster(
      this.sceneManager.getCamera(),
      this.sceneManager.getScene(),
      this.sceneManager.getCanvas(),
    );
    // Click = focus, double-click = open, empty space = deselect
    this.raycaster.setSelectHandler((hit) => {
      this.selectProject(hit.project);
    });
    this.raycaster.setOpenHandler((hit) => {
      void this.app.workspace.openLinkText(hit.project.path, '', false);
    });
    this.raycaster.setEmptyClickHandler(() => {
      this.interactionStore.getState().clearSelection();
    });
    // Clicks that end a block/building drag must not change selection
    this.raycaster.setClickGuard(() => this.sceneManager?.wasRecentlyDragging() ?? false);

    // Set up right-click context menu for buildings
    this.raycaster.setRightClickHandler((hit, event) => {
      this.showBuildingContextMenu(hit, event);
    });

    // Set up right-click on Neural Core orb
    this.raycaster.setOrbRightClickHandler((event) => {
      this.showOrbContextMenu(event);
    });

    // Vault-mode background menu. Registered AFTER the raycaster on purpose:
    // contextmenu listeners fire in registration order, so registering it earlier
    // meant `defaultPrevented` was always false and right-clicking a building
    // opened BOTH this menu and the building menu.
    if (!this.plugin.agentFeaturesEnabled) {
      this.registerDomEvent(this.sceneManager.getCanvas(), 'contextmenu', (e: MouseEvent) => {
        if (e.defaultPrevented) return; // Raycaster hit a building or orb
        e.preventDefault();
        this.showCreateProjectMenu(e);
      });
    }

    // Set up focus-safe keyboard navigation
    this.keyboardNav = new KeyboardNav(this.sceneManager.getCanvas());
    this.keyboardNav.setHandlers({
      onCycleBlocked: () => this.cycleByStatus('blocked'),
      onCycleStale: () => this.cycleByStatus('paused'),
      onResetCamera: () => this.sceneManager?.resetCamera(),
      onEscape: () => {
        // Priority: exit move mode → clear selection
        if (this.sceneManager?.exitMoveModeIfActive()) return;
        this.interactionStore.getState().clearSelection();
      },
      onToggleHud: () => this.toggleHud(),
      onLens: (index) => {
        const lens = VISUAL_LAYERS[index];
        if (lens) this.commandSetLayer(lens);
      },
      onNext: () => this.visitNextAgent(),
      onSearch: () => this.searchInput?.focus(),
    });

    // Inspector mirrors the selection — single subscription, no manual calls
    this.registerStoreSubscription();

    // HUD-001: frame the first overview into the area the panels leave free,
    // and keep that area current as the pane resizes.
    this.cityContainer = container;
    container.classList.toggle('hud-hidden', this.plugin.hudHidden);
    this.updateFramingRect();
    let paneSize = '';
    this.framingObserver = new ResizeObserver(() => {
      this.updateFramingRect();
      // Refit the overview when the pane itself changes, not when a panel does:
      // the city must not shift each time the building sheet grows.
      const size = `${container.clientWidth}x${container.clientHeight}`;
      if (paneSize && size !== paneSize && container.clientWidth > 0) this.sceneManager?.refitOverview();
      paneSize = size;
    });
    this.framingObserver.observe(container);
    for (const el of [this.crewPanel, this.commandPanelEl, this.inspectorOuterEl, this.dockEl]) {
      if (el) this.framingObserver.observe(el);
    }

    // Parse projects and build city
    await this.refreshProjectData();
    if (this.closed) return;

    // The panels only reach their real size once the first build has filled
    // them (the inspector renders its overview after the scene is built), so a
    // fresh open frames once more against the final layout. A view restoring a
    // camera after a reload keeps that camera (CAM-001).
    if (!restoredCamera) {
      this.updateFramingRect();
      this.sceneManager.resetCamera();
    }

    this.watchProjectData();

    // Watch for file modifications to trigger data flow animations
    this.registerEvent(
      this.app.vault.on('modify', (file) => {
        if (file instanceof TFile) {
          this.onFileModified(file.path);
        }
      })
    );

    // Poll for agent presence only when the agent layer is enabled. Gating on
    // consent too matters because Obsidian can restore this leaf on startup
    // without going through activateView(), so the prompt may not have run yet.
    this.startFleetMonitor();
    if (this.plugin.perfOverlay) this.sceneManager.setPerfOverlay(true);

    // Stop rendering when the view isn't on screen (P1-2).
    this.setupRenderGating(container);

    // One-time notice for the 0.4 interaction-model change
    if (!this.settings.interactionHintShown) {
      new Notice('Hypernovum: click a building to select it, double-click to open its note, right-click to move it.', 10000);
      this.plugin.settings.interactionHintShown = true;
      await this.plugin.saveSettings();
    }
  }

  async onClose(): Promise<void> {
    this.closed = true;
    this.updateProjectList = undefined;
    this.listOverview = undefined;
    this.metadataExtractor?.stopWatching();
    this.keyboardNav?.dispose();
    this.activityMonitor?.stop();
    this.waitingIds = undefined;
    this.plugin.updateWaitingCount(0);
    this.agentRegistry.clear();
    this.storeUnsubscribe?.();
    this.storeUnsubscribe = null;
    this.visibilityObserver?.disconnect();
    this.visibilityObserver = null;
    this.framingObserver?.disconnect();
    this.framingObserver = null;

    if (this.sceneManager) {
      this.sceneManager.dispose();
      this.sceneManager = null;
    }
  }

  /** Vault-mode background menu: create a new project district from empty ground. */
  private showCreateProjectMenu(event: MouseEvent): void {
    const menu = new Menu();
    menu.addItem((item) => {
      item
        .setTitle('Create new project')
        .setIcon('folder-plus')
        .onClick(() => {
          new FolderInputModal(this.app, (folderPath) => {
            void this.createProjectFromFolder(folderPath);
          }, { title: 'Create new project', button: 'Create' }).open();
        });
    });
    menu.showAtMouseEvent(event);
  }

  private async createProjectFromFolder(folderPath: string, linkFolder = false): Promise<void> {
    if (linkFolder && !this.plugin.agentFeaturesEnabled) return;
    try {
      if (!linkFolder && (path.isAbsolute(folderPath) || /[:\\]/.test(folderPath) ||
          folderPath.split('/').some((part) => part === '..'))) {
        new Notice('Enter a folder path inside the vault.');
        return;
      }
      const vaultBase = linkFolder ? this.vaultBase ?? getVaultBasePath(this.app) : null;
      const absolute = linkFolder && vaultBase ? path.resolve(vaultBase, folderPath) : folderPath;
      if (linkFolder && (!path.isAbsolute(absolute) || !isDirectory(absolute))) {
        new Notice('Project folder not found.');
        return;
      }
      const note = projectFolderNote(absolute, vaultBase);
      const probe = await resolveOutputPath(this.app, note.noteFolder, `${note.basename}.md`);
      if (linkFolder && !this.plugin.agentFeaturesEnabled) return;
      const dir = probe.slice(0, probe.lastIndexOf('/') + 1);
      const filename = uniqueOutputName(note.basename, '.md', (candidate) =>
        !!this.app.vault.getAbstractFileByPath(dir + candidate),
      );
      const file = await this.app.vault.create(dir + filename, note.text);
      await this.rebuildAndFocusProject(file.path, note.projectDir, linkFolder);
    } catch (error: unknown) {
      if (linkFolder && !this.plugin.agentFeaturesEnabled) return;
      new Notice(`Failed to create project: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async rebuildAndFocusProject(notePath: string, folder: string, requiresAgentFeatures: boolean): Promise<void> {
    // The metadata cache may index the saved note after this rebuild. The normal
    // metadata watcher will rebuild again and focus once the new folder is parsed.
    this.pendingProjectFocus = { notePath, folder, requiresAgentFeatures };
    await this.refreshProjectData();
  }

  /** Explain a missing WebGL context instead of leaving an empty black panel. */
  private async renderWebGLUnavailable(container: HTMLElement): Promise<void> {
    const panel = container.createDiv({ cls: 'hypernovum-webgl-missing' });
    panel.createDiv({ cls: 'empty-kicker', text: '3D view unavailable' });
    panel.createEl('h3', { text: 'Project list' });
    panel.createEl('p', {
      text:
        'This computer could not start WebGL. You can still search projects and open notes below.',
    });
    const steps = panel.createEl('ul');
    steps.createEl('li', { text: 'Settings → Appearance → turn on hardware acceleration, then restart Obsidian.' });
    steps.createEl('li', { text: 'On a remote/virtual desktop, GPU access may not be available at all.' });
    steps.createEl('li', { text: 'Otherwise, update your graphics drivers.' });

    const retry = panel.createEl('button', { text: 'Try again' });
    retry.addEventListener('click', () => {
      void this.plugin.reloadOpenViews();
    });
    await this.openProjectList(container, true);
  }

  private addViewModeButton(parent: HTMLElement, label: string, icon: string): void {
    const button = iconButton(parent, icon, label, 'hypernovum-view-mode');
    button.title = label;
    button.addEventListener('click', () => { void this.plugin.toggleListView(); });
  }

  private async openProjectList(container: HTMLElement, webglUnavailable = false): Promise<void> {
    container.addClass('hypernovum-list-view');
    container.tabIndex = 0;
    const header = container.createDiv({ cls: 'hypernovum-list-header' });
    if (!webglUnavailable) header.createEl('h3', { cls: 'hv-city-name', text: this.app.vault.getName() });
    this.addViewModeButton(header, webglUnavailable ? 'Use list view' : 'City view', 'building-2');

    const overview = container.createDiv({ cls: 'hypernovum-list-overview' });
    this.listOverview = overview;
    const model = () => buildListModel(this.allProjects, {
      query: this.searchQuery,
      vaultFallback: this.vaultFallback,
      agentFeaturesEnabled: this.plugin.agentFeaturesEnabled,
      badges: projectListBadges(this.plugin.agentFeaturesEnabled ? this.fleetSessions : [], this.warnings),
    });
    const { update, search } = renderProjectList(container, model(), {
      search: (value) => {
        this.searchQuery = value;
        this.updateProjectList?.(Date.now());
      },
      action: (kind, notePath) => this.runWarningAction(kind, notePath),
    });
    this.searchInput = search;
    let overviewSignature = '';
    this.updateProjectList = (now) => {
      const enabled = this.plugin.agentFeaturesEnabled;
      const fleet = buildFleetOverview(enabled ? this.fleetSessions : [], now, enabled);
      const notes = this.warnings.filter((warning) => !warning.projectPath || warning.type === 'broken-frontmatter');
      const signature = JSON.stringify([fleet, notes]);
      if (signature !== overviewSignature) {
        overviewSignature = signature;
        replaceListContent(container, overview, container, () => {
          this.appendFleetOverview(overview, fleet);
          if (notes.length) this.appendWarningRows(this.createSection(overview, 'Attention'), notes, true);
        });
      }
      update(model());
    };
    await this.refreshProjectData();
    if (this.closed) return;
    this.watchProjectData();
    this.startFleetMonitor();
  }

  private watchProjectData(): void {
    this.metadataExtractor = new MetadataExtractor(this.app, () => { void this.refreshProjectData(); }, 2000);
    this.metadataExtractor.startWatching();
  }

  private startFleetMonitor(): void {
    if (!this.plugin.agentFeaturesEnabled) return;
    const sceneCallbacks = this.sceneManager ? {
      onActivityStart: (status: ActivityStatus) => this.onClaudeActivityStart(status),
      onActivityUpdate: (status: ActivityStatus) => this.onClaudeActivityUpdate(status),
      onActivityStop: () => this.onClaudeActivityStop(),
    } : {};
    this.activityMonitor = new ActivityMonitor(this.app, {
      ...sceneCallbacks,
      onFleetUpdate: (agents) => this.onFleetUpdate(agents),
      onDegradedData: (n) => { this.degradedCount = n; },
    }, {
      registerInterval: (id) => this.registerInterval(id),
    });
    this.activityMonitor.start();
  }

  /**
   * Pause the render loop whenever the view isn't actually on screen.
   *
   * An IntersectionObserver covers a collapsed sidebar or a background tab (the
   * leaf stays in the DOM, so rAF keeps firing); `visibilitychange` covers a
   * minimised or hidden window. Without this, opening the city once left a 60fps
   * WebGL scene rendering invisibly until Obsidian restarted.
   */
  private setupRenderGating(container: HTMLElement): void {
    const sync = (visible: boolean) => {
      this.sceneManager?.setRenderingEnabled(visible && !document.hidden);
    };

    this.visibilityObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) sync(entry.isIntersecting);
      },
      { threshold: 0 },
    );
    this.visibilityObserver.observe(container);

    // The observer's first callback can land while the container still has zero
    // area during initial layout, which would report "not visible" and park the
    // loop before it ever started. Seed the state explicitly.
    sync(container.isShown());

    // registerDomEvent so Obsidian removes the listener with the view.
    this.registerDomEvent(document, 'visibilitychange', () => {
      const onScreen = container.isShown();
      sync(onScreen);
    });

    // Obsidian moves leaves between sidebar and main area without unmounting.
    this.registerEvent(
      this.app.workspace.on('layout-change', () => sync(container.isShown())),
    );
  }

  private static readonly PRIORITY_RANK: Record<string, number> = {
    critical: 4, high: 3, medium: 2, low: 1,
  };

  // --- Command surface (F5) -------------------------------------------------
  // HUD-only actions are also commands so they're hotkey-bindable, which is what
  // Obsidian users expect of any panel action.

  /** Save the current district layout (same path as the HUD button). */
  commandSaveLayout(): void {
    this.sceneManager?.triggerSave();
  }

  /** Write a cinematic PNG snapshot of the city into the vault. */
  async commandSnapshot(): Promise<void> {
    await this.captureSnapshot();
  }

  /** Clear search + every filter. */
  commandClearFilters(): void {
    this.clearFilters();
  }

  /** Switch the active scan lens. */
  commandSetLayer(layer: VisualLayer): void {
    if (this.listOverview) {
      if (layer === 'attention') {
        const target = this.listOverview.querySelector<HTMLElement>('[data-fleet-section="review"]');
        target?.focus();
      }
      return;
    }
    this.visualLayer = layer;
    this.applyView();
  }

  /** Reset the camera to the default overview framing. */
  commandResetCamera(): void {
    this.sceneManager?.resetCamera();
  }

  /** Cycle the camera through projects with a given status. */
  commandCycleStatus(status: string): void {
    this.cycleByStatus(status);
  }

  /** Trace impact for the current selection. */
  commandTraceSelection(): void {
    const project = this.selectedProject;
    if (!project) {
      new Notice('Select a project first');
      return;
    }
    this.enterTraceImpact(project);
  }

  /** Set the project folder for the current selection. */
  async commandSetProjectFolder(): Promise<void> {
    if (!this.plugin.agentFeaturesEnabled) return;
    const project = this.selectedProject;
    if (!project) {
      new Notice('Select a project first');
      return;
    }
    await this.promptForProjectDir(project);
  }

  private async refreshProjectData(): Promise<void> {
    const revision = ++this.scanRevision;
    const projects = await this.parser.parseProjects(this.settings);
    const findings = await this.parser.scanProjectDirFindings(projects);
    const fallback = projects.length === 0;
    let rows = fallback ? await this.parser.parseVaultAsCity(this.settings) : projects;
    if (this.closed || revision !== this.scanRevision) return;

    // Enforce maxBuildings so oversized vaults degrade predictably (PERF-003):
    // keep the top-N by priority then recency, and tell the user what was cut.
    const cap = this.settings.maxBuildings;
    if (this.sceneManager && cap > 0 && rows.length > cap) {
      const total = rows.length;
      rows.sort((a, b) => {
        const pr = (HypernovumView.PRIORITY_RANK[b.priority] ?? 0) - (HypernovumView.PRIORITY_RANK[a.priority] ?? 0);
        if (pr !== 0) return pr;
        return (b.lastModified ?? 0) - (a.lastModified ?? 0);
      });
      rows = rows.slice(0, cap);
      new Notice(`Hypernovum: showing ${cap} of ${total} projects — raise "Max buildings" in settings`, 8000);
    }

    // Resolve every project's working directory once per rebuild. Cleared first so
    // frontmatter edits (or a newly created folder) are picked up.
    this.projectDirs.clear();
    this.vaultBase = getVaultBasePath(this.app);
    const resolvedDir = new Map<string, string | null>(
      rows.map((p) => [p.path, this.projectDirOf(p)]),
    );
    const missingFolders = new Set(this.plugin.agentFeaturesEnabled && this.vaultBase
      ? rows.filter((p) => p.projectDir?.trim() && resolvedDir.get(p.path) === null).map((p) => p.path)
      : []);

    // Memory context is per directory, and several notes can share one. Reading it
    // touches files outside the vault, so it belongs to the agent layer the
    // first-run prompt gates.
    if (this.plugin.agentFeaturesEnabled) {
      for (const project of rows) {
        const dir = resolvedDir.get(project.path);
        if (!dir) continue;
        const memoryContextPath = path.join(dir, '.hypernovum', 'MEMORY_CONTEXT.md');
        if (existsSync(memoryContextPath)) {
          project.hasMemoryContext = true;
          project.memoryContextPath = memoryContextPath;
        }
      }
    }

    // Git scans are per DIRECTORY, not per project: each scan forks 8 `git`
    // processes and many notes resolve to the same repo, so scanning per project
    // meant hundreds of redundant spawns per rebuild. mapLimit still caps how
    // many repos are scanned at once.
    // Gated on consent as well as the setting: spawning `git` is local process
    // execution, and a restored leaf can reach here before the first-run prompt.
    if (this.sceneManager && this.settings.enableGitActivity && this.plugin.agentFeaturesEnabled) {
      const uniqueDirs = [...new Set([...resolvedDir.values()].filter((d): d is string => !!d))];
      const byDir = new Map<string, Awaited<ReturnType<GitActivityCollector['collect']>>>();
      await mapLimit(uniqueDirs, 8, async (dir) => {
        if (this.closed || revision !== this.scanRevision || !this.plugin.agentFeaturesEnabled) return;
        byDir.set(dir, await this.gitCollector.collect(dir));
      });
      if (this.closed || revision !== this.scanRevision) return;
      for (const project of rows) {
        const dir = resolvedDir.get(project.path);
        const gitActivity = dir ? byDir.get(dir) : null;
        if (gitActivity) project.gitActivity = gitActivity;
      }
    }

    this.allProjects = rows;
    this.vaultFallback = fallback;
    this.projectDirFindings = findings;
    this.missingProjectFolders = missingFolders;
    // Matching and conflict detection both use the resolved folder.
    this.conflictProjects = rows.map((p) => ({
      ...p,
      projectDir: resolvedDir.get(p.path) ?? undefined,
    }));
    if (this.sceneManager) this.consumeCityProjectData(resolvedDir);
    else {
      this.recomputeWarnings();
      this.updateProjectList?.(Date.now());
      this.focusPendingProject();
    }
  }

  private consumeCityProjectData(resolvedDir: ReadonlyMap<string, string | null>): void {
    this.sessionDigestCache.clear();

    // Dependency scan (EDG-004): manifest + frontmatter depends_on → sibling edges.
    // Projects without a resolved directory can still declare deps in frontmatter.
    //
    // With the agent layer disabled we withhold the directory, which makes the
    // scanner skip every package.json read (it no-ops on an empty projectDir) while
    // frontmatter-declared dependencies — pure vault data — still produce edges.
    const scanDirs = this.plugin.agentFeaturesEnabled;
    this.depScan = this.depScanner.scan(this.allProjects.map((p) => ({
      path: p.path,
      title: p.title,
      projectDir: scanDirs ? resolvedDir.get(p.path) ?? '' : '',
      dependsOn: p.dependsOn,
      noDeps: p.noDeps,
    })));

    // Detect quests resolved since the last parse — celebrate after rebuild
    const resolvedPaths: string[] = [];
    for (const project of this.allProjects) {
      const prev = this.lastQuestCounts.get(project.path) ?? 0;
      const open = project.questions?.length ?? 0;
      if (open < prev) resolvedPaths.push(project.path);
      this.lastQuestCounts.set(project.path, open);
    }

    this.updateFilterOptions();
    this.rebuildCity();
    this.focusPendingProject();

    // Emerald shockwave on every building whose quest count dropped
    for (const path of resolvedPaths) {
      this.sceneManager?.flashBuilding(path);
    }
  }

  private focusPendingProject(): void {
    const pending = this.pendingProjectFocus;
    if (pending && this.allProjects.some((p) => p.path === pending.notePath && p.projectDir === pending.folder)) {
      this.pendingProjectFocus = null;
      if (!pending.requiresAgentFeatures || this.plugin.agentFeaturesEnabled) {
        if (this.sceneManager && !this.filteredProjects.some((p) => p.path === pending.notePath)) this.clearFilters();
        this.runWarningAction(this.sceneManager ? 'focus' : 'open-note', pending.notePath);
      }
    }
  }

  /**
   * Full rebuild — repack the layout from ALL projects. Only on vault-data
   * change (PERF-002): the layout is stable across filter/search/lens changes,
   * so filtered-out buildings leave gaps instead of the city re-packing.
   */
  private rebuildCity(): void {
    if (this.sceneManager) {
      // LAY-001: shelf-packed toward ~1.8:1; configs whose saved offsets are
      // relative to the 0.x column layout keep it (layoutVersion 1).
      const districts = this.binPacker.packDistricts(this.allProjects, {
        layout: this.settings.layoutVersion === 1 ? 'legacy' : 'shelf',
      });
      this.sceneManager.clearAllWeather();
      // The camera keeps its pose across rebuilds (CAM-001); re-frame only when
      // the city switches between whole-vault fallback and project mode, since
      // the old pose then points at a layout that no longer exists.
      const refit = this.lastBuiltFallback !== null && this.lastBuiltFallback !== this.vaultFallback;
      this.lastBuiltFallback = this.vaultFallback;
      this.sceneManager.buildCity(this.allProjects, districts, { refit });
    }
    this.applyView();
  }

  /** Fallback mode of the previous build; null before the first one. */
  private lastBuiltFallback: boolean | null = null;

  /** Current camera pose, carried across a reload by the plugin (CAM-001). */
  getCameraState(): CameraState | null {
    return this.sceneManager?.getCameraState() ?? null;
  }

  /** Show or hide the debug performance overlay (frame ms, draw calls, pixel ratio). */
  setPerfOverlay(enabled: boolean): void {
    this.sceneManager?.setPerfOverlay(enabled);
  }

  /** Apply filters/search/lens as a visibility + retint pass — no repack. */
  private applyView(): void {
    if (this.updateProjectList) {
      this.updateProjectList(Date.now());
      return;
    }
    this.filteredProjects = filterProjects(this.allProjects, {
      query: this.searchQuery.toLowerCase().trim(),
      status: this.statusFilter,
      priority: this.priorityFilter,
      category: this.categoryFilter,
    });

    this.projects = this.filteredProjects;

    if (this.sceneManager) {
      // Show the filtered set, hide the rest — no repack, layout stays put.
      this.sceneManager.applyVisibility(new Set(this.filteredProjects.map((p) => p.path)));
      this.sceneManager.clearAllWeather();

      // Warnings drive the attention lens + badge; recompute before applying.
      this.recomputeWarnings();
      // Clear the previous lens; the active one is applied again below.
      this.sceneManager.applyLayerColors(null);
      if (this.visualLayer !== 'attention') this.sceneManager.setAttentionLens(null);

      if (this.visualLayer === 'git') {
        this.filteredProjects.forEach((project) => {
          if (!project.gitActivity) return;
          this.sceneManager?.applyWeather(project.path, {
            ...project.gitActivity,
            projectPath: project.path,
          });
        });
      } else if (this.visualLayer === 'tasks' || this.visualLayer === 'recency' || this.visualLayer === 'stack') {
        this.sceneManager.applyLayerColors(this.computeLayerColors(this.visualLayer));
      } else if (this.visualLayer === 'attention') {
        this.sceneManager.setAttentionLens(this.attentionLensColors());
      }

      // Recompute structural edges (backlink/blocked/depends) + render all.
      this.structuralEdges = this.computeStructuralEdges();
      this.refreshEdges();
    }

    // Selection must survive rebuilds only if the project is still visible
    const selectedPath = this.interactionStore.getState().selectedPath;
    if (selectedPath && !this.filteredProjects.some((p) => p.path === selectedPath)) {
      this.interactionStore.getState().clearSelection();
    } else {
      // Edges may have changed with the rebuild — refresh the connected set
      this.updateConnectedPaths(selectedPath);
    }

    this.updateSummary();
    this.updateInspector();
    this.updateEmptyState();
    this.renderLegend();
  }

  /**
   * Backlink edges between visible projects. A file belongs to a project if
   * it IS the project note or lives inside the project's folder; links whose
   * endpoints belong to two different projects become undirected edges.
   */
  /** Vault backlinks between projects as undirected GraphEdges (EDG-002). */
  private computeLinkEdges(): GraphEdge[] {
    const resolved = this.app.metadataCache.resolvedLinks;
    const projects = this.filteredProjects;
    const byNote = new Map(projects.map((p) => [p.path, p]));
    const owners = projects.map((p) => ({ prefix: p.path.replace(/\.md$/, '/'), project: p }));
    const ownerOf = (file: string): ProjectData | undefined =>
      byNote.get(file) ?? owners.find((o) => file.startsWith(o.prefix))?.project;

    const edges = new Map<string, GraphEdge>();
    for (const [source, targets] of Object.entries(resolved)) {
      const a = ownerOf(source);
      if (!a) continue;
      for (const [target, count] of Object.entries(targets)) {
        const b = ownerOf(target);
        if (!b || b === a) continue;
        const key = a.path < b.path ? `${a.path}|${b.path}` : `${b.path}|${a.path}`;
        const edge = edges.get(key) ?? {
          from: a.path, to: b.path, type: 'backlink' as const,
          direction: 'undirected' as const, source: 'deterministic' as const, weight: 0,
        };
        edge.weight = (edge.weight ?? 0) + count;
        edges.set(key, edge);
      }
    }
    return [...edges.values()];
  }

  // --- Typed graph edge assembly (Phase 4) ---

  /** Structural edges (backlink + blocked-by + depends-on) among visible projects. */
  private computeStructuralEdges(): GraphEdge[] {
    const edges: GraphEdge[] = this.computeLinkEdges(); // backlinks (undirected)
    const visible = new Set(this.filteredProjects.map((p) => p.path));
    const refList = this.filteredProjects.map((p) => ({ path: p.path, title: p.title }));

    for (const p of this.filteredProjects) {
      // blocked-by: directed blocker → blocked (p is blocked by each ref)
      for (const ref of p.blockedBy ?? []) {
        const blocker = resolveProjectRef(ref, refList);
        if (blocker && blocker !== p.path && visible.has(blocker)) {
          edges.push({ from: blocker, to: p.path, type: 'blocked-by', direction: 'directed', source: 'deterministic', meta: { via: 'frontmatter' } });
        }
      }
      // depends-on: directed dependent → dependency
      for (const dep of this.depScan.get(p.path)?.dependsOn ?? []) {
        if (dep.targetPath !== p.path && visible.has(dep.targetPath)) {
          edges.push({ from: p.path, to: dep.targetPath, type: 'depends-on', direction: 'directed', source: 'deterministic', meta: { via: dep.via } });
        }
      }
    }
    return edges;
  }

  private static readonly LIVE_AGENT_STATES = new Set([
    'starting', 'planning', 'reading', 'editing', 'running', 'testing', 'reviewing', 'thinking', 'waiting', 'blocked',
  ]);

  /** agent-working-on edges: neural core → each project with a live session. */
  private agentEdges(): GraphEdge[] {
    const edges: GraphEdge[] = [];
    const seen = new Set<string>();
    for (const s of this.fleetSessions) {
      if (!s.projectPath || !HypernovumView.LIVE_AGENT_STATES.has(s.state) || seen.has(s.projectPath)) continue;
      seen.add(s.projectPath);
      edges.push({ from: 'core', to: s.projectPath, type: 'agent-working-on', direction: 'directed', source: 'deterministic', meta: { agentId: s.sessionId } });
    }
    return edges;
  }

  private agentEdgeSignature(): string {
    return this.agentEdges().map((e) => e.to).sort().join('|');
  }
  private lastAgentSig = '';

  private syncEdgeChips(): void {
    for (const chip of this.edgeChips) {
      chip.classList.toggle('active', this.edgeTypes.has(chip.dataset.edge as EdgeType));
    }
  }

  /** Push the current edge set to the scene and apply the active type filter. */
  private refreshEdges(): void {
    if (!this.sceneManager) return;
    this.sceneManager.showLinkArcs([...this.structuralEdges, ...this.agentEdges()]);
    this.sceneManager.setEdgeVisibleTypes(this.edgeTypes);
    this.lastAgentSig = this.agentEdgeSignature();
  }

  /** Per-project colors for the data-visualization scan modes */
  private computeLayerColors(layer: 'tasks' | 'recency' | 'stack'): Map<string, number> {
    const map = new Map<string, number>();
    const now = Date.now();

    for (const project of this.filteredProjects) {
      let color = NO_DATA_COLOR;
      if (layer === 'tasks') {
        if (project.totalTasks && project.totalTasks > 0) {
          color = rampHex(TASK_RAMP, (project.completedTasks ?? 0) / project.totalTasks);
        }
      } else if (layer === 'recency') {
        const days = (now - project.lastModified) / 86400000;
        color = rampHex(RECENCY_RAMP, days / 60);
      } else {
        const primary = project.stack?.[0];
        if (primary) color = stackColor(primary);
      }
      map.set(project.path, color);
    }
    return map;
  }

  private updateFilterOptions(): void {
    const applyOptions = (select: HTMLSelectElement | null, values: string[], current: string) => {
      if (!select) return;
      const selected = values.includes(current) ? current : 'all';
      select.replaceChildren();
      values.forEach((value) => {
        appendOption(select, value, value === 'all' ? 'All' : value);
      });
      select.value = selected;
    };

    const statuses = ['all', ...Array.from(new Set(this.allProjects.map((p) => p.status).filter(Boolean))).sort()];
    const priorities = ['all', ...Array.from(new Set(this.allProjects.map((p) => p.priority).filter(Boolean))).sort()];
    const categories = ['all', ...Array.from(new Set(this.allProjects.map((p) => p.category).filter(Boolean))).sort()];

    applyOptions(this.statusSelect, statuses, this.statusFilter);
    applyOptions(this.prioritySelect, priorities, this.priorityFilter);
    applyOptions(this.categorySelect, categories, this.categoryFilter);
  }

  private cycleByStatus(status: string): void {
    this.cycleThrough(this.projects.filter((p) => p.status === status));
  }

  private cycleThrough(matching: ProjectData[]): void {
    if (matching.length === 0 || !this.sceneManager) return;

    // Cycle through matching projects
    const currentPath = this.interactionStore.getState().selectedPath;
    let nextIndex = 0;
    if (currentPath) {
      const currentIdx = matching.findIndex((p) => p.path === currentPath);
      if (currentIdx >= 0) {
        nextIndex = (currentIdx + 1) % matching.length;
      }
    }

    const target = matching[nextIndex];
    if (target.position) {
      this.sceneManager.focusOnPosition(target.position);
      this.interactionStore.getState().select(target.path);
    }
  }

  /** Agents at work in the city, most urgent first, plus the default launch agent. */
  private addCrewPanel(container: HTMLElement): void {
    const panel = container.createDiv({ cls: 'agents-panel hv-panel', attr: { role: 'region', 'aria-label': 'Crew' } });
    this.crewPanel = panel;
    const header = panel.createDiv({ cls: 'agents-header' });
    const heading = header.createDiv();
    heading.createEl('h3', { cls: 'hv-title', text: 'Crew' });
    this.crewSummary = heading.createDiv({ cls: 'fleet-summary' });
    this.addCollapseToggle(header, panel, 'agents', 'crew panel');
    this.crewList = panel.createDiv({ cls: 'hv-crew-list' });
    const loadout = panel.createDiv({ cls: 'hv-loadout' });
    const loadoutLabel = loadout.createDiv({ cls: 'hv-loadout-label' });
    const list = loadout.createDiv({ cls: 'agents-list', attr: { role: 'group', 'aria-label': 'Agent to launch' } });

    const checkCommand = (cmd: string): Promise<boolean | undefined> =>
      this.plugin.agentFeaturesEnabled ? probeCommand(cmd) : Promise.resolve(undefined);

    const renderAgents = () => {
      list.empty();
      const currentCommand = this.settings.agentCommand;
      loadoutLabel.textContent = `Launches ${resolveDefaultAgent(this.settings).name}`;
      const agentsToRender = [...KNOWN_AGENTS];
      const custom = configuredCustomAgent(this.settings);
      if (custom) {
        agentsToRender.push({
          ...custom,
          id: 'custom',
          icon: custom.name.charAt(0).toUpperCase() || '?',
          color: '#cc5de8',
        });
      }

      // One roster. Undetected agents render dimmed and inert — that reads as
      // "not installed" without turning the panel into a place that hands out
      // install one-liners for other vendors' CLIs.
      // DOM API, not innerHTML: agent.name/icon can come from user settings
      // (custom agent) and must land as text, not markup.
      for (const agent of agentsToRender) {
        const detected = this.detectedMap?.[agent.command] !== false;
        const tint = detected ? agent.color : `${agent.color}55`;
        const item = list.createEl('button', { cls: detected ? 'agents-item' : 'agents-item not-detected', attr: { type: 'button', 'aria-pressed': String(detected && currentCommand === agent.command) } });
        item.disabled = !detected;
        item.classList.toggle('active', detected && currentCommand === agent.command);
        item.setCssProps({ '--hypernovum-agent-color': tint });
        const iconCircle = item.createSpan({ cls: 'agents-icon-circle', text: agent.icon });
        iconCircle.setCssProps({ '--hypernovum-agent-color': tint });
        item.setAttribute('aria-label', agent.name);
        item.title = `Launch ${agent.name} by default`;
        if (!detected) {
          item.title = `${agent.name} was not found on your PATH`;
          continue;
        }
        item.addEventListener('click', () => {
          if (!this.plugin.agentFeaturesEnabled) return;
          Object.assign(this.settings, defaultAgentSettings(this.settings, agent));
          void this.plugin.saveSettings().then(renderAgents).catch((error: unknown) => {
            if (this.plugin.agentFeaturesEnabled) {
              new Notice(`Could not save agent selection: ${error instanceof Error ? error.message : String(error)}`);
            }
          });
        });
      }
    };

    // Initial render assuming all are detected until check finishes
    renderAgents();
    // Run async checks to detect installed agents
    void Promise.all(KNOWN_AGENTS.map(async ({ command }) =>
      [command, await checkCommand(command)] as const,
    )).then((entries) => {
      if (!this.plugin.agentFeaturesEnabled || !this.sceneManager || !this.crewPanel?.contains(list)) return;
      this.detectedMap = Object.fromEntries(entries);
      renderAgents();
      if (this.selectedProject) this.updateInspector();
    }).catch((error: unknown) => {
      if (!this.plugin.agentFeaturesEnabled) return;
      new Notice(`Could not detect installed agents: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  /** Refresh the crew list, its headline and the "Next" button from the live fleet. */
  private updateCrew(now: number): void {
    const list = this.crewList;
    if (!list) return;
    const sessions = this.plugin.agentFeaturesEnabled ? this.fleetSessions : [];
    const crew = buildCrew(sessions, now, (projectPath) => this.titleOf(projectPath));
    const next = nextLabel(sessions);
    const count = (tones: string[]) => crew.units.filter((unit) => tones.includes(unit.tone)).length;
    const working = count(['working']);
    const conflicts = this.conflicts.filter((c) => c.severity !== 'info').length;
    const summary = [
      `${working} working`,
      next.count > 0 ? next.text : '',
      conflicts > 0 ? `${conflicts} conflict${conflicts === 1 ? '' : 's'}` : '',
    ].filter(Boolean).join(', ');

    const signature = JSON.stringify([crew, summary, next]);
    // A press in progress keeps its button; the next poll redraws the list.
    if (signature === this.crewSignature || list.matches(':active')) return;
    this.crewSignature = signature;

    this.crewSummary?.setText(crew.units.length > 0 ? summary : 'No agents running');
    if (this.crewToggle) {
      this.crewToggle.querySelector('.hv-count')?.setText(String(next.count || crew.units.length));
      this.crewToggle.classList.toggle('is-urgent', next.urgent);
    }
    if (this.nextButton) {
      this.nextButton.querySelector('.hv-btn-label')?.setText(next.text);
      this.nextButton.classList.toggle('is-urgent', next.urgent);
      this.nextButton.disabled = next.count === 0;
    }
    replaceListContent(list, list, list, () => renderCrew(list, crew, {
      focus: (unit) => {
        this.lastVisitedSession = unit.id;
        if (unit.projectPath) this.runWarningAction('focus', unit.projectPath);
        this.setCrewOpen(false);
      },
      createProject: (folder) => { void this.createProjectFromFolder(folder, true); },
      attachFolder: (folder) => { void this.pickProjectForFolder(folder); },
    }));
  }

  private addNextButton(container: HTMLElement): void {
    const button = iconButton(container, 'chevrons-right', 'Nobody waiting', 'hv-next');
    button.createEl('kbd', { text: 'N' });
    button.title = 'Go to the next agent that needs you (N)';
    button.disabled = true;
    button.addEventListener('click', () => this.visitNextAgent());
    this.nextButton = button;
  }

  /** Move the camera to the next agent that stopped for the user. */
  visitNextAgent(): void {
    if (!this.plugin.agentFeaturesEnabled) return;
    const next = nextNeedingUser(this.fleetSessions, this.lastVisitedSession);
    if (!next?.projectPath) return;
    this.lastVisitedSession = next.sessionId;
    this.runWarningAction('focus', next.projectPath);
  }

  /** Narrow layouts show the crew as an overlay opened from the top bar. */
  private setCrewOpen(open: boolean): void {
    this.cityContainer?.classList.toggle('crew-open', open);
    this.crewToggle?.setAttribute('aria-expanded', String(open));
  }

  /** Scan views along the bottom edge, with the legend of the active one above. */
  private addScanDock(container: HTMLElement): void {
    const dock = container.createDiv({ cls: 'hv-dock' });
    this.dockEl = dock;
    const legend = dock.createDiv({ cls: 'hypernovum-legend hv-panel' });
    legend.createDiv({ cls: 'legend-kicker' });
    legend.createDiv({ cls: 'legend-body' });
    this.legendEl = legend;

    const bar = dock.createDiv({ cls: 'hv-lenses', attr: { role: 'group', 'aria-label': 'Color the city by' } });
    VISUAL_LAYERS.forEach((lens, index) => {
      const { label, icon, title } = LENSES[lens];
      const button = iconButton(bar, icon, label, 'hv-lens');
      button.setAttribute('data-lens', lens);
      button.setAttribute('aria-label', title);
      button.title = `${title} (${index + 1})`;
      if (lens === 'attention') {
        this.attentionBadge = button.createSpan({ cls: 'attention-badge' });
        this.attentionBadge.hidden = true;
      }
      button.addEventListener('click', () => {
        // Pressing the active view again folds its legend away.
        if (this.visualLayer === lens) legend.classList.toggle('is-folded');
        else {
          legend.classList.remove('is-folded');
          this.commandSetLayer(lens);
        }
        this.updateFramingRect();
      });
      this.lensButtons.set(lens, button);
    });
    this.renderLegend();
  }

  /** Adaptive legend: explains whatever the active scan view shows. */
  private renderLegend(): void {
    for (const [lens, button] of this.lensButtons) {
      button.setAttribute('aria-pressed', String(lens === this.visualLayer));
    }
    if (!this.legendEl) return;
    const kicker = this.legendEl.querySelector('.legend-kicker') as HTMLElement;
    const body = this.legendEl.querySelector('.legend-body') as HTMLElement;
    if (!kicker || !body) return;
    kicker.textContent = LENSES[this.visualLayer].title;

    body.empty();

    switch (this.visualLayer) {
      case 'attention': {
        const count = warningBadgeCount(this.warnings);
        const section = body.createDiv({ cls: 'legend-section' });
        const list = section.createDiv({ cls: 'legend-list' });
        appendLegendItem(list, '#ff4444', 'Conflict, blocked or failed');
        appendLegendItem(list, '#ffaa33', 'Uncommitted, behind or waiting');
        appendLegendItem(list, '#5a6b82', 'Stale');
        section.createDiv({
          cls: 'legend-note',
          text: count > 0
            ? `${count} item${count === 1 ? '' : 's'} need attention`
            : 'Nothing needs you',
        });
        break;
      }

      case 'git': {
        const section = body.createDiv({ cls: 'legend-section' });
        const list = section.createDiv({ cls: 'legend-list' });
        appendLegendItem(list, '#ff6600', 'Glow: many commits');
        appendLegendItem(list, '#dd3333', 'Glitch: merge conflict');
        appendLegendItem(list, '#6b6b7a', 'Dim: stale repository');
        break;
      }

      case 'tasks': {
        const section = body.createDiv({ cls: 'legend-section' });
        section.createDiv({ cls: 'legend-gradient' }).setCssProps({
          '--hypernovum-legend-gradient': `linear-gradient(to right,${TASK_RAMP.map(hexCss).join(',')})`,
        });
        const range = section.createDiv({ cls: 'legend-range' });
        range.createSpan({ text: '0%' });
        range.createSpan({ text: '100%' });
        const list = section.createDiv({ cls: 'legend-list legend-footnote' });
        appendLegendItem(list, hexCss(NO_DATA_COLOR), 'No tasks tracked');
        break;
      }

      case 'recency': {
        const section = body.createDiv({ cls: 'legend-section' });
        section.createDiv({ cls: 'legend-gradient' }).setCssProps({
          '--hypernovum-legend-gradient': `linear-gradient(to right,${RECENCY_RAMP.map(hexCss).join(',')})`,
        });
        const range = section.createDiv({ cls: 'legend-range' });
        range.createSpan({ text: 'Today' });
        range.createSpan({ text: '60d+' });
        break;
      }

      case 'stack': {
        // Stack names come from note frontmatter, so this legend is built with DOM
        // APIs rather than an interpolated template.
        const counts = new Map<string, number>();
        for (const p of this.allProjects) {
          const primary = p.stack?.[0]?.trim();
          if (primary) counts.set(primary, (counts.get(primary) ?? 0) + 1);
        }
        const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);

        const section = body.createDiv({ cls: 'legend-section' });
        const list = section.createDiv({ cls: 'legend-list' });

        if (top.length === 0) {
          const item = list.createDiv({ cls: 'legend-item' });
          appendLegendChip(item, hexCss(NO_DATA_COLOR));
          item.appendText('No stacks declared');
        } else {
          for (const [name, count] of top) {
            const item = list.createDiv({ cls: 'legend-item' });
            appendLegendChip(item, hexCss(stackColor(name)));
            item.appendText(`${name} (${count})`);
          }
          const footnote = section.createDiv({ cls: 'legend-list legend-footnote' });
          const item = footnote.createDiv({ cls: 'legend-item' });
          appendLegendChip(item, hexCss(NO_DATA_COLOR));
          item.appendText('No stack declared');
        }
        break;
      }

      default: {
        const statusSection = body.createDiv({ cls: 'legend-section' });
        const grid = statusSection.createDiv({ cls: 'legend-grid' });
        for (const [status, label] of [
          ['active', 'Active'],
          ['blocked', 'Blocked'],
          ['paused', 'Paused'],
          ['complete', 'Complete'],
        ] as const) {
          const item = grid.createDiv({ cls: 'legend-item' });
          item.createSpan({ cls: `legend-chip ${status}` });
          item.appendText(label);
        }

        const prioritySection = body.createDiv({ cls: 'legend-section' });
        prioritySection.createDiv({ cls: 'legend-label', text: 'Height is priority' });
        const skyline = prioritySection.createDiv({ cls: 'legend-skyline' });
        const bars = skyline.createDiv({ cls: 'legend-bars' });
        for (const height of ['h1', 'h2', 'h3', 'h4']) {
          bars.createDiv({ cls: `legend-bar ${height}` });
        }
        const range = skyline.createDiv({ cls: 'legend-range' });
        range.createSpan({ text: 'Low' });
        range.createSpan({ text: 'Critical' });
        if (this.plugin.agentFeaturesEnabled) {
          const agents = body.createDiv({ cls: 'legend-section' });
          agents.createDiv({ cls: 'legend-label', text: 'Agent lights' });
          const list = agents.createDiv({ cls: 'legend-list' });
          appendLegendItem(list, hexCss(ORB_COLORS.waiting), 'Waiting for input');
          appendLegendItem(list, hexCss(ORB_COLORS.idle), 'Your turn');
        }
        break;
      }
    }
  }

  private shortcutsPanel: HTMLElement | null = null;

  private addShortcutsPanel(container: HTMLElement): void {
    const controls = container.createDiv({ cls: 'hypernovum-controls hv-panel', attr: { role: 'region', 'aria-label': 'Controls' } });
    controls.hidden = true;
    this.shortcutsPanel = controls;
    const header = controls.createDiv({ cls: 'agents-header' });
    header.createEl('h3', { cls: 'hv-title', text: 'Controls' });
    const close = header.createEl('button', { cls: 'hud-collapse', attr: { type: 'button', 'aria-label': 'Close controls' } });
    setIcon(close, 'x');
    close.addEventListener('click', () => { controls.hidden = true; });
    for (const [key, action] of [
      ['Click', 'Select'],
      ['Double-click', 'Open note'],
      ['Right-click', 'Actions menu'],
      ['Right-drag', 'Pan'],
      ['Scroll', 'Zoom'],
      ['N', 'Next agent that needs you'],
      ['1 to 6', 'Change scan view'],
      ['B', 'Next blocked project'],
      ['S', 'Next paused project'],
      ['/', 'Search'],
      ['Space', 'Reset camera'],
      ['H', 'Hide or show the HUD'],
      ['Esc', 'Deselect or stop moving'],
    ] as const) {
      const row = controls.createDiv({ cls: 'controls-row' });
      row.createEl('kbd', { text: key });
      row.createSpan({ text: action });
    }
  }

  private addEmptyState(container: HTMLElement): void {
    const el = container.createDiv({ cls: 'hypernovum-empty-state' });
    el.hidden = true;
    this.emptyStateEl = el;
  }

  private updateEmptyState(): void {
    const el = this.emptyStateEl;
    if (!el) return;

    const noProjects = this.allProjects.length === 0;
    const noMatches = !noProjects && this.filteredProjects.length === 0;

    if (!noProjects && !noMatches) {
      el.hidden = true;
      return;
    }

    el.empty();
    el.hidden = false;

    if (noProjects) {
      el.createEl('h3', { cls: 'hv-title', text: 'Start your city' });
      el.createEl('p', { text: 'Every note tagged as a project becomes a building. Add this frontmatter to any note:' });
      el.createEl('pre', { text: '---\ntags: [project]\nstatus: active\npriority: high\ncategory: web-apps\n---' });
      const actions = el.createDiv({ cls: 'empty-actions' });
      const btn = actions.createEl('button', { text: 'Create sample project' });
      btn.addEventListener('click', () => {
        void this.createSampleProject();
      });
      if (!this.settings.vaultMode) {
        const prepBtn = actions.createEl('button', { text: 'Prepare vault for agents' });
        prepBtn.addEventListener('click', () => {
          void this.plugin.prepareVaultForAgents();
        });
      }
    } else {
      el.createEl('h3', { text: 'No projects match' });
      el.createEl('p', { text: 'The current search and filters exclude every project.' });
      const btn = el.createEl('button', { text: 'Clear filters' });
      btn.addEventListener('click', () => this.clearFilters());
    }
  }

  private async createSampleProject(): Promise<void> {
    const notePath = 'Sample Project.md';
    try {
      if (!this.app.vault.getAbstractFileByPath(notePath)) {
        await this.app.vault.create(notePath, `---
tags: [project]
title: Sample Project
status: active
priority: high
category: web-apps
stack: [TypeScript, Three.js]
---

# Sample Project

Duplicate this note and edit the frontmatter to add your own projects to the city.
`);
      }
      await this.app.workspace.openLinkText(notePath, '', false);
      await this.refreshProjectData();
    } catch (error: unknown) {
      new Notice(`Failed to create sample project: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private clearFilters(): void {
    this.searchQuery = '';
    this.statusFilter = 'all';
    this.priorityFilter = 'all';
    this.categoryFilter = 'all';
    this.visualLayer = 'status';
    if (this.searchInput) this.searchInput.value = '';
    if (this.statusSelect) this.statusSelect.value = 'all';
    if (this.prioritySelect) this.prioritySelect.value = 'all';
    if (this.categorySelect) this.categorySelect.value = 'all';
    this.applyView();
  }

  /** Everything that is not needed at a glance lives behind one menu. */
  private showToolsMenu(anchor: HTMLElement): void {
    const menu = new Menu();
    const add = (title: string, icon: string, run: () => void) =>
      menu.addItem((item) => item.setTitle(title).setIcon(icon).onClick(run));
    add('Save layout', 'save', () => this.commandSaveLayout());
    add('Take snapshot', 'camera', () => { void this.commandSnapshot(); });
    add('Reset camera', 'rotate-ccw', () => this.commandResetCamera());
    add('Hide HUD', 'eye-off', () => this.toggleHud());
    add('Controls', 'keyboard', () => {
      if (this.shortcutsPanel) this.shortcutsPanel.hidden = false;
    });
    menu.addSeparator();
    if (this.plugin.agentFeaturesEnabled) {
      add('Prepare vault for agents', 'file-plus', () => {
        this.plugin.prepareVaultForAgents().catch((error: unknown) => {
          new Notice(`Could not prepare vault: ${error instanceof Error ? error.message : String(error)}`);
        });
      });
    }
    menu.addItem((item) => item
      .setTitle('Vault mode').setIcon('shield').setChecked(this.settings.vaultMode)
      .onClick(() => this.requestVaultModeToggle()));
    const rect = anchor.getBoundingClientRect();
    menu.showAtPosition({ x: rect.right, y: rect.bottom + 4 }, anchor.ownerDocument);
  }

  /** Reloads the view; the fresh view renders the new state. */
  private requestVaultModeToggle(): void {
    const live = this.fleetSessions.filter((s) => HypernovumView.LIVE_AGENT_STATES.has(s.state)).length;
    if (this.settings.vaultMode || live === 0) {
      void this.plugin.toggleVaultMode();
      return;
    }
    // Turning it on hides every live agent, so confirm first.
    new ConfirmModal(this.app, {
      title: 'Turn on vault mode?',
      body: `${live} agent session${live === 1 ? ' is' : 's are'} live. Vault mode hides agents, `
        + 'stops reading agent activity and reloads the city.',
      cta: 'Turn on vault mode',
    }, () => { void this.plugin.toggleVaultMode(); }).open();
  }

  /** Capture the city, composite a title card, and save as a PNG in the vault */
  private async captureSnapshot(): Promise<void> {
    if (!this.sceneManager) return;
    try {
      const dataUrl = this.sceneManager.captureSnapshot();
      const img = new Image();
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error('capture failed'));
        img.src = dataUrl;
      });

      const canvas = createEl('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(img, 0, 0);

      // Cinematic lower-third title card
      const barH = Math.max(54, Math.round(img.height * 0.09));
      const gradient = ctx.createLinearGradient(0, img.height - barH * 1.6, 0, img.height);
      gradient.addColorStop(0, 'rgba(6, 10, 18, 0)');
      gradient.addColorStop(1, 'rgba(6, 10, 18, 0.92)');
      ctx.fillStyle = gradient;
      ctx.fillRect(0, img.height - barH * 1.6, img.width, barH * 1.6);

      const pad = Math.round(barH * 0.42);
      const face = "'Hypernovum Display', sans-serif";
      await document.fonts.load(`700 20px ${face}`);
      ctx.fillStyle = '#ffc24b';
      ctx.font = `700 ${Math.round(barH * 0.5)}px ${face}`;
      ctx.fillText(this.app.vault.getName(), pad, img.height - pad);

      const date = new Date().toISOString().slice(0, 10);
      const stats = `${this.filteredProjects.length} projects, ${date}`;
      ctx.fillStyle = 'rgba(214, 222, 244, 0.85)';
      ctx.font = `600 ${Math.round(barH * 0.32)}px ${face}`;
      const statsWidth = ctx.measureText(stats).width;
      ctx.fillText(stats, img.width - statsWidth - pad, img.height - pad);

      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error('encode failed');

      // Vault API + a configurable folder + de-duplicated name: this used to
      // writeBinary straight to the vault root under a fixed per-day filename,
      // which skipped Obsidian's index and silently replaced the previous shot.
      const savedPath = await createBinaryVaultFile(
        this.app,
        this.settings.outputFolder,
        `Hypernovum Snapshot ${date}`,
        '.png',
        await blob.arrayBuffer(),
      );
      new Notice(`Snapshot saved: ${savedPath}`);
    } catch (error: unknown) {
      new Notice(`Snapshot failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Top bar: city name, resources, search, filters and the tools menu. */
  private addCommandPanel(container: HTMLElement): void {
    const panel = container.createDiv({ cls: 'hypernovum-command-panel' });
    this.commandPanelEl = panel;
    const bar = panel.createDiv({ cls: 'hv-bar hv-panel' });
    if (this.plugin.agentFeaturesEnabled) {
      const toggle = iconButton(bar, 'users', 'Crew', 'hv-crew-toggle');
      toggle.title = 'Show or hide the crew';
      toggle.setAttribute('aria-expanded', 'false');
      toggle.createSpan({ cls: 'hv-count', text: '0' });
      toggle.addEventListener('click', () => this.setCrewOpen(!container.classList.contains('crew-open')));
      this.crewToggle = toggle;
    }
    bar.createDiv({ cls: 'hv-city-name', text: this.app.vault.getName() });

    const resources = bar.createDiv({ cls: 'hv-resources' });
    const resource = (key: string, icon: string, label: string, title: string, run: () => void) => {
      const button = resources.createEl('button', {
        cls: `hv-resource hv-resource-${key}`, attr: { type: 'button', title },
      });
      setIcon(button.createSpan({ cls: 'hv-icon', attr: { 'aria-hidden': 'true' } }), icon);
      this.resourceValues.set(key, button.createEl('strong', { text: '0' }));
      button.createSpan({ cls: 'hv-resource-label', text: label });
      button.addEventListener('click', run);
    };
    const toggleStatus = (status: string) => {
      this.statusFilter = this.statusFilter === status ? 'all' : status;
      if (this.statusSelect) this.statusSelect.value = this.statusFilter;
      this.applyView();
    };
    resource('active', 'building-2', 'active', 'Show only active projects', () => toggleStatus('active'));
    resource('blocked', 'octagon-alert', 'blocked', 'Show only blocked projects', () => toggleStatus('blocked'));
    resource('quests', 'gem', 'quests', 'Go to the next project with an open quest', () =>
      this.cycleThrough(this.projects.filter((p) => (p.questions?.length ?? 0) > 0)));
    if (this.plugin.agentFeaturesEnabled) {
      resource('commits', 'git-commit-horizontal', 'commits', 'Commits in the last 30 days', () => this.commandSetLayer('git'));
    }

    const searchInput = bar.createEl('input', {
      cls: 'command-search',
      attr: { type: 'search', placeholder: 'Find a project', 'aria-label': 'Find a project' },
    });
    const filterButton = iconButton(bar, 'sliders-horizontal', 'Filters', 'hv-filter-toggle hv-icon-only');
    filterButton.title = 'Filters and saved views';
    filterButton.setAttribute('aria-label', 'Filters and saved views');
    filterButton.setAttribute('aria-expanded', 'false');
    this.filterButton = filterButton;
    this.addViewModeButton(bar, 'List view', 'list');
    const tools = iconButton(bar, 'more-vertical', 'More', 'hv-tools hv-icon-only');
    tools.title = 'More';
    tools.setAttribute('aria-label', 'More');
    tools.setAttribute('aria-haspopup', 'menu');
    tools.addEventListener('click', () => this.showToolsMenu(tools));

    // Shown only while the city is standing in for an untagged vault. Built with
    // DOM APIs, never innerHTML — the vault name is user content.
    const banner = panel.createDiv({ cls: 'hypernovum-fallback-banner' });
    banner.hidden = true;
    const description = banner.createDiv({ cls: 'fallback-banner-text' });
    description.createSpan({
      text: 'No project notes yet, so this is your whole vault. Folders are districts and height is incoming links.',
    });
    const howTo = banner.createEl('button', { cls: 'fallback-banner-action', text: 'How to tag a project' });
    howTo.addEventListener('click', () => {
      new Notice(
        'Add "tags: [project]" to the frontmatter of any note, plus optional status, priority, '
        + 'category and projectDir. The city switches to project mode as soon as one note has it.',
        12000,
      );
    });
    this.fallbackBanner = banner;
    const brokenNotes = description.createDiv().createEl('button', { cls: 'fallback-banner-action' });
    brokenNotes.hidden = true;
    brokenNotes.addEventListener('click', () => {
      for (const notePath of this.projectDirFindings.keys()) {
        this.runWarningAction('open-note', notePath);
        break;
      }
    });
    this.fallbackFrontmatterAction = brokenNotes;

    const popover = panel.createDiv({ cls: 'hv-popover hv-panel', attr: { role: 'region', 'aria-label': 'Filters' } });
    popover.hidden = true;
    const setPopover = (open: boolean) => {
      popover.hidden = !open;
      filterButton.setAttribute('aria-expanded', String(open));
    };
    filterButton.addEventListener('click', () => setPopover(popover.hidden));
    popover.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      setPopover(false);
      filterButton.focus();
    });
    const summary = popover.createDiv({ cls: 'command-panel-summary' });

    const presetRow = popover.createDiv({ cls: 'command-row' });
    presetRow.createEl('label', { text: 'View' });
    const presetControls = presetRow.createDiv({ cls: 'preset-controls' });
    const presetSelect = presetControls.createEl('select', { cls: 'preset-select', attr: { 'aria-label': 'Saved view' } });

    const filter = (label: string, cls: string, all: string) => {
      const row = popover.createDiv({ cls: 'command-row' });
      row.createEl('label', { text: label });
      const select = row.createEl('select', { cls, attr: { 'aria-label': label } });
      appendOption(select, 'all', all);
      return select;
    };
    const statusSelect = filter('Status', 'status-select', 'All status');
    const prioritySelect = filter('Priority', 'priority-select', 'All priority');
    const categorySelect = filter('District', 'category-select', 'All categories');

    const edgeRow = popover.createDiv({ cls: 'command-row' });
    edgeRow.createEl('label', { text: 'Links' });
    const edgeToggles = edgeRow.createDiv({
      cls: 'edge-toggles',
      attr: { title: 'Lines drawn between buildings', role: 'group', 'aria-label': 'Links' },
    });
    const edgeChips: HTMLButtonElement[] = [];
    for (const [type, label] of [
      ['backlink', 'Backlinks'],
      ['depends-on', 'Depends on'],
      ['blocked-by', 'Blocked by'],
      ['agent-working-on', 'Agents'],
    ] as const) {
      edgeChips.push(edgeToggles.createEl('button', {
        cls: 'edge-chip',
        text: label,
        attr: { type: 'button', 'data-edge': type },
      }));
    }
    const clear = popover.createEl('button', { cls: 'hv-btn', text: 'Clear filters', attr: { type: 'button' } });
    clear.addEventListener('click', () => this.clearFilters());
    this.searchInput = searchInput;
    this.statusSelect = statusSelect;
    this.prioritySelect = prioritySelect;
    this.categorySelect = categorySelect;
    this.summaryEl = summary;

    // Lens presets (LENS-001)
    this.presetSelect = presetSelect;
    this.renderPresetOptions();
    this.presetSelect.addEventListener('change', () => this.onPresetSelected());

    // Debounce so a rebuild fires once per typing pause, not per keystroke (PERF-001).
    const debouncedSearch = debounce(() => this.applyView(), 200, false);
    searchInput.addEventListener('input', () => {
      this.searchQuery = searchInput.value;
      debouncedSearch();
    });

    statusSelect.addEventListener('change', () => {
      this.statusFilter = statusSelect.value;
      this.applyView();
    });

    prioritySelect.addEventListener('change', () => {
      this.priorityFilter = prioritySelect.value;
      this.applyView();
    });

    categorySelect.addEventListener('change', () => {
      this.categoryFilter = categorySelect.value;
      this.applyView();
    });

    // Edge-type toggle chips (EDG-006)
    this.edgeChips = edgeChips;
    this.syncEdgeChips();
    for (const chip of this.edgeChips) {
      chip.addEventListener('click', () => {
        const type = chip.dataset.edge as EdgeType;
        if (this.edgeTypes.has(type)) this.edgeTypes.delete(type);
        else this.edgeTypes.add(type);
        this.syncEdgeChips();
        this.sceneManager?.setEdgeVisibleTypes(this.edgeTypes);
        this.updateConnectedPaths(this.interactionStore.getState().selectedPath);
      });
    }

  }

  private addInspectorPanel(container: HTMLElement): void {
    const panel = container.createDiv({ cls: 'hypernovum-project-inspector hv-panel' });
    // The body re-renders on every inspector update; the collapse toggle lives
    // outside it so it survives those renders (HUD-001).
    this.addCollapseToggle(panel, panel, 'inspector', 'inspector', 'inspector-collapse');
    const body = panel.createDiv({ cls: 'inspector-body' });
    body.createDiv({ cls: 'inspector-empty', text: 'Select a project' });
    this.inspectorPanel = body;
    this.inspectorOuterEl = panel;
  }

  // --- HUD collapse + hide (HUD-001) ---------------------------------------

  private commandPanelEl: HTMLElement | null = null;
  private inspectorOuterEl: HTMLElement | null = null;
  private cityContainer: HTMLElement | null = null;
  private framingObserver: ResizeObserver | null = null;

  /**
   * A chevron that collapses `panel` to its header. The state is saved in
   * settings so it survives a reload, and the camera framing is told about
   * the panel's new size.
   */
  private addCollapseToggle(
    host: HTMLElement,
    panel: HTMLElement,
    key: keyof HudCollapsed,
    label: string,
    extraCls = '',
  ): void {
    const collapsed = this.settings.hudCollapsed?.[key] ?? false;
    const btn = host.createEl('button', {
      cls: extraCls ? `hud-collapse ${extraCls}` : 'hud-collapse',
      attr: { type: 'button' },
    });
    const render = (isCollapsed: boolean) => {
      panel.classList.toggle('is-collapsed', isCollapsed);
      setIcon(btn, isCollapsed ? 'chevron-right' : 'chevron-down');
      btn.setAttribute('aria-expanded', String(!isCollapsed));
      btn.setAttribute('aria-label', `${isCollapsed ? 'Expand' : 'Collapse'} ${label}`);
      btn.setAttribute('title', `${isCollapsed ? 'Expand' : 'Collapse'} ${label}`);
    };
    render(collapsed);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const next = !panel.classList.contains('is-collapsed');
      render(next);
      this.plugin.settings.hudCollapsed = {
        ...{ agents: false, command: false, inspector: false },
        ...this.plugin.settings.hudCollapsed,
        [key]: next,
      };
      void this.plugin.saveSettings();
      this.updateFramingRect();
    });
  }

  /** Hide every HUD overlay except the legend (H key, command). */
  toggleHud(): void {
    this.plugin.hudHidden = !this.plugin.hudHidden;
    this.cityContainer?.classList.toggle('hud-hidden', this.plugin.hudHidden);
    this.updateFramingRect();
  }

  /**
   * Report the canvas area the HUD panels leave free, so the overview framing
   * (first open, Space) puts the city there instead of under the panels.
   */
  private updateFramingRect(): void {
    if (!this.sceneManager) return;
    const canvasRect = this.sceneManager.getCanvas().getBoundingClientRect();
    if (canvasRect.width < 10 || canvasRect.height < 10) return;
    const obstacles: ScreenRect[] = [];
    for (const el of [this.crewPanel, this.commandPanelEl, this.inspectorOuterEl, this.dockEl]) {
      if (!el) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue; // hidden (HUD off, narrow layout)
      obstacles.push({ x: r.left - canvasRect.left, y: r.top - canvasRect.top, width: r.width, height: r.height });
    }
    const canvas = { width: canvasRect.width, height: canvasRect.height };
    this.sceneManager.setFramingRect(freeRectAvoiding(canvas, obstacles) ?? { x: 0, y: 0, ...canvas });
  }

  private storeUnsubscribe: (() => void) | null = null;

  /** INT-007: inspector state flows from the store; no manual update calls */
  private registerStoreSubscription(): void {
    this.storeUnsubscribe?.();
    this.storeUnsubscribe = this.interactionStore.subscribe((state, prev) => {
      if (state.selectedPath !== prev.selectedPath) {
        // A selection away from the trace origin exits trace mode (§ IMP-002).
        if (this.traceResult && state.selectedPath !== this.traceResult.origin) this.exitTrace();
        this.updateConnectedPaths(state.selectedPath);
        this.updateInspector();
      }
      // Esc / empty-space clear traceImpact in the store — mirror to the scene.
      if (state.traceImpact !== prev.traceImpact && !state.traceImpact) this.exitTrace();
    });
  }

  /**
   * Neighbors of the selection (across visible typed edges, EDG-008) stay
   * readable while the rest of the city dims. Recomputed on selection change,
   * edge-type toggle, fleet change, and rebuild.
   */
  private updateConnectedPaths(selectedPath: string | null): void {
    if (!this.sceneManager) return;
    const connected = selectedPath ? this.sceneManager.edgeNeighborsOf(selectedPath) : new Set<string>();
    this.sceneManager.setConnectedPaths(connected);
  }

  private selectProject(project: ProjectData): void {
    this.interactionStore.getState().select(project.path);
  }

  // Attention-lens severity colors: red / amber / slate.
  private static readonly ATTENTION_COLORS: Record<WarningSeverity, number> = {
    high: 0xff4444,
    medium: 0xffaa33,
    low: 0x5a6b82,
  };

  /** Recompute §11 warnings from the current projects/sessions/conflicts + badge. */
  private recomputeWarnings(): void {
    this.warnings = computeWarnings(this.allProjects, this.fleetSessions, this.conflicts, this.degradedCount, {
      brokenFrontmatterPaths: this.projectDirFindings.keys(),
      missingFolderPaths: this.missingProjectFolders,
    });
    this.updateAttentionBadge();
  }

  private updateAttentionBadge(): void {
    if (!this.attentionBadge) return;
    const count = warningBadgeCount(this.warnings);
    this.attentionBadge.hidden = count === 0;
    this.attentionBadge.textContent = String(count);
    this.attentionBadge.classList.toggle('attention-high', this.warnings.some((w) => w.severity === 'high'));
  }

  /**
   * Actionable warning rows (TRI-003), built with DOM APIs and wired inline.
   * `showProject` prefixes the project title.
   *
   * These carry vault-authored text (project titles, warning messages) — exactly
   * the input Obsidian's guidelines say must not reach `innerHTML`.
   * `createSpan({ text })` can't be coaxed into markup at all, escaped or not.
   */
  private appendWarningRows(parent: HTMLElement, items: WarningItem[], showProject: boolean): void {
    for (const w of items) {
      const row = parent.createDiv({ cls: `warning-row warning-${w.severity}` });
      row.createSpan({ cls: 'warning-dot' });
      const body = row.createDiv({ cls: 'warning-body' });
      if (showProject) {
        const proj = w.projectPath
          ? this.allProjects.find((p) => p.path === w.projectPath)?.title ?? w.notePath
          : w.notePath;
        if (proj) body.createSpan({ cls: 'warning-proj', text: proj });
      }
      body.createSpan({ cls: 'warning-msg', text: w.message });

      for (const action of [w.action, w.secondaryAction]) {
        if (!action) continue;
        const btn = row.createEl('button', {
          cls: 'warning-action', text: action.label,
          attr: { 'data-list-action': JSON.stringify([w.key, action.kind]) },
        });
        btn.addEventListener('click', () => this.runWarningAction(action.kind, w.notePath ?? w.projectPath));
      }
    }
  }

  /** `<span>label</span><strong>value</strong>` row used throughout the inspector. */
  private appendSignalRow(parent: HTMLElement, label: string, value: string): void {
    const row = parent.createDiv({ cls: 'signal-row' });
    row.createSpan({ text: label });
    row.createEl('strong', { text: value });
  }

  /** Titled inspector section; returns the section element for further children. */
  private createSection(parent: HTMLElement, label: string, cls = ''): HTMLElement {
    const section = parent.createDiv({
      cls: cls ? `inspector-section ${cls}` : 'inspector-section',
    });
    section.createSpan({ cls: 'section-label', text: label });
    return section;
  }

  /** Clickable row that focuses another project when clicked. */
  private appendFocusRow(
    parent: HTMLElement,
    targetPath: string,
    decorate: (row: HTMLElement) => void,
  ): void {
    const row = parent.createEl('button', { cls: 'dep-row', attr: { type: 'button' } });
    decorate(row);
    row.addEventListener('click', () => this.runWarningAction('focus', targetPath));
  }

  private runWarningAction(kind: string, path: string | null): void {
    const project = path ? this.allProjects.find((p) => p.path === path) : null;
    switch (kind) {
      case 'focus':
      case 'show-conflict':
        if (project) {
          this.interactionStore.getState().select(project.path);
          if (project.position && this.sceneManager) {
            this.sceneManager.focusOnPosition(project.position);
          }
        }
        break;
      case 'open-note':
        if (path) void this.app.workspace.openLinkText(path, '', false);
        break;
      case 'fix-quoting': {
        if (!path) break;
        const file = this.app.vault.getAbstractFileByPath(path);
        const finding = this.projectDirFindings.get(path);
        if (file instanceof TFile && finding) new ProjectDirRepairModal(this.app, file, finding).open();
        break;
      }
      case 'set-project-folder':
        if (project) void this.promptForProjectDir(project);
        break;
      case 'launch-agent': {
        if (!project || !this.plugin.agentFeaturesEnabled) break;
        const dir = this.requireProjectDir(project);
        if (dir) void this.launchAgentForProject(project, dir);
        break;
      }
      case 'open-terminal': {
        if (!project || !this.plugin.agentFeaturesEnabled) break;
        const dir = this.requireProjectDir(project);
        if (dir) void this.openTerminalForProject(project, dir);
        break;
      }
      case 'copy-path': {
        if (!project || !this.plugin.agentFeaturesEnabled) break;
        const dir = this.requireProjectDir(project);
        if (dir) void this.copyProjectPath(dir);
        break;
      }
    }
  }

  // --- Lens presets (LENS-001) ---

  private allPresets(): LensPreset[] {
    return [...BUILT_IN_LENSES, ...this.settings.savedLenses];
  }

  private renderPresetOptions(): void {
    if (!this.presetSelect) return;

    // Saved preset names are user input, so these options are built as elements.
    const select = this.presetSelect;
    select.empty();
    select.createEl('option', { value: '', text: 'Views…' });

    const defaults = select.createEl('optgroup');
    defaults.label = 'Defaults';
    for (const p of BUILT_IN_LENSES) {
      defaults.createEl('option', { value: p.id, text: p.name });
    }

    if (this.settings.savedLenses.length > 0) {
      const saved = select.createEl('optgroup');
      saved.label = 'Saved';
      for (const p of this.settings.savedLenses) {
        saved.createEl('option', { value: p.id, text: p.name });
      }
    }

    select.value = '';
  }

  private onPresetSelected(): void {
    const id = this.presetSelect?.value ?? '';
    if (!id) return;
    const preset = this.allPresets().find((p) => p.id === id);
    if (!preset) return;
    this.applyLensPreset(preset);
  }

  private applyLensPreset(preset: LensPreset): void {
    const s = presetToState(preset);
    // Coerce, don't cast: a preset saved before 0.5 can name the removed
    // 'memory' lens, and an unknown layer would leave the city uncolored.
    this.visualLayer = toVisualLayer(s.layer);
    // A category that no longer exists falls back to 'all' silently.
    const catExists = this.categorySelect?.querySelector(`option[value="${CSS.escape(s.categoryFilter)}"]`) != null;
    this.statusFilter = s.statusFilter;
    this.priorityFilter = s.priorityFilter;
    this.categoryFilter = catExists || s.categoryFilter === 'all' ? s.categoryFilter : 'all';
    this.searchQuery = s.searchQuery;
    this.edgeTypes = new Set(s.edgeTypes as EdgeType[]);
    this.syncEdgeChips();

    // Sync UI controls to the applied state.
    if (this.statusSelect) this.statusSelect.value = this.statusFilter;
    if (this.prioritySelect) this.prioritySelect.value = this.priorityFilter;
    if (this.categorySelect) this.categorySelect.value = this.categoryFilter;
    if (this.searchInput) this.searchInput.value = this.searchQuery;

    this.applyView(); // recomputes + renders edges, applies edgeTypes
  }

  /** Per-project severity color map for the Needs-Attention lens (visible projects only). */
  private attentionLensColors(): Map<string, number> {
    const severity = topSeverityByProject(this.warnings);
    const colors = new Map<string, number>();
    for (const p of this.filteredProjects) {
      const sev = severity.get(p.path);
      if (sev) colors.set(p.path, HypernovumView.ATTENTION_COLORS[sev]);
    }
    return colors;
  }

  private updateSummary(): void {
    const shown = this.filteredProjects;
    const total = (value: (p: ProjectData) => number) => String(shown.reduce((sum, p) => sum + value(p), 0));
    this.resourceValues.get('active')?.setText(total((p) => Number(p.status === 'active')));
    this.resourceValues.get('blocked')?.setText(total((p) => Number(p.status === 'blocked')));
    this.resourceValues.get('quests')?.setText(total((p) => p.questions?.length ?? 0));
    this.resourceValues.get('commits')?.setText(total((p) => p.gitActivity?.commitsLast30d ?? 0));
    for (const [key, el] of this.resourceValues) {
      el.parentElement?.classList.toggle('is-on', key === this.statusFilter);
      el.parentElement?.classList.toggle('is-zero', el.textContent === '0');
    }
    const filtered = [this.statusFilter, this.priorityFilter, this.categoryFilter].filter((f) => f !== 'all').length;
    this.filterButton?.classList.toggle('is-on', filtered > 0);
    if (!this.summaryEl) return;
    this.summaryEl.textContent = shown.length === this.allProjects.length
      ? `Showing all ${shown.length} projects` : `Showing ${shown.length} of ${this.allProjects.length} projects`;
    if (this.fallbackBanner) this.fallbackBanner.hidden = !this.vaultFallback;
    if (this.fallbackFrontmatterAction) {
      const count = this.projectDirFindings.size;
      this.fallbackFrontmatterAction.hidden = count === 0;
      this.fallbackFrontmatterAction.textContent = count === 1
        ? '1 project note could not be read' : `${count} project notes could not be read`;
    }
  }

  /** State chip reusing the agent-state CSS classes. */
  private appendAgentStateChip(parent: HTMLElement, state: string): void {
    parent.createSpan({ cls: `agent-state agent-state-${state}`, text: state === 'stale' ? 'Telemetry stale' : agentStateLabel(state) });
  }

  /** Inspector "Agents" section for one project (AGT-009). */
  private appendAgentsSection(parent: HTMLElement, projectPath: string, now: number): void {
    const sessions = this.agentRegistry.sessionsForProject(projectPath);
    const section = this.createSection(parent, 'Agents');

    if (sessions.length === 0) {
      section.createDiv({ cls: 'inspector-empty-inline', text: 'No agent activity' });
      return;
    }

    const active = sessions.filter((s) => s.state !== 'complete');
    const completed = sessions.filter((s) => s.state === 'complete');

    if (active.length === 0) {
      section.createDiv({ cls: 'inspector-empty-inline', text: 'No active agents' });
    }

    for (const s of active) {
      const row = section.createDiv({ cls: 'agent-row' });
      const head = row.createDiv({ cls: 'agent-row-head' });
      head.createEl('strong', { text: s.name });
      this.appendAgentStateChip(head, s.state);

      const file = s.file ? (s.file.split(/[\\/]/).pop() ?? '') : '';
      const sub = [s.action ?? '', file].filter(Boolean).join(' ');
      if (sub) row.createDiv({ cls: 'agent-row-sub', text: sub });

      row.createDiv({
        cls: 'agent-row-meta',
        text: reviewAgeFor(s, now) || `started ${this.formatRelativeTime(s.sessionStart)}`,
      });
    }

    if (completed.length > 0) {
      section.createDiv({
        cls: 'agent-completed',
        text: `${completed.length} session${completed.length > 1 ? 's' : ''} ended in the last 24 hours`,
      });
    }
  }

  private titleOf(path: string): string {
    return this.allProjects.find((p) => p.path === path)?.title ?? path;
  }

  // --- Trace impact (IMP-002) ---

  private enterTraceImpact(project: ProjectData): void {
    const result = collectImpact(this.structuralEdges, project.path);
    this.traceResult = result;
    const up = new Set(result.upstream.map((n) => n.path));
    const down = new Set(result.downstream.map((n) => n.path));
    if (up.size === 0 && down.size === 0) {
      new Notice('No known dependencies or dependents');
      this.traceResult = null;
      return;
    }
    this.interactionStore.getState().select(project.path);
    this.interactionStore.getState().setTraceImpact({ originPath: project.path });
    this.sceneManager?.setTraceImpact(project.path, up, down);
    this.updateInspector();
  }

  private exitTrace(): void {
    if (!this.traceResult) return;
    this.traceResult = null;
    this.sceneManager?.setTraceImpact(null, new Set(), new Set());
    if (this.interactionStore.getState().traceImpact) this.interactionStore.getState().setTraceImpact(null);
    this.updateInspector();
  }

  /** Trace-impact result list for the origin's inspector (grouped by direction). */
  private appendTraceImpact(parent: HTMLElement, projectPath: string): void {
    const r = this.traceResult;
    if (!r || r.origin !== projectPath) return;

    const liveAgents = new Set(
      this.fleetSessions.filter((s) => s.projectPath).map((s) => s.projectPath!),
    );

    const section = parent.createDiv({ cls: 'inspector-section trace-section' });
    const label = section.createSpan({ cls: 'section-label', text: 'Impact ' });
    const exit = label.createEl('button', { cls: 'trace-exit', text: '✕' });
    exit.setAttribute('title', 'Exit trace (Esc)');
    exit.addEventListener('click', (e) => {
      e.stopPropagation();
      this.exitTrace();
    });

    const group = (groupLabel: string, nodes: { path: string; depth: number }[]): void => {
      if (nodes.length === 0) return;
      const wrap = section.createDiv({ cls: 'trace-group' });
      wrap.createDiv({ cls: 'trace-group-label', text: groupLabel });
      for (const n of nodes) {
        this.appendFocusRow(wrap, n.path, (row) => {
          row.createSpan({ cls: 'trace-depth', text: String(n.depth) });
          row.appendText(this.titleOf(n.path));
          if (liveAgents.has(n.path)) row.createSpan({ cls: 'trace-agent', text: '●' });
        });
      }
    };

    group('Depends on', r.upstream);
    group('Used by', r.downstream);

    if (r.truncated) {
      section.createDiv({
        cls: 'inspector-empty-inline',
        text: 'Results truncated (depth/size cap)',
      });
    }
  }

  private formatDuration(ms: number): string {
    const min = Math.round(ms / 60000);
    if (min < 1) return '<1m';
    if (min < 60) return `${min}m`;
    const h = Math.floor(min / 60), m = min % 60;
    return m ? `${h}h ${m}m` : `${h}h`;
  }

  /**
   * Last-session digest for a project (SES-002/003), read from JSONL and cached.
   *
   * The read walks a directory and parses files, so it must not happen on every
   * inspector render — the fleet poller calls that twice a second.
   */
  private sessionDigestFor(project: ProjectData, now: number): SessionDigest | null {
    const cached = this.sessionDigestCache.get(project.path);
    if (cached && now - cached.at < HypernovumView.SESSION_DIGEST_TTL_MS) {
      return cached.digest;
    }

    const vaultBase = this.vaultBase ?? getVaultBasePath(this.app);
    if (!vaultBase) return null;

    const sessionsDir = path.join(vaultBase, '.hypernovum', 'sessions');
    // Working directory first, then title / folder name (AGT-011).
    const digest = this.sessionReader.readLatestForProject(
      sessionsDir,
      (_proj, d) => resolveDigestProjectPath(d, this.conflictProjects) === project.path,
    ) ?? null;

    this.sessionDigestCache.set(project.path, { at: now, digest });
    return digest;
  }

  /** Session section for the project inspector. */
  private appendSessionDigest(parent: HTMLElement, project: ProjectData, now: number): void {
    const digest = this.sessionDigestFor(project, now);
    if (!digest) return;

    const files = digest.filesTouched.length;
    // Commits that landed inside the session window (from cached recentCommits).
    const commits = (project.gitActivity?.recentCommits ?? [])
      .filter((c) => c.ts >= digest.startT && c.ts <= digest.endT + 60_000).length;
    const parts = [
      digest.name ?? 'Session',
      this.formatDuration(digest.durationMs),
      `${files} file${files === 1 ? '' : 's'}`,
    ];
    if (commits > 0) parts.push(`${commits} commit${commits === 1 ? '' : 's'}`);

    const section = this.createSection(parent, 'Session');
    this.appendSignalRow(section, 'Last session', parts.join(', '));
  }

  /** Depends on / Used by / Blocked by / Blocks sections for one project (EDG-007). */
  private appendDependencySections(parent: HTMLElement, projectPath: string): void {
    const deps: string[] = [], usedBy: string[] = [], blockedBy: string[] = [], blocks: string[] = [];
    for (const e of this.structuralEdges) {
      if (e.type === 'depends-on') {
        if (e.from === projectPath) deps.push(e.to);
        else if (e.to === projectPath) usedBy.push(e.from);
      } else if (e.type === 'blocked-by') {
        if (e.to === projectPath) blockedBy.push(e.from);   // blocker → blocked (this)
        else if (e.from === projectPath) blocks.push(e.to);
      }
    }

    const group = (label: string, paths: string[]): void => {
      const uniq = [...new Set(paths)];
      if (uniq.length === 0) return;
      const section = this.createSection(parent, label);
      for (const p of uniq) {
        this.appendFocusRow(section, p, (row) => {
          setIcon(row.createSpan({ cls: 'dep-arrow hv-icon' }), 'arrow-right');
          row.appendText(this.titleOf(p));
        });
      }
    };

    group('Depends on', deps);
    group('Used by', usedBy);
    group('Blocked by', blockedBy);
    group('Blocks', blocks);
  }

  /** A project's full warning list (TRI-003), actionable, severity-ordered. */
  private appendProjectWarnings(parent: HTMLElement, projectPath: string): void {
    const relevant = this.warnings.filter((w) => w.projectPath === projectPath);
    if (relevant.length === 0) return;
    const section = this.createSection(parent, 'Attention');
    this.appendWarningRows(section, relevant, false);
  }

  private showHookUpgrade(): boolean {
    return this.plugin.agentFeaturesEnabled &&
      this.settings.hookUpgradeDismissedSchema !== CURRENT_HOOK_SCHEMA &&
      needsHookUpgrade(this.fleetSessions);
  }

  canManageSelectedProjectHooks(): boolean {
    const project = this.selectedProject;
    return this.plugin.agentFeaturesEnabled && !!project && !!this.projectDirOf(project);
  }

  async manageSelectedProjectHooks(operation: HookOperation): Promise<void> {
    if (this.selectedProject) await this.manageProjectHooks(this.selectedProject, operation);
  }

  private projectHookAgents(): HookAgent[] {
    const command = resolveDefaultAgent(this.settings).command;
    if (command === 'codex' || (this.detectedMap?.codex && this.detectedMap.claude === false)) {
      return ['codex', 'claude'];
    }
    return this.detectedMap?.codex ? ['claude', 'codex'] : ['claude'];
  }

  private async manageProjectHooks(project: ProjectData, operation: HookOperation): Promise<void> {
    if (!this.plugin.agentFeaturesEnabled) return;
    const dir = this.requireProjectDir(project);
    if (!dir) return;
    const agents: HookAgent[] = operation === 'remove' ? ['claude', 'codex'] : this.projectHookAgents();
    await this.plugin.projectHooks.run(dir, operation, agents);
    this.updateInspector(true);
  }

  private appendHookUpgrade(panel: HTMLElement, project?: ProjectData): void {
    if (!this.showHookUpgrade()) return;
    new Setting(panel)
      .setName('Agent hooks are out of date')
      .addButton((button) => button.setButtonText('Update hooks').onClick(() => project
        ? this.manageProjectHooks(project, 'install') : this.plugin.installHeartbeatHooks()))
      .addButton((button) => button.setButtonText('Dismiss').onClick(async () => {
        this.settings.hookUpgradeDismissedSchema = CURRENT_HOOK_SCHEMA;
        this.updateInspector();
        await this.plugin.saveSettings();
      }));
  }

  /**
   * Fingerprint of everything the inspector displays.
   *
   * The fleet poller fires every 500ms and used to call updateInspector()
   * unconditionally, which tore down and rebuilt the whole panel twice a second:
   * mousedown and mouseup landed on different nodes so buttons dropped clicks,
   * text could never be selected, and scroll position reset constantly. Now a
   * render only happens when this string changes.
   *
   * The minute bucket is deliberate: relative timestamps ("2 days ago") need to
   * refresh, but at most once a minute rather than 120 times.
   */
  private inspectorSignatureFor(project: ProjectData | null, now: number): string {
    const minuteBucket = Math.floor(now / 60_000);
    if (!project) {
      const warnKey = topWarningPerProject(this.warnings)
        .map((w) => `${w.key}:${w.severity}:${w.message}`)
        .join('|');
      // Keep raw pings out of the key so routine heartbeats preserve click targets.
      const feedKey = this.fleetSessions
        .map((s) => `${s.sessionId}:${s.state}:${s.name}:${s.projectPath ?? ''}`)
        .join('|');
      // Every number the overview prints has to be in here. Fingerprinting only
      // path/status/category left the quest total, the 30-day commit count and the
      // recent-activity feed stale until the minute bucket happened to roll over.
      const projectKey = this.filteredProjects
        .map((p) => {
          const g = p.gitActivity;
          return [
            p.path,
            p.status,
            p.category,
            p.questions?.length ?? 0,
            g ? `${g.commitsLast30d}:${g.commitsLast7d}:${g.lastCommitDate}:${g.recentCommits?.[0]?.hash ?? ''}` : '-',
          ].join(':');
        })
        .join(',');

      // The activity feed reads ALL projects, not just the filtered set, so a
      // commit on a filtered-out project still has to invalidate the render.
      const allCommitsKey = this.allProjects
        .map((p) => p.gitActivity?.lastCommitDate ?? 0)
        .join('.');

      return [
        'overview',
        minuteBucket,
        this.filteredProjects.length,
        projectKey,
        allCommitsKey,
        warnKey,
        feedKey,
        this.plugin.agentFeaturesEnabled,
        this.showHookUpgrade(),
      ].join('~');
    }

    const git = project.gitActivity;
    const sessions = this.agentRegistry.sessionsForProject(project.path);
    const digest = this.sessionDigestFor(project, now);
    const edges = this.structuralEdges
      .filter((e) => e.from === project.path || e.to === project.path)
      .map((e) => `${e.type}:${e.from}>${e.to}`)
      .join(',');

    return [
      'project',
      minuteBucket,
      project.path,
      project.title,
      project.status,
      project.priority,
      project.category,
      project.hasMemoryContext ? '1' : '0',
      this.projectDirOf(project) ?? '-',
      this.plugin.agentFeaturesEnabled ? launchChoices(this.settings, this.detectedMap).length : '-',
      this.plugin.agentFeaturesEnabled ? this.projectHookAgents().join(',') : '-',
      this.showHookUpgrade(),
      git
        ? [
            git.activeBranch ?? '',
            git.lastCommitDate,
            git.commitsLast30d,
            git.hasUncommittedChanges ? 'd' : 'c',
            git.ahead ?? '-',
            git.behind ?? '-',
            (git.recentCommits ?? []).map((c) => c.hash).join('.'),
          ].join(':')
        : '-',
      (project.questions ?? []).join('¦'),
      project.answeredQuestions?.length ?? 0,
      `${project.completedTasks ?? 0}/${project.totalTasks ?? 0}`,
      this.traceResult && this.traceResult.origin === project.path
        ? `trace:${this.traceResult.upstream.length}:${this.traceResult.downstream.length}:${this.traceResult.truncated}`
        : '-',
      this.warnings
        .filter((w) => w.projectPath === project.path)
        .map((w) => `${w.severity}:${w.message}`)
        .join('|'),
      edges,
      sessions.map((s) => `${s.sessionId}:${s.state}:${s.name}:${s.action ?? ''}:${s.file ?? ''}:${reviewAgeFor(s, now)}`).join('|'),
      digest ? `${digest.startT}:${digest.endT}:${digest.filesTouched.length}` : '-',
    ].join('~');
  }

  private updateInspector(force = false): void {
    if (!this.inspectorPanel) return;

    const now = Date.now();
    const project = this.selectedProject;
    this.updateCrew(now);
    const signature = this.inspectorSignatureFor(project, now);
    if (!force && signature === this.inspectorSignature) return;
    this.inspectorSignature = signature;

    if (!project) {
      this.renderCityOverview();
      return;
    }

    const panel = this.inspectorPanel;
    panel.empty();

    const projectPath = this.projectDirOf(project);
    const dirSource = this.resolveProjectDirFor(project)?.source;
    const git = project.gitActivity;

    const header = panel.createDiv({ cls: 'inspector-header' });
    const close = header.createEl('button', { cls: 'inspector-close', attr: { type: 'button', 'aria-label': 'Back to the city' } });
    setIcon(close, 'x');
    close.setAttribute('title', 'Back to the city');
    close.addEventListener('click', () => this.interactionStore.getState().clearSelection());
    header.createEl('h3', { cls: 'hv-title', text: project.title });
    const facts = header.createDiv({ cls: 'hv-facts' });
    facts.createSpan({ cls: 'hv-status', text: project.status, attr: { 'data-status': project.status } });
    facts.createSpan({ text: `${project.priority} priority` });
    facts.createSpan({ text: project.category });
    if (project.totalTasks) {
      const done = project.completedTasks ?? 0;
      const progress = panel.createDiv({ cls: 'hv-progress' });
      renderWindows(progress, done, project.totalTasks, 'Tasks done');
      progress.createSpan({ text: `${done} of ${project.totalTasks} tasks` });
    }
    // Actions sit under the name so they never need scrolling.
    const actions = panel.createDiv({ cls: 'inspector-actions' });

    const gitSection = this.createSection(panel, 'Git');
    if (!this.plugin.agentFeaturesEnabled) {
      // Don't offer to "set a project folder" here — nothing would read it while
      // the agent layer is off.
      gitSection.createDiv({
        cls: 'inspector-empty-inline',
        text: 'Git is off in vault mode',
      });
    } else if (!projectPath) {
      // Being explicit beats showing the vault's Git data as if it were this
      // project's, which is what the old vault-root fallback did.
      gitSection.createDiv({
        cls: 'inspector-empty-inline',
        text: 'Set a project folder to see Git and launch agents.',
      });
      const setBtn = gitSection.createEl('button', {
        cls: 'inspector-inline-action',
        text: 'Set project folder…',
      });
      setBtn.addEventListener('click', () => {
        void this.promptForProjectDir(project);
      });
    } else if (!git) {
      gitSection.createDiv({ cls: 'inspector-empty-inline', text: 'Not a Git repository' });
    } else {
      this.appendSignalRow(gitSection, 'Branch', git.activeBranch ?? 'n/a');
      this.appendSignalRow(
        gitSection,
        'Last commit',
        git.lastCommitDate ? this.formatRelativeTime(git.lastCommitDate) : 'n/a',
      );
      this.appendSignalRow(gitSection, 'Commits, 30 days', String(git.commitsLast30d ?? 0));
      this.appendSignalRow(gitSection, 'Working tree', git.hasUncommittedChanges ? 'Uncommitted changes' : 'Clean');
      if (git.ahead != null || git.behind != null) {
        this.appendSignalRow(
          gitSection,
          'Upstream',
          `${git.ahead ?? 0} ahead, ${git.behind ?? 0} behind`,
        );
      }
    }

    if (git?.recentCommits && git.recentCommits.length > 0) {
      const commits = this.createSection(panel, 'Recent commits');
      for (const c of git.recentCommits) {
        const row = commits.createDiv({ cls: 'commit-row' });
        row.createEl('code', { text: c.hash });
        row.createSpan({ cls: 'commit-subject', text: c.subject });
        row.createSpan({ cls: 'commit-time', text: this.formatRelativeTime(c.ts) });
      }
    }

    if (project.questions && project.questions.length > 0) {
      const resolved = project.answeredQuestions?.length
        ? `, ${project.answeredQuestions.length} resolved`
        : '';
      const quests = this.createSection(panel, `Open quests${resolved}`);
      for (const q of project.questions) {
        const row = quests.createDiv({ cls: 'quest-row' });
        setIcon(row.createSpan({ cls: 'quest-gem hv-icon' }), 'gem');
        row.appendText(q);
      }
    }

    this.appendTraceImpact(panel, project.path);
    this.appendProjectWarnings(panel, project.path);
    this.appendDependencySections(panel, project.path);
    this.appendAgentsSection(panel, project.path, now);
    this.appendSessionDigest(panel, project, now);

    this.appendSignalRow(this.createSection(panel, 'Folder'), 'Agent memory', project.hasMemoryContext ? 'Ready' : 'Not found');
    const pathRow = panel.createDiv({ cls: 'inspector-path' });
    if (projectPath) {
      pathRow.setAttribute('title', dirSource ? DIR_SOURCE_LABEL[dirSource] : '');
      pathRow.setText(projectPath);
    } else {
      pathRow.setText(project.path);
    }

    // Same rule as the context menu: with the agent layer off, the buttons that
    // spawn a process or write outside the vault aren't rendered at all.
    const agentsOn = this.plugin.agentFeaturesEnabled;
    const action = (label: string, icon: string, handler: () => void, needsDir = false, container = actions) => {
      const btn = iconButton(container, icon, label);
      if (needsDir && !projectPath) {
        btn.disabled = true;
        btn.setAttribute('title', 'Set a project folder first');
      }
      btn.addEventListener('click', handler);
      return btn;
    };

    if (agentsOn) {
      const launchControls = actions.createDiv({ cls: 'hv-launch' });
      const launchButton = action('Launch agent', 'play', () => {
        void this.launchProjectChoice(project);
      }, true, launchControls);
      launchButton.addClass('is-primary');
      if (launchChoices(this.settings, this.detectedMap).length > 1) {
        const chooser = launchControls.createEl('button', {
          cls: 'hv-btn is-primary',
          attr: { type: 'button', 'aria-label': 'Choose an agent to launch', 'aria-haspopup': 'menu' },
        });
        setIcon(chooser, 'chevron-down');
        chooser.disabled = !projectPath;
        chooser.addEventListener('click', () => {
          if (!this.plugin.agentFeaturesEnabled) return;
          const menu = new Menu();
          this.addAgentLaunchItems(menu, (agent) => this.launchProjectChoice(project, agent));
          const rect = chooser.getBoundingClientRect();
          menu.showAtPosition({ x: rect.left, y: rect.bottom }, chooser.ownerDocument);
        });
      }
    }
    action('Open note', 'file-text', () => {
      void this.app.workspace.openLinkText(project.path, '', false);
    });

    if (agentsOn) {
      action('Folder', 'folder-open', () => {
        const dir = this.requireProjectDir(project);
        if (!dir) return;
        void TerminalLauncher.openInExplorer(dir).then((result) => {
          new Notice(
            result.success ? `Opened ${project.title} folder` : `Failed to open folder: ${result.message}`,
          );
        });
      }, true);
      action('Terminal', 'terminal', () => {
        const dir = this.requireProjectDir(project);
        if (dir) void this.openTerminalForProject(project, dir);
      }, true);
      action('Copy context', 'clipboard-list', () => {
        const dir = this.requireProjectDir(project);
        if (dir) this.copyAgentContext(project, dir);
      }, true);
      if (projectPath) {
        const status = this.plugin.projectHooks.status(projectPath, this.projectHookAgents());
        panel.createDiv({ cls: 'inspector-path', text: `Hooks: ${status}` });
        action(status === 'out of date' ? 'Update hooks' : 'Install hooks', 'webhook', () => {
          void this.manageProjectHooks(project, 'install');
        }, true);
      }
    }

    if (agentsOn) {
      action('Copy path', 'copy', () => {
        const dir = this.requireProjectDir(project);
        if (dir) void this.copyProjectPath(dir);
      }, true);
    }
    if (projectPath) this.appendHookUpgrade(panel, project);
    action('Add quest', 'gem', () => this.addQuestForProject(project));
    action('Focus', 'crosshair', () => {
      if (project.position && this.sceneManager) {
        this.sceneManager.focusOnPosition(project.position);
        this.interactionStore.getState().select(project.path);
      }
    });
  }

  /** Recent-activity feed (TRI-005): recent commits + just-completed sessions. */
  private appendActivityFeed(parent: HTMLElement): void {
    const now = Date.now();
    const WEEK = 7 * 24 * 3600 * 1000;
    const DAY = 24 * 3600 * 1000;
    const rows: { label: string; ts: number }[] = [];

    for (const p of this.allProjects) {
      const g = p.gitActivity;
      if (g?.lastCommitDate && now - g.lastCommitDate <= WEEK) {
        const subj = g.recentCommits?.[0]?.subject;
        rows.push({ ts: g.lastCommitDate, label: `${p.title}: ${subj ?? 'new commit'}` });
      }
    }
    for (const s of this.fleetSessions) {
      if (s.state === 'complete' && now - s.lastPing <= DAY) {
        const title = s.projectPath ? this.allProjects.find((p) => p.path === s.projectPath)?.title ?? '' : '';
        rows.push({ ts: s.lastPing, label: `${title ? `${title}: ` : ''}${s.name} ended` });
      }
    }

    rows.sort((a, b) => b.ts - a.ts);
    const top = rows.slice(0, 5);
    if (top.length === 0) return;

    const section = this.createSection(parent, 'Recent activity');
    for (const r of top) {
      const row = section.createDiv({ cls: 'activity-row' });
      row.createSpan({ cls: 'activity-label', text: r.label });
      row.createSpan({ cls: 'activity-time', text: this.formatRelativeTime(r.ts) });
    }
  }

  /** District analytics readout shown when no building is selected */
  private renderCityOverview(): void {
    if (!this.inspectorPanel) return;
    const panel = this.inspectorPanel;
    const projects = this.filteredProjects;

    panel.empty();

    this.appendHookUpgrade(panel);

    if (projects.length === 0) {
      panel.createDiv({ cls: 'inspector-empty', text: 'No projects in view' });
      if (this.fleetSessions.length === 0 && this.warnings.length === 0) return;
    }

    const header = panel.createDiv({ cls: 'inspector-header' });
    // In fallback the buildings are notes, not projects — say so rather than
    // overstate what the vault contains.
    const noun = this.vaultFallback
      ? (projects.length === 1 ? 'note' : 'notes')
      : (projects.length === 1 ? 'project' : 'projects');
    header.createEl('h3', { cls: 'hv-title', text: `${projects.length} ${noun}` });
    header.createDiv({ cls: 'inspector-empty', text: 'Select a building for details' });

    // Keep every quoting repair reachable, alongside the top eight other warnings.
    const topWarnings = topWarningPerProject(this.warnings);
    const attention = this.createSection(panel, 'Attention');
    if (topWarnings.length === 0) {
      attention.createDiv({
        cls: 'inspector-empty-inline',
        text: 'Nothing needs attention',
      });
    } else {
      let otherCount = 0;
      const shown = topWarnings.filter((w) => w.type === 'broken-frontmatter' || otherCount++ < 8);
      this.appendWarningRows(attention, shown, true);
      const moreCount = topWarnings.length - shown.length;
      if (moreCount > 0) {
        attention.createDiv({ cls: 'inspector-empty-inline', text: `+${moreCount} more` });
      }
    }

    const districts = new Map<string, ProjectData[]>();
    for (const p of projects) {
      const list = districts.get(p.category) ?? [];
      list.push(p);
      districts.set(p.category, list);
    }
    const districtSection = this.createSection(panel, 'Districts');
    for (const [category, list] of [...districts.entries()].sort((a, b) => b[1].length - a[1].length)) {
      const activeCount = list.filter((p) => p.status === 'active').length;
      const questCount = list.reduce((sum, p) => sum + (p.questions?.length ?? 0), 0);
      const row = districtSection.createDiv({ cls: 'hv-district' });
      const head = row.createDiv({ cls: 'hv-district-head' });
      head.createSpan({ cls: 'hv-district-name', text: category });
      head.createSpan({ text: `${activeCount} of ${list.length} active${questCount > 0 ? `, ${questCount} quest${questCount === 1 ? '' : 's'}` : ''}` });
      renderWindows(row, activeCount, list.length, 'Active projects', Math.min(list.length, 16));
    }

    this.appendActivityFeed(panel);
  }

  private appendFleetOverview(parent: HTMLElement, model: ReturnType<typeof buildFleetOverview>): void {
    renderFleetOverview(parent, model, {
      openProject: (path) => this.runWarningAction('open-note', path),
      createProject: (folder) => { void this.createProjectFromFolder(folder, true); },
      attachFolder: (folder) => { void this.pickProjectForFolder(folder); },
    });
  }

  private copyAgentContext(project: ProjectData, projectPath: string): void {
    const vaultPath = this.vaultBase ?? getVaultBasePath(this.app);
    if (!vaultPath) {
      new Notice('Agent context needs a local vault folder.');
      return;
    }
    generateAgentContext(projectPath, vaultPath, {
      project,
      weather: project.gitActivity ?? null,
      memoryContextPath: project.memoryContextPath ?? null,
      heartbeat: heartbeatPaths(this.app),
    });

    const setupPath = path.join(projectPath, '.hypernovum', 'SETUP.md');
    void navigator.clipboard.writeText(setupPath).then(
      () => new Notice('Agent context path copied'),
      () => new Notice('Could not copy agent context path'),
    );
  }

  private formatRelativeTime(epochMs: number): string {
    const elapsedMs = Date.now() - epochMs;
    const days = Math.floor(elapsedMs / 86400000);
    if (days <= 0) return 'today';
    if (days === 1) return '1 day ago';
    if (days < 30) return `${days} days ago`;
    const months = Math.floor(days / 30);
    return months === 1 ? '1 month ago' : `${months} months ago`;
  }


  private async saveLayout(positions: BlockPosition[]): Promise<void> {
    this.plugin.settings.blockPositions = positions;
    await this.plugin.saveSettings();
    new Notice('City layout saved!');
  }

  /** Handle file modifications to trigger data flow animations */
  private onFileModified(filePath: string): void {
    // Find project that matches this file path
    // Either the project's main note or a file within the project folder
    const project = this.projects.find(p => {
      // Direct match - the project note itself was modified
      if (filePath === p.path) return true;
      // Folder match - a file within the project's folder was modified
      // Project folders are named same as the note (without .md extension)
      const projectFolder = p.path.replace(/\.md$/, '/');
      return filePath.startsWith(projectFolder);
    });

    if (project && this.sceneManager) {
      this.sceneManager.triggerFlow(project.path);
    }
  }

  /** Reconcile the data once, then notify the active display. */
  private onFleetUpdate(agents: AgentPresence[]): void {
    if (this.closed) return;
    const now = Date.now();
    const sessions = this.agentRegistry.update(agents, now);
    this.fleetSessions = sessions;
    this.updateNeedsInput(sessions, agents);
    const conflictsChanged = now - this.lastConflictRun >= 2000;
    if (conflictsChanged) {
      this.lastConflictRun = now;
      this.conflicts = detectConflicts(sessions, this.conflictProjects);
    }
    this.recomputeWarnings();
    if (this.sceneManager) this.updateSceneFleet(this.sceneManager, sessions, conflictsChanged);
    else this.updateProjectList?.(now);
  }

  private updateSceneFleet(scene: SceneManager, sessions: AgentSession[], conflictsChanged: boolean): void {
    // Orbs render for every session resolved to a visible building, carrying
    // full identity for the hover tooltip. Lifecycle-state visuals (stale grey
    // / complete fade) are applied by AGT-005.
    scene.updateAgentPresence(
      sessions
        .filter((s) => s.projectPath)
        .map((s) => ({
          id: s.sessionId,
          projectPath: s.projectPath,
          name: s.name,
          agentType: s.agentType,
          state: s.state,
          action: s.action,
          tool: s.tool,
          file: s.file,
          lastPing: s.lastPing,
        })),
    );

    if (conflictsChanged) {
      // Only high/medium conflicts get a ring + material channel (info is
      // inspector-only). Collapse to top severity per building.
      const levels = new Map<string, 'high' | 'medium'>();
      for (const c of this.conflicts) {
        if (c.severity === 'info') continue;
        for (const path of c.projectPaths) {
          const prev = levels.get(path);
          if (!prev || (prev === 'medium' && c.severity === 'high')) levels.set(path, c.severity);
        }
      }
      scene.setConflicts([...levels].map(([path, severity]) => ({ path, severity })));
    }

    if (this.visualLayer === 'attention') {
      scene.setAttentionLens(this.attentionLensColors());
    }

    // Refresh agent-working-on edges only when the live set actually changed.
    if (this.agentEdgeSignature() !== this.lastAgentSig) {
      this.refreshEdges();
      if (this.interactionStore.getState().selectedPath) {
        this.updateConnectedPaths(this.interactionStore.getState().selectedPath);
      }
    }

    // Keep the inspector in sync — BOTH renders read the fleet. The project
    // view shows its Agents section; the city overview (nothing selected)
    // shows the fleet summary (AGT-009) and agent-derived Attention rows.
    // This call used to be gated on `this.selectedProject`, so the overview
    // was never invalidated by fleet changes and permanently kept whatever it
    // rendered before the first poll (i.e. no fleet summary at all). The
    // signature gate in updateInspector() keeps the unconditional call cheap.
    this.updateInspector();
  }

  private updateNeedsInput(sessions: readonly AgentSession[], agents: readonly AgentPresence[]): void {
    if (!this.plugin.agentFeaturesEnabled) {
      this.waitingIds = undefined;
      this.plugin.updateWaitingCount(0);
      return;
    }
    const { newlyWaiting, nextWaitingIds } = diffNeedsInput(this.waitingIds, sessions);
    this.waitingIds = nextWaitingIds;
    this.plugin.updateWaitingCount(nextWaitingIds.size);
    if (!this.settings.notifyOnNeedsInput) return;

    const messages = needsInputMessages(newlyWaiting, (session) => {
      const title = this.allProjects.find((project) => project.path === session.projectPath)?.title;
      const folder = session.checkoutPath || agents.find((agent) => agent.id === session.sessionId)?.project;
      return title || folder?.split(/[\\/]+/).filter(Boolean).pop() || 'Unknown project';
    });
    for (const message of messages) new Notice(message);
  }

  /** Handle Claude Code activity start */
  private onClaudeActivityStart(status: ActivityStatus): void {
    this.onClaudeActivityUpdate(status);
  }

  /** Handle Claude Code activity update */
  private onClaudeActivityUpdate(status: ActivityStatus): void {
    if (!this.sceneManager) return;
    const projectPath = this.resolveAgentProjectPath(status);
    if (projectPath && (projectPath !== this.activityStreamPath || !this.sceneManager.isStreaming())) {
      this.sceneManager.startStreaming(projectPath);
    } else if (!projectPath && this.activityStreamPath) {
      this.sceneManager.stopStreaming();
    }
    this.activityStreamPath = projectPath;
  }

  /** Handle Claude Code activity stop */
  private onClaudeActivityStop(): void {

    this.activityStreamPath = null;

    if (this.sceneManager) {
      this.sceneManager.stopStreaming();
    }
  }

  /** Show context menu for right-clicked building */
  /** Open a plain shell in the project dir (no agent) — TRI-006. */
  private async openTerminalForProject(project: ProjectData, projectPath: string): Promise<void> {
    const result = await TerminalLauncher.openShell(projectPath);
    new Notice(result.success ? `Opened terminal in ${project.title}` : `Failed to open terminal: ${result.message}`);
  }

  /** Add a research question to a project's frontmatter from the city — TRI-008. */
  private addQuestForProject(project: ProjectData): void {
    new TextInputModal(
      this.app,
      { title: `Add quest — ${project.title}`, label: 'Research question', placeholder: 'What do we still need to answer?', cta: 'Add quest' },
      (question) => {
        void this.persistQuest(project, question);
      },
    ).open();
  }

  private async persistQuest(project: ProjectData, question: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(project.path);
    if (!(file instanceof TFile)) {
      new Notice('Could not find the project note');
      return;
    }

    try {
      await this.app.fileManager.processFrontMatter(file, (frontmatter) => {
        // processFrontMatter hands back `any`; the file is the user's, so treat
        // whatever is under `questions:` as untrusted (it may be a bare string).
        const fm = frontmatter as Json;
        const existing = fm.questions;
        const questions: string[] = Array.isArray(existing)
          ? existing.map((q) => String(q))
          : (asString(existing) ? [asString(existing) as string] : []);
        questions.push(question);
        fm.questions = questions;
      });
      new Notice(`Quest added to ${project.title}`);
    } catch {
      new Notice('Could not add quest');
    }
  }

  /** Copy the resolved project directory to the clipboard — TRI-007. */
  private async copyProjectPath(projectPath: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(projectPath);
      new Notice('Path copied to clipboard');
    } catch {
      new Notice('Could not copy path');
    }
  }

  private showBuildingContextMenu(hit: RaycastHit, event: MouseEvent): void {
    const menu = new Menu();
    const project = hit.project;

    // May be null — the folder-dependent items handle that rather than silently
    // acting on the vault root.
    const projectPath = this.projectDirOf(project);
    // Vault mode / withheld consent promises "no local processes", so the items
    // that spawn one are omitted entirely rather than left to fail.
    const agentsOn = this.plugin.agentFeaturesEnabled;

    if (agentsOn) {
      if (this.addAgentLaunchItems(menu, (agent) => this.launchProjectChoice(project, agent))) {
        menu.addSeparator();
      }
      if (projectPath) {
        menu.addItem((item) => item.setTitle('Install hooks for this project')
          .onClick(() => this.manageProjectHooks(project, 'install')));
        menu.addItem((item) => item.setTitle('Remove agent hooks from this project')
          .onClick(() => this.manageProjectHooks(project, 'remove')));
      }
    }

    if (agentsOn) {
      menu.addItem((item) => {
        item
          .setTitle(projectPath ? 'Change project folder' : 'Set project folder…')
          .setIcon('folder-symlink')
          .onClick(() => this.promptForProjectDir(project));
      });
    }

    menu.addItem((item) => {
      item
        .setTitle('Inspect project')
        .setIcon('panel-right')
        .onClick(() => {
          this.selectProject(project);
        });
    });

    menu.addItem((item) => {
      item
        .setTitle('Move building')
        .setIcon('move')
        .onClick(() => {
          this.sceneManager?.enterBuildingMoveModeByPath(project.path);
        });
    });

    if (agentsOn) {
      menu.addItem((item) => {
        item
          .setTitle('Open folder')
          .setIcon('folder-open')
          .onClick(async () => {
            const dir = this.requireProjectDir(project);
            if (!dir) return;
            const result = await TerminalLauncher.openInExplorer(dir);
            if (result.success) {
              new Notice(`Opened ${project.title} folder`);
            } else {
              new Notice(`Failed to open folder: ${result.message}`);
            }
          });
      });

      menu.addItem((item) => {
        item
          .setTitle('Open terminal')
          .setIcon('square-terminal')
          .onClick(() => {
            const dir = this.requireProjectDir(project);
            if (dir) void this.openTerminalForProject(project, dir);
          });
      });
    }

    menu.addItem((item) => {
      item
        .setTitle('Copy path')
        .setIcon('copy')
        .onClick(() => {
          const dir = this.requireProjectDir(project);
          if (dir) void this.copyProjectPath(dir);
        });
    });

    menu.addItem((item) => {
      item
        .setTitle('Add quest')
        .setIcon('diamond')
        .onClick(() => this.addQuestForProject(project));
    });

    menu.addItem((item) => {
      item
        .setTitle('Trace impact')
        .setIcon('git-fork')
        .onClick(() => this.enterTraceImpact(project));
    });

    menu.addSeparator();

    menu.addItem((item) => {
      item
        .setTitle('Open note')
        .setIcon('file-text')
        .onClick(() => {
          void this.app.workspace.openLinkText(project.path, '', false);
        });
    });

    menu.addItem((item) => {
      item
        .setTitle('Focus camera')
        .setIcon('crosshair')
        .onClick(() => {
          if (project.position && this.sceneManager) {
            this.sceneManager.focusOnPosition(project.position);
            this.selectProject(project);
          }
        });
    });

    menu.showAtMouseEvent(event);
  }

  /**
   * Resolve a project's working directory, memoised per rebuild.
   *
   * Returns null when there isn't one. The old version ended with "…otherwise the
   * vault root", so a project note with no `projectDir` silently reported the
   * *vault's* Git branch/commits/dirty state, opened terminals in the vault, and
   * had agent context written into the vault itself. Rules live in
   * utils/projectPaths.ts.
   */
  private resolveProjectDirFor(project: ProjectData): ResolvedProjectDir | null {
    const cached = this.projectDirs.get(project.path);
    if (cached !== undefined) return cached;

    // Resolution itself stats directories outside the vault, so it belongs behind
    // the same consent gate as everything else that touches the wider filesystem.
    const base = this.plugin.agentFeaturesEnabled
      ? this.vaultBase ?? getVaultBasePath(this.app)
      : null;
    if (!base) {
      this.projectDirs.set(project.path, null);
      return null;
    }
    this.vaultBase = base;

    const resolved = resolveProjectDir(
      { notePath: project.path, projectDir: project.projectDir },
      {
        vaultBase: base,
        dirExists: isDirectory,
        isProjectRoot,
        isAbsolute: path.isAbsolute,
        join: path.join,
        dirname: path.dirname,
      },
    );

    this.projectDirs.set(project.path, resolved);
    return resolved;
  }

  /** Resolved directory path, or null when the project has none. */
  private projectDirOf(project: ProjectData): string | null {
    return this.resolveProjectDirFor(project)?.path ?? null;
  }

  private resolveAgentProjectPath(presence: SessionLocation): string | null {
    return this.plugin.agentFeaturesEnabled ? resolveAgentProjectPath(presence, this.conflictProjects) : null;
  }

  private async pickProjectForFolder(folder: string): Promise<void> {
    if (!this.plugin.agentFeaturesEnabled) return;
    const base = this.vaultBase ?? getVaultBasePath(this.app);
    const absolute = base ? path.resolve(base, folder) : folder;
    if (!path.isAbsolute(absolute) || !isDirectory(absolute)) {
      new Notice('Project folder not found.');
      return;
    }
    try {
      const projects = await this.parser.parseProjects(this.settings);
      if (!this.plugin.agentFeaturesEnabled) return;
      if (!projects.length) {
        new Notice('No project notes to attach to.');
        return;
      }
      new ProjectNotePicker(this.app, projects, (project) => this.attachProjectFolder(project, absolute)).open();
    } catch (error: unknown) {
      if (this.plugin.agentFeaturesEnabled) new Notice(`Could not list project notes: ${String(error)}`);
    }
  }

  private attachProjectFolder(project: ProjectData, folder: string): void {
    if (!this.plugin.agentFeaturesEnabled) return;
    const file = this.app.vault.getAbstractFileByPath(project.path);
    if (!(file instanceof TFile)) {
      new Notice('Could not find the project note.');
      return;
    }
    const current: unknown = this.app.metadataCache.getFileCache(file)?.frontmatter?.projectDir;
    const configured = asString(current);
    const base = this.vaultBase ?? getVaultBasePath(this.app);
    const previous = configured && base ? path.resolve(base, configured) : configured;
    const save = async () => {
      if (!this.plugin.agentFeaturesEnabled) return;
      try {
        await this.writeProjectDir(file, folder, { value: current });
        if (this.plugin.agentFeaturesEnabled) await this.rebuildAndFocusProject(file.path, folder, true);
      } catch (error: unknown) {
        if (this.plugin.agentFeaturesEnabled) new Notice(`Could not attach project folder: ${String(error)}`);
      }
    };
    if (current != null && current !== '' && (!previous || !samePath(previous, folder))) {
      new ConfirmModal(this.app, {
        title: 'Replace project folder?',
        body: `${project.title}: ${configured || 'current folder'} → ${folder}`,
        cta: 'Replace folder',
      }, () => { void save(); }).open();
    } else {
      void save();
    }
  }

  private async writeProjectDir(file: TFile, folder: string, expected?: { value: unknown }): Promise<void> {
    await this.app.fileManager.processFrontMatter(file, (frontmatter) => {
      const fm = frontmatter as Json;
      if (expected && fm.projectDir !== expected.value) {
        throw new Error('The project folder changed. Choose the project again.');
      }
      fm.projectDir = folder;
    });
    this.projectDirs.delete(file.path);
    this.gitCollector.invalidate();
  }

  /**
   * Directory for an action that genuinely needs one (launch agent, open
   * terminal, open folder). Explains the problem and offers to fix it rather than
   * quietly acting on the vault root.
   */
  private requireProjectDir(project: ProjectData): string | null {
    const dir = this.projectDirOf(project);
    if (dir) return dir;

    new Notice(`${project.title} has no project folder. Use “Set project folder…” first.`, 12000);
    return null;
  }

  /**
   * Ask for a project folder and write it to the note's `projectDir` frontmatter.
   *
   * Without this the only way to link a repo was to hand-author frontmatter, which
   * meant most projects never got Git data or a usable agent launch directory.
   */
  private async promptForProjectDir(project: ProjectData): Promise<void> {
    if (!this.plugin.agentFeaturesEnabled) return;
    const file = this.app.vault.getAbstractFileByPath(project.path);
    if (!(file instanceof TFile)) {
      new Notice('Could not find the project note.');
      return;
    }

    const suggestion = this.suggestProjectDir(project);

    new ProjectDirModal(this.app, project.title, suggestion, async (value) => {
      if (!this.plugin.agentFeaturesEnabled) return;
      const trimmed = value.trim();
      if (!trimmed) return;

      const base = this.vaultBase ?? getVaultBasePath(this.app);
      const absolute = base && !path.isAbsolute(trimmed) ? path.join(base, trimmed) : trimmed;
      if (!isDirectory(absolute)) {
        new Notice(`Not a folder: ${absolute}`);
        return;
      }

      await this.writeProjectDir(file, trimmed);
      new Notice(`${project.title} → ${trimmed}`);
      await this.refreshProjectData();
    }).open();
  }

  /**
   * Best guess for a project folder: the nearest Git repo at or above the note's
   * own folder, else the note's folder. Only used to prefill the prompt.
   */
  private suggestProjectDir(project: ProjectData): string {
    const base = this.vaultBase ?? getVaultBasePath(this.app);
    if (!base) return '';

    let cursor = path.join(base, path.dirname(project.path));
    for (let depth = 0; depth < 8; depth++) {
      if (isDirectory(cursor) && existsSync(path.join(cursor, '.git'))) return cursor;
      const next = path.dirname(cursor);
      if (next === cursor) break;
      cursor = next;
    }
    const noteFolder = path.join(base, path.dirname(project.path));
    return isDirectory(noteFolder) ? noteFolder : '';
  }

  /** Launch the configured agent for a project */
  private async launchProjectChoice(project: ProjectData, agent?: LaunchAgent): Promise<void> {
    if (!this.plugin.agentFeaturesEnabled) return;
    const dir = this.requireProjectDir(project);
    if (dir) await this.launchAgentForProject(project, dir, agent);
  }

  private async launchAgentForProject(project: ProjectData, projectPath: string, agent?: LaunchAgent): Promise<void> {
    if (!this.plugin.agentFeaturesEnabled) return;
    const { name: agentName, command: agentCommand } = agent ?? resolveDefaultAgent(this.settings);
    await this.plugin.projectHooks.offerOnLaunch(projectPath, project.path, agentCommand);
    if (!this.plugin.agentFeaturesEnabled) return;
    this.updateInspector(true);
    new Notice(`Launching ${agentName} for ${project.title}...`);

    // Trigger visual launch effect (dramatic pulse + data flow)
    if (this.sceneManager) {
      this.sceneManager.triggerLaunchEffect(project.path);
    }

    // Write agent context before launching
    const vaultPath = this.vaultBase ?? getVaultBasePath(this.app);
    if (vaultPath) {
      generateAgentContext(projectPath, vaultPath, {
        project,
        agentName,
        weather: project.gitActivity ?? null,
        memoryContextPath: project.memoryContextPath ?? null,
        heartbeat: heartbeatPaths(this.app),
      });
    }

    const result = await TerminalLauncher.launch({
      projectPath,
      command: agentCommand,
      projectName: project.title,
    });

    if (result.success) {
      new Notice(`Terminal launched for ${project.title}`);
    } else {
      new Notice(`Launch failed: ${result.message}`);
    }
  }

  /** Add neon HUD title at top center */
  /** Show context menu for right-clicked Neural Core orb */
  private showOrbContextMenu(event: MouseEvent): void {
    if (!this.plugin.agentFeaturesEnabled) return;

    const menu = new Menu();
    if (this.addAgentLaunchItems(menu, (agent) => this.launchAgentFromOrb(agent))) {
      menu.showAtMouseEvent(event);
    }
  }

  private addAgentLaunchItems(menu: Menu, launch: (agent: LaunchAgent) => Promise<void>): boolean {
    const choices = launchChoices(this.settings, this.detectedMap);
    for (const agent of choices) {
      menu.addItem((item) => {
        item.setTitle(`Launch ${agent.name}`).setIcon('terminal').onClick(() => launch(agent));
      });
    }
    return choices.length > 0;
  }

  /** Launch agent from orb — opens folder picker first */
  private async launchAgentFromOrb(agent: LaunchAgent): Promise<void> {
    await this.pickAgentFolder(`Select folder for ${agent.name}`, 'Launch', (folder) =>
      this.launchAgentInFolder(folder, agent),
    );
  }

  async commandNewProjectFromFolder(): Promise<void> {
    await this.pickAgentFolder('New project from folder', 'Create', (folder) =>
      this.createProjectFromFolder(folder, true),
    );
  }

  private async pickAgentFolder(title: string, button: string, onPick: (folder: string) => Promise<void>): Promise<void> {
    if (!this.plugin.agentFeaturesEnabled) return;

    const dialog = await this.getElectronDialog();
    if (!this.plugin.agentFeaturesEnabled) return;
    if (dialog) {
      let result: Awaited<ReturnType<DirectoryDialog['showOpenDialog']>> | undefined;
      try {
        result = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'], title });
      } catch {
        // Fall back to typed input if the native dialog is unavailable.
      }
      if (result) {
        const folder = result.filePaths?.[0];
        if (this.plugin.agentFeaturesEnabled && !result.canceled && folder) await onPick(folder);
        return;
      }
    }

    if (!this.plugin.agentFeaturesEnabled) return;
    new FolderInputModal(this.app, (folder) => { void onPick(folder); }, {
      title, button, canSubmit: () => this.plugin.agentFeaturesEnabled,
    }).open();
  }

  /** Try to get Electron's dialog API, or null if unavailable */
  private async getElectronDialog(): Promise<DirectoryDialog | null> {
    try {
      // Modern Electron (Obsidian 1.5+): @electron/remote
      const remote = await import('@electron/remote');
      if (remote.dialog) return remote.dialog;
    } catch { /* not available */ }

    try {
      // Legacy Electron: electron.remote
      const electron = await import('electron');
      if (electron.remote?.dialog) return electron.remote.dialog;
    } catch { /* not available */ }

    return null;
  }

  /** Shared launch logic for folder-based agent launch */
  private async launchAgentInFolder(folderPath: string, agent?: LaunchAgent): Promise<void> {
    if (!this.plugin.agentFeaturesEnabled) return;
    const { name: agentName, command: agentCommand } = agent ?? resolveDefaultAgent(this.settings);
    const project = this.allProjects.find((candidate) => {
      const dir = this.projectDirOf(candidate);
      return dir && samePath(dir, folderPath);
    });
    if (project) {
      await this.plugin.projectHooks.offerOnLaunch(folderPath, project.path, agentCommand);
      if (!this.plugin.agentFeaturesEnabled) return;
      this.updateInspector(true);
    }
    const projectName = path.basename(folderPath);
    new Notice(`Launching ${agentName} in ${projectName}...`);

    // Write agent context before launching
    const vaultPath = this.vaultBase ?? getVaultBasePath(this.app);
    if (vaultPath) {
      generateAgentContext(folderPath, vaultPath, { agentName, heartbeat: heartbeatPaths(this.app) });
    }

    const launchResult = await TerminalLauncher.launch({
      projectPath: folderPath,
      command: agentCommand,
      projectName,
    });

    if (launchResult.success) {
      new Notice(`Terminal launched in ${projectName}`);
    } else {
      new Notice(`Launch failed: ${launchResult.message}`);
    }
  }
}

/**
 * Simple modal that prompts the user for a folder path.
 * Used as fallback when Electron's native folder picker is unavailable.
 */
/**
 * Prompt for a project folder, prefilled with a best guess. Writes to the note's
 * `projectDir` frontmatter — the field that unlocks Git signals, terminal launches,
 * and dependency scanning for that project.
 */
class ProjectDirModal extends Modal {
  private value: string;
  private projectTitle: string;
  private onSubmit: (value: string) => void | Promise<void>;

  constructor(
    app: App,
    projectTitle: string,
    suggestion: string,
    onSubmit: (value: string) => void | Promise<void>,
  ) {
    super(app);
    this.projectTitle = projectTitle;
    this.value = suggestion;
    this.onSubmit = onSubmit;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl('h3', { text: 'Set project folder' });
    contentEl.createEl('p', {
      text:
        `Which folder on disk does "${this.projectTitle}" live in? ` +
        'This is written to the note as projectDir, and enables Git signals, ' +
        'agent launches, and dependency detection.',
    });

    new Setting(contentEl)
      .setName('Folder path')
      .setDesc('Absolute, or relative to the vault.')
      .addText((text) => {
        text.setPlaceholder('C:/code/my-project');
        text.setValue(this.value);
        text.onChange((v) => { this.value = v; });
        text.inputEl.addEventListener('keydown', (e: KeyboardEvent) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            this.submit();
          }
        });
        window.setTimeout(() => text.inputEl.focus(), 0);
      });

    new Setting(contentEl).addButton((btn) =>
      btn.setButtonText('Save').setCta().onClick(() => this.submit()),
    );
  }

  private submit(): void {
    const trimmed = this.value.trim();
    if (!trimmed) {
      new Notice('Enter a folder path');
      return;
    }
    this.close();
    void this.onSubmit(trimmed);
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

class FolderInputModal extends Modal {
  private onSubmit: (path: string) => void;
  private inputValue = '';

  constructor(
    app: App,
    onSubmit: (path: string) => void,
    private options: { title: string; button: string; canSubmit?: () => boolean },
  ) {
    super(app);
    this.onSubmit = onSubmit;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.createEl('h3', { text: this.options.title });
    contentEl.createEl('p', { text: 'Enter the project folder path:' });

    new Setting(contentEl)
      .setName('Folder path')
      .addText((text) => {
        text.setPlaceholder(this.options.canSubmit ? '/path/to/project' : 'Projects/my-project');
        text.onChange((value) => { this.inputValue = value; });
        // Submit on Enter key
        text.inputEl.addEventListener('keydown', (e: KeyboardEvent) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            this.submit();
          }
        });
      });

    new Setting(contentEl)
      .addButton((btn) => {
        btn.setButtonText(this.options.button)
          .setCta()
          .onClick(() => this.submit());
      });
  }

  private submit(): void {
    if (this.options.canSubmit && !this.options.canSubmit()) {
      this.close();
      return;
    }
    const trimmed = this.inputValue.trim();
    if (!trimmed) {
      new Notice('Please enter a folder path');
      return;
    }
    if (this.options.canSubmit && !isDirectory(trimmed)) {
      new Notice('Project folder not found.');
      return;
    }
    this.close();
    this.onSubmit(trimmed);
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/** Yes/no confirmation (UX-001). `minAppVersion` predates Obsidian's own one. */
class ConfirmModal extends Modal {
  constructor(
    app: App,
    private opts: { title: string; body: string; cta: string },
    private onConfirm: () => void,
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.createEl('h3', { text: this.opts.title });
    contentEl.createEl('p', { text: this.opts.body });
    new Setting(contentEl)
      .addButton((btn) => btn.setButtonText('Cancel').onClick(() => this.close()))
      .addButton((btn) => btn.setButtonText(this.opts.cta).setCta().onClick(() => {
        this.close();
        this.onConfirm();
      }));
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/** Generic single-line text prompt (used for Add Quest — TRI-008). */
class TextInputModal extends Modal {
  private inputValue = '';
  constructor(
    app: App,
    private opts: { title: string; label: string; placeholder: string; cta: string },
    private onSubmit: (value: string) => void,
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.createEl('h3', { text: this.opts.title });
    new Setting(contentEl)
      .setName(this.opts.label)
      .addText((text) => {
        text.setPlaceholder(this.opts.placeholder);
        text.onChange((v) => { this.inputValue = v; });
        text.inputEl.addEventListener('keydown', (e: KeyboardEvent) => {
          if (e.key === 'Enter') { e.preventDefault(); this.submit(); }
        });
        window.setTimeout(() => text.inputEl.focus(), 0);
      });
    new Setting(contentEl).addButton((btn) => {
      btn.setButtonText(this.opts.cta).setCta().onClick(() => this.submit());
    });
  }

  private submit(): void {
    const trimmed = this.inputValue.trim();
    if (!trimmed) { new Notice('Please enter some text'); return; }
    this.close();
    this.onSubmit(trimmed);
  }

  onClose(): void {
    this.contentEl.empty();
  }
}


