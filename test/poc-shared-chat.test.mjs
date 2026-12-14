// The shared Bot Chat on the phone: chat goes to the profile's canonical "Bot Chat" over Hermes's
// gateway WebSocket (hermes-gateway-v1), relayed by hermes-bridge, instead of /v1/runs on a separate
// api_server session. Fake sockets only: client behaviour, not live Hermes verification.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
execSync('./node_modules/.bin/esbuild src/gateway-chat.ts --bundle --format=esm --platform=node --alias:expo/fetch=./test/fetch-shim.mjs --outfile=node_modules/.cache/poc-shared-chat/gateway-chat.mjs --log-level=error');
const { GatewayChatClient, gatewayActions, botChatSocketUrl, attachBotChat } = await import('../node_modules/.cache/poc-shared-chat/gateway-chat.mjs');
const pause = (ms = 15) => new Promise(r => setTimeout(r, ms));
const BOT = 'local-botchat-1';
const KEY = 'bridge-key-' + 'z'.repeat(32);

/** A scripted gateway behind fake sockets. `answer(method, params, conn)` returns a result, or
 *  {error: reason}; `conn.emit(type, payload, stamp)` pushes an event frame. */
function fakeGateway(answer) {
  const sockets = [], sent = [];
  let seq = 0;
  class FakeSocket {
    constructor(url, protocols, headers) {
      Object.assign(this, { url, protocols, headers, readyState: 0 });
      sockets.push(this);
      queueMicrotask(() => { this.readyState = 1; this.onopen?.(); });
    }
    send(data) {
      const frame = JSON.parse(data);
      sent.push({ socket: sockets.indexOf(this), ...frame });
      const conn = { socket: this, emit: (type, payload, stamp = {}) => this.deliver({ jsonrpc: '2.0', method: 'event', params: { type, session_id: BOT, payload, replay_epoch: 'e1', seq: ++seq, ...stamp } }) };
      queueMicrotask(async () => {
        const out = await answer(frame.method, frame.params, conn);
        if (this.readyState !== 1) return;
        this.deliver(out && out.error === '__internal' ? { jsonrpc: '2.0', id: frame.id, error: { code: -32603, message: 'Internal error' } }
          : out && out.error ? { jsonrpc: '2.0', id: frame.id, error: { code: 4001, message: out.error, data: { reason: out.error } } }
          : { jsonrpc: '2.0', id: frame.id, result: out ?? {} });
        conn.after?.();
      });
    }
    deliver(frame) { if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify(frame) }); }
    close() { if (this.readyState === 3) return; this.readyState = 3; queueMicrotask(() => this.onclose?.({ code: 1000 })); }
    drop() { this.readyState = 3; this.onclose?.({ code: 1006 }); }
  }
  return { sockets, sent, factory: (url, protocols, headers) => new FakeSocket(url, protocols, headers), methods: () => sent.map(f => f.method), setSeq: v => { seq = v; } };
}
const snapshot = (extra = {}) => ({ session_id: BOT, stored_session_id: BOT, messages: [], running: false, replay_epoch: 'e1', last_sequence: 0,
  subscription_id: 'sub', execution_generation: 4, pending: [], prompts: [], queue_held: false, info: {}, ...extra });
const receipt = (key, extra = {}) => ({ admission_id: `adm-${key}`, ref: { profile_id: 'p', session_id: BOT }, sequence: 1, status: 'started', outcome: null, authority_epoch: 1, execution_generation: 5, ...extra });
const stamp = key => ({ admission_id: `adm-${key}`, execution_generation: 5 });
const client = (gw, extra = {}) => new GatewayChatClient({ bridgeUrl: 'https://host.example.ts.net/bridge', bridgeKey: KEY, profile: 'mobile-demo', socketFactory: gw.factory, backoff: [1, 1, 1], ...extra });

test('the socket is the bridge relay for this profile, with the bridge key and the gateway protocol', () => {
  assert.equal(botChatSocketUrl('https://host.example.ts.net/bridge', 'mobile-demo'), 'wss://host.example.ts.net/bridge/v1/profiles/mobile-demo/bot-chat/socket');
  assert.equal(botChatSocketUrl('http://127.0.0.1:9/', 'default'), 'ws://127.0.0.1:9/v1/profiles/default/bot-chat/socket');
});

