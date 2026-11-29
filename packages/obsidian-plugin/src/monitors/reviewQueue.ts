import { waitingMinutes, type AgentSession } from './AgentRegistry';

const REVIEW_ORDER = ['waiting', 'blocked', 'idle', 'complete'];

function stateSince(session: AgentSession): number {
  return session.stateSince ?? session.lastPing;
}

export function reviewQueueFor(sessions: readonly AgentSession[]): AgentSession[] {
  return sessions
    .filter((session) => REVIEW_ORDER.includes(session.state))
    .sort((a, b) =>
      REVIEW_ORDER.indexOf(a.state) - REVIEW_ORDER.indexOf(b.state) ||
      stateSince(a) - stateSince(b),
    );
}

/** The display string is also the age bucket used by the inspector signature. */
export function formatReviewAge(since: number, now: number): string {
  const minutes = waitingMinutes(since, now);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h`;
}

export function reviewAgeFor(session: AgentSession, now: number): string {
  return session.state === 'waiting' || session.state === 'idle'
    ? formatReviewAge(stateSince(session), now)
    : '';
}
