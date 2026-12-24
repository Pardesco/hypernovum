/**
 * City HUD building blocks: lit-window meters, the crew roster, and the order
 * in which "Next" visits agents. The model functions are pure and tested; the
 * render functions only build DOM.
 */

import { setIcon } from 'obsidian';
import { agentStateLabel } from '@hypernovum/core';
import type { AgentSession, AgentState } from '../monitors/AgentRegistry';
import { reviewAgeFor } from '../monitors/reviewQueue';
import { folderBasename } from '../monitors/sessionMatch';
import { KNOWN_AGENTS } from '../utils/agentRoster';

const CREW_LIMIT = 12;
const ENDED_LIMIT = 3;

/** States that stop an agent until the user acts, most urgent first. */
const NEEDS_USER: readonly AgentState[] = ['waiting', 'blocked', 'failed', 'idle'];
const ENDED: readonly AgentState[] = ['complete', 'disconnected'];

/** Crew colors group the lifecycle states into what the user should do about them. */
export type CrewTone = 'alert' | 'danger' | 'ready' | 'working' | 'quiet';

export function crewTone(state: AgentState): CrewTone {
  if (state === 'waiting') return 'alert';
  if (state === 'blocked' || state === 'failed') return 'danger';
  if (state === 'idle') return 'ready';
  if (state === 'stale' || ENDED.includes(state)) return 'quiet';
  return 'working';
}

