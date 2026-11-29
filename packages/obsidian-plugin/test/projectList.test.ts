import type { ProjectData } from '@hypernovum/core';
import { describe, expect, it } from 'vitest';
import { buildListModel } from '../src/views/projectList';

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
