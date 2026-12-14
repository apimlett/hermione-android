// The shared Bot Chat on the phone: chat goes to the profile's canonical "Bot Chat" over Hermes's gateway
// WebSocket (hermes-gateway-v1), relayed by hermes-bridge, instead of /v1/runs on a separate api_server
// session. The phone's own turns: they go over the open chat's one connection (bot-chat-connection.ts) and
// the chat-sync reducer shows them. Fake sockets only: client behaviour, not live Hermes verification.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gw, gateway, open, pause, receipt, stamp, down, BOT, KEY, TEXT_ONLY } from './bot-chat-harness.mjs';
const { GatewayChatClient, gatewayActions, botChatSocketUrl, attachBotChat } = gw;

test('the socket is the bridge relay for this profile, with the bridge key and the gateway protocol', () => {
  assert.equal(botChatSocketUrl('https://host.example.ts.net/bridge', 'mobile-demo'), 'wss://host.example.ts.net/bridge/v1/profiles/mobile-demo/bot-chat/socket');
  assert.equal(botChatSocketUrl('http://127.0.0.1:9/', 'default'), 'ws://127.0.0.1:9/v1/profiles/default/bot-chat/socket');
});

test('a turn is a prompt.submit on the shared Bot Chat and streams back into the chat', async () => {
  const g = gateway({ answer: (method, params, s) => {
    if (method !== 'prompt.submit') return undefined;
    s.after = () => {
      const st = stamp(params.submission_id);
      g.publish('message.start', {}, st);
      g.publish('message.delta', { text: 'Hel' }, st);
      g.publish('message.delta', { text: null }, st); // segment boundary: nothing to show
      g.publish('message.delta', { text: 'other turn' }, { admission_id: 'adm-desktop', execution_generation: 6 }); // its start was never seen
      g.publish('tool.start', { tool_id: 't', name: 'terminal', preview: 'ls' }, st);
      g.publish('tool.complete', { tool_id: 't', name: 'terminal', summary: 'done' }, st);
      g.publish('message.delta', { text: 'lo' }, st);
      g.publish('message.complete', { text: 'Hello', status: 'complete' }, st);
    };
    return receipt(params.submission_id);
  } });
  const c = open(g);
  await pause();
  c.send('hi there', 'k1');
  await pause(40);
  const s0 = g.sockets[0];
  assert.equal(s0.url, 'wss://host.example.ts.net/bridge/v1/profiles/mobile-demo/bot-chat/socket');
  assert.deepEqual(s0.protocols, ['hermes-gateway-v1']);
  assert.deepEqual(s0.headers, { Authorization: `Bearer ${KEY}`, Origin: 'android-app://hermione' });
  assert.deepEqual(g.sent.find(f => f.method === 'prompt.submit').params, { session_id: BOT, text: 'hi there', submission_id: 'k1' });
  // omit_messages: no transcript rows on the socket (history comes from the bridge).
  assert.deepEqual(g.sent.find(f => f.method === 'session.resume').params, { session_id: BOT, omit_messages: true });
  assert.equal(c.turn('a-k1').runId, 'adm-k1');
  // The tool call seals the text before it as a note; the final text is the reply's last segment.
  assert.deepEqual(c.reply('adm-k1').map(t => t.text), ['Hel', 'Hello']);
  assert.ok(c.reply('adm-k1').every(t => t.status === 'completed'));
  assert.equal(c.reply('adm-k1').flatMap(t => t.steps).length, 1);
  assert.ok(!c.turns().some(t => t.mirrored), 'another turn\'s stray frame is not shown');
  assert.equal(c.state.busy, false);
  assert.equal(g.sockets.length, 1);
  assert.equal(s0.readyState, 1, 'the chat\'s connection stays open after the turn (it also mirrors)');
  c.conn.close();
});

