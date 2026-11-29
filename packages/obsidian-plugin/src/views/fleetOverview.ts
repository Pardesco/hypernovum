import { agentStateLabel } from '@hypernovum/core';
import type { AgentSession } from '../monitors/AgentRegistry';
import { reviewAgeFor, reviewQueueFor } from '../monitors/reviewQueue';
import { folderBasename } from '../monitors/sessionMatch';
import { unassignedAgentsFor } from '../monitors/unassignedAgents';

const REVIEW_LIMIT = 8;

interface FleetRow {
  id: string;
  label: string;
  projectPath: string | null;
  folder?: string | null;
}

export function buildFleetOverview(sessions: readonly AgentSession[], now: number, agentsEnabled: boolean) {
  const row = (session: AgentSession, age = ''): FleetRow => ({
    id: session.sessionId,
    label: `${session.name}: ${agentStateLabel(session.state)}${age ? ` · ${age}` : ''}`,
    projectPath: session.projectPath,
    folder: agentsEnabled && !session.projectPath ? session.checkoutPath : undefined,
  });
  const review = reviewQueueFor(sessions);
  const unassigned = unassignedAgentsFor(agentsEnabled ? sessions : []);
  return {
    review: review.slice(0, REVIEW_LIMIT).map((session) => row(session, reviewAgeFor(session, now))),
    reviewMore: Math.max(0, review.length - REVIEW_LIMIT),
    unassigned: unassigned.rows.map((session) => row(session)),
    unassignedMore: unassigned.more,
  };
}

export type FleetOverview = ReturnType<typeof buildFleetOverview>;

interface FleetHandlers {
  openProject(path: string): void;
  createProject(folder: string): void;
  attachFolder(folder: string): void;
}

export function renderFleetOverview(parent: HTMLElement, model: FleetOverview, handlers: FleetHandlers): void {
  const section = (key: string, title: string, rows: FleetRow[], more: string) => {
    if (!rows.length) return;
    const group = parent.createDiv({
      cls: 'inspector-section',
      attr: {
        'data-fleet-section': key, 'data-list-action': key,
        tabindex: '-1', 'aria-label': title, role: 'region',
      },
    });
    group.createSpan({ cls: 'section-label', text: title });
    for (const row of rows) {
      const attr = (action: string) => ({ type: 'button', 'data-list-action': JSON.stringify([key, row.id, action]) });
      const { projectPath, folder } = row;
      if (projectPath) {
        const button = group.createEl('button', { cls: 'dep-row', attr: attr('open') });
        button.createSpan({ text: row.label });
        button.addEventListener('click', () => handlers.openProject(projectPath));
        continue;
      }
      const item = group.createDiv({ cls: 'unassigned-agent-row' });
      item.createDiv({ text: row.label });
      item.createDiv({
        text: folder ? folderBasename(folder) || folder : 'unknown folder',
        attr: folder ? { title: folder } : undefined,
      });
      if (!folder) continue;
      const actions = item.createDiv({ cls: 'inspector-actions' });
      actions.createEl('button', { text: 'Make this a building', attr: attr('create') })
        .addEventListener('click', () => handlers.createProject(folder));
      actions.createEl('button', { text: 'Attach to existing project', attr: attr('attach') })
        .addEventListener('click', () => handlers.attachFolder(folder));
    }
    if (more) group.createDiv({ text: more });
  };

  section('review', 'Review and decisions', model.review, model.reviewMore ? `${model.reviewMore} more sessions need review` : '');
  section('unassigned', 'Unassigned agents', model.unassigned, model.unassignedMore ? `+${model.unassignedMore} more` : '');
}
