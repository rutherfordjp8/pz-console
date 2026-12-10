import { appendFileSync, readFileSync, renameSync, statSync } from 'node:fs';

const log = process.env.PZ_ACTIVITY_LOG;
const archived = log ? log + '.1' : '';
const maxSize = 512 * 1024;
type Entry = { time: string; instance: string; action: string; outcome: string; detail?: string; actor?: string };
const recent: Entry[] = [];

function fileEntries(path: string): Entry[] {
  try {
    return readFileSync(path, 'utf8').split('\n').flatMap(line => {
      try { return [JSON.parse(line) as Entry]; }
      catch { return []; }
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('Could not read activity log:', error);
    return [];
  }
}

if (log) recent.push(...[...fileEntries(archived), ...fileEntries(log)].slice(-600));

export function activity(instance: string, action: string, outcome: string, detail?: string, actor?: string) {
  const entry = { time: new Date().toISOString(), instance, action, outcome, detail: detail?.slice(0, 1500), actor };
  recent.push(entry);
  if (recent.length > 600) recent.shift();
  const line = JSON.stringify(entry);
  console.log(line);
  if (!log) return;
  try {
    if ((statSync(log, { throwIfNoEntry: false })?.size ?? 0) > maxSize) renameSync(log, archived);
    appendFileSync(log, line + '\n', { mode: 0o600 });
  } catch (error) {
    console.error('Could not write activity log:', error);
  }
}

export function activityFor(instance: string) {
  return recent.filter(entry => entry.instance === instance).slice(-40);
}