test('approvals and clarifications arrive as canonical prompts and are answered on the same connection', async () => {
  const g = gateway({ answer: (method, params, s) => {
    const st = stamp('k2');
    if (method === 'prompt.submit') { s.after = () => { g.publish('message.start', {}, st); g.publish('approval.request', { kind: 'approval', prompt_id: 'p-1', execution_generation: 5, command: 'rm -rf build', description: '', choices: ['once', 'deny'] }, st); }; return receipt('k2'); }
    if (method === 'approval.respond') { s.after = () => { g.publish('approval.settled', { prompt_id: 'p-1', execution_generation: 5 }, st); g.publish('clarify.request', { kind: 'clarify', prompt_id: 'q-1', execution_generation: 5, question: 'Which folder?', choices: ['a', 'b'] }, st); }; return { status: 'resolved' }; }
    if (method === 'clarify.respond') { s.after = () => { g.publish('clarify.settled', { prompt_id: 'q-1', execution_generation: 5 }, st); g.publish('message.complete', { text: 'ok', status: 'complete' }, st); }; return { status: 'resolved' }; }
  } });
  const c = open(g);
  c.send('clean up', 'k2');
  await pause(40);
  assert.deepEqual(c.turn('a-k2').approval, { runId: 'adm-k2', requestId: 'p-1', generation: 5, title: 'Approval needed', detail: 'rm -rf build', choices: ['once', 'deny'] });
  await c.conn.approve('adm-k2', 'p-1', 5, 'once');
  assert.deepEqual(g.sent.find(f => f.method === 'approval.respond').params, { session_id: BOT, execution_generation: 5, prompt_id: 'p-1', choice: 'once' });
  await pause(20);
  assert.ok(c.effects.some(e => e.type === 'settled' && e.requestId === 'p-1'));
  assert.equal(c.reply('adm-k2').at(-1).approval.title, 'Which folder?');
  await c.conn.clarify('adm-k2', 'q-1', 5, 'a');
  assert.deepEqual(g.sent.find(f => f.method === 'clarify.respond').params, { session_id: BOT, execution_generation: 5, prompt_id: 'q-1', answer: 'a' });
  await pause(20);
  assert.equal(c.reply('adm-k2').at(-1).status, 'completed');
  assert.equal(g.sockets.length, 1, 'one connection for the turn and its answers');
  await assert.rejects(c.conn.approve('adm-k2', '', 5, 'once'), /request id/);
  c.conn.close();
});

test('Stop is a session.interrupt of the turn\'s own generation, and the turn ends with Hermes saying so', async () => {
  const g = gateway({ snapshot: { queue_held: false }, answer: (method, params, s) => {
    if (method === 'prompt.submit') { s.after = () => { g.publish('message.start', {}, stamp('k3')); g.publish('message.delta', { text: 'working' }, stamp('k3')); }; return receipt('k3'); }
    if (method === 'session.interrupt') { s.after = () => setTimeout(() => g.publish('message.complete', { text: '', status: 'interrupted' }, stamp('k3')), 10); return { execution_generation: 5, execution_state: 'idle' }; }
  } });
  const c = open(g);
  c.send('long job', 'k3');
  await pause(30);
  await c.conn.steer('adm-k3', 'also check logs');
  assert.deepEqual(g.sent.find(f => f.method === 'session.steer').params, { session_id: BOT, execution_generation: 5, text: 'also check logs' });
  await c.conn.stop('adm-k3');
  assert.deepEqual(g.sent.find(f => f.method === 'session.interrupt').params, { session_id: BOT, execution_generation: 5, hold_queue: true });
  assert.equal(c.turn('a-k3').status, 'streaming', 'the Stop acknowledgement is not the end');
  await pause(30);
  assert.equal(c.reply('adm-k3').at(-1).status, 'cancelled');
  c.conn.close();
});

