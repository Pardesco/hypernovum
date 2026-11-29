import { Notice } from 'obsidian';
import * as path from 'path';
import type HypernovumPlugin from '../main';
import { ProjectHooksModal, type HookChoice } from '../modals/ProjectHooksModal';
import { gitExec } from '../monitors/GitActivityCollector';
import { heartbeatPaths, installHeartbeatScript } from './HeartbeatInstaller';
import { probeCommand } from './commandProbe';
import { CURRENT_HOOK_SCHEMA } from './hookConfigVersion';
import { hasOurHooks } from './hookMerge';
import {
  PROJECT_HOOKS, isHookAgent, previewProjectHooks, readProjectHooks, writeProjectHooks,
  type HookAgent, type HookOperation,
} from './projectHookFiles';

type HookStatus = 'installed' | 'out of date' | 'not installed' | 'unavailable';

export class ProjectHookInstaller {
  private readonly statusCache = new Map<string, Partial<Record<HookAgent, HookStatus>>>();
  private nodeAvailable?: Promise<boolean | undefined>;

  constructor(private readonly plugin: HypernovumPlugin) {}

  status(projectDir: string, agents: HookAgent[]): HookStatus {
    if (!this.plugin.agentFeaturesEnabled) return 'unavailable';
    const cached = this.statusCache.get(projectDir) ?? {};
    for (const agent of agents) {
      cached[agent] ??= this.readStatus(projectDir, agent);
    }
    this.statusCache.set(projectDir, cached);
    const statuses = agents.map((agent) => cached[agent]);
    if (statuses.includes('out of date')) return 'out of date';
    if (statuses.includes('installed')) return 'installed';
    return statuses.includes('unavailable') ? 'unavailable' : 'not installed';
  }

  private readStatus(projectDir: string, agent: HookAgent): HookStatus {
    try {
      const { present, schema } = hasOurHooks(readProjectHooks(projectDir, agent).before);
      if (!present) return 'not installed';
      return schema !== null && schema >= CURRENT_HOOK_SCHEMA ? 'installed' : 'out of date';
    } catch {
      return 'unavailable';
    }
  }

  async offerOnLaunch(projectDir: string, notePath: string, command: string): Promise<void> {
    if (!this.plugin.agentFeaturesEnabled || !isHookAgent(command)) return;
    if (this.plugin.settings.hookOfferDismissedProjects?.includes(notePath)) return;
    if (this.readStatus(projectDir, command) !== 'not installed') return;
    await this.run(projectDir, 'install', [command], notePath);
  }

  async run(projectDir: string, operation: HookOperation, agents: HookAgent[], notePath?: string): Promise<void> {
    let stale = false;
    const installing = operation === 'install';
    try {
      while (this.plugin.agentFeaturesEnabled) {
        const node = installing ? (this.nodeAvailable ??= probeCommand('node')) : Promise.resolve(true);
        const paths = heartbeatPaths(this.plugin.app);
        const previews = await Promise.all(agents.map(async (agent) => {
          const preview = previewProjectHooks(projectDir, agent, operation, paths);
          if (preview.result.ok && preview.result.changed) {
            const root = path.dirname(path.dirname(preview.target));
            preview.tracked = (await gitExec(root, ['ls-files', '--error-unmatch', '--', PROJECT_HOOKS[agent].file])) !== null;
          }
          return preview;
        }));
        const nodeAvailable = (await node) === true;
        if (!this.plugin.agentFeaturesEnabled) return;
        const choice = await new Promise<HookChoice>((resolve) => {
          new ProjectHooksModal(this.plugin.app, previews, operation, nodeAvailable, !!notePath, stale, resolve).open();
        });
        if (!this.plugin.agentFeaturesEnabled || choice === 'cancel') return;
        if (choice === 'dismiss') {
          if (notePath) {
            this.plugin.settings.hookOfferDismissedProjects = [
              ...new Set([...(this.plugin.settings.hookOfferDismissedProjects ?? []), notePath]),
            ];
            await this.plugin.saveSettings();
          }
          return;
        }
        if (installing) {
          if (!nodeAvailable) return;
          await installHeartbeatScript(this.plugin.app);
        }
        if (!this.plugin.agentFeaturesEnabled) return;
        this.statusCache.delete(projectDir);
        if (writeProjectHooks(projectDir, choice) === 'written') {
          new Notice(installing ? 'Project hooks installed.' : 'Project hooks removed.');
          return;
        }
        stale = true;
        agents = [choice.agent, ...agents.filter((agent) => agent !== choice.agent)];
      }
    } catch (error) {
      if (this.plugin.agentFeaturesEnabled) {
        new Notice(`Could not change project hooks. ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}
