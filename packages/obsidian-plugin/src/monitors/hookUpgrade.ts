import type { AgentSession } from './AgentRegistry';

export const CURRENT_HOOK_SCHEMA = 2;

export function needsHookUpgrade(sessions: readonly AgentSession[]): boolean {
  return sessions.some((session) =>
    // Legacy snapshots have no hook-source marker. The generated Claude config
    // supplies this agent type, whereas generic manual pings do not.
    session.agentType === 'claude' &&
    session.connection === 'fresh' &&
    session.state !== 'complete' && session.state !== 'failed' &&
    (session.hookSchema ?? 0) < CURRENT_HOOK_SCHEMA,
  );
}
