import { readFile } from 'node:fs/promises';

export type UpdateSource = { repository: string; branch: string };
type InstalledVersion = { commit: string; builtAt?: string; repository?: string; branch?: string };

const validSha = /^[a-f0-9]{40}$/;
const installedPath = new URL('../version.json', import.meta.url);
const configPath = '/etc/pz-console/update.json';
const statusPath = '/var/lib/pz-console-update/status.json';

async function readObject(path: string | URL): Promise<Record<string, unknown>> {
  try {
    const data = JSON.parse(await readFile(path, 'utf8'));
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return {};
}

export function updateSource(value: Record<string, unknown>): UpdateSource | null {
  const { repository, branch } = value;
  if (repository === undefined && branch === undefined) return null;
  if (typeof repository !== 'string' || !/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i.test(repository)
      || ['.', '..'].includes(repository.split('/')[1]) || typeof branch !== 'string'
      || !/^[a-z0-9][a-z0-9._/-]{0,79}$/i.test(branch) || branch.includes('..')
      || branch.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.') || part.endsWith('.lock'))) {
    throw new Error('Invalid GitHub update configuration');
  }
  return { repository, branch };
}

export async function configuredSource() {
  return updateSource(await readObject(configPath));
}

// Resolve the version at startup so this process reports its own build during a deployment.
export const installedVersion: InstalledVersion | null = await readObject(installedPath).then(value =>
  typeof value.commit === 'string' && validSha.test(value.commit) ? value as InstalledVersion : null,
).catch(() => null);

export function updateProgress() {
  return readObject(statusPath);
}

const checks = new Map<string, { until: number; request: Promise<{ commit: string; url: string }> }>();
export function latestCommit(source: UpdateSource) {
  const key = source.repository + ':' + source.branch;
  const previous = checks.get(key);
  if (previous && previous.until > Date.now()) return previous.request;
  checks.clear();
  const request = (async () => {
    const url = 'https://api.github.com/repos/' + source.repository + '/commits/' + encodeURIComponent(source.branch);
    const response = await fetch(url, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'PZ-Console' },
      signal: AbortSignal.timeout(9000),
      redirect: 'error',
    });
    if (!response.ok) throw new Error('GitHub could not read the configured branch (HTTP ' + response.status + ')');
    const data = await response.json();
    if (typeof data?.sha !== 'string' || !validSha.test(data.sha)) throw new Error('GitHub did not return a valid commit');
    return { commit: data.sha, url: 'https://github.com/' + source.repository + '/commit/' + data.sha };
  })();
  checks.set(key, { until: Date.now() + 15_000, request });
  void request.catch(() => { if (checks.get(key)?.request === request) checks.delete(key); });
  return request;
}
