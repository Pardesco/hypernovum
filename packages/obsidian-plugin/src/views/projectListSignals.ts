import { agentStateLabel, orbVisualForState } from '@hypernovum/core';
import type { AgentSession, AgentState } from '../monitors/AgentRegistry';
import { topWarningPerProject, type WarningItem } from '../monitors/WarningAggregator';
import type { ListBadge } from './projectList';

// Put requests and failures ahead of ordinary work, and retained history last.
const URGENCY: Partial<Record<AgentState, number>> = {
  waiting: 0, failed: 1, blocked: 1, idle: 2, complete: 4, stale: 5, disconnected: 5,
};

export function projectListBadges(
  sessions: readonly AgentSession[],
  warnings: WarningItem[],
): ReadonlyMap<string, readonly ListBadge[]> {
  const agents = new Map<string, { count: number; state: AgentState }>();
  for (const { projectPath, state } of sessions) {
    if (!projectPath) continue;
    const current = agents.get(projectPath);
    const urgent = !current || (URGENCY[state] ?? 3) < (URGENCY[current.state] ?? 3);
    agents.set(projectPath, { count: (current?.count ?? 0) + 1, state: urgent ? state : current.state });
  }
  const badges = new Map<string, ListBadge[]>();
  for (const [path, { count, state }] of agents) {
    const { color } = orbVisualForState(state);
    badges.set(path, [{
      text: `${count} agent${count === 1 ? '' : 's'} · ${agentStateLabel(state)}`,
      color: color === 'hue' ? 'var(--text-accent)' : `#${color.toString(16).padStart(6, '0')}`,
    }]);
  }
  // The shared helper preserves separate quoting repairs. Its severity ordering
  // lets the first warning per rendered path win even when a repair is present.
  const warned = new Set<string>();
  for (const warning of topWarningPerProject(warnings)) {
    const path = warning.projectPath;
    if (!path || warned.has(path)) continue;
    warned.add(path);
    const existing = badges.get(path) ?? [];
    existing.push({ text: warning.message, severity: warning.severity });
    badges.set(path, existing);
  }
  return badges;
}
