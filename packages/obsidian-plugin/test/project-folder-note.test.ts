import { join, resolve } from 'path';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { projectFolderNote } from '../src/utils/projectFolderNote';

describe('projectFolderNote', () => {
  it.each([
    [String.raw`C:\work\O'Brien`, "O'Brien"],
    [String.raw`C:\work\My Project`, 'My Project'],
  ])('round-trips the folder %s through YAML', (folder, title) => {
    const { text } = projectFolderNote(folder, null);
    expect(text).toContain(`projectDir: '${folder.replace(/'/g, "''")}'`);
    expect(load(text.split('---')[1])).toEqual({
      title,
      type: 'project',
      status: 'active',
      priority: 'medium',
      category: 'uncategorized',
      projectDir: folder,
    });
    expect(text).toContain(`# ${title}\n`);
  });

  it('places notes inside the selected vault folder or in a same-named vault folder for an external project', () => {
    const vault = resolve('test-vault');
    expect(projectFolderNote(join(vault, 'Projects', 'My Project'), vault).noteFolder).toBe('Projects/My Project');
    expect(projectFolderNote(resolve('other', 'My Project'), vault).noteFolder).toBe('My Project');
    expect(projectFolderNote('Projects/My Project/', null)).toMatchObject({
      noteFolder: 'Projects/My Project/', basename: 'My Project', projectDir: 'Projects/My Project/',
    });
  });
});
