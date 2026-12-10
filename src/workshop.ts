const community = 'https://steamcommunity.com';
export const categories = ['Animals', 'Audio', 'Balance', 'Building', 'Clothing/Armor', 'Farming', 'Food', 'Framework', 'Hardmode', 'Interface', 'Items', 'Language/Translation', 'Literature', 'Map', 'Military', 'Misc', 'Models', 'Multiplayer', 'Pop Culture', 'QoL', 'Realistic', 'Silly/Fun', 'Skills', 'Textures', 'Traits', 'Vehicles', 'Weapons', 'WIP'];
const modes: Record<string, string> = { featured: 'trend', popular: 'trend', rated: 'toprated', recent: 'mostrecent', updated: 'lastupdated' };

export function workshopId(input: unknown): string {
  if (typeof input !== 'string') throw new Error('Enter a Workshop ID or Steam Workshop URL');
  let id = input.trim();
  if (id.startsWith('https://')) {
    const url = new URL(id);
    if (url.origin !== community || url.username || url.password || !/^\/(sharedfiles|workshop)\/filedetails\/?$/.test(url.pathname)) {
      throw new Error('Enter a Steam Community Workshop item URL');
    }
    id = url.searchParams.get('id') ?? '';
  }
  if (!/^[1-9]\d{0,19}$/.test(id) || BigInt(id) > 18446744073709551615n) throw new Error('Invalid Workshop ID');
  return id;
}

function decode(input: string): string {
  const entities: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' };
  return input.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, key: string) => {
    if (!key.startsWith('#')) return entities[key] ?? entity;
    const code = key[1].toLowerCase() === 'x' ? Number.parseInt(key.slice(2), 16) : Number(key.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
}

function urlFor(id: string): string {
  return community + '/sharedfiles/filedetails/?id=' + id;
}

function compatibility(tags: string[]): string {
  if (tags.includes('Build 42')) return 'Build 42 tagged';
  if (tags.includes('Build 41') || tags.includes('Build 40')) return 'Unknown · older build tagged';
  return 'Unknown';
}

const cache = new Map<string, { expires: number; promise: Promise<string> }>();
async function steam(url: URL): Promise<string> {
  const key = url.href;
  const entry = cache.get(key);
  if (entry && entry.expires > Date.now()) return entry.promise;
  if (cache.size >= 40) cache.delete(cache.keys().next().value!);
  const promise = (async () => {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(9000), redirect: 'error' });
      if (!response.ok || !response.body) throw new Error();
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let html = '';
      let bytes = 0;
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) return html + decoder.decode();
        bytes += chunk.value.byteLength;
        if (bytes > 5_000_000) {
          await reader.cancel();
          throw new Error();
        }
        html += decoder.decode(chunk.value, { stream: true });
      }
    } catch {
      throw new Error('Steam Workshop is unavailable. Try again shortly.');
    }
  })();
  cache.set(key, { expires: Date.now() + 60_000, promise });
  void promise.catch(() => { if (cache.get(key)?.promise === promise) cache.delete(key); });
  return promise;
}

export function parseBrowse(html: string) {
  const embedded = html.match(/<script[^>]*id="valve-ssr-data"[^>]*>([\s\S]*?)<\/script>/)?.[1];
  if (!embedded) throw new Error('Steam returned an unrecognized Workshop listing');
  const root = JSON.parse(embedded);
  const query = JSON.parse(root.renderContext.queryData).queries.find(
    (entry: { queryKey: unknown[] }) => entry.queryKey?.[0] === 'workshop_browse',
  )?.state.data;
  if (!Array.isArray(query?.results) || query.eresult !== 1) throw new Error('Steam returned an incomplete Workshop listing');
  return {
    pages: Math.min(1000, query.total_pages),
    total: query.total_count,
    items: query.results.filter((item: { consumer_appid: number; file_type: number }) =>
      item.consumer_appid === 108600 && item.file_type === 0,
    ).map((item: {
      publishedfileid: string; tags?: { tag: string }[]; title: string; short_description: string;
      subscriptions: number; star_rating: number; time_updated: number; preview_url?: string;
    }) => {
      const id = workshopId(item.publishedfileid);
      const tags = (item.tags ?? []).map(tag => tag.tag);
      return {
        id, url: urlFor(id), title: item.title, tags, compatibility: compatibility(tags),
        description: item.short_description, subscribers: item.subscriptions,
        rating: item.star_rating, updated: item.time_updated,
        image: item.preview_url?.startsWith('https://images.steamusercontent.com/') ? item.preview_url : undefined,
      };
    }),
  };
}

