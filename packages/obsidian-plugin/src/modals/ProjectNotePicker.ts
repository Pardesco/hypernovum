import { App, FuzzySuggestModal } from 'obsidian';
import type { ProjectData } from '@hypernovum/core';

export class ProjectNotePicker extends FuzzySuggestModal<ProjectData> {
  constructor(app: App, private projects: ProjectData[], private select: (project: ProjectData) => void) {
    super(app);
    this.setPlaceholder('Choose a project note');
  }

  getItems(): ProjectData[] {
    return this.projects;
  }

  getItemText(project: ProjectData): string {
    return `${project.title} (${project.path})`;
  }

  onChooseItem(project: ProjectData): void {
    this.select(project);
  }
}