test('Stop or Steer of a turn whose generation isn\'t known asks its receipt, and never hits the turn running now', async () => {
  for (const status of ['terminal', 'started', 'queued']) {
    const g = gateway({ snapshot: { running: true, execution_generation: 9 }, answer: (method) => method === 'prompt.receipt' ? receipt('A', { status, execution_generation: status === 'queued' ? undefined : 7, outcome: status === 'terminal' ? 'completed' : null }) : undefined });
    const c = open(g);
    await pause();
    if (status === 'started') {
      await c.conn.stop('adm-A');
      assert.equal(g.sent.find(f => f.method === 'session.interrupt').params.execution_generation, 7, "the admission's own generation");
    } else {
      await assert.rejects(c.conn.stop('adm-A'), status === 'terminal' ? /already ended/ : /hasn't started/);
      await assert.rejects(c.conn.steer('adm-A', 'more'), status === 'terminal' ? /already ended/ : /hasn't started/);
      assert.ok(!g.sent.some(f => f.method === 'session.interrupt' || f.method === 'session.steer'), 'nothing sent to the running turn');
    }
    c.conn.close();
  }
});

test('a dropped socket reconnects, replays missed events once, restores open prompts and never resubmits', async () => {
  let resumes = 0;
  const g = gateway({ answer: (method, params, s) => {
    if (method === 'session.resume' && ++resumes > 1) return { ...g.state.snapshot, running: true, last_sequence: g.seq(), pending: [g.row('adm-k4', 'go', { input: 'k4', gen: 5 })], prompts: [{ kind: 'approval', prompt_id: 'p-9', execution_generation: 5, command: 'deploy', choices: ['once', 'deny'] }] };
    if (method === 'prompt.submit') { s.after = () => { g.publish('message.start', {}, stamp('k4')); g.publish('message.delta', { text: 'A' }, stamp('k4')); s.drop(); g.publish('message.delta', { text: 'B' }, stamp('k4')); }; return receipt('k4'); }
    if (method === 'prompt.receipt') return receipt('k4');
  } });
  const c = open(g);
  c.send('go', 'k4');
  await pause(60);
  assert.equal(g.sockets.length, 2);
  const since = g.sent.find(f => f.method === 'session.events.since');
  assert.deepEqual(since.params, { session_id: BOT, last_sequence: 2, replay_epoch: 'e1' });
  assert.equal(c.text('adm-k4'), 'AB', 'the replayed A is not applied twice');
  assert.equal(g.sent.filter(f => f.method === 'prompt.submit').length, 1, 'never resubmitted');
  assert.equal(c.turn('a-k4').approval.requestId, 'p-9');
  assert.equal(c.turn('a-k4').reconnecting, false);
  c.conn.close();
});

test('a reconnect asks for the missed frames before re-attaching, and a live frame that beats the replay is not lost', async () => {
  const g = gateway({ since: (params, ring, s) => {
    // The gateway sends a live frame before it answers the replay (seq above the missed ones).
    const d = g.publish('message.delta', { text: 'D' }, stamp('k9'));
    s.deliver({ jsonrpc: '2.0', method: 'event', params: d });
    return { events: ring.filter(e => e.seq > params.last_sequence && e !== d), snapshot_required: false, replay_epoch: 'e1', latest_seq: d.seq };
  }, answer: (method, params, s) => {
    if (method === 'prompt.submit') { s.after = () => { g.publish('message.start', {}, stamp('k9')); g.publish('message.delta', { text: 'A' }, stamp('k9')); s.drop(); g.publish('message.delta', { text: 'B' }, stamp('k9')); g.publish('message.delta', { text: 'C' }, stamp('k9')); }; return receipt('k9'); }
    if (method === 'prompt.receipt') return receipt('k9');
  } });
  const c = open(g);
  c.send('go', 'k9');
  await pause(60);
  const second = g.methods(1);
  assert.ok(second.indexOf('session.events.since') < second.indexOf('session.resume'), `Hermes's catch-up order: ${second}`);
  assert.deepEqual(g.sent.find(f => f.socket === 1 && f.method === 'session.resume').params, { session_id: BOT, omit_messages: true });
  assert.equal(c.text('adm-k9'), 'ABCD');
  c.conn.close();
});

test('a turn on a stale Bot Chat id looks the chat up again (Desktop replaced it), instead of failing', async () => {
  const NEW = 'local-botchat-2';
  const g = gateway({ answer: (method, params, s) => {
    if (method === 'session.resume') return params.session_id === NEW ? { ...g.state.snapshot, session_id: NEW, last_sequence: 0 } : { error: 'not_bot_chat' };
    if (method === 'prompt.submit') { s.after = () => s.deliver({ jsonrpc: '2.0', method: 'event', params: { type: 'message.complete', session_id: NEW, payload: { text: 'ok', status: 'complete' }, seq: 1, replay_epoch: 'e1', ...stamp('k10') } }); return receipt('k10'); }
  } });
  let resolved = 0;
  const c = open(g, { resolve: async () => { resolved++; return NEW; } });
  c.send('hi', 'k10');
  await pause(40);
  assert.equal(resolved, 1);
  assert.equal(g.sent.find(f => f.method === 'prompt.submit').params.session_id, NEW);
  assert.equal(c.turn('a-k10').status, 'completed');
  assert.equal(c.turn('a-k10').text, 'ok');
  c.conn.close();
});

test('a Bot Chat the relay still refuses after a fresh lookup fails the turn once, with no retries', async () => {
  const g = gateway({ answer: (method) => method === 'session.resume' ? { error: 'not_bot_chat' } : undefined });
  let resolved = 0;
  const c = open(g, { resolve: async () => { resolved++; return BOT; } });
  c.send('hi', 'k12');
  await pause(60);
  assert.equal(resolved, 1);
  assert.equal(g.sockets.length, 1);
  assert.deepEqual([c.turn('a-k12').status, c.turn('a-k12').errorCode], ['failed', 'not_bot_chat']);
  assert.equal(g.sent.filter(f => f.method === 'prompt.submit').length, 0);
  assert.match(c.turns().at(-1).error, /^Live updates stopped/);
});

test('with a Cloudflare Access token configured, the socket and the bridge reads carry it (as bridge.ts does)', async () => {
  const g = gateway();
  const fetched = [];
  const fetchImpl = async (url, init) => { fetched.push(init.headers); return new Response(JSON.stringify({ messages: [] })); };
  const c = open(g, { cfClientId: 'cf-id.access', cfClientSecret: 'cf-secret-value' });
  await pause();
  assert.equal(g.sockets[0].headers['CF-Access-Client-Id'], 'cf-id.access');
  assert.equal(g.sockets[0].headers['CF-Access-Client-Secret'], 'cf-secret-value');
  c.conn.close();
  await new GatewayChatClient({ bridgeUrl: 'https://host.example.ts.net/bridge', bridgeKey: KEY, profile: 'mobile-demo', fetchImpl, cfClientId: 'cf-id.access', cfClientSecret: 'cf-secret-value' }).messages(BOT);
  assert.equal(fetched[0]['CF-Access-Client-Id'], 'cf-id.access');
  assert.equal(fetched[0]['CF-Access-Client-Secret'], 'cf-secret-value');
  const plain = gateway();
  const c2 = open(plain);
  await pause();
  assert.ok(!('CF-Access-Client-Id' in plain.sockets[0].headers));
  c2.conn.close();
});

test('a submit whose receipt was lost is sent again with the same key and shows the approval it asked for meanwhile', async () => {
  let submits = 0;
  const prompts = [{ kind: 'approval', prompt_id: 'p-5', execution_generation: 5, command: 'deploy', choices: ['once', 'deny'] }];
  const g = gateway({ answer: (method, params, s) => {
    if (method === 'session.resume' && submits) return { ...g.state.snapshot, running: true, last_sequence: 7, prompts };
    if (method === 'session.events.since') return { events: [], snapshot_required: true, replay_epoch: 'e1', latest_seq: 7 };
    if (method === 'prompt.submit' && !submits++) { s.drop(); return receipt(params.submission_id); } // admitted, but the receipt never arrives
  } });
  const c = open(g);
  c.send('deploy', 'k11');
  await pause(60);
  assert.deepEqual(g.sent.filter(f => f.method === 'prompt.submit').map(f => f.params.submission_id), ['k11', 'k11']);
  assert.equal(c.turn('a-k11').approval?.requestId, 'p-5', 'the open approval from the snapshot is shown');
  assert.equal(c.turn('a-k11').approval.runId, 'adm-k11');
  c.conn.close();
});

test('a Retry of a connection_lost turn (same key) shows the approval the admission is waiting on', async () => {
  let admitted = false;
  const g0 = gateway({ answer: (method, params, s) => { if (method === 'prompt.submit') { admitted = true; s.drop(); return receipt(params.submission_id); } } });
  const c = open((...a) => (admitted ? down() : g0.factory(...a)));
  c.send('deploy', 'k12');
  await pause(80);
  assert.equal(c.turn('a-k12').errorCode, 'connection_lost');
  c.conn.close();
  // Retry: the turn starts over with the same key, on a new connection that reaches Hermes.
  const g = gateway({ snapshot: { running: true, prompts: [{ kind: 'approval', prompt_id: 'p-9', execution_generation: 5, command: 'deploy', choices: ['once', 'deny'] }] } });
  const r = open(g);
  r.state = { ...r.state, turns: c.turns().map(t => t.id === 'a-k12' ? { id: 'a-k12', role: 'assistant', text: '', steps: [], status: 'streaming', prompt: 'deploy', key: 'k12' } : t) };
  r.conn.send('a-k12', 'deploy', 'k12');
  await pause(40);
  assert.equal(r.turn('a-k12').approval?.requestId, 'p-9');
  r.conn.close();
});

test('a Retry (same key) of a lost turn that Hermes already finished shows its reply, read from the receipt', async () => {
  let admitted = false;
  const g0 = gateway({ answer: (method, params, s) => { if (method === 'prompt.submit') { admitted = true; s.drop(); return receipt(params.submission_id); } } });
  const c = open((...a) => (admitted ? down() : g0.factory(...a)));
  c.send('long task', 'k16');
  await pause(80);
  assert.equal(c.turn('a-k16').errorCode, 'connection_lost');
  c.conn.close();
  // Hermes finished the turn meanwhile. The resubmit's answer names that admission, ended, but (as every
  // prompt.submit answer) carries no result: the reply is in the receipt with include_result.
  const g = gateway({ answer: (method, params) => {
    if (method === 'prompt.submit') return receipt(params.submission_id, { status: 'terminal', outcome: 'completed' });
    if (method === 'prompt.receipt') return receipt('k16', { status: 'terminal', outcome: 'completed', ...(params.include_result ? { result: { final_response: 'finished while away' } } : {}) });
  } });
  const r = open(g);
  r.state = { ...r.state, turns: c.turns().map(t => t.id === 'a-k16' ? { id: 'a-k16', role: 'assistant', text: '', steps: [], status: 'streaming', prompt: 'long task', key: 'k16' } : t) };
  r.conn.send('a-k16', 'long task', 'k16');
  await pause(40);
  assert.deepEqual([r.turn('a-k16').status, r.turn('a-k16').text], ['completed', 'finished while away']);
  assert.deepEqual(g.sent.filter(f => f.method === 'prompt.receipt').map(f => f.params), [{ session_id: BOT, admission_id: 'adm-k16', include_result: true }]);
  assert.deepEqual(r.effects.filter(e => e.type === 'done').map(e => [e.turnId, e.status, e.text]), [['a-k16', 'completed', 'finished while away']], 'one end, with the reply');
  r.conn.close();
});

test('a queued turn (no generation yet) that reconnects does not take another turn\'s open prompts', async () => {
  let resumes = 0;
  const g = gateway({ answer: (method, params, s) => {
    if (method === 'session.resume' && ++resumes > 1) return { ...g.state.snapshot, running: true, last_sequence: g.seq(), pending: [g.row('adm-desk', 'x'), g.row('adm-k13', 'later', { input: 'k13', status: 'queued', gen: null })],
      prompts: [{ kind: 'approval', prompt_id: 'p-desk', execution_generation: 6, command: 'x', choices: ['once', 'deny'] }] };
    if (method === 'prompt.submit') { s.after = () => s.drop(); return receipt(params.submission_id, { status: 'queued', execution_generation: undefined }); }
    if (method === 'prompt.receipt') return receipt('k13', { status: 'queued', execution_generation: undefined });
  } });
  const c = open(g);
  c.send('later', 'k13');
  await pause(60);
  assert.ok(g.sockets.length >= 2, 'reconnected');
  assert.ok(!c.reply('adm-k13').some(t => t.approval), 'the Desktop turn\'s approval is not shown on the phone turn');
  assert.equal(c.turn('a-k13').status, 'streaming');
  c.conn.close();
});

test('a transient JSON-RPC error during a turn reconnects instead of failing it', async () => {
  let resumes = 0;
  const g = gateway({ answer: (method, params) => {
    if (method === 'session.resume' && resumes++ === 1) return { error: '__internal' };
    if (method === 'prompt.receipt') return receipt('k14', { status: 'terminal', outcome: 'completed', result: { final_response: 'ok' } });
  } });
  const c = open(g);
  c.send('x', 'k14');
  await pause(20);
  g.sockets[0].drop();
  await pause(80);
  assert.equal(c.turn('a-k14').status, 'completed');
  assert.equal(c.turn('a-k14').text, 'ok');
  c.conn.close();
});

// Hermes answers `runtime_draining` (code 4001, data.reason) while its owner restarts: nothing new was
// admitted, and the same request answers once the successor is up (hermes_cli/gateway_owner_restart.py).
test('a gateway restart (the re-attach answered runtime_draining) backs off and re-attaches: the turn keeps its key and settles', async () => {
  let resumes = 0;
  const g = gateway({ answer: (method, params, s) => {
    if (method === 'session.resume' && ++resumes > 1 && resumes <= 3) return { error: 'runtime_draining' };
    if (method === 'prompt.submit') { s.after = () => { g.publish('message.start', {}, stamp('k20')); s.drop(); }; return receipt('k20'); }
    if (method === 'prompt.receipt') return receipt('k20', { status: 'terminal', outcome: 'completed', result: { final_response: 'done after the restart' } });
  } });
  const c = open(g);
  c.send('long task', 'k20');
  await pause(80);
  assert.ok(!c.events.some(e => e.type === 'refused'), 'a restart is not a refusal');
  assert.equal(c.conn.closed, false);
  assert.ok(!c.turns().some(t => /Live updates stopped/.test(t.error ?? '')));
  assert.deepEqual([c.turn('a-k20').status, c.turn('a-k20').text], ['completed', 'done after the restart']);
  assert.deepEqual(g.sent.filter(f => f.method === 'prompt.submit').map(f => f.params.submission_id), ['k20'], 'admitted once, never sent again');
  c.conn.close();
});

test('a restart that outlasts the retry budget gives the turn up as connection_lost (Retry reuses its key); the receipt settles it once Hermes is back', async () => {
  let draining = false;
  const g = gateway({ answer: (method, params, s) => {
    if (method === 'session.resume' && draining) return { error: 'runtime_draining' };
    if (method === 'prompt.submit') { s.after = () => { draining = true; s.drop(); }; return receipt('k21'); }
    if (method === 'prompt.receipt') return receipt('k21', { status: 'terminal', outcome: 'completed', result: { final_response: 'finished by the successor' } });
  } });
  const c = open(g);
  c.send('long task', 'k21');
  await pause(80);
  assert.deepEqual([c.turn('a-k21').status, c.turn('a-k21').errorCode], ['failed', 'connection_lost'], 'provisional, so Retry reuses the key');
  assert.equal(c.conn.closed, false, 'the connection keeps trying');
  draining = false;
  await pause(60);
  assert.deepEqual([c.turn('a-k21').status, c.turn('a-k21').text], ['completed', 'finished by the successor']);
  assert.ok(!c.events.some(e => e.type === 'refused'));
  assert.equal(g.sent.filter(f => f.method === 'prompt.submit').length, 1);
  c.conn.close();
});

test('a send refused while Hermes restarts (runtime_draining, runtime_retired) is sent again with the same key until it is admitted', async () => {
  for (const reason of ['runtime_draining', 'runtime_retired']) {
    let submits = 0;
    const g = gateway({ answer: (method, params) => {
      if (method === 'prompt.submit' && ++submits <= 2) return { error: reason };
      if (method === 'prompt.submit') return receipt(params.submission_id);
    } });
    const c = open(g);
    c.send('hello', 'k22');
    await pause(80);
    assert.deepEqual(g.sent.filter(f => f.method === 'prompt.submit').map(f => f.params.submission_id), ['k22', 'k22', 'k22'], reason);
    assert.deepEqual([c.turn('a-k22').status, c.turn('a-k22').runId], ['streaming', 'adm-k22'], reason);
    assert.ok(!c.events.some(e => e.type === 'submitFailed' || e.type === 'refused'), reason);
    // A retired owner's connection is stale (gateway/session_authorities.py require_serving): the send
    // goes again on a new one, which reaches its successor. A draining owner keeps the connection.
    assert.equal(g.sockets.length, reason === 'runtime_retired' ? 3 : 1, reason);
    c.conn.close();
  }
  // Refused for longer than the retry budget: given up on as connection_lost, so Retry reuses the key.
  const g = gateway({ answer: (method) => method === 'prompt.submit' ? { error: 'runtime_draining' } : undefined });
  const c = open(g);
  c.send('hello', 'k23');
  await pause(80);
  assert.deepEqual([c.turn('a-k23').status, c.turn('a-k23').errorCode], ['failed', 'connection_lost']);
  assert.equal(g.sent.filter(f => f.method === 'prompt.submit').length, 3, 'one try per step of the backoff');
  c.conn.close();
});

test('a re-attach whose resume lands on a new segment (first compaction: old tip == root) counts as moved', async () => {
  const sock = { request: async (method) => method === 'session.events.since'
    ? { events: [], snapshot_required: false, replay_epoch: 'e1', latest_seq: 3 }
    : { session_id: 'seg-1', replay_epoch: 'e2', last_sequence: 0, pending: [], prompts: [] } };
  const r = await attachBotChat(sock, {}, { root: 'root-0', tip: 'root-0' }, { lastSeq: 3, epoch: 'e1' });
  assert.equal(r.moved, true);
  assert.deepEqual(r.ids, { root: 'root-0', tip: 'seg-1' });
});

test('a turn that finished while disconnected ends from its receipt; an unknown one is never replayed', async () => {
  for (const [outcome, status, expect] of [['completed', 'terminal', 'completed'], [null, 'unknown', 'unknown']]) {
    const g = gateway({ since: () => ({ events: [], snapshot_required: true, truncated: true, replay_epoch: 'e2', latest_seq: 9 }), answer: (method, params, s) => {
      if (method === 'prompt.submit') { s.after = () => s.drop(); return receipt('k5'); }
      if (method === 'prompt.receipt') return receipt('k5', { status, outcome, ...(status === 'terminal' ? { result: { final_response: 'Done while away' } } : {}) });
    } });
    const c = open(g);
    c.send('x', 'k5');
    await pause(60);
    assert.equal(c.turn('a-k5').status, expect, outcome);
    if (expect === 'completed') assert.equal(c.turn('a-k5').text, 'Done while away');
    if (expect === 'unknown') assert.equal(c.turn('a-k5').errorCode, 'unknown_execution');
    assert.equal(g.sent.filter(f => f.method === 'prompt.submit').length, 1);
    c.conn.close();
  }
});

test('when the relay cannot be reached the turn fails as connection_lost (provisionally: the receipt or history settles it later)', async () => {
  const c = open(down);
  c.send('x', 'k6');
  await pause(60);
  assert.deepEqual([c.turn('a-k6').status, c.turn('a-k6').errorCode], ['failed', 'connection_lost']);
  assert.deepEqual(c.effects.filter(e => e.type === 'done').map(e => [e.turnId, e.own, e.code]), [['a-k6', true, 'connection_lost']]);
  c.conn.close();
});

test('every send gets its own retry budget: a second one during the same outage also ends as connection_lost', async () => {
  const c = open(down);
  c.send('x', 'k6a');
  await pause(60);
  assert.equal(c.turn('a-k6a').errorCode, 'connection_lost');
  c.send('y', 'k6b');
  await pause(60);
  assert.deepEqual([c.turn('a-k6b').status, c.turn('a-k6b').errorCode], ['failed', 'connection_lost']);
  c.conn.close();
});

test('after a lost connection, the next attach asks the receipt of the turn it gave up on, and shows how it ended', async () => {
  let reachable = true;
  const g = gateway({ answer: (method, params, s) => {
    if (method === 'prompt.submit') { s.after = () => { reachable = false; s.drop(); }; return receipt('k15'); }
    if (method === 'prompt.receipt') return receipt('k15', { status: 'terminal', outcome: 'completed', result: { final_response: 'done while away' } });
  } });
  const c = open((...a) => (reachable ? g.factory(...a) : down()));
  c.send('long', 'k15');
  await pause(60);
  assert.equal(c.turn('a-k15').errorCode, 'connection_lost');
  reachable = true;
  await pause(40);
  assert.ok(g.sent.some(f => f.method === 'prompt.receipt' && f.params.admission_id === 'adm-k15'));
  assert.deepEqual([c.turn('a-k15').status, c.turn('a-k15').text], ['completed', 'done while away']);
  c.conn.close();
});

test('a submit Hermes refuses ends that turn with its reason; the connection stays', async () => {
  const g = gateway({ answer: (method) => method === 'prompt.submit' ? { error: 'not_bot_chat' } : undefined });
  const c = open(g);
  c.send('x', 'k7');
  await pause(30);
  assert.deepEqual([c.turn('a-k7').status, c.turn('a-k7').errorCode, c.turn('a-k7').error], ['failed', 'not_bot_chat', 'Hermes refused the message (not_bot_chat).']);
  assert.equal(g.sockets[0].readyState, 1);
  c.conn.close();
});

test('images are not sent through the shared chat yet; the turn says so instead of dropping them', async () => {
  const g = gateway();
  const c = open(g);
  c.state = { ...c.state, turns: [{ id: 'a-k8', role: 'assistant', text: '', steps: [], status: 'streaming', key: 'k8' }] };
  c.conn.send('a-k8', [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }], 'k8');
  await pause(10);
  assert.equal(c.turn('a-k8').errorCode, 'attachments_unsupported');
  assert.equal(c.turn('a-k8').error, TEXT_ONLY);
  assert.ok(!g.sent.some(f => f.method === 'prompt.submit'));
  c.conn.close();
});

test('history comes from the bridge (session.transcript of the Bot Chat)', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, auth: init.headers.Authorization }); return new Response(JSON.stringify({ session_id: BOT, messages: [{ role: 'user', content: 'hi', timestamp: 1 }] })); };
  const c = new GatewayChatClient({ bridgeUrl: 'https://host.example.ts.net/bridge', bridgeKey: KEY, profile: 'mobile-demo', fetchImpl, socketFactory() { throw new Error('no socket for history'); } });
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
