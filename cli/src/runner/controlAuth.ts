/**
 * Authentication for the Runner's loopback control server.
 *
 * The control port is reachable by every local process and by any SSRF in a
 * local web service, so a port alone is not a capability. Every request must
 * carry the per-Runner bearer token persisted (0600) in runner.state.json.
 */

import { execFile } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';

export function createRunnerControlToken(): string {
  return randomBytes(32).toString('base64url');
}

export function runnerControlAuthorization(token: string): string {
  return `Bearer ${token}`;
}

/** Constant-time comparison of the complete Authorization header value. */
export function hasRunnerControlToken(authorization: string | undefined, token: string): boolean {
  if (!token) return false;
  const provided = Buffer.from(authorization ?? '');
  const expected = Buffer.from(runnerControlAuthorization(token));
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

/** DNS-rebinding guard: only the literal loopback names for our own port. */
export function isRunnerControlHost(host: string | undefined, port: number): boolean {
  if (!host) return false;
  const normalized = host.toLowerCase();
  return normalized === `127.0.0.1:${port}` || normalized === `localhost:${port}`;
}

/**
 * Finds the PID owning the client end of a loopback TCP connection
 * (127.0.0.1:clientPort -> 127.0.0.1:serverPort) in `lsof -Fpn` output.
 * Returns null unless exactly one process owns that endpoint.
 */
export function parseLoopbackPeerPid(output: string, clientPort: number, serverPort: number): number | null {
  const endpoint = `127.0.0.1:${clientPort}->127.0.0.1:${serverPort}`;
  const owners = new Set<number>();
  let pid: number | null = null;
  for (const line of output.split('\n')) {
    if (line.startsWith('p')) {
      const parsed = Number(line.slice(1));
      pid = Number.isInteger(parsed) && parsed > 0 ? parsed : null;
    } else if (line.startsWith('n') && pid !== null && line.slice(1) === endpoint) {
      owners.add(pid);
    }
  }
  return owners.size === 1 ? [...owners][0] : null;
}

/** Kernel-reported owner of a loopback client socket; null when unknown. */
export async function findLoopbackPeerPid(clientPort: number, serverPort: number): Promise<number | null> {
  if (process.platform === 'win32' || !Number.isInteger(clientPort) || !Number.isInteger(serverPort)) return null;
  const lsof = process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof';
  return await new Promise(resolve => {
    execFile(lsof, ['-nP', `-iTCP@127.0.0.1:${clientPort}`, '-sTCP:ESTABLISHED', '-Fpn'],
      { timeout: 5_000, windowsHide: true },
      (error, stdout) => {
        // lsof exits 1 when nothing matches; any failure means "unknown".
        if (error && !stdout) return resolve(null);
        resolve(parseLoopbackPeerPid(String(stdout), clientPort, serverPort));
      });
  });
}

/**
 * A token-less `/session-started` is accepted only from a wrapper started by an
 * earlier Runner generation (it cannot know this Runner's token), and only as
 * itself: the recorded process generation must still own the PID, and the
 * kernel must report that PID as the owner of the request's TCP connection.
 */
export async function authorizeLegacySessionReport(
  report: { metadata: unknown; remotePort: number; localPort: number },
  reporters: ReadonlyMap<number, string>,
  probes: {
    startMarker: (pid: number) => string | null;
    peerPid: (clientPort: number, serverPort: number) => Promise<number | null>;
  }
): Promise<boolean> {
  const pid = (report.metadata as { hostPid?: unknown } | null | undefined)?.hostPid;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  const marker = reporters.get(pid);
  if (!marker || probes.startMarker(pid) !== marker) return false;
  return await probes.peerPid(report.remotePort, report.localPort) === pid;
}
