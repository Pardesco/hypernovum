import { describe, expect, it } from 'vitest';
import { AgentRegistry } from '../src/monitors/AgentRegistry';
import { formatReviewAge, reviewAgeFor, reviewQueueFor } from '../src/monitors/reviewQueue';

const MINUTE = 60_000;
const now = 1_000_000_000;

describe('review queue', () => {
  it('orders by state and then by when the session entered that state', () => {
    const fleet = [
      { id: 'recent', state: 'waiting', lastPing: now },
      { id: 'idle', state: 'idle', lastPing: now - 120 * MINUTE },
      { id: 'ended', state: 'complete', lastPing: now - 200 * MINUTE },
      { id: 'editing', state: 'editing', lastPing: now },
      { id: 'blocked', state: 'blocked', lastPing: now - MINUTE },
      { id: 'old', state: 'waiting', lastPing: now - 12 * MINUTE },
    ].map((presence) => ({ ...presence, project: null, action: null, writer: 3, active: true }));
    const registry = new AgentRegistry(() => null);
    registry.update(fleet, now);
    const sessions = registry.update(fleet.map((p) => p.id === 'old' ? { ...p, lastPing: now } : p), now);
    const queue = reviewQueueFor(sessions);
    expect(queue.map((s) => s.sessionId)).toEqual(['old', 'recent', 'blocked', 'idle', 'ended']);
    expect(queue.map((s) => reviewAgeFor(s, now))).toEqual(['12 min', '0 min', '', '2 h', '']);
    expect(sessions.map((s) => s.sessionId)).toEqual(fleet.map((p) => p.id));
  });

  it.each([
    [-1, '0 min'],
    [MINUTE - 1, '0 min'],
    [MINUTE, '1 min'],
    [60 * MINUTE - 1, '59 min'],
    [60 * MINUTE, '1 h'],
    [120 * MINUTE - 1, '1 h'],
    [120 * MINUTE, '2 h'],
  ])('formats an age of %d ms as %s', (age, label) => {
    expect(formatReviewAge(now - age, now)).toBe(label);
  });
});
