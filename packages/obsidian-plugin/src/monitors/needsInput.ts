import type { AgentSession } from './AgentRegistry';

/** An undefined prior set seeds the first poll without announcing old requests. */
export function diffNeedsInput(
  prevWaitingIds: ReadonlySet<string> | undefined,
  sessions: readonly AgentSession[],
): { newlyWaiting: AgentSession[]; nextWaitingIds: Set<string> } {
  const nextWaitingIds = new Set<string>();
  const newlyWaiting: AgentSession[] = [];
  for (const session of sessions) {
    const id = session.sessionId;
    if (session.state !== 'waiting' || nextWaitingIds.has(id)) continue;
    nextWaitingIds.add(id);
    if (prevWaitingIds && !prevWaitingIds.has(id)) newlyWaiting.push(session);
  }
  return { newlyWaiting, nextWaitingIds };
}

export function needsInputMessages(
  sessions: readonly AgentSession[],
  projectName: (session: AgentSession) => string,
): string[] {
  if (sessions.length > 3) return [`${sessions.length} agents need input`];
  return sessions.map((session) => `${session.name} needs input - ${projectName(session)}`);
}
