import { describe, expect, it, vi } from 'vitest';

vi.mock('obsidian', () => ({ setIcon: () => {} }));

import type { AgentSession, AgentState } from '../src/monitors/AgentRegistry';
import { buildCrew, crewTone, litWindows, needsUserQueue, nextLabel, nextNeedingUser } from '../src/views/gameHud';

const session = (sessionId: string, state: AgentState, over: Partial<AgentSession> = {}): AgentSession => ({
  sessionId, name: sessionId, state, projectPath: 'App.md', action: null,
  filesTouched: new Map(), sessionStart: 0, lastPing: 0, ...over,
});

describe('next agent', () => {
  const fleet = [
    session('working', 'editing'), session('idle', 'idle'),
    session('late', 'waiting', { stateSince: 20 }), session('early', 'waiting', { stateSince: 10 }),
    session('blocked', 'blocked'), session('homeless', 'waiting', { projectPath: null }),
  ];

  it('queues stopped agents with a building, most urgent and longest waiting first', () => {
    expect(needsUserQueue(fleet).map((s) => s.sessionId)).toEqual(['early', 'late', 'blocked', 'idle']);
  });

  it('walks the queue, wraps, and restarts when the last visited agent has moved on', () => {
    expect(nextNeedingUser(fleet, null)?.sessionId).toBe('early');
    expect(nextNeedingUser(fleet, 'early')?.sessionId).toBe('late');
    expect(nextNeedingUser(fleet, 'idle')?.sessionId).toBe('early');
    expect(nextNeedingUser(fleet, 'working')?.sessionId).toBe('early');
    expect(nextNeedingUser([session('working', 'editing')], null)).toBeNull();
  });

  it('separates agents that are stopped from finished turns', () => {
    expect(nextLabel(fleet)).toEqual({ text: '3 need you', urgent: true, count: 4 });
    expect(nextLabel([session('a', 'waiting')]).text).toBe('1 needs you');
    expect(nextLabel([session('a', 'idle')])).toEqual({ text: '1 ready for you', urgent: false, count: 1 });
    expect(nextLabel([session('a', 'editing')])).toEqual({ text: 'Nobody waiting', urgent: false, count: 0 });
  });
});

describe('crew', () => {
  it('caps ended sessions, keeps the newest, and counts the rest', () => {
    const ended = Array.from({ length: 6 }, (_, i) => session(`end-${i}`, 'complete', { lastPing: i }));
    const crew = buildCrew([...ended, session('now', 'editing')], 0, () => 'App');
    expect(crew.units.map((u) => u.id)).toEqual(['now', 'end-5', 'end-4', 'end-3']);
    expect(crew.more).toBe(3);
  });

  it('never presents an ended or silent session as working', () => {
    for (const state of ['complete', 'disconnected', 'stale'] as const) expect(crewTone(state)).toBe('quiet');
    const [unit] = buildCrew([session('x', 'stale', { action: 'Edit' })], 0, () => 'App').units;
    expect(unit).toMatchObject({ status: 'No recent signal', detail: '' });
  });

  it('offers the folder only for sessions without a project', () => {
    const crew = buildCrew([
      session('a', 'editing', { checkoutPath: '/work/app' }),
      session('b', 'editing', { projectPath: null, checkoutPath: '/work/loose' }),
    ], 0, () => 'App');
    expect(crew.units.map((u) => [u.place, u.folder])).toEqual([['App', null], ['loose', '/work/loose']]);
  });
});

it('lights windows in proportion and never hides partial progress', () => {
  expect(litWindows(0, 10, 12)).toBe(0);
  expect(litWindows(1, 1000, 12)).toBe(1);
  expect(litWindows(999, 1000, 12)).toBe(11);
  expect(litWindows(5, 10, 12)).toBe(6);
  expect(litWindows(10, 10, 12)).toBe(12);
  expect(litWindows(0, 0, 12)).toBe(0);
});