test('a turn is a prompt.submit on the shared Bot Chat and streams back as the usual actions', async () => {
  const gw = fakeGateway((method, params, conn) => {
    if (method === 'session.resume') return snapshot();
    if (method === 'prompt.submit') {
      conn.after = () => {
        const s = stamp(params.submission_id);
        conn.emit('message.start', {}, s);
        conn.emit('message.delta', { text: 'Hel' }, s);
        conn.emit('message.delta', { text: null }, s); // segment boundary: nothing to show
        conn.emit('message.delta', { text: 'other turn' }, { admission_id: 'adm-desktop', execution_generation: 6 });
        conn.emit('tool.start', { tool_id: 't', name: 'terminal', preview: 'ls' }, s);
        conn.emit('tool.complete', { tool_id: 't', name: 'terminal', summary: 'done' }, s);
        conn.emit('message.delta', { text: 'lo' }, s);
        conn.emit('message.complete', { text: 'Hello', status: 'complete' }, s);
      };
      return receipt(params.submission_id);
    }
    return {};
  });
  const actions = [];
  client(gw).streamTurn(BOT, 'hi there', a => actions.push(a), { key: 'k1' });
  await pause(40);
  const s0 = gw.sockets[0];
  assert.equal(s0.url, 'wss://host.example.ts.net/bridge/v1/profiles/mobile-demo/bot-chat/socket');
  assert.deepEqual(s0.protocols, ['hermes-gateway-v1']);
  assert.deepEqual(s0.headers, { Authorization: `Bearer ${KEY}`, Origin: 'android-app://hermione' });
  const submit = gw.sent.find(f => f.method === 'prompt.submit');
  assert.deepEqual(submit.params, { session_id: BOT, text: 'hi there', submission_id: 'k1' });
  // omit_messages: the turn needs no transcript rows (history comes from the bridge), as the mirror does.
  assert.deepEqual(gw.sent.find(f => f.method === 'session.resume').params, { session_id: BOT, omit_messages: true });
  assert.deepEqual(actions.map(a => a.type), ['run', 'delta', 'tool', 'tool', 'delta', 'final', 'done']);
  assert.equal(actions[0].runId, 'adm-k1');
  assert.equal(actions.filter(a => a.type === 'delta').map(a => a.text).join(''), 'Hello');
  assert.deepEqual(actions.at(-1), { type: 'done', status: 'completed' });
  assert.equal(s0.readyState, 3, 'the socket closes once the turn is over');
});

test('approvals and clarifications arrive as canonical prompts and are answered on the same socket', async () => {
  let respond;
  const gw = fakeGateway((method, params, conn) => {
    if (method === 'session.resume') return snapshot();
    if (method === 'prompt.submit') {
      conn.after = () => conn.emit('approval.request', { kind: 'approval', prompt_id: 'p-1', execution_generation: 5, command: 'rm -rf build', description: '', choices: ['once', 'deny'] }, stamp('k2'));
      return receipt('k2');
    }
    if (method === 'approval.respond') {
      respond = params;
      conn.after = () => {
        conn.emit('approval.settled', { prompt_id: 'p-1', execution_generation: 5 }, stamp('k2'));
        conn.emit('clarify.request', { kind: 'clarify', prompt_id: 'q-1', execution_generation: 5, question: 'Which folder?', choices: ['a', 'b'] }, stamp('k2'));
      };
      return { status: 'resolved', prompt_id: 'p-1' };
    }
    if (method === 'clarify.respond') {
      respond = params;
      conn.after = () => { conn.emit('clarify.settled', { prompt_id: 'q-1', execution_generation: 5 }, stamp('k2')); conn.emit('message.complete', { text: 'ok', status: 'complete' }, stamp('k2')); };
      return { status: 'resolved', prompt_id: 'q-1' };
    }
    return {};
  });
  const c = client(gw), actions = [];
  c.streamTurn(BOT, 'clean up', a => actions.push(a), { key: 'k2' });
  await pause(30);
  const approval = actions.find(a => a.type === 'approval').approval;
  assert.deepEqual(approval, { runId: 'adm-k2', requestId: 'p-1', generation: 5, title: 'Approval needed', detail: 'rm -rf build', choices: ['once', 'deny'] });
  await c.approve('adm-k2', 'p-1', 5, 'once');
  assert.deepEqual(respond, { session_id: BOT, execution_generation: 5, prompt_id: 'p-1', choice: 'once' });
  await pause(20);
  assert.ok(actions.some(a => a.type === 'settled' && a.requestId === 'p-1' && a.generation === 5));
  const question = actions.find(a => a.type === 'approval' && a.approval.kind === 'clarify').approval;
  assert.equal(question.title, 'Which folder?');
  await c.clarify('adm-k2', 'q-1', 5, 'a');
  assert.deepEqual(respond, { session_id: BOT, execution_generation: 5, prompt_id: 'q-1', answer: 'a' });
  await pause(20);
  assert.equal(actions.at(-1).status, 'completed');
  assert.equal(gw.sockets.length, 1, 'answers reuse the turn socket');
  await assert.rejects(c.approve('adm-k2', '', 5, 'once'), /request id/);
});

