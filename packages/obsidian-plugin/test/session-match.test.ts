import { describe, expect, it } from 'vitest';
import { resolveAgentProjectPath } from '../src/monitors/sessionMatch';

describe('resolveAgentProjectPath', () => {
  const projects = [
    { path: 'Apps/Main.md', title: 'Main App', projectDir: 'C:/a/proj/' },
    { path: 'Tools/SDK.md', title: 'SDK', projectDir: 'C:/a/proj/tools/sdk' },
  ];

  it('prefers an exact working-directory match over a containing folder or name', () => {
    expect(resolveAgentProjectPath({ cwd: 'C:/a/proj/tools/sdk', project: 'Main App' }, projects, true))
      .toBe('Tools/SDK.md');
  });

  it('uses the longest containing project directory', () => {
    expect(resolveAgentProjectPath({ cwd: 'C:/a/proj/tools/sdk/src/lib/' }, projects, true)).toBe('Tools/SDK.md');
    expect(resolveAgentProjectPath({ cwd: 'C:/a/proj/src' }, projects, true)).toBe('Apps/Main.md');
  });

  it('does not mistake sibling prefixes for descendants', () => {
    expect(resolveAgentProjectPath({ cwd: 'C:/a/proj2/src' }, projects, true)).toBeNull();
    expect(resolveAgentProjectPath({ cwd: 'C:/a/proj/tools/sdk2/src' }, projects, true)).toBe('Apps/Main.md');
  });

  it('normalizes Windows case, mixed separators and trailing slashes', () => {
    expect(resolveAgentProjectPath({ cwd: 'c:\\A/proj\\TOOLS/SDK\\\\' }, projects, true)).toBe('Tools/SDK.md');
  });

  it('keeps POSIX paths case-sensitive', () => {
    const posix = [{ path: 'app.md', title: 'App', projectDir: '/a/Proj/' }];
    expect(resolveAgentProjectPath({ cwd: '/a/proj/src' }, posix, false)).toBeNull();
    expect(resolveAgentProjectPath({ cwd: '/a/Proj/src/' }, posix, false)).toBe('app.md');
  });

  it('falls back to the existing name lookup, including when cwd is missing', () => {
    expect(resolveAgentProjectPath({ project: 'main app' }, projects, true)).toBe('Apps/Main.md');
    // A known folder outside every project only matches an exact title.
    expect(resolveAgentProjectPath({ cwd: 'C:/elsewhere', project: 'Main App' }, projects, true)).toBe('Apps/Main.md');
    expect(resolveAgentProjectPath({ cwd: 'C:/elsewhere', project: 'main' }, projects, true)).toBeNull();
    expect(resolveAgentProjectPath({ cwd: 'C:/elsewhere', project: 'loose' }, [{ path: 'L.md', title: 'Loose notes' }], true))
      .toBe('L.md');
    expect(resolveAgentProjectPath({ project: 'tools/sdk' }, projects, true)).toBe('Tools/SDK.md');
    expect(resolveAgentProjectPath({}, projects)).toBeNull();
  });
});