function crewStatus(state: AgentState): string {
  if (state === 'stale') return 'No recent signal';
  if (state === 'complete') return 'Ended, check the result';
  // The shared label carries an instruction after the dash; the card has no room for it.
  const label = agentStateLabel(state).split(' - ')[0];
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function rank(state: AgentState): number {
  const need = NEEDS_USER.indexOf(state);
  if (state === 'idle') return 5; // Finished turns wait behind agents still at work.
  if (need >= 0) return need;
  if (ENDED.includes(state)) return 7;
  return state === 'stale' ? 6 : 4;
}

export interface CrewUnit {
  id: string;
  name: string;
  agentType?: string;
  tone: CrewTone;
  status: string;
  place: string;
  detail: string;
  projectPath: string | null;
  /** Set only when the session belongs to no project and its folder is known. */
  folder: string | null;
}

export interface CrewModel {
  units: CrewUnit[];
  more: number;
}

export function buildCrew(
  sessions: readonly AgentSession[], now: number, titleOf: (projectPath: string) => string,
): CrewModel {
  const since = (s: AgentSession) => s.stateSince ?? s.lastPing;
  const sorted = [...sessions].sort((a, b) =>
    rank(a.state) - rank(b.state) ||
    // Longest wait first; most recently ended first.
    (ENDED.includes(a.state) ? since(b) - since(a) : since(a) - since(b)) ||
    a.sessionId.localeCompare(b.sessionId));

  let ended = 0;
  const shown = sorted.filter((s) => !ENDED.includes(s.state) || ++ended <= ENDED_LIMIT).slice(0, CREW_LIMIT);
  return {
    units: shown.map((s) => {
      const age = reviewAgeFor(s, now);
      const tone = crewTone(s.state);
      const file = s.file ? s.file.split(/[\\/]/).pop() ?? '' : '';
      const folder = s.projectPath ? null : s.checkoutPath || null;
      return {
        id: s.sessionId,
        name: s.name,
        agentType: s.agentType,
        tone,
        status: `${crewStatus(s.state)}${age ? `, ${age}` : ''}`,
        place: s.projectPath ? titleOf(s.projectPath)
          : folder ? folderBasename(folder) || folder : 'Unknown folder',
        detail: tone === 'working' ? [s.action ?? '', file].filter(Boolean).join(' ') : '',
        projectPath: s.projectPath,
        folder,
      };
    }),
    more: sessions.length - shown.length,
  };
}

/** Sessions "Next" steps through: agents that stopped for the user and have a building. */
export function needsUserQueue(sessions: readonly AgentSession[]): AgentSession[] {
  return sessions
    .filter((s) => s.projectPath && NEEDS_USER.includes(s.state))
    .sort((a, b) =>
      NEEDS_USER.indexOf(a.state) - NEEDS_USER.indexOf(b.state) ||
      (a.stateSince ?? a.lastPing) - (b.stateSince ?? b.lastPing));
}

/** The session after `currentId`, wrapping; the first when it is no longer queued. */
export function nextNeedingUser(sessions: readonly AgentSession[], currentId: string | null): AgentSession | null {
  const queue = needsUserQueue(sessions);
  if (queue.length === 0) return null;
  return queue[(queue.findIndex((s) => s.sessionId === currentId) + 1) % queue.length];
}

export function nextLabel(sessions: readonly AgentSession[]): { text: string; urgent: boolean; count: number } {
  const queue = needsUserQueue(sessions);
  const stopped = queue.filter((s) => s.state !== 'idle').length;
  if (stopped > 0) return { text: `${stopped} need${stopped === 1 ? 's' : ''} you`, urgent: true, count: queue.length };
  if (queue.length > 0) return { text: `${queue.length} ready for you`, urgent: false, count: queue.length };
  return { text: 'Nobody waiting', urgent: false, count: 0 };
}

export function litWindows(done: number, total: number, cells: number): number {
  if (total <= 0 || done <= 0) return 0;
  if (done >= total) return cells;
  // Partial progress always shows at least one lit and one dark window.
  return Math.min(cells - 1, Math.max(1, Math.round((done / total) * cells)));
}

/** Progress as a row of building windows, lit from the left. */
export function renderWindows(parent: HTMLElement, done: number, total: number, label: string, cells = 12): HTMLElement {
  const strip = parent.createDiv({
    cls: 'hv-windows',
    attr: { role: 'img', 'aria-label': `${label}: ${done} of ${total}` },
  });
  const lit = litWindows(done, total, cells);
  for (let i = 0; i < cells; i++) strip.createSpan({ cls: i < lit ? 'is-lit' : '' });
  return strip;
}

/** Button with an icon and a visible label. */
export function iconButton(parent: HTMLElement, icon: string, label: string, cls = ''): HTMLButtonElement {
  const button = parent.createEl('button', { cls: `hv-btn ${cls}`.trim(), attr: { type: 'button' } });
  setIcon(button.createSpan({ cls: 'hv-icon', attr: { 'aria-hidden': 'true' } }), icon);
  button.createSpan({ cls: 'hv-btn-label', text: label });
  return button;
}

export interface CrewHandlers {
  focus(unit: CrewUnit): void;
  createProject(folder: string): void;
  attachFolder(folder: string): void;
}

export function renderCrew(parent: HTMLElement, model: CrewModel, handlers: CrewHandlers): void {
  if (model.units.length === 0) {
    parent.createDiv({ cls: 'hv-empty', text: 'No agents running. Select a building and launch one.' });
    return;
  }
  for (const unit of model.units) {
    const card = parent.createDiv({ cls: `hv-unit tone-${unit.tone}` });
    const agent = KNOWN_AGENTS.find((known) => known.id === unit.agentType);
    const main = card.createEl('button', {
      cls: 'hv-unit-main',
      attr: { type: 'button', 'data-list-action': JSON.stringify(['unit', unit.id]) },
    });
    main.disabled = !unit.projectPath;
    const badge = main.createSpan({
      cls: 'hv-unit-badge', text: agent?.icon ?? (unit.name.charAt(0).toUpperCase() || '?'),
      attr: { 'aria-hidden': 'true' },
    });
    badge.setCssProps({ '--hv-agent': agent?.color ?? '#cc5de8' });
    const body = main.createSpan({ cls: 'hv-unit-body' });
    body.createSpan({ cls: 'hv-unit-place', text: unit.place });
    body.createSpan({ cls: 'hv-unit-name', text: unit.name });
    body.createSpan({ cls: 'hv-unit-status', text: unit.status });
    if (unit.detail) body.createSpan({ cls: 'hv-unit-detail', text: unit.detail });
    main.title = unit.folder ?? (unit.projectPath ? `Go to ${unit.place}` : unit.place);
    main.addEventListener('click', () => handlers.focus(unit));

    const { folder } = unit;
    if (!folder) continue;
    const actions = card.createDiv({ cls: 'hv-unit-actions' });
    const action = (label: string, key: string, run: () => void) => {
      actions.createEl('button', {
        cls: 'hv-btn', text: label,
        attr: { type: 'button', 'data-list-action': JSON.stringify([key, unit.id]) },
      }).addEventListener('click', run);
    };
    action('Make this a building', 'create', () => handlers.createProject(folder));
    action('Attach to a project', 'attach', () => handlers.attachFolder(folder));
  }
  if (model.more > 0) parent.createDiv({ cls: 'hv-empty', text: `${model.more} more` });
}
