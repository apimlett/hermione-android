// LiveBackend picks the shared Bot Chat when the bridge relays it, and keeps the API-server chat only
// when the bridge doesn't offer it (older bridge, or shared_chat off). Fake bridge/API over fetch.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
execSync('./node_modules/.bin/esbuild src/live-backend.ts --bundle --platform=node --format=esm --alias:expo/fetch=./test/fetch-shim.mjs --alias:react-native=./test/native-storage-shim.mjs --alias:expo-secure-store=./test/native-storage-shim.mjs --outfile=node_modules/.cache/poc-shared-chat/live-backend.mjs --log-level=error');
const mem = new Map();
globalThis.localStorage = { getItem: k => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: k => mem.delete(k) };
const { LiveBackend } = await import('../node_modules/.cache/poc-shared-chat/live-backend.mjs');

const BASE = 'https://host.example.ts.net';
const BOT_ID = 'local-botchat-demo';
let mode, calls, root;
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
beforeEach(() => {
  mem.clear(); calls = []; mode = 'shared'; root = BOT_ID;
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url); const method = init.method ?? 'GET';
    calls.push(`${method} ${u.pathname}${u.search}`);
    if (u.pathname.startsWith('/bridge/v1/profiles/mobile-demo/bot-chat')) {
      if (mode === 'old') return json(404, { error: { code: 'not_found', message: 'No such bridge endpoint.' } });
      if (mode === 'denied') return json(403, { error: { code: 'profile_denied', message: 'This profile is outside the mobile bridge scope.' } });
      if (mode === 'off') return json(404, { error: { code: 'shared_chat_disabled', message: 'off' } });
      if (mode === 'missing') return json(404, { error: { code: 'bot_chat_missing', message: 'This profile has no Bot Chat yet.' } });
      if (mode === 'down') return json(503, { error: { code: 'chat_unavailable', message: "Hermes's gateway isn't running." } });
      if (u.pathname.endsWith('/messages')) return json(200, { session_id: BOT_ID, messages: [{ role: 'user', content: 'from desktop', timestamp: 1 }] });
      // `id` is the lineage root (stable), `session_id` the current segment (it moves on compaction).
      return json(200, { session_id: `${root}-segment-3`, id: root, title: 'Bot Chat', transport: 'hermes-gateway-v1', socket: '/v1/profiles/mobile-demo/bot-chat/socket' });
    }
    if (u.pathname === '/p/mobile-demo/api/sessions' && method === 'GET') return json(200, { object: 'list', data: [] });
    if (u.pathname === '/p/mobile-demo/api/sessions' && method === 'POST') {
      const title = JSON.parse(init.body || '{}').title;
      if (title === 'Bot Chat') return json(400, { error: { code: 'invalid_title', message: 'taken' } });
      return json(201, { session: { id: 'api-phone-1', title } });
    }
    return json(404, { error: 'no route ' + u.pathname });
  };
});
const bot = { id: 'mobile-demo', profile: 'mobile-demo', name: 'Demo', emoji: 'x', color: '#000', description: '', apiKey: 'profile-key-' + 'k'.repeat(20) };
const backend = (extra) => new LiveBackend({ baseUrl: BASE, apiKey: 'main-key-' + 'm'.repeat(20), cfClientId: '', cfClientSecret: '', bridgeKey: 'bridge-key-' + 'b'.repeat(30) }, extra);

test('with a bridge that relays it, the bot chat IS the canonical Bot Chat (no phone session is created)', async () => {
  const be = backend();
  assert.equal(await be.botChatSession(bot), BOT_ID);
  const history = await be.chat(bot).messages(BOT_ID);
  assert.deepEqual(history.messages, [{ role: 'user', content: 'from desktop', timestamp: 1 }]);
  assert.ok(!calls.some(c => c.includes('/api/sessions')), calls.join('\n'));
});

test('chat(b) obtained before the mode is known still goes to the shared chat', async () => {
  const be = backend();
  const history = await be.chat(bot).messages(await be.botChatSession(bot));
  assert.equal(history.messages[0].content, 'from desktop');
});

test('the chat\'s connection opens the relay socket for this profile', async () => {
  const opened = [];
  const be = backend({ socketFactory: (url, protocols, headers) => { opened.push({ url, protocols, auth: headers.Authorization }); const s = { readyState: 0, send() {}, close() {} }; queueMicrotask(() => s.onclose?.({ code: 1006 })); return s; } });
  const h = await be.openBotChat(bot, { dispatch() {}, chat: () => undefined });
  await new Promise(r => setTimeout(r, 30));
  h.close();
  assert.equal(opened[0].url, 'wss://host.example.ts.net/bridge/v1/profiles/mobile-demo/bot-chat/socket');
  assert.equal(opened[0].auth, `Bearer ${'bridge-key-' + 'b'.repeat(30)}`);
});

