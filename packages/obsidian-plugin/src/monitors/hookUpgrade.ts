import type { AgentSession } from './AgentRegistry';
import { CURRENT_HOOK_SCHEMA } from '../utils/hookConfigVersion';

export function needsHookUpgrade(sessions: readonly AgentSession[]): boolean {
  return sessions.some((session) =>
    session.connection === 'fresh' &&
    session.state !== 'complete' && session.state !== 'failed' &&
    ((session.hookSchema !== undefined && session.hookSchema < CURRENT_HOOK_SCHEMA) ||
      (session.writer === undefined && session.agentType === 'claude')),
  );
}