test('Stop is a session.interrupt of the running generation, and the turn ends with Hermes saying so', async () => {
  const gw = fakeGateway((method, params, conn) => {
    if (method === 'session.resume') return snapshot({ queue_held: false });
    if (method === 'prompt.submit') { conn.after = () => conn.emit('message.delta', { text: 'working' }, stamp('k3')); return receipt('k3'); }
    if (method === 'session.interrupt') {
      conn.after = () => setTimeout(() => conn.emit('message.complete', { text: '', status: 'interrupted' }, stamp('k3')), 10);
      return { execution_generation: 5, execution_state: 'idle' };
    }
    if (method === 'session.steer') return { status: 'queued', text: params.text, execution_generation: 5, authority_epoch: 1 };
    return {};
  });
  const c = client(gw), actions = [];
  c.streamTurn(BOT, 'long job', a => actions.push(a), { key: 'k3' });
  await pause(30);
  await c.steer('adm-k3', 'also check logs');
  assert.deepEqual(gw.sent.find(f => f.method === 'session.steer').params, { session_id: BOT, execution_generation: 5, text: 'also check logs' });
  await c.stop('adm-k3');
  assert.deepEqual(gw.sent.find(f => f.method === 'session.interrupt').params, { session_id: BOT, execution_generation: 5, hold_queue: true });
  assert.equal(actions.some(a => a.type === 'done'), false, 'the Stop acknowledgement is not the end');
  await pause(20);
  assert.deepEqual(actions.at(-1), { type: 'done', status: 'cancelled' });
});

test('Stop or Steer of a turn the phone no longer watches never hits the turn running now', async () => {
  for (const status of ['terminal', 'started']) {
    const gw = fakeGateway((method, params) => {
      if (method === 'session.resume') return snapshot({ running: true, execution_generation: 9 }); // Desktop's turn B runs now
      if (method === 'prompt.receipt') return receipt('A', { status, execution_generation: 7, outcome: status === 'terminal' ? 'completed' : null });
      if (method === 'session.interrupt') return { execution_generation: params.execution_generation };
      return {};
    });
    const c = client(gw);
    if (status === 'terminal') {
      await assert.rejects(c.stop('adm-A'), /already ended/);
      await assert.rejects(c.steer('adm-A', 'more'), /already ended/);
      assert.ok(!gw.sent.some(f => f.method === 'session.interrupt' || f.method === 'session.steer'), 'nothing sent to turn B');
    } else {
      await c.stop('adm-A');
      assert.equal(gw.sent.find(f => f.method === 'session.interrupt').params.execution_generation, 7, "the admission's own generation");
    }
  }
});

