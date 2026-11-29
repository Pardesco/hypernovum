export interface LaunchAgent {
  name: string;
  command: string;
}

interface AgentSettings {
  agentName?: string;
  agentCommand?: string;
  customAgent?: LaunchAgent;
}

export type AgentDetection = Readonly<Record<string, boolean | undefined>>;

export const KNOWN_AGENTS = [
  { id: 'claude', name: 'Claude Code', command: 'claude', icon: '>', color: '#ff922b' },
  { id: 'codex', name: 'Codex CLI', command: 'codex', icon: 'C', color: '#6bcb77' },
  { id: 'antigravity', name: 'Antigravity CLI', command: 'agy', icon: 'A', color: '#4d96ff' },
];

export function resolveDefaultAgent(settings: AgentSettings): LaunchAgent {
  return {
    name: settings.agentName || KNOWN_AGENTS[0].name,
    command: settings.agentCommand || KNOWN_AGENTS[0].command,
  };
}

function isBuiltinCommand(command: string): boolean {
  return KNOWN_AGENTS.some((agent) => agent.command === command);
}

export function configuredCustomAgent(settings: AgentSettings): LaunchAgent | undefined {
  if (settings.agentCommand && !isBuiltinCommand(settings.agentCommand)) {
    return { name: settings.agentName || 'Custom Agent', command: settings.agentCommand };
  }
  const custom = settings.customAgent;
  if (custom?.command && !isBuiltinCommand(custom.command)) return custom;
}

export function defaultAgentSettings(settings: AgentSettings, { name, command }: LaunchAgent) {
  const customAgent = isBuiltinCommand(command) ? configuredCustomAgent(settings)
    : command ? { name, command } : undefined;
  return {
    agentName: name,
    agentCommand: command,
    customAgent,
  };
}

export function launchChoices(settings: AgentSettings, detectedMap?: AgentDetection): LaunchAgent[] {
  const defaultAgent = resolveDefaultAgent(settings);
  if (!detectedMap || !KNOWN_AGENTS.some((agent) => detectedMap[agent.command] !== undefined)) {
    return [defaultAgent];
  }

  const defaultAvailable = detectedMap[defaultAgent.command] === true
    || !isBuiltinCommand(defaultAgent.command);
  const choices = KNOWN_AGENTS
    .filter((agent) => detectedMap[agent.command] === true && agent.command !== defaultAgent.command)
    .map(({ name, command }) => ({ name, command }));
  if (defaultAvailable) choices.unshift(defaultAgent);
  const custom = configuredCustomAgent(settings);
  if (custom && custom.command !== defaultAgent.command) choices.push(custom);
  // Detection can miss a CLI (PATH differences). Never leave the menu without a launch item.
  return choices.length > 0 ? choices : [defaultAgent];
}
