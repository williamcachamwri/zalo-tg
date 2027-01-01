import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { activeGroups, dmFilter, pinnedMessageIds } from '../src/zalo/routing.js';
import { fitLine } from '../src/utils/terminal.js';

const dir = await mkdtemp(path.join(os.tmpdir(), 'bridge-test-'));
Object.assign(process.env, {
  DATA_DIR: dir,
  TG_TOKEN: 'test',
  TG_GROUP_ID: '-1001',
  ZALO_MUTE_SILENT: '0',
  ZALO_SYNC_GROUP_PINS: '1',
  LOCAL_BOT_API: '0',
  DOTENV_CONFIG_PATH: path.join(dir, '.env'),
});
const { attachmentName, deliverPhotos, photoCandidates } = await import('../src/zalo/mediaDelivery.js');
const { downloadRemoteMedia } = await import('../src/utils/media.js');
test.after(async () => {
  await rm(dir, { recursive: true, force: true });
});

test('MP4 names survive opaque URLs, file metadata and binary attachment names', async () => {
  const file = path.join(dir, 'opaque');
  await writeFile(file, Buffer.from('000000186674797069736f6d', 'hex'));
  assert.equal(await attachmentName({ href: 'https://cdn/foo.bin?sig=1' }, file, true), 'foo.mp4');
  assert.equal(await attachmentName({ title: 'abc.bin' }, file, false), 'abc.mp4');
  await writeFile(file, 'unknown');
  assert.equal(await attachmentName({ title: 'abc.bin' }, file, false), 'abc.bin');
  assert.equal(
    await attachmentName({ title: 'abc.bin', params: '{"fileName":"clip.MP4"}' }, file, false),
    'clip.mp4',
  );
  assert.equal(await attachmentName({ title: 'movie.mov' }, file, true), 'movie.mov');
});

test('remote media rejects local paths and deduplicates CDN variants', async () => {
  assert.deepEqual(
    photoCandidates({
      params: '{"hd":"https://hd","normalUrl":"https://normal"}',
      href: 'https://normal',
      thumb: 'file:///tmp/x',
    }),
    ['https://hd', 'https://normal'],
  );
  await assert.rejects(downloadRemoteMedia('file:///tmp/x'), /HTTP/);
});

const bad = { response: { error_code: 400, description: 'Bad Request: PHOTO_INVALID_DIMENSIONS' } };
test('one rejected original does not break album order, caption or later batches', async () => {
  const saved: number[] = [];
  const captions: number[] = [];
  const missing = await deliverPhotos(
    Array.from({ length: 12 }, (_, i) => i),
    {
      async album(batch, caption) {
        if (batch[0] === 0) throw bad;
        assert.equal(caption, false);
        return batch.map((message_id) => ({ message_id }));
      },
      async single(i, caption, document) {
        if (i === 0 || (i === 2 && !document)) throw bad;
        if (caption) captions.push(i);
        if (i === 2) assert.equal(document, true);
        return { message_id: i };
      },
      save(i, sent) {
        assert.equal(i, sent.message_id);
        saved.push(i);
      },
      failed(e) {
        assert.equal(e, bad);
      },
    },
  );
  assert.equal(missing, 1);
  assert.deepEqual(captions, [1]);
  assert.deepEqual(
    saved,
    Array.from({ length: 11 }, (_, i) => i + 1),
  );
});

test('ambiguous album failure does not trigger a second individual send', async () => {
  let singles = 0;
  const missing = await deliverPhotos([1, 2], {
    async album() {
      throw new Error('timeout');
    },
    async single() {
      singles++;
      return { message_id: 1 };
    },
    save() {
      assert.fail();
    },
    failed() {},
  });
  assert.equal(missing, 2);
  assert.equal(singles, 0);
});

test('routing ignores missing group lists, note pins and invalid identifiers', () => {
  for (const input of [undefined, {}, { gridVerMap: {} }, { gridVerMap: { bad: '1' } }])
    assert.equal(activeGroups(input), undefined);
  assert.ok(activeGroups({ gridVerMap: { '123': '2' } })?.has('123'));
  assert.deepEqual(pinnedMessageIds({ type: 0, params: { global_msg_id: '42' } }), []);
  assert.deepEqual(pinnedMessageIds({ type: 2, params: '{"global_msg_id":"0","client_msg_id":"42"}' }), [
    '42',
  ]);
});

test('OA filtering keeps ordinary contacts and explicit IDs, caches concurrent checks', async () => {
  let calls = 0;
  const api = {
    getMiniProfiles: async (id: string) => {
      calls++;
      return { [id]: { type: id === '1' ? 0 : 5, userId: id } };
    },
  };
  const allow = dmFilter(api as never, new Set(['3']));
  assert.deepEqual(await Promise.all(['1', '1', '2', '3'].map(allow)), [true, true, false, true]);
  assert.equal(calls, 2);
  assert.equal(await dmFilter(api as never)('2'), true);
});

