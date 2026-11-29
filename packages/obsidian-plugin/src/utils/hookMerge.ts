import type { HeartbeatPaths } from './heartbeatDocs';
import { asString, isRecord, type Json } from './json';

type Failure = { ok: false; reason: string };
export type HookMergeResult = { ok: true; text: string; changed: boolean; summary: string[] } | Failure;
type Events = Record<string, unknown[]>;

export function validateHookPaths(paths: HeartbeatPaths): { ok: true } | Failure {
  for (const [label, value] of [['Vault path', paths.vaultPath], ['Script path', paths.scriptPath]]) {
    if (/["`$\r\n]/.test(value)) {
      return { ok: false, reason: `${label} contains a double quote, backtick, dollar sign, or newline.` };
    }
  }
  return { ok: true };
}

function readConfig(text: string | null): { ok: true; config: Json; events: Events } | Failure {
  let config: unknown;
  try {
    config = text?.trim() ? JSON.parse(text) as unknown : {};
  } catch {
    return { ok: false, reason: 'Hook file contains invalid JSON.' };
  }
  if (!isRecord(config)) return { ok: false, reason: 'Hook file must contain a JSON object.' };
  const hooks = config.hooks ?? {};
  if (!isRecord(hooks) || config.hooks === null) {
    return { ok: false, reason: 'The hooks value must be an object.' };
  }
  const events: Events = Object.create(null) as Events;
  for (const [event, entries] of Object.entries(hooks)) {
    if (!Array.isArray(entries)) return { ok: false, reason: `The ${event} hooks must be an array.` };
    events[event] = entries;
  }
  return { ok: true, config, events };
}

function ownedCommands(entry: unknown): string[] {
  if (!isRecord(entry)) return [];
  return [asString(entry.command), asString(entry.commandWindows)].filter(
    (command): command is string => !!command && /\.hypernovum[/\\]heartbeat\.js/.test(command),
  );
}

function stripOwned(entries: unknown[]): { entries: unknown[]; removed: boolean } {
  let removed = false;
  const kept: unknown[] = [];
  for (const entry of entries) {
    if (ownedCommands(entry).length) {
      removed = true;
      continue;
    }
    if (isRecord(entry) && Array.isArray(entry.hooks)) {
      const handlers: unknown[] = entry.hooks;
      const remaining = handlers.filter((handler) => !ownedCommands(handler).length);
      if (remaining.length !== handlers.length) {
        removed = true;
        if (remaining.length) kept.push({ ...entry, hooks: remaining });
        continue;
      }
    }
    kept.push(entry);
  }
  return { entries: kept, removed };
}

function formatConfig(config: Json, existing: string | null): string {
  const indent = existing?.match(/\r?\n([ \t]+)"/)?.[1] ?? 2;
  const text = JSON.stringify(config, null, indent) + '\n';
  return existing?.includes('\r\n') ? text.replace(/\n/g, '\r\n') : text;
}

/** ourHooks is the complete JSON emitted by an agent's heartbeat builder. */
export function mergeHooks(existingText: string | null, ourHooks: string, opts: HeartbeatPaths): HookMergeResult {
  const paths = validateHookPaths(opts);
  if (!paths.ok) return paths;
  const existing = readConfig(existingText);
  if (!existing.ok) return existing;
  const incoming = readConfig(ourHooks);
  if (!incoming.ok) return incoming;

  const { config, events } = existing;
  const summary: string[] = [];
  for (const event of new Set([...Object.keys(events), ...Object.keys(incoming.events)])) {
    const before = events[event] ?? [];
    const stripped = stripOwned(before);
    const added = incoming.events[event] ?? [];
    const after = [...stripped.entries, ...added];
    if (JSON.stringify(before) === JSON.stringify(after)) continue;
    if (after.length) events[event] = after;
    else delete events[event];
    const action = added.length ? (stripped.removed ? 'Replace' : 'Add') : 'Remove';
    summary.push(`${action} ${event} hook`);
  }
  if (!summary.length && existingText?.trim()) {
    return { ok: true, text: existingText, changed: false, summary };
  }
  config.hooks = events;
  const text = formatConfig(config, existingText);
  return { ok: true, text, changed: text !== existingText, summary };
}

export function removeHooks(existingText: string | null): HookMergeResult {
  const existing = readConfig(existingText);
  if (!existing.ok) return existing;
  const { config, events } = existing;
  const summary: string[] = [];
  for (const [event, entries] of Object.entries(events)) {
    const stripped = stripOwned(entries);
    if (!stripped.removed) continue;
    if (stripped.entries.length) events[event] = stripped.entries;
    else delete events[event];
    summary.push(`Remove ${event} hook`);
  }
  if (!summary.length) return { ok: true, text: existingText ?? '', changed: false, summary };
  if (Object.keys(events).length) config.hooks = events;
  else delete config.hooks;
  return { ok: true, text: formatConfig(config, existingText), changed: true, summary };
}

export function hasOurHooks(existingText: string | null): { present: boolean; schema: number | null } {
  const existing = readConfig(existingText);
  let schema: number | null = null;
  if (existing.ok) {
    for (const entries of Object.values(existing.events)) {
      for (const entry of entries) {
        const handlers: unknown[] = isRecord(entry) && Array.isArray(entry.hooks) ? entry.hooks : [];
        for (const command of [entry, ...handlers].flatMap(ownedCommands)) {
          const version = Number(command.match(/(?:^|\s)--hooks=(\d+)(?=\s|$)/)?.[1] ?? 1);
          schema = schema === null ? version : Math.min(schema, version);
        }
      }
    }
  }
  return { present: schema !== null, schema };
}