export async function browse(params: URLSearchParams) {
  const mode = params.get('mode') ?? 'featured';
  const days = params.get('days') ?? '7';
  const page = Number(params.get('page') ?? '1');
  const q = (params.get('q') ?? '').trim();
  const tag = params.get('tag') ?? '';
  const build = params.get('build') ?? '';
  if (!Object.hasOwn(modes, mode) || !['1', '7', '30', '90', '180', '365', '-1'].includes(days)
    || !Number.isInteger(page) || page < 1 || page > 1000 || q.length > 120
    || (tag && !categories.includes(tag)) || !['', 'Build 42', 'Build 41'].includes(build)) {
    throw new Error('Invalid Workshop filters');
  }
  const url = new URL('/workshop/browse/', community);
  url.search = new URLSearchParams({
    appid: '108600', l: 'english', section: 'readytouseitems', browsesort: modes[mode],
    days: mode === 'featured' ? '7' : days, p: String(page), searchtext: q,
  }).toString();
  for (const filter of [tag, build]) if (filter) url.searchParams.append('requiredtags[]', filter);
  return parseBrowse(await steam(url));
}

export function parseItem(id: string, html: string) {
  const title = html.match(/class="workshopItemTitle"[^>]*>([^<]+)/)?.[1];
  if (!title || !/class="apphub_AppName[^"]*"[^>]*>\s*Project Zomboid\s*</.test(html)) {
    throw new Error('This item is unavailable or is outside the Project Zomboid Workshop');
  }
  if (/class="[^"]*\b(?:collectionItemList|collectionChildren)\b|id="CollectionItems"/i.test(html)) {
    throw new Error('Enter an individual mod item ID from this collection');
  }
  const description = html.match(/id="highlightContent"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/)?.[1] ?? '';
  const modIds = [...description.matchAll(/(?:^|>)\s*Mod\s*ID\s*:\s*([^<\r\n]+)/gi)]
    .map(match => decode(match[1]).trim()).filter(value => value.length > 0 && value.length <= 150);
  const tags = [...html.matchAll(/requiredtags(?:%5B%5D|\[\])=[^"<>]+">([^<]+)<\/a>/gi)]
    .map(match => decode(match[1]).trim());
  const required = html.match(/id="RequiredItems"[^>]*>([\s\S]*?)<!--/)?.[1] ?? '';
  const dependencies = [...required.matchAll(/filedetails\/\?id=(\d+)[^>]*>\s*<div class="requiredItem">\s*([^<]+)/g)]
    .map(match => ({ id: workshopId(match[1]), title: decode(match[2]).trim() }));
  return {
    id, title: decode(title).trim(), url: urlFor(id), compatibility: compatibility(tags), tags,
    modIds: [...new Set(modIds)], dependencies,
  };
}

export async function item(input: unknown) {
  const id = workshopId(input);
  return parseItem(id, await steam(new URL(urlFor(id) + '&l=english')));
}

export async function workshopTitles(requested: string[]): Promise<Record<string, string>> {
  if (!requested.length || requested.length > 30) throw new Error('Request between 1 and 30 Workshop IDs');
  const ids = [...new Set(requested.map(workshopId))];
  const form = new URLSearchParams({ itemcount: String(ids.length) });
  ids.forEach((id, index) => form.set('publishedfileids[' + index + ']', id));

  const response = await fetch('https://api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/', {
    method: 'POST', body: form, signal: AbortSignal.timeout(8000), redirect: 'error',
  });
  if (!response.ok) throw new Error('Steam Workshop titles are temporarily unavailable');
  const data = await response.json();
  const details = data.response?.publishedfiledetails;
  if (!Array.isArray(details)) throw new Error('Steam returned incomplete Workshop details');
  return Object.fromEntries(details.flatMap(entry =>
    entry?.result === 1 && entry.consumer_app_id === 108600 && ids.includes(entry.publishedfileid)
      && typeof entry.title === 'string' && entry.title.trim()
      ? [[entry.publishedfileid, entry.title.trim()]] : [],
  ));
}