test('a dropped socket reconnects, replays missed events once, and restores open prompts', async () => {
  let connects = 0;
  const gw = fakeGateway((method, params, conn) => {
    if (method === 'session.resume') { connects++; return snapshot(connects > 1 ? { running: true, prompts: [{ kind: 'approval', prompt_id: 'p-9', execution_generation: 5, command: 'deploy', choices: ['once', 'deny'] }] } : {}); }
    if (method === 'prompt.submit') { conn.after = () => { conn.emit('message.delta', { text: 'A' }, stamp('k4')); conn.socket.drop(); }; return receipt('k4'); }
    if (method === 'session.events.since') {
      return { events: [
        { type: 'message.delta', session_id: BOT, payload: { text: 'A' }, seq: 1, replay_epoch: 'e1', ...stamp('k4') },
        { type: 'message.delta', session_id: BOT, payload: { text: 'B' }, seq: 2, replay_epoch: 'e1', ...stamp('k4') }],
        snapshot_required: false, truncated: false, replay_epoch: 'e1', latest_seq: 2 };
    }
    if (method === 'prompt.receipt') return receipt('k4', { status: 'started' });
    return {};
  });
  const actions = [];
  client(gw).streamTurn(BOT, 'go', a => actions.push(a), { key: 'k4' });
  await pause(60);
  assert.equal(gw.sockets.length, 2);
  assert.deepEqual(gw.sent.find(f => f.method === 'session.events.since').params, { session_id: BOT, last_sequence: 1, replay_epoch: 'e1' });
  assert.equal(actions.filter(a => a.type === 'delta').map(a => a.text).join(''), 'AB', 'the replayed A is not applied twice');
  assert.equal(gw.sent.filter(f => f.method === 'prompt.submit').length, 1, 'never resubmitted');
  const restored = actions.find(a => a.type === 'approval');
  assert.equal(restored.approval.requestId, 'p-9');
});

test('a reconnect asks for the missed frames before re-attaching, and a live frame that beats the replay is not lost', async () => {
  const gw = fakeGateway((method, params, conn) => {
    const second = gw.sockets.indexOf(conn.socket) === 1;
    if (method === 'session.resume') return snapshot(second ? { running: true, last_sequence: 4 } : {});
    if (method === 'prompt.submit') { conn.after = () => { conn.emit('message.delta', { text: 'A' }, stamp('k9')); conn.socket.drop(); }; return receipt('k9'); }
    if (method === 'session.events.since') {
      gw.setSeq(3);
      conn.emit('message.delta', { text: 'D' }, stamp('k9')); // live (seq 4), delivered before the replay's answer
      return { events: [
        { type: 'message.delta', session_id: BOT, payload: { text: 'B' }, seq: 2, replay_epoch: 'e1', ...stamp('k9') },
        { type: 'message.delta', session_id: BOT, payload: { text: 'C' }, seq: 3, replay_epoch: 'e1', ...stamp('k9') }],
        snapshot_required: false, truncated: false, replay_epoch: 'e1', latest_seq: 3 };
    }
    if (method === 'prompt.receipt') return receipt('k9', { status: 'started' });
    return {};
  });
  const actions = [];
  client(gw).streamTurn(BOT, 'go', a => actions.push(a), { key: 'k9' });
  await pause(60);
  const second = gw.sent.filter(f => f.socket === 1).map(f => f.method);
  assert.ok(second.indexOf('session.events.since') < second.indexOf('session.resume'), `Hermes's catch-up order: ${second}`);
  assert.deepEqual(gw.sent.find(f => f.socket === 1 && f.method === 'session.resume').params, { session_id: BOT, omit_messages: true });
  assert.equal(actions.filter(a => a.type === 'delta').map(a => a.text).join(''), 'ABCD');
});

test('a turn on a stale Bot Chat id looks the chat up again (Desktop replaced it), instead of failing', async () => {
  const NEW = 'local-botchat-2';
  const gw = fakeGateway((method, params, conn) => {
    if (method === 'session.resume') return params.session_id === NEW ? snapshot({ session_id: NEW }) : { error: 'not_bot_chat' };
    if (method === 'prompt.submit') { conn.after = () => conn.emit('message.complete', { text: 'ok', status: 'complete' }, { ...stamp('k10'), session_id: NEW }); return receipt('k10'); }
    return {};
  });
  let resolved = 0;
  const actions = [];
  client(gw, { resolve: async () => { resolved++; return NEW; } }).streamTurn(BOT, 'hi', a => actions.push(a), { key: 'k10' });
  await pause(40);
  assert.equal(resolved, 1);
  assert.equal(gw.sent.find(f => f.method === 'prompt.submit').params.session_id, NEW);
  assert.deepEqual(actions.at(-1), { type: 'done', status: 'completed' });
});