test('ANSI clipping respects grapheme clusters and terminal columns', () => {
  assert.equal(fitLine('Tiếng Việt', 7), 'Tiếng …');
  assert.equal(fitLine('a👨‍👩‍👧‍👦bc', 4), 'a👨‍👩‍👧‍👦…');
});

test('real bridge handler maps video, recovers an original and reports missing media', async (t) => {
  const { setupZaloHandler, replayHistoryMessages, requestGroupHistory } =
    await import('../src/zalo/handler.js');
  const { tgBot } = await import('../src/telegram/bot.js');
  const { msgStore, store } = await import('../src/store.js');
  const server = createServer((req, res) => {
    res.end('test media');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const href = 'http://127.0.0.1:' + address.port + '/opaque.bin';
  const calls: any[] = [];
  t.mock.method(tgBot.telegram, 'callApi', async (method: string, payload: any) => {
    calls.push({ method, payload });
    if (method === 'sendPhoto') throw bad;
    return { message_id: calls.length };
  });
  const listener = Object.assign(new EventEmitter(), {
    requestOldMessages() {
      throw new Error('offline');
    },
  });
  const api = {
    listener,
    getAliasList: async () => ({ items: [] }),
    getAllFriends: async () => [{ userId: '123', displayName: 'Alice' }],
  } as any;
  await setupZaloHandler(api);
  for (let i = 0; i < 2; i++) await assert.rejects(requestGroupHistory(api, '42', 1), /offline/);
  store.set({ topicId: 42, zaloId: '123', type: 0, name: 'Alice' });
  const event = (msgId: string, msgType: string, content: object) => ({
    type: 0,
    threadId: '123',
    isSelf: false,
    data: { msgId, msgType, uidFrom: '123', idTo: '456', ts: '1', content },
  });
  await replayHistoryMessages(
    [
      event('10', 'chat.video.msg', { href }),
      event('11', 'chat.photo', {}),
      event('12', 'chat.photo', { href }),
    ],
    0,
  );
  for (let i = 0; i < 50 && !msgStore.getTgMsgId('12'); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(calls.find((x) => x.method === 'sendVideo')?.payload.video.filename, 'opaque.mp4');
  assert.ok(msgStore.getTgMsgId('10'));
  assert.equal(
    calls.filter((x) => x.method === 'sendMessage' && x.payload.text.includes('kiểm tra trên Zalo')).length,
    1,
  );
  assert.equal(calls[msgStore.getTgMsgId('12')! - 1]?.method, 'sendDocument');
  assert.equal(calls.at(-1).payload.message_thread_id, 42);
  const undo = listener.listeners('undo')[0];
  await undo({ threadId: '123', isGroup: false, data: { content: { globalMsgId: '0', cliMsgId: '12' } } });
  assert.equal(calls.at(-1).payload.reply_parameters.message_id, msgStore.getTgMsgId('12'));
  store.set({ topicId: 43, zaloId: '456', type: 1, name: 'Group' });
  const groupEvent = listener.listeners('group_event')[0];
  const pin = {
    type: 'new_pin_topic',
    threadId: '456',
    data: { topic: { type: 2, params: { global_msg_id: '12' } } },
  };
  await groupEvent(pin);
  assert.equal(
    calls.some((x) => x.method === 'pinChatMessage'),
    false,
  );
  msgStore.save(55, ['13'], {
    ...msgStore.getQuote(msgStore.getTgMsgId('12')!)!,
    msgId: '13',
    zaloId: '456',
    threadType: 1,
  });
  pin.data.topic.params.global_msg_id = '13';
  await groupEvent(pin);
  assert.equal(calls.at(-1).method, 'pinChatMessage');
  assert.equal(calls.at(-1).payload.message_id, 55);
  await groupEvent({ ...pin, type: 'unpin_topic' });
  assert.equal(calls.at(-1).method, 'unpinChatMessage');
});

test('Telegraf sends the explicit MP4 filename on the multipart wire', async (t) => {
  const { Telegram } = await import('telegraf');
  let body = '';
  const api = createServer((req, res) => {
    req.on('data', (chunk) => {
      body += chunk.toString('latin1');
    });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, result: { message_id: 1 } }));
    });
  });
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  t.after(() => api.close());
  const address = api.address();
  assert.ok(address && typeof address === 'object');
  const telegram = new Telegram('test', { apiRoot: 'http://127.0.0.1:' + address.port });
  const file = path.join(dir, 'upload.bin');
  await writeFile(file, Buffer.from('000000186674797069736f6d', 'hex'));
  const filename = await attachmentName({ href: 'https://cdn/test.bin' }, file, true);
  await telegram.sendVideo(-1001, { source: file, filename }, { supports_streaming: true });
  assert.match(body, /filename="test\.mp4"/);
  assert.ok(body.includes('ftypisom'));
});
