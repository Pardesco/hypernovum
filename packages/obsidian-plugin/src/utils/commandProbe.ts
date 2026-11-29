import { execFile } from 'child_process';

/** Call only after checking agent features consent. */
export function probeCommand(command: string): Promise<boolean | undefined> {
  return new Promise((resolve) => {
    const probe = process.platform === 'win32' ? 'where' : 'which';
    execFile(probe, [command], { timeout: 2000, windowsHide: true }, (error) => {
      // Exit 1 means missing. Other failures leave detection unknown.
      resolve(error ? (error.code === 1 ? false : undefined) : true);
    });
  });
}
