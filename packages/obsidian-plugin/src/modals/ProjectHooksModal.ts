import { App, Modal, Setting } from 'obsidian';
import { PROJECT_HOOKS, type HookOperation, type HookPreview } from '../utils/projectHookFiles';

export type HookChoice = HookPreview | 'dismiss' | 'cancel';

export class ProjectHooksModal extends Modal {
  private choice: HookChoice = 'cancel';

  constructor(
    app: App,
    private readonly previews: HookPreview[],
    private readonly operation: HookOperation,
    private readonly nodeAvailable: boolean,
    private readonly firstLaunch: boolean,
    private readonly stale: boolean,
    private readonly finish: (choice: HookChoice) => void,
  ) {
    super(app);
  }

  onOpen(): void {
    const installing = this.operation === 'install';
    const title = installing ? 'Install project hooks' : 'Remove project hooks';
    const { contentEl } = this;
    contentEl.addClass('hypernovum-hooks-modal');
    contentEl.createEl('h2', { text: title });
    if (this.stale) contentEl.createEl('p', { text: 'The hook file changed. Review the updated preview.' });
    if (installing && !this.nodeAvailable) {
      contentEl.createEl('p', { text: 'These hooks need Node.js on PATH.' });
    }

    let selected = this.previews[0];
    if (this.previews.length > 1) {
      new Setting(contentEl).setName('Agent').addDropdown((dropdown) => {
        for (const { agent } of this.previews) dropdown.addOption(agent, PROJECT_HOOKS[agent].name);
        dropdown.setValue(selected.agent).onChange((agent) => {
          selected = this.previews.find((preview) => preview.agent === agent) ?? selected;
          renderPreview();
        });
      });
    }
    const body = contentEl.createDiv();
    const renderPreview = () => {
      body.empty();
      const { agent, target, result, tracked } = selected;
      body.createEl('p').createEl('code', { text: target });
      if (result.ok && result.changed) {
        const list = body.createEl('ul');
        for (const item of result.summary) list.createEl('li', { text: item });
        const details = body.createEl('details');
        details.createEl('summary', { text: 'Resulting JSON' });
        details.createEl('pre').createEl('code', { text: result.text });
        if (tracked) body.createEl('p', { text: 'This file is tracked. The change will show up in Git.' });
      } else {
        body.createEl('p', { text: result.ok
          ? (installing ? 'Project hooks are already up to date.' : 'No Hypernovum hooks to remove.')
          : result.reason });
      }
      body.createEl('p', { text: agent === 'claude'
        ? 'Restart any running Claude Code session in this project to pick up the change. Start Claude Code in this folder, not a subfolder, or the hooks will not load.'
        : 'Codex loads project hooks only for trusted projects. It asks you to review them the next time it starts here, or any time with /hooks.' });
      new Setting(body)
        .addButton((button) => button
          .setButtonText(installing ? 'Install' : 'Remove')
          .setCta()
          .setDisabled(!result.ok || !result.changed || (installing && !this.nodeAvailable))
          .onClick(() => this.choose(selected)))
        .addButton((button) => button
          .setButtonText(this.firstLaunch ? 'Not now' : 'Cancel')
          .onClick(() => this.choose('cancel')));
      if (this.firstLaunch) {
        new Setting(body).addButton((button) => button
          .setButtonText('Do not ask for this project')
          .onClick(() => this.choose('dismiss')));
      }
    };
    renderPreview();
  }

  private choose(choice: HookChoice): void {
    this.choice = choice;
    this.close();
  }

  onClose(): void {
    this.contentEl.empty();
    this.finish(this.choice);
  }
}
