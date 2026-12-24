import * as os from 'os';
import type { AgentPresence } from './fleetMerge';
import { NEEDS_USER_MAX_MS } from './AgentRegistry';

export interface LivenessProbe {
  /** Matches the `host` field written by scripts/heartbeat.js. */
  host: string;
  /** Epoch ms this computer started. */
  bootedAt: number;
  /** False only when the process is known to be gone. */
  isAlive: (pid: number) => boolean;
}

/** Uptime and the clock can drift apart slightly, so require a clear gap. */
const BOOT_SLACK_MS = 60_000;

/**
 * True when a session cannot still be running: its process is gone, or the
 * computer restarted after its last ping. A crashed or force-closed agent never
 * sends SessionEnd, so its last "waiting" would otherwise show for 12 hours.
 *
 * Snapshots from another computer (synced vault) or an older heartbeat carry no
 * matching host and are left to the normal timing rules.
 */
export function hasSessionEnded(presence: AgentPresence, now: number, probe: LivenessProbe): boolean {
  if (presence.state === 'complete' || presence.state === 'failed') return false;
  if (!presence.host || presence.host !== probe.host) return false;
  if (now - presence.lastPing > NEEDS_USER_MAX_MS) return false;
  if (presence.lastPing < probe.bootedAt - BOOT_SLACK_MS) return true;
  return presence.agentPid !== undefined && !probe.isAlive(presence.agentPid);
}

/** Show dead sessions as ended, the same as a normal SessionEnd. */
export function markEndedSessions(
  presences: AgentPresence[], now: number, probe: LivenessProbe,
): AgentPresence[] {
  return presences.map((p) => hasSessionEnded(p, now, probe)
    ? { ...p, state: 'complete', active: false }
    : p);
}

export function localLivenessProbe(now: number): LivenessProbe {
  return {
    host: `${process.platform}:${os.hostname()}`,
    bootedAt: now - os.uptime() * 1000,
    isAlive: (pid) => {
      // Flatpak has its own process list, so a live agent would look missing.
      if (process.env.FLATPAK_ID) return true;
      try {
        process.kill(pid, 0); // Signal 0 only checks that the process exists.
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code !== 'ESRCH';
      }
    },
  };
}
