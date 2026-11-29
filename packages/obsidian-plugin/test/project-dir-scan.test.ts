import { expect, it, vi } from 'vitest';
import type { App } from 'obsidian';
import type { HypernovumSettings, ProjectData } from '@hypernovum/core';
import { ProjectParser } from '../src/parsers/ProjectParser';

vi.mock('obsidian', () => ({}));

const brokenPath = String.raw`projectDir: "C:\Users\x\proj"`;
const escapedPath = String.raw`projectDir: "C:\new\tmp"`;

function note(path: string, raw: string, frontmatter?: Record<string, unknown>) {
  return { path, basename: path, raw, frontmatter, stat: { mtime: 1, size: raw.length } };
}

function scanFixture(files: ReturnType<typeof note>[]) {
  const cachedRead = vi.fn(async (file: ReturnType<typeof note>) => file.raw);
  const parser = new ProjectParser({
    vault: { cachedRead, getMarkdownFiles: () => files },
    metadataCache: { getFileCache: (file: ReturnType<typeof note>) => ({ frontmatter: file.frontmatter }) },
  } as unknown as App);
  return { cachedRead, parser };
}

it('finds unparsed notes and parsed projects with escaped paths', async () => {
  const broken = note('broken.md', `---\ntype: project\n${brokenPath}\n---\n`);
  const escaped = note('escaped.md', `---\n${'# header\n'.repeat(42)}${escapedPath}\n---\n`, {
    tags: ['project'], projectDir: 'C:\new\tmp', tasks: 1,
  });
  const unrelated = note('unrelated.md', `---\n${escapedPath}\n---\n`, { projectDir: 'C:\new\tmp' });
  const late = note('late.md', `---\n${'# header\n'.repeat(42)}${brokenPath}\n---\n`);
  const { parser, cachedRead } = scanFixture([broken, escaped, unrelated, late]);
  const projects = await parser.parseProjects({ projectTag: 'project' } as HypernovumSettings);
  expect(projects.map((p) => p.path)).toEqual(['escaped.md']);
  expect([...(await parser.scanProjectDirFindings(projects)).keys()]).toEqual(['escaped.md', 'broken.md']);
  expect(cachedRead.mock.calls.map(([file]) => file.path)).toEqual(['escaped.md', 'broken.md', 'late.md']);

  await parser.scanProjectDirFindings(projects);
  expect(cachedRead).toHaveBeenCalledTimes(3);
  broken.raw = broken.raw.replace(brokenPath, String.raw`projectDir: 'C:\Users\x\proj'`);
  broken.stat.mtime++;
  expect([...(await parser.scanProjectDirFindings(projects)).keys()]).toEqual(['escaped.md']);
  expect(cachedRead).toHaveBeenCalledTimes(4);
});

it('caps uncached reads per scan and prioritizes parsed projects', async () => {
  const files = Array.from({ length: 201 }, (_, i) => note(`note-${i}.md`, '# Ordinary note'));
  const escaped = note('escaped.md', `---\n${escapedPath}\n---\n`, { projectDir: 'C:\new\tmp' });
  const { parser, cachedRead } = scanFixture([...files, escaped]);
  const projects = [{ path: escaped.path, projectDir: 'C:\new\tmp' }] as ProjectData[];
  expect((await parser.scanProjectDirFindings(projects)).has(escaped.path)).toBe(true);
  expect(cachedRead).toHaveBeenCalledTimes(200);
  expect((await parser.scanProjectDirFindings(projects)).has(escaped.path)).toBe(true);
  expect(cachedRead).toHaveBeenCalledTimes(202);
});