test('a Bot Chat the relay still refuses after a fresh lookup fails the turn once, with no retries', async () => {
  const gw = fakeGateway((method) => method === 'session.resume' ? { error: 'not_bot_chat' } : {});
  let resolved = 0;
  const actions = [];
  client(gw, { resolve: async () => { resolved++; return BOT; } }).streamTurn(BOT, 'hi', a => actions.push(a), { key: 'k12' });
  await pause(60);
  assert.equal(resolved, 1);
  assert.equal(gw.sockets.length, 1);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].status, 'failed');
  assert.equal(actions[0].code, 'not_bot_chat');
  assert.equal(gw.sent.filter(f => f.method === 'prompt.submit').length, 0);
});

test('with a Cloudflare Access token configured, the socket and the bridge reads carry it (as bridge.ts does)', async () => {
  const gw = fakeGateway((method) => method === 'session.resume' ? snapshot() : {});
  const fetched = [];
  const fetchImpl = async (url, init) => { fetched.push(init.headers); return new Response(JSON.stringify({ messages: [] })); };
  const c = client(gw, { fetchImpl, cfClientId: 'cf-id.access', cfClientSecret: 'cf-secret-value' });
  const stop = c.streamTurn(BOT, 'x', () => {}, { key: 'k11' });
  await pause(20);
  stop();
  assert.equal(gw.sockets[0].headers['CF-Access-Client-Id'], 'cf-id.access');
  assert.equal(gw.sockets[0].headers['CF-Access-Client-Secret'], 'cf-secret-value');
  await c.messages(BOT);
  assert.equal(fetched[0]['CF-Access-Client-Id'], 'cf-id.access');
  assert.equal(fetched[0]['CF-Access-Client-Secret'], 'cf-secret-value');
  // Without one, nothing extra is sent.
  const plain = fakeGateway((method) => method === 'session.resume' ? snapshot() : {});
  const stop2 = client(plain).streamTurn(BOT, 'x', () => {}, { key: 'k13' });
  await pause(20);
  stop2();
  assert.ok(!('CF-Access-Client-Id' in plain.sockets[0].headers));
});

test('a submit whose receipt was lost is retried with the same key and shows the approval it asked for meanwhile', async () => {
  let submits = 0;
  const gw = fakeGateway((method, params, conn) => {
    if (method === 'session.resume') return snapshot(submits ? { running: true, last_sequence: 7,
      prompts: [{ kind: 'approval', prompt_id: 'p-5', execution_generation: 5, command: 'deploy', choices: ['once', 'deny'] }] } : {});
    if (method === 'prompt.submit') {
      if (!submits++) { conn.socket.drop(); return receipt(params.submission_id); } // admitted, but the receipt never arrives
      return receipt(params.submission_id); // Hermes de-duplicates: the same admission, already waiting on approval
    }
    return {};
  });
  const actions = [];
  client(gw).streamTurn(BOT, 'deploy', a => actions.push(a), { key: 'k11' });
  await pause(60);
  const submitted = gw.sent.filter(f => f.method === 'prompt.submit');
  assert.deepEqual(submitted.map(f => f.params.submission_id), ['k11', 'k11']);
  const approval = actions.find(a => a.type === 'approval');
  assert.equal(approval?.approval.requestId, 'p-5', 'the open approval from the snapshot is shown');
  assert.equal(approval.approval.runId, 'adm-k11');
});

