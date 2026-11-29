import type { ProjectData } from '@hypernovum/core';
import { describe, expect, it } from 'vitest';
import { buildListModel, renderProjectList } from '../src/views/projectList';
import { projectListBadges } from '../src/views/projectListSignals';
import type { AgentSession } from '../src/monitors/AgentRegistry';
import { computeWarnings } from '../src/monitors/WarningAggregator';

function project(title: string, fields: Partial<ProjectData> = {}): ProjectData {
  return {
    path: `${title}.md`, title, status: 'active', priority: 'medium',
    stage: 'active', category: 'Work', scope: 1, lastModified: 0,
    recentActivity: false, health: 100, noteCount: 1, ...fields,
  };
}

describe('buildListModel', () => {
  it('uses the shared search fields, ignoring outer spaces and case', () => {
    const match = project('Engine', { path: 'clients/Engine.md', stack: ['TypeScript'] });
    const projects = [match, project('Other')];
    for (const query of ['  CLIENTS/ ', 'typescript', ' ENGINE ']) {
      expect(buildListModel(projects, { query, vaultFallback: false }).rows.map((row) => row.path))
        .toEqual([match.path]);
    }
  });

  it('sorts by status, priority, title, and then path without changing the input', () => {
    const projects = [
      project('Zulu'), project('Alpha', { path: 'z/Alpha.md' }), project('High', { priority: 'high' }),
      project('Blocked', { status: 'blocked', priority: 'low' }), project('Alpha', { path: 'a/Alpha.md' }),
      project('Paused', { status: 'paused', priority: 'critical' }),
    ];
    expect(buildListModel(projects, { vaultFallback: false }).rows.map((row) => row.path)).toEqual([
      'Blocked.md', 'High.md', 'a/Alpha.md', 'z/Alpha.md', 'Zulu.md', 'Paused.md',
    ]);
    expect(projects[0].title).toBe('Zulu');
  });

  it('caps filtered results at 200 and reports the number left', () => {
    const projects = Array.from({ length: 204 }, (_, i) => project(`Note ${i}`));
    const model = buildListModel([...projects, project('Elsewhere')], { query: 'note', vaultFallback: true });
    expect(model.rows).toHaveLength(200);
    expect(model.more).toBe(4);
    expect(model.summary).toBe('204 notes');
  });

  it('distinguishes project and whole-vault wording', () => {
    expect(buildListModel([], { vaultFallback: true }).empty).toBe('No matching notes.');
    expect(buildListModel([], { vaultFallback: false }).empty).toBe('No matching projects.');
    expect(buildListModel([project('Readme')], { vaultFallback: true }).summary).toBe('1 note');
    expect(buildListModel([project('Engine')], { vaultFallback: false }).summary).toBe('1 project');
  });

  it('only offers process and path actions for explicitly linked projects with consent', () => {
    const projects = [project('Linked', { projectDir: '/linked' }), project('Unlinked')];
    const rows = (agentFeaturesEnabled: boolean) =>
      buildListModel(projects, { agentFeaturesEnabled, vaultFallback: false }).rows;
    expect(rows(true).map((row) => row.actions)).toEqual([true, false]);
    expect(rows(false).map((row) => row.actions)).toEqual([false, false]);
  });
});

it('shows the most urgent agent state and the top warning per project', () => {
  const engine = project('Engine', { status: 'blocked' });
  const session = (id: string, state: AgentSession['state'], projectPath = engine.path): AgentSession => ({
    sessionId: id, name: id, state, projectPath, action: null,
    filesTouched: new Map(), sessionStart: 0, lastPing: 0,
  });
  const sessions = [session('one', 'editing'), session('two', 'waiting'), session('three', 'idle', 'Other.md')];
  const warnings = computeWarnings([engine], sessions, []);
  expect(projectListBadges(sessions, warnings).get(engine.path)).toEqual([
    { text: '2 agents · Needs input', color: '#ffbb44' },
    { text: 'Blocked', severity: 'high' },
  ]);
  expect(projectListBadges(sessions, warnings).get('Other.md')).toEqual([
    { text: '1 agent · Your turn', color: '#779bb5' },
  ]);
});

it('skips unchanged renders and preserves search, row focus, and scroll on updates', () => {
  const ownerDocument = { activeElement: null as FakeElement | null };
  class FakeElement {
    children: FakeElement[] = [];
    value = '';
    scrollTop = 0;
    emptyCalls = 0;
    ownerDocument = ownerDocument;
    constructor(private attrs: Record<string, string> = {}) {}
    createEl(_tag: string, opts?: { attr?: Record<string, string> }) {
      const child = new FakeElement(opts?.attr);
      this.children.push(child);
      return child;
    }
    createDiv() { return this.createEl('div'); }
    getAttribute(name: string) { return this.attrs[name] ?? null; }
    setAttribute(name: string, value: string) { this.attrs[name] = value; }
    addEventListener() {}
    empty() { this.children = []; this.emptyCalls++; }
    contains(target: FakeElement): boolean {
      return target === this || this.children.some((child) => child.contains(target));
    }
    querySelectorAll(selector: string): FakeElement[] {
      const matches = this.getAttribute(selector.slice(1, -1)) ? [this] : [];
      return [...matches, ...this.children.flatMap((child) => child.querySelectorAll(selector))];
    }
    focus() { ownerDocument.activeElement = this; }
  }
  const container = new FakeElement();
  const model = () => buildListModel([project('Engine')], { vaultFallback: false });
  const { update } = renderProjectList(container as unknown as HTMLElement, model(), {
    search: () => {}, action: () => {},
  });
  const [search, results] = container.children;
  const note = results.querySelectorAll('[data-list-action]')[0];
  note.focus();
  search.value = 'engi';
  container.scrollTop = 42;
  update(model());
  expect(results.emptyCalls).toBe(1);
  expect(ownerDocument.activeElement).toBe(note);

  update(buildListModel([project('Engine', { status: 'blocked' })], { vaultFallback: false }));
  expect(results.emptyCalls).toBe(2);
  expect(ownerDocument.activeElement).toBe(results.querySelectorAll('[data-list-action]')[0]);
  expect(search.value).toBe('engi');
  expect(container.scrollTop).toBe(42);
});
