import type { ProjectData } from '@hypernovum/core';
import { projectMatchesFilters } from '../utils/projectFilter';

const ROW_LIMIT = 200;
const STATUSES = ['blocked', 'active', 'paused', 'complete'];
const PRIORITIES = ['critical', 'high', 'medium', 'low'];
const rank = (order: string[], value: string) => {
  const index = order.indexOf(value);
  return index === -1 ? order.length : index;
};

export interface ListBadge {
  text: string;
  color?: string;
  title?: string;
}

interface ListRow {
  path: string;
  title: string;
  status: string;
  category: string;
  actions: boolean;
  badges?: readonly ListBadge[];
}

interface ListOptions {
  query?: string;
  vaultFallback: boolean;
  agentFeaturesEnabled?: boolean;
  badges?: ReadonlyMap<string, readonly ListBadge[]>;
}

export interface ListModel {
  searchLabel: string;
  summary: string;
  empty: string;
  rows: ListRow[];
  more: number;
}

export function buildListModel(projects: readonly ProjectData[], opts: ListOptions): ListModel {
  const matches = projects.filter((project) => projectMatchesFilters(project, {
    query: opts.query?.trim().toLowerCase() ?? '',
    status: 'all',
    priority: 'all',
    category: 'all',
  }));
  matches.sort((a, b) =>
    rank(STATUSES, a.status) - rank(STATUSES, b.status) ||
    rank(PRIORITIES, a.priority) - rank(PRIORITIES, b.priority) ||
    a.title.localeCompare(b.title) || a.path.localeCompare(b.path),
  );
  const noun = opts.vaultFallback ? 'note' : 'project';
  return {
    searchLabel: `Search ${noun}s`,
    summary: `${matches.length} ${noun}${matches.length === 1 ? '' : 's'}`,
    empty: `No matching ${noun}s.`,
    more: Math.max(0, matches.length - ROW_LIMIT),
    rows: matches.slice(0, ROW_LIMIT).map(({ path, title, status, category, projectDir }) => ({
      path, title, status, category,
      actions: !!opts.agentFeaturesEnabled && !!projectDir?.trim(),
      badges: opts.badges?.get(path),
    })),
  };
}

type ListAction = 'open-note' | 'launch-agent' | 'open-terminal' | 'copy-path';

interface ListHandlers {
  search(query: string): void;
  action(kind: ListAction, path: string): void;
}

const ROW_ACTIONS = [
  ['launch-agent', 'Launch agent'],
  ['open-terminal', 'Open terminal'],
  ['copy-path', 'Copy path'],
] as const;

export function renderProjectList(container: HTMLElement, model: ListModel, handlers: ListHandlers) {
  const search = container.createEl('input', { attr: { type: 'search' } });
  const results = container.createDiv({ cls: 'hypernovum-list-results' });
  let signature = '';
  let noteButtons: HTMLButtonElement[] = [];

  search.addEventListener('input', () => handlers.search(search.value));
  container.addEventListener('keydown', (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented) return;
    if (event.key === '/' && !event.composedPath().some((el) =>
      el instanceof HTMLElement && (el.matches('input, textarea, select') || el.isContentEditable),
    )) {
      event.preventDefault();
      search.focus();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const active = container.ownerDocument.activeElement;
      const index = noteButtons.findIndex((button) => button === active);
      if (index < 0 && active !== search) return;
      const next = index < 0
        ? (event.key === 'ArrowDown' ? 0 : noteButtons.length - 1)
        : index + (event.key === 'ArrowDown' ? 1 : -1);
      const button = noteButtons[next] ?? (next < 0 ? search : undefined);
      if (!button) return;
      event.preventDefault();
      button.focus();
    }
  });

  const update = (next: ListModel) => {
    const nextSignature = JSON.stringify(next);
    if (nextSignature === signature) return;
    signature = nextSignature;

    const focused = container.ownerDocument.activeElement;
    const focusKey = focused?.getAttribute('data-list-action');
    const scrollTop = container.scrollTop;
    search.placeholder = next.searchLabel;
    search.setAttribute('aria-label', next.searchLabel);
    results.empty();
    noteButtons = [];
    let restoreFocus: HTMLButtonElement | undefined;
    const button = (parent: HTMLElement, row: ListRow, action: ListAction, label: string) => {
      const key = JSON.stringify([row.path, action]);
      const el = parent.createEl('button', {
        cls: action === 'open-note' ? 'hypernovum-list-note' : '',
        text: label,
        attr: { type: 'button', 'data-list-action': key, title: action === 'open-note' ? row.path : row.title },
      });
      el.addEventListener('click', () => handlers.action(action, row.path));
      if (focusKey === key) restoreFocus = el;
      return el;
    };

    results.createDiv({ cls: 'hypernovum-list-summary', text: next.summary });
    for (const row of next.rows) {
      const item = results.createDiv({ cls: 'hypernovum-list-row' });
      noteButtons.push(button(item, row, 'open-note', row.title));
      item.createDiv({ cls: 'hypernovum-list-meta', text: `${row.status} · ${row.category}` });
      for (const badge of row.badges ?? []) {
        const chip = item.createSpan({ cls: 'hypernovum-list-badge', text: badge.text });
        if (badge.color) chip.style.color = badge.color;
        if (badge.title) chip.title = badge.title;
      }
      if (row.actions) {
        const actions = item.createDiv({ cls: 'hypernovum-list-actions' });
        for (const [action, label] of ROW_ACTIONS) button(actions, row, action, label);
      }
    }
    if (!next.rows.length) results.createDiv({ text: next.empty });
    if (next.more) results.createDiv({ text: `+${next.more} more` });
    if (focusKey) (restoreFocus ?? search).focus({ preventScroll: true });
    container.scrollTop = scrollTop;
  };

  update(model);
  return update;
}