for (const m of ['old', 'off']) {
  test(`without the relay (${m}) the API-server chat is kept`, async () => {
    mode = m;
    const be = backend();
    const sid = await be.botChatSession(bot);
    assert.equal(sid, 'api-phone-1');
    assert.ok(calls.some(c => c.startsWith('POST /p/mobile-demo/api/sessions')));
  });
}

test('a missing Bot Chat or a stopped gateway is an error, never a silent fork into a phone session', async () => {
  for (const m of ['missing', 'down']) {
    mode = m; calls = [];
    const be = backend();
    await assert.rejects(be.botChatSession(bot), m === 'missing' ? /no Bot Chat yet/ : /gateway isn't running/);
    assert.ok(!calls.some(c => c.startsWith('POST /p/mobile-demo/api/sessions')), m);
  }
});

test('the shared chat is never forked or renamed from the phone', async () => {
  const be = backend();
  await be.botChatSession(bot);
  await assert.rejects(be.newBotChat(bot), /shared with Hermes Desktop/);
  await be.abandonBotChat(bot); // a refusal must not move the bot to a phone session
  assert.equal(await be.botChatSession(bot), BOT_ID);
  await assert.rejects(be.updateSession(bot, BOT_ID, { title: 'Renamed' }), /canonical Bot Chat/);
});

test('after a compaction the Bot Chat\'s current segment is refused too (Topics & sessions lists the segment)', async () => {
  const be = backend();
  await be.botChatSession(bot);
  await assert.rejects(be.updateSession(bot, `${BOT_ID}-segment-3`, { archived: true }), /canonical Bot Chat/);
  assert.ok(!calls.some(c => c.startsWith('PATCH')), 'no PATCH reached the server');
});

test('a profile outside the bridge scope (403 profile_denied) is a clear error, never a separate API-server chat', async () => {
  mode = 'denied';
  const be = backend();
  await assert.rejects(be.botChatSession(bot), (e) => e.code === 'profile_denied' && /bridge doesn't allow the "mobile-demo" profile/.test(e.message) && /allowed profiles/.test(e.message));
  await assert.rejects(be.openBotChat(bot, { dispatch() {}, chat: () => undefined }), /allowed profiles/);
  await assert.rejects(be.chat(bot).messages('x'), /allowed profiles/);
  assert.ok(!calls.some(c => c.includes('/api/sessions')), calls.join('\n'));
});

test('the cached Bot Chat id is its stable root; one the relay refuses is dropped and looked up again', async () => {
  const REPLACED = 'local-botchat-replaced';
  const resumes = [];
  const socketFactory = () => {
    const s = { readyState: 0 };
    s.send = (data) => {
      const f = JSON.parse(data);
      if (f.method === 'session.resume') resumes.push(f.params.session_id);
      const refused = f.method === 'session.resume' && f.params.session_id !== REPLACED;
      queueMicrotask(() => s.onmessage?.({ data: JSON.stringify(refused
        ? { jsonrpc: '2.0', id: f.id, error: { code: 4003, message: 'not_bot_chat', data: { reason: 'not_bot_chat' } } }
        : { jsonrpc: '2.0', id: f.id, result: f.method === 'session.resume' ? { session_id: f.params.session_id, replay_epoch: 'e1', last_sequence: 0, pending: [], prompts: [] } : {} }) }));
    };
    s.close = () => { s.readyState = 3; queueMicrotask(() => s.onclose?.({ code: 1000 })); };
    queueMicrotask(() => { s.readyState = 1; s.onopen?.(); });
    return s;
  };
  const be = backend({ socketFactory });
  assert.equal(await be.botChatSession(bot), BOT_ID, 'the root, not the current segment');
  root = REPLACED; // the Bot Chat was replaced on the server: the cached id is stale
  const events = [];
  const h = await be.openBotChat(bot, { dispatch: (e) => events.push(e), chat: () => undefined });
  await new Promise(r => setTimeout(r, 40));
  assert.deepEqual(resumes, [BOT_ID, REPLACED]);
  assert.equal(await be.botChatSession(bot), REPLACED, 'the cache holds the fresh id');
  assert.ok(!events.some(e => e.type === 'refused'));
  h.close();
});

test('the Bot Chat connection is offered only for the shared chat', async () => {
  const opened = [];
  const factory = (url) => { opened.push(url); const s = { readyState: 0, send() {}, close() {} }; return s; };
  const be = backend({ socketFactory: factory });
  const host = { dispatch() {}, chat: () => undefined };
  const h = await be.openBotChat(bot, host);
  assert.ok(h);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(opened[0], 'wss://host.example.ts.net/bridge/v1/profiles/mobile-demo/bot-chat/socket');
  h.close();
  mode = 'off';
  assert.equal(await backend().openBotChat(bot, host), null);
});