test('a Retry of a connection_lost turn (a new stream, same key) shows the approval the admission is waiting on', async () => {
  const down = { factory: () => { const s = { readyState: 0, send() {}, close() {} }; queueMicrotask(() => s.onclose?.({ code: 1006 })); return s; } };
  let admitted = false;
  const first = [];
  const gw0 = fakeGateway((method, params, conn) => {
    if (method === 'session.resume') return snapshot();
    if (method === 'prompt.submit') { admitted = true; conn.socket.drop(); return receipt(params.submission_id); }
    return {};
  });
  client({ factory: (...a) => (admitted ? down.factory() : gw0.factory(...a)) }).streamTurn(BOT, 'deploy', a => first.push(a), { key: 'k12' });
  await pause(80);
  assert.equal(first.at(-1)?.code, 'connection_lost');
  const gw = fakeGateway((method, params) => {
    if (method === 'session.resume') return snapshot({ running: true, last_sequence: 7,
      prompts: [{ kind: 'approval', prompt_id: 'p-9', execution_generation: 5, command: 'deploy', choices: ['once', 'deny'] }] });
    if (method === 'prompt.submit') return receipt(params.submission_id); // de-duplicated: the existing admission
    return {};
  });
  const actions = [];
  client(gw).streamTurn(BOT, 'deploy', a => actions.push(a), { key: 'k12' });
  await pause(60);
  assert.equal(actions.find(a => a.type === 'approval')?.approval.requestId, 'p-9');
});

test('a queued turn (no generation yet) that reconnects does not take another turn\'s open prompts', async () => {
  const gw = fakeGateway((method, params, conn) => {
    if (method === 'session.resume') return snapshot(gw.sockets.length > 1 ? { running: true,
      prompts: [{ kind: 'approval', prompt_id: 'p-desk', execution_generation: 5, command: 'x', choices: ['once', 'deny'] }] } : {});
    if (method === 'prompt.submit') { conn.after = () => conn.socket.drop(); return receipt(params.submission_id, { status: 'queued', execution_generation: undefined }); }
    if (method === 'session.events.since') return { events: [], snapshot_required: false, replay_epoch: 'e1', latest_seq: 0 };
    if (method === 'prompt.receipt') return receipt('k13', { status: 'queued', execution_generation: undefined });
    return {};
  });
  const actions = [];
  const h = client(gw).streamTurn(BOT, 'later', a => actions.push(a), { key: 'k13' });
  await pause(60);
  assert.ok(gw.sockets.length >= 2, 'reconnected');
  assert.ok(!actions.some(a => a.type === 'approval'), 'the Desktop turn\'s approval is not shown on the phone turn');
  h.abort?.(); h.close?.(); if (typeof h === 'function') h();
});

test('a transient JSON-RPC error during a turn reconnects instead of failing the turn', async () => {
  let resumes = 0;
  const gw = fakeGateway((method, params) => {
    if (method === 'session.resume') { if (resumes++ === 1) return { error: '__internal' }; return snapshot(); }
    if (method === 'prompt.submit') return receipt(params.submission_id);
    if (method === 'session.events.since') return { events: [], snapshot_required: false, replay_epoch: 'e1', latest_seq: 0 };
    if (method === 'prompt.receipt') return receipt('k14', { status: 'terminal', outcome: 'completed', result: { final_response: 'ok' } });
    return {};
  });
  const actions = [];
  client(gw).streamTurn(BOT, 'x', a => actions.push(a), { key: 'k14' });
  await pause(20);
  gw.sockets[0].drop();
  await pause(80);
  assert.equal(actions.find(a => a.type === 'done')?.status, 'completed');
});

test('a re-attach whose resume lands on a new segment (first compaction: old tip == root) counts as moved', async () => {
  const { attachBotChat } = await import('../node_modules/.cache/poc-shared-chat/gateway-chat.mjs');
  const sock = { request: async (method) => method === 'session.events.since'
    ? { events: [], snapshot_required: false, replay_epoch: 'e1', latest_seq: 3 }
    : { session_id: 'seg-1', replay_epoch: 'e2', last_sequence: 0, pending: [], prompts: [] } };
  const r = await attachBotChat(sock, {}, { root: 'root-0', tip: 'root-0' }, { lastSeq: 3, epoch: 'e1' });
  assert.equal(r.moved, true);
  assert.deepEqual(r.ids, { root: 'root-0', tip: 'seg-1' });
});

