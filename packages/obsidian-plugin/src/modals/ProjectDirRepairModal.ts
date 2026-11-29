import { App, Modal, Notice, Setting, TFile } from 'obsidian';
import { applyProjectDirFix, type ProjectDirFinding } from '../utils/frontmatterDoctor';

class StaleProjectDirFinding extends Error {}

export class ProjectDirRepairModal extends Modal {
  constructor(app: App, private file: TFile, private finding: ProjectDirFinding) {
    super(app);
  }

  onOpen(): void {
    this.setTitle('Fix project folder quoting');
    this.contentEl.createEl('p', { text: this.file.path });
    this.contentEl.createEl('p', { text: this.finding.reason });
    this.contentEl.createEl('p', { text: 'Before' });
    this.contentEl.createEl('pre', { text: this.finding.originalLine });
    this.contentEl.createEl('p', { text: 'After' });
    this.contentEl.createEl('pre', { text: this.finding.fixedLine });

    new Setting(this.contentEl)
      .addButton((btn) => btn.setButtonText('Cancel').onClick(() => this.close()))
      .addButton((btn) => btn.setButtonText('Fix quoting').setCta().onClick(() => {
        this.close();
        void this.repair();
      }));
  }

  private async repair(): Promise<void> {
    try {
      await this.app.vault.process(this.file, (raw) => {
        const fixed = applyProjectDirFix(raw, this.finding);
        if (fixed === raw) throw new StaleProjectDirFinding();
        return fixed;
      });
    } catch (error) {
      new Notice(error instanceof StaleProjectDirFinding
        ? 'The project folder line changed. Reopen the warning to review it.'
        : 'Could not update the project note.');
    }
  }
}
