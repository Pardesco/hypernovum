import { describe, expect, it } from 'vitest';
import type { AgentPresence } from '../src/monitors/fleetMerge';
import { hasSessionEnded, localLivenessProbe, markEndedSessions } from '../src/monitors/sessionLiveness';
import { NEEDS_USER_MAX_MS } from '../src/monitors/AgentRegistry';

const NOW = 10_000_000_000;
const HOUR = 3_600_000;
const probe = (over = {}) => ({
  host: 'win32:desk', bootedAt: NOW - 5 * HOUR, isAlive: () => false, ...over,
});
const waiting = (over: Partial<AgentPresence> = {}): AgentPresence => ({
  id: 's1', project: 'app', action: null, state: 'waiting', writer: 3, active: true,
  lastPing: NOW - HOUR, host: 'win32:desk', agentPid: 42, ...over,
});

describe('session liveness', () => {
  it('ends a waiting session whose process is gone', () => {
    expect(markEndedSessions([waiting()], NOW, probe())).toMatchObject([{ state: 'complete', active: false }]);
  });

  it('keeps a waiting session whose process is running', () => {
    const live = waiting();
    expect(markEndedSessions([live], NOW, probe({ isAlive: () => true }))).toEqual([live]);
  });

  it('ends a session last seen before a restart, with or without a process id', () => {
    const before = { lastPing: NOW - 6 * HOUR };
    const reused = probe({ isAlive: () => true });
    expect(hasSessionEnded(waiting(before), NOW, reused)).toBe(true);
    expect(hasSessionEnded(waiting({ ...before, agentPid: undefined }), NOW, reused)).toBe(true);
  });

  it('allows a little clock drift around the restart', () => {
    expect(hasSessionEnded(waiting({ lastPing: NOW - 5 * HOUR - 30_000 }), NOW, probe({ isAlive: () => true }))).toBe(false);
  });

  it('never judges another computer or an older heartbeat', () => {
    const old = { lastPing: NOW - 6 * HOUR };
    expect(hasSessionEnded(waiting({ ...old, host: 'win32:laptop' }), NOW, probe())).toBe(false);
    expect(hasSessionEnded(waiting({ ...old, host: 'linux:desk' }), NOW, probe())).toBe(false);
    expect(hasSessionEnded(waiting({ ...old, host: undefined }), NOW, probe())).toBe(false);
  });

  it('leaves a session without a process id alone when there was no restart', () => {
    expect(hasSessionEnded(waiting({ agentPid: undefined }), NOW, probe())).toBe(false);
  });

  it('leaves finished and very old sessions to the normal timing rules', () => {
    expect(hasSessionEnded(waiting({ state: 'failed' }), NOW, probe())).toBe(false);
    expect(hasSessionEnded(waiting({ lastPing: NOW - NEEDS_USER_MAX_MS - 1 }), NOW, probe())).toBe(false);
  });

  it('checks real processes', () => {
    const local = localLivenessProbe(Date.now());
    expect(local.isAlive(process.pid)).toBe(true);
    expect(local.isAlive(2 ** 30)).toBe(false);
  });
});