test('a turn that finished while disconnected ends from its receipt; an unknown one is never replayed', async () => {
  for (const [outcome, status, expect] of [['completed', 'terminal', 'completed'], [null, 'unknown', 'unknown']]) {
    const gw = fakeGateway((method, params, conn) => {
      if (method === 'session.resume') return snapshot();
      if (method === 'prompt.submit') { conn.after = () => conn.socket.drop(); return receipt('k5'); }
      if (method === 'session.events.since') return { events: [], snapshot_required: true, truncated: true, replay_epoch: 'e2', latest_seq: 9 };
      if (method === 'prompt.receipt') return receipt('k5', { status, outcome, ...(status === 'terminal' ? { result: { final_response: 'Done while away' } } : {}) });
      return {};
    });
    const actions = [];
    client(gw).streamTurn(BOT, 'x', a => actions.push(a), { key: 'k5' });
    await pause(60);
    const done = actions.find(a => a.type === 'done');
    assert.equal(done?.status, expect, outcome);
    if (expect === 'completed') assert.ok(actions.some(a => a.type === 'final' && a.text === 'Done while away'));
    if (expect === 'unknown') assert.equal(done.code, 'unknown_execution');
    assert.equal(gw.sent.filter(f => f.method === 'prompt.submit').length, 1);
  }
});

test('when the relay cannot be reached the turn fails as connection_lost (the app then reads history)', async () => {
  const gw = { factory: () => { const s = { readyState: 0, send() {}, close() {} }; queueMicrotask(() => s.onclose?.({ code: 1006 })); return s; } };
  const actions = [];
  client(gw).streamTurn(BOT, 'x', a => actions.push(a), { key: 'k6' });
  await pause(60);
  assert.deepEqual(actions.map(a => [a.type, a.code]), [['done', 'connection_lost']]);
});

test('refusals from the relay or Hermes end the turn with their reason', async () => {
  const gw = fakeGateway((method) => method === 'session.resume' ? snapshot() : method === 'prompt.submit' ? { error: 'not_bot_chat' } : {});
  const actions = [];
  client(gw).streamTurn(BOT, 'x', a => actions.push(a), { key: 'k7' });
  await pause(30);
  assert.deepEqual(actions.at(-1), { type: 'done', status: 'failed', code: 'not_bot_chat', error: 'Hermes refused the message (not_bot_chat).' });
});

test('images are not sent through the shared chat yet; the turn says so instead of dropping them', async () => {
  const gw = fakeGateway(() => ({}));
  const actions = [];
  client(gw).streamTurn(BOT, [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }], a => actions.push(a), { key: 'k8' });
  await pause(10);
  assert.equal(actions.at(-1).code, 'attachments_unsupported');
  assert.equal(gw.sockets.length, 0);
});

test('history comes from the bridge (session.transcript of the Bot Chat)', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, auth: init.headers.Authorization }); return new Response(JSON.stringify({ session_id: BOT, messages: [{ role: 'user', content: 'hi', timestamp: 1 }] })); };
  const c = client({ factory() { throw new Error('no socket for history'); } }, { fetchImpl });
  const r = await c.messages(BOT);
  assert.deepEqual(r.messages, [{ role: 'user', content: 'hi', timestamp: 1 }]);
  assert.deepEqual(calls, [{ url: 'https://host.example.ts.net/bridge/v1/profiles/mobile-demo/bot-chat/messages?limit=200', auth: `Bearer ${KEY}` }]);
});

test('event mapping covers the canonical turn events', () => {
  const ev = (type, payload, extra = {}) => ({ type, session_id: BOT, payload, ...extra });
  assert.deepEqual(gatewayActions(ev('message.interim', { text: 'note', already_streamed: true }), 'a1'), [{ type: 'interim', text: 'note', alreadyStreamed: true }]);
  assert.deepEqual(gatewayActions(ev('reasoning.available', { text: 'thinking' }), 'a1'), [{ type: 'thought', text: 'thinking' }]);
  assert.deepEqual(gatewayActions(ev('message.complete', { text: '', status: 'error', error: 'provider down' }), 'a1'), [{ type: 'done', status: 'failed', error: 'provider down' }]);
  assert.deepEqual(gatewayActions(ev('approval.cancelled', { request_ids: ['p1', 'p2'], reason: 'interrupt' }, { execution_generation: 3 }), 'a1'),
    [{ type: 'settled', requestId: 'p1', generation: 3 }, { type: 'settled', requestId: 'p2', generation: 3 }]);
  assert.deepEqual(gatewayActions(ev('status.update', { kind: 'status', text: 'x' }), 'a1'), []);
});
