import { describe, expect, it } from 'vitest';
import { AgentRegistry } from '../src/monitors/AgentRegistry';
import { diffNeedsInput, needsInputMessages } from '../src/monitors/needsInput';

const now = 1_000_000_000;

function sessions(...ids: string[]) {
  return new AgentRegistry(() => null).update(ids.map((id) => ({
    id, name: id, state: 'waiting', project: null, action: null,
    lastPing: now, writer: 3, active: true,
  })), now);
}

describe('needs input transitions', () => {
  it('seeds existing waits without notices and reports only arrivals on subsequent polls', () => {
    const [a, b] = sessions('a', 'b');
    const initial = diffNeedsInput(undefined, [a]);
    expect(initial).toEqual({ newlyWaiting: [], nextWaitingIds: new Set(['a']) });
    const next = diffNeedsInput(initial.nextWaitingIds, [a, b, b]);
    expect(next).toEqual({ newlyWaiting: [b], nextWaitingIds: new Set(['a', 'b']) });
    expect(diffNeedsInput(next.nextWaitingIds, [a, b]).newlyWaiting).toEqual([]);
  });

  it('announces a session again after it leaves waiting or disappears', () => {
    const [a, b] = sessions('a', 'b');
    const next = diffNeedsInput(new Set(['a', 'b']), [{ ...a, state: 'idle' }]);
    expect(next).toEqual({ newlyWaiting: [], nextWaitingIds: new Set() });
    expect(diffNeedsInput(next.nextWaitingIds, [a, b]).newlyWaiting).toEqual([a, b]);
  });

  it('names each waiting agent through three arrivals and combines larger batches', () => {
    const fleet = sessions('a', 'b', 'c', 'd');
    const projectName = () => 'App';
    expect(needsInputMessages(fleet.slice(0, 3), projectName)).toEqual([
      'a needs input - App', 'b needs input - App', 'c needs input - App',
    ]);
    expect(needsInputMessages(fleet, projectName)).toEqual(['4 agents need input']);
  });
});
