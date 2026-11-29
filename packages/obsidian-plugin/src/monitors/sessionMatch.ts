import { posix } from 'path';
import { canonicalPath } from '../utils/projectPaths';

export interface SessionProject {
  path: string;
  title: string;
  projectDir?: string | null;
}

export interface SessionLocation {
  cwd?: string | null;
  project?: string | null;
}

export function folderBasename(folder: string): string | undefined {
  return folder.split(/[\\/]+/).filter(Boolean).pop();
}

/** The heartbeat reports file paths relative to the session's working directory. */
export function sessionFilePath(file: string, cwd?: string | null): string {
  const normalized = file.replace(/\\/g, '/');
  const absolute = /^(?:[a-z]:)?\//i;
  const folder = cwd?.replace(/\\/g, '/') ?? '';
  if (!absolute.test(folder) || absolute.test(normalized)) return normalized;
  const dir = folder.replace(/\/+$/, '');
  const joined = posix.normalize(`${dir}/${normalized}`);
  return dir.startsWith('//') ? '/' + joined : joined;
}

export function resolveAgentProjectPath(
  session: SessionLocation,
  projects: readonly SessionProject[],
  windows = process.platform === 'win32',
): string | null {
  if (session.cwd) {
    const cwd = canonicalPath(session.cwd, windows);
    let closest: SessionProject | undefined;
    let closestLength = -1;
    for (const project of projects) {
      if (!project.projectDir) continue;
      const dir = canonicalPath(project.projectDir, windows);
      if (cwd === dir) return project.path;
      const prefix = dir.endsWith('/') ? dir : dir + '/';
      if (cwd.startsWith(prefix) && dir.length > closestLength) {
        closest = project;
        closestLength = dir.length;
      }
    }
    if (closest) return closest.path;
  }

  const name = session.project?.toLowerCase();
  if (!name) return null;
  const exact = projects.find((p) => p.title.toLowerCase() === name);
  if (exact) return exact.path;

  // The heartbeat defaults `project` to the folder name. When the session's
  // folder is known and lies outside a project's own folder, a loose name
  // match would attach it to the wrong building, so loose matching is limited
  // to projects without a folder or sessions without one.
  const loose = session.cwd ? projects.filter((p) => !p.projectDir) : projects;
  return (
    loose.find((p) => p.title.toLowerCase().includes(name) || name.includes(p.title.toLowerCase())) ??
    loose.find((p) => p.path.toLowerCase().includes(name)) ??
    loose.find((p) => {
      const dirName = p.projectDir && folderBasename(p.projectDir)?.toLowerCase();
      return dirName && (dirName.includes(name) || name.includes(dirName));
    })
  )?.path ?? null;
}
