import type { AgentSession } from './AgentRegistry';

const UNASSIGNED_LIMIT = 6;
const INACTIVE_STATES = new Set(['complete', 'failed', 'stale', 'disconnected']);

export function unassignedAgentsFor(sessions: readonly AgentSession[]): {
  rows: AgentSession[];
  more: number;
} {
  const unassigned = sessions.filter((s) => !s.projectPath && !INACTIVE_STATES.has(s.state));
  return {
    rows: unassigned.slice(0, UNASSIGNED_LIMIT),
    more: Math.max(0, unassigned.length - UNASSIGNED_LIMIT),
  };
}

/** Only values displayed by the row or captured by its actions. */
export function unassignedAgentRowKey(session: AgentSession): string {
  return JSON.stringify([session.sessionId, session.name, session.state, session.checkoutPath ?? '']);
}
