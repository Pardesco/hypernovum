import * as path from 'path';
import { folderBasename } from '../monitors/sessionMatch';
import { yamlSingleQuote } from './frontmatterDoctor';

export function projectFolderNote(folder: string, vaultBase: string | null): {
  noteFolder: string;
  basename: string;
  projectDir: string;
  text: string;
} {
  const title = folderBasename(folder) || 'New Project';
  if (/[\r\n]/.test(folder)) throw new Error('Folder paths must fit on one line');

  const basename = title.replace(/[*"<>:|?]/g, '-').replace(/[. ]+$/, '') || 'New Project';
  const paths = /^(?:[a-z]:[\\/]|\\\\)/i.test(folder) ? path.win32 : path;
  const absolute = paths.isAbsolute(folder);
  const relative = absolute && vaultBase ? paths.relative(vaultBase, folder) : folder;
  const external = paths.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + paths.sep);
  const noteFolder = external ? basename : relative.replace(/\\/g, '/');
  const projectDir = absolute ? folder : noteFolder;

  return {
    noteFolder,
    basename,
    projectDir,
    text: `---
type: project
title: ${yamlSingleQuote(title)}
status: active
priority: medium
category: uncategorized
projectDir: ${yamlSingleQuote(projectDir)}
---
# ${title}
`,
  };
}
