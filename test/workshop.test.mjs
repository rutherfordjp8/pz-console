import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBrowse, parseItem, workshopId, workshopTitles } from '../dist/workshop.js';

test('preserves 64-bit IDs and validates Workshop URLs', () => {
  assert.equal(workshopId('https://steamcommunity.com/workshop/filedetails/?id=18446744073709551615'), '18446744073709551615');
  for (const input of ['18446744073709551616', '0', '123;456', 'https://steamcommunity.com.evil.test/sharedfiles/filedetails/?id=123']) {
    assert.throws(() => workshopId(input));
  }
});

test('reads item IDs, required items and author-provided build tags', () => {
  const item = parseItem('123', `
    <div class="apphub_AppName ellipsis">Project Zomboid</div>
    <div class="workshopItemTitle">Food &amp; water</div>
    <a href="?appid=108600&amp;requiredtags%5B%5D=Build+42">Build 42</a>
    <div class="requiredItemsContainer" id="RequiredItems"><a href="https://steamcommunity.com/workshop/filedetails/?id=456"><div class="requiredItem">Library</div></a></div><!-- -->
    <div id="highlightContent">Description<br>Mod ID: First<br>Mod ID: Second</div></div>
  `);
  assert.equal(item.title, 'Food & water');
  assert.equal(item.compatibility, 'Build 42 tagged');
  assert.deepEqual(item.modIds, ['First', 'Second']);
  assert.deepEqual(item.dependencies, [{ id: '456', title: 'Library' }]);
});

test('keeps Steam result order and filters out non-mod entries', () => {
  const results = [
    { publishedfileid: '987', consumer_appid: 108600, file_type: 0, title: 'Alpha' },
    { publishedfileid: '654', consumer_appid: 108600, file_type: 2, title: 'Collection' },
    { publishedfileid: '321', consumer_appid: 108600, file_type: 0, title: 'Beta', tags: [{ tag: 'Build 42' }] },
  ];
  const queries = [{ queryKey: ['workshop_browse'], state: { data: { eresult: 1, results, total_pages: 2, total_count: 3 } } }];
  const html = '<script id="valve-ssr-data">' + JSON.stringify({ renderContext: { queryData: JSON.stringify({ queries }) } }) + '</script>';
  const parsed = parseBrowse(html);
  assert.equal(parsed.pages, 2);
  assert.deepEqual(parsed.items.map(item => [item.id, item.compatibility]), [['987', 'Unknown'], ['321', 'Build 42 tagged']]);
});

test('batches titles and keeps only requested, available Project Zomboid items', async context => {
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.match(url, /GetPublishedFileDetails/);
    assert.equal(options.method, 'POST');
    assert.equal(options.body.get('itemcount'), '3');
    assert.equal(options.body.get('publishedfileids[2]'), '444');
    return new Response(JSON.stringify({ response: { publishedfiledetails: [
      { publishedfileid: '123', consumer_app_id: 108600, result: 1, title: '  Real title  ' },
      { publishedfileid: '456', consumer_app_id: 2, result: 1, title: 'Different game' },
      { publishedfileid: '444', consumer_app_id: 108600, result: 9, title: 'Unavailable' },
      { publishedfileid: '888', consumer_app_id: 108600, result: 1, title: 'Unrequested' },
    ] } }));
  });
  assert.deepEqual(await workshopTitles(['123', '456', '444', '123']), { '123': 'Real title' });
  await assert.rejects(workshopTitles(['invalid']), /Invalid Workshop ID/);
});
