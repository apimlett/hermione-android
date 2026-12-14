// Hermes restarting, as every request on the shared Bot Chat's one connection meets it (bot-chat-connection.ts
// `ask`: one policy for all of them). `runtime_draining` (the owner is restarting) and `storage_unavailable` (its
// store is briefly busy) are asked again on the same connection after a wait. `runtime_retired` (the connection
// belongs to an owner that retired: Hermes refuses everything on it and sends it nothing more, but leaves it open,
// gateway/session_controls.py dispatch) is asked again on a new connection, attached to the successor. Every try
// carries the same key; past the retry budget the user gets a state they can recover from, never a spinning turn.
// Fake sockets: client behaviour, not live Hermes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gw, gateway, open, pause, receipt, stamp, DESKTOP } from './bot-chat-harness.mjs';

/** Refuses the first request `match` accepts with `reason`, then answers as `then` does (or the default). */
function refuseOnce(match, reason, then = () => undefined) {
  let done = false;
  return (method, params, s, g) => {
    if (!done && match(method, params)) { done = true; return { error: reason }; }
    return then(method, params, s, g);
  };
}
const only = (name) => (method) => method === name;
/** Waits until `ok()` holds: fake-socket timing stretches when the machine is busy. */
async function until(ok, ms = 3000) {
  const end = Date.now() + ms;
  while (!ok()) { if (Date.now() > end) throw new Error(`timed out waiting for: ${ok}`); await pause(2); }
}
const live = (c) => () => c.state.sync?.conn === 'live';
const sent = (g, method) => g.sent.filter(f => f.method === method).length;

// Every kind of request the connection makes to Hermes, each refused once.
const KINDS = [
  { kind: 'a send (prompt.submit)', method: 'prompt.submit',
    async run(reason) {
      const g = gateway({ answer: refuseOnce(only('prompt.submit'), reason) });
      const c = open(g);
      c.send('hello', 'k1');
      await until(() => c.turn('a-k1').runId === 'adm-k1');
      return { g, c };
    },
    check({ c }) { assert.deepEqual([c.turn('a-k1').status, c.turn('a-k1').runId], ['streaming', 'adm-k1'], 'admitted under its key'); } },
  // The outcome request: the phone's turn was admitted, its socket dropped, and it finished meanwhile. The
  // re-attach asks how it ended.
  { kind: 'the outcome request (prompt.receipt with its result)', method: 'prompt.receipt',
    async run(reason) {
      const g = gateway({ answer: refuseOnce(only('prompt.receipt'), reason, (method, params, s, g) => {
        if (method === 'prompt.submit') { s.after = () => { g.publish('message.start', {}, stamp('k2')); s.drop(); }; return receipt('k2'); }
        if (method === 'prompt.receipt') return receipt('k2', { status: 'terminal', outcome: 'completed', result: { final_response: 'finished meanwhile' } });
      }) });
      const c = open(g);
      c.send('long task', 'k2');
      await until(() => c.turn('a-k2').status === 'completed');
      return { g, c };
    },
    check({ c }) {
      assert.deepEqual([c.turn('a-k2').status, c.turn('a-k2').text], ['completed', 'finished meanwhile']);
      assert.equal(c.state.busy, false);
    } },
  { kind: 'an approval answer (approval.respond)', method: 'approval.respond',
    async run(reason) {
      const g = gateway({ answer: refuseOnce(only('approval.respond'), reason) });
      const c = open(g);
      await until(live(c));
      g.foreignTurn('adm-d', 'clean up', { frames: ['start', 'approval:p-9'] });
      await until(() => c.turn('m-adm-d')?.approval);
      const result = await c.conn.approve('adm-d', 'p-9', 6, 'once');
      return { g, c, result };
    },
    check({ result }) { assert.deepEqual(result, { status: 'resolved' }); } },
  { kind: 'a clarification answer (clarify.respond)', method: 'clarify.respond',
    async run(reason) {
      const g = gateway({ answer: refuseOnce(only('clarify.respond'), reason) });
      const c = open(g);
      await until(live(c));
      g.foreignTurn('adm-d', 'tidy up', { frames: ['start'] });
      g.publish('clarify.request', { kind: 'clarify', prompt_id: 'q-1', execution_generation: 6, question: 'Which folder?', choices: ['a', 'b'] }, { admission_id: 'adm-d', execution_generation: 6 });
      await until(() => c.reply('adm-d').some(t => t.approval));
      const result = await c.conn.clarify('adm-d', 'q-1', 6, 'a');
      return { g, c, result };
    },
    check({ result }) { assert.deepEqual(result, { status: 'resolved' }); } },
  { kind: 'a Stop (session.interrupt)', method: 'session.interrupt',
    async run(reason) {
      const g = gateway({ answer: refuseOnce(only('session.interrupt'), reason, (method, params, s, g) => {
        if (method === 'prompt.submit') { s.after = () => g.publish('message.start', {}, stamp('k5')); return receipt('k5'); }
      }) });
      const c = open(g);
      c.send('long job', 'k5');
      await until(() => c.state.sync?.gens?.['adm-k5'] === 5);
      const result = await c.conn.stop('adm-k5');
      return { g, c, result };
    },
    check({ result }) { assert.equal(result.execution_generation, 5); } },
  { kind: 'a Steer (session.steer)', method: 'session.steer',
    async run(reason) {
      const g = gateway({ answer: refuseOnce(only('session.steer'), reason, (method, params, s, g) => {
        if (method === 'prompt.submit') { s.after = () => g.publish('message.start', {}, stamp('k6')); return receipt('k6'); }
      }) });
      const c = open(g);
      c.send('long job', 'k6');
      await until(() => c.state.sync?.gens?.['adm-k6'] === 5);
      await c.conn.steer('adm-k6', 'also check the logs');
      return { g, c };
    },
    check({ g }) { assert.equal(g.sent.filter(f => f.method === 'session.steer').length, 2, 'taken once it was asked again'); } },
  // Stop of a turn whose generation the chat doesn't know asks its receipt first.
  { kind: "the lookup of a turn's generation for Stop (prompt.receipt)", method: 'prompt.receipt',
    async run(reason) {
      const g = gateway({ snapshot: { running: true, execution_generation: 9 }, answer: refuseOnce(only('prompt.receipt'), reason,
        (method) => method === 'prompt.receipt' ? receipt('A', { execution_generation: 7 }) : undefined) });
      const c = open(g);
      await until(live(c));
      await c.conn.stop('adm-A');
      return { g, c };
    },
    check({ g }) { assert.equal(g.sent.find(f => f.method === 'session.interrupt').params.execution_generation, 7, "the admission's own generation"); } },
  { kind: "the connection's client label (client.capabilities)", method: 'client.capabilities',
    async run(reason) {
      const g = gateway({ answer: refuseOnce(only('client.capabilities'), reason) });
      const c = open(g);
      await until(() => live(c)() && sent(g, 'client.capabilities') >= 2);
      return { g, c };
    },
    check({ c }) { assert.equal(c.state.sync.conn, 'live'); } },
  { kind: 'the liveness ping (ping)', method: 'ping',
    async run(reason) {
      const g = gateway({ answer: refuseOnce(only('ping'), reason) });
      const c = open(g, { probeMs: 10 });
      await until(() => live(c)() && sent(g, 'ping') >= 2);
      return { g, c };
    },
    check({ c }) { assert.equal(c.state.sync.conn, 'live'); } },
];

for (const k of KINDS) for (const reason of ['runtime_draining', 'runtime_retired']) {
  const where = reason === 'runtime_retired' ? 'on a new connection to the successor' : 'on the same connection';
  test(`${k.kind} refused ${reason} is asked again ${where}, with the same params`, async () => {
    const ctx = await k.run(reason);
    try {
      const tries = ctx.g.sent.filter(f => f.method === k.method);
      assert.ok(tries.length >= 2, `asked again (${tries.length} tries)`);
      assert.deepEqual(tries[1].params, tries[0].params, 'the same request: same key, prompt id or generation');
      if (reason === 'runtime_retired') {
        assert.ok(tries[1].socket > tries[0].socket, 'on a new connection');
        assert.equal(ctx.g.sockets[tries[0].socket].readyState, 3, "the retired owner's connection is closed");
      } else {
        assert.equal(tries[1].socket, tries[0].socket, 'on the same connection');
        assert.equal(ctx.g.sockets[tries[0].socket].readyState, 1, 'which stays open');
      }
      assert.ok(!ctx.c.events.some(e => ['refused', 'submitFailed', 'lost'].includes(e.type)), 'nothing given up on');
      assert.equal(ctx.c.conn.closed, false);
      k.check(ctx);
    } finally { ctx.c.conn.close(); }
  });
}

test('the first outcome request after a reconnect is refused runtime_draining (Hermes restarting): asked again, the turn settles once Hermes answers', async () => {
  // The phone's turn is admitted; Hermes restarts. The socket drops, the new process has a new replay epoch (so
  // nothing is replayed), and the turn finishes on the successor while the phone reconnects. The re-attach succeeds
  // (session.resume is served during a restart), but the successor's owner isn't ready yet: the receipt is refused.
  let refusals = 0;
  const g = gateway({
    since: () => ({ events: [], snapshot_required: true, truncated: true, replay_epoch: 'e2', latest_seq: 0 }),
    answer: (method, params, s) => {
      if (method === 'prompt.submit') { s.after = () => { g.publish('message.start', {}, stamp('k30')); s.drop(); }; return receipt('k30'); }
      if (method === 'session.resume' && g.sockets.indexOf(s) > 0) return { ...g.state.snapshot, replay_epoch: 'e2', last_sequence: 0, running: false, pending: [] };
      if (method === 'prompt.receipt' && refusals++ < 1) return { error: 'runtime_draining' };
      if (method === 'prompt.receipt') return receipt('k30', { status: 'terminal', outcome: 'completed', result: { final_response: 'Finished on the successor' } });
    } });
  const c = open(g);
  c.send('long task', 'k30');
  await until(() => c.turn('a-k30').status === 'completed');
  try {
    assert.deepEqual([c.turn('a-k30').status, c.turn('a-k30').text], ['completed', 'Finished on the successor']);
    assert.equal(c.state.busy, false, 'the chat is free: no turn left spinning, Retry and new sends work');
    assert.deepEqual(g.sent.filter(f => f.method === 'prompt.receipt').map(f => f.socket), [1, 1], 'asked again on the healthy connection');
    assert.equal(g.sent.filter(f => f.method === 'prompt.submit').length, 1, 'never resubmitted');
    assert.equal(g.sockets.length, 2);
  } finally { c.conn.close(); }
});

test("a same-key Retry of a turn Hermes already finished: its outcome request, refused while Hermes's store is busy, is asked again and the reply shows", async () => {
  let refusals = 0;
  const g = gateway({ answer: (method, params) => {
    if (method === 'prompt.submit') return receipt(params.submission_id, { status: 'terminal', outcome: 'completed' });
    if (method === 'prompt.receipt' && refusals++ < 2) return { error: 'storage_unavailable' };
    if (method === 'prompt.receipt') return receipt('k31', { status: 'terminal', outcome: 'completed', result: { final_response: 'done before the Retry' } });
  } });
  const c = open(g);
  c.state = { ...c.state, turns: [{ id: 'u-k31', role: 'user', text: 'long task' }, { id: 'a-k31', role: 'assistant', text: '', steps: [], status: 'streaming', prompt: 'long task', key: 'k31' }] };
  c.conn.send('a-k31', 'long task', 'k31');
  await until(() => c.turn('a-k31').status === 'completed');
  try {
    assert.deepEqual([c.turn('a-k31').status, c.turn('a-k31').text], ['completed', 'done before the Retry']);
    assert.equal(g.sent.filter(f => f.method === 'prompt.receipt').length, 3);
  } finally { c.conn.close(); }
});

test('an outcome Hermes keeps refusing past the retry budget gives the turn up for now (connection_lost: the chat is free, Retry reuses its key), and it is asked again until it settles', async () => {
  let draining = true;
  const g = gateway({ answer: (method, params, s) => {
    if (method === 'prompt.submit') { s.after = () => { g.publish('message.start', {}, stamp('k32')); s.drop(); }; return receipt('k32'); }
    if (method === 'prompt.receipt' && draining) return { error: 'runtime_draining' };
    if (method === 'prompt.receipt') return receipt('k32', { status: 'terminal', outcome: 'completed', result: { final_response: 'finally' } });
  } });
  const c = open(g);
  c.send('long task', 'k32');
  await until(() => c.turn('a-k32').errorCode === 'connection_lost');
  try {
    assert.deepEqual([c.turn('a-k32').status, c.turn('a-k32').errorCode], ['failed', 'connection_lost'], 'not left spinning');
    assert.match(c.turn('a-k32').error, /restarting/);
    assert.equal(c.state.busy, false);
    assert.equal(g.sockets.length, 2, 'the healthy connection stays');
    draining = false;
    await until(() => c.turn('a-k32').status === 'completed');
    assert.deepEqual([c.turn('a-k32').status, c.turn('a-k32').text, c.turn('a-k32').errorCode], ['completed', 'finally', undefined], 'asked again until it settled');
  } finally { c.conn.close(); }
});

test('an outcome given up on in the background is asked again when the app comes back, on the connection that stayed attached', async () => {
  // Two of the phone's turns: A runs, B waits behind it, so the connection stays attached in the background.
  let busy = false;
  const g = gateway({ answer: (method, params, s) => {
    if (method === 'prompt.submit' && params.submission_id === 'k40') { s.after = () => g.publish('message.start', {}, stamp('k40')); return receipt('k40'); }
    if (method === 'prompt.submit') return receipt(params.submission_id, { status: 'queued', execution_generation: null });
    if (method === 'prompt.receipt' && params.admission_id === 'adm-k40') return busy ? { error: 'storage_unavailable' } : receipt('k40', { status: 'terminal', outcome: 'completed', result: { final_response: 'A is done' } });
    if (method === 'prompt.receipt') return receipt(params.admission_id.slice(4), { status: 'queued', execution_generation: null });
  } });
  const c = open(g);
  c.send('task A', 'k40');
  await until(() => c.turn('a-k40').runId === 'adm-k40');
  c.send('task B', 'k41');
  await until(() => c.turn('a-k41').runId === 'adm-k41');
  c.conn.background(true);
  busy = true;
  g.sockets[0].drop(); // re-attached quietly in the background (the phone's turns need it); A's outcome isn't given
  await until(() => c.turn('a-k40').errorCode === 'connection_lost');
  try {
    assert.deepEqual([c.turn('a-k40').status, c.turn('a-k40').errorCode], ['failed', 'connection_lost']);
    assert.equal(c.turn('a-k41').status, 'streaming');
    const sockets = g.sockets.length;
    assert.equal(g.sockets.at(-1).readyState, 1, 'kept for B');
    busy = false;
    c.conn.background(false);
    await until(() => c.turn('a-k40').status === 'completed');
    assert.deepEqual([c.turn('a-k40').status, c.turn('a-k40').text], ['completed', 'A is done']);
    assert.equal(g.sockets.length, sockets, 'asked on the connection that stayed, without a re-attach');
  } finally { c.conn.close(); }
});

test('an answer Hermes keeps refusing past the retry budget fails with a message saying Hermes is restarting', async () => {
  const g = gateway({ answer: (method) => method === 'approval.respond' ? { error: 'runtime_draining' } : undefined });
  const c = open(g);
  await until(live(c));
  try {
    await assert.rejects(c.conn.approve('adm-d', 'p-9', 6, 'once'), /restarting/);
    assert.equal(g.sent.filter(f => f.method === 'approval.respond').length, 3, 'one try per step of the backoff');
    assert.equal(c.conn.closed, false);
  } finally { c.conn.close(); }
});

test('a send answered by a transient server error on a healthy connection is sent again with the same key', async () => {
  let fails = 1;
  const g = gateway({ answer: (method) => method === 'prompt.submit' && fails-- > 0 ? { error: '__internal' } : undefined });
  const c = open(g);
  c.send('hello', 'k33');
  await until(() => c.turn('a-k33').runId === 'adm-k33');
  try {
    assert.deepEqual(g.sent.filter(f => f.method === 'prompt.submit').map(f => [f.socket, f.params.submission_id]), [[0, 'k33'], [0, 'k33']]);
    assert.deepEqual([c.turn('a-k33').status, c.turn('a-k33').runId], ['streaming', 'adm-k33']);
  } finally { c.conn.close(); }
});

test('an answer whose socket drops before Hermes replies is sent again once re-attached (its prompt id keeps it to one)', async () => {
  let dropped = false;
  const g = gateway({ answer: (method, params, s) => { if (method === 'approval.respond' && !dropped) { dropped = true; s.drop(); } } });
  const c = open(g);
  await until(live(c));
  g.foreignTurn('adm-d', 'deploy', { frames: ['start', 'approval:p-9'] });
  await until(() => c.turn('m-adm-d')?.approval);
  try {
    assert.deepEqual(await c.conn.approve('adm-d', 'p-9', 6, 'once'), { status: 'resolved' });
    assert.deepEqual(g.sent.filter(f => f.method === 'approval.respond').map(f => f.socket), [0, 1]);
  } finally { c.conn.close(); }
});

test('a steer (it has no key) is sent again only after a refusal: after a dropped socket or a server error Hermes may already have it', async () => {
  for (const how of ['drop', '__internal']) {
    let first = true;
    const g = gateway({ answer: (method, params, s, g) => {
      if (method === 'prompt.submit') { s.after = () => g.publish('message.start', {}, stamp('k34')); return receipt('k34'); }
      if (method === 'session.steer' && first) { first = false; if (how === 'drop') { s.drop(); return undefined; } return { error: '__internal' }; }
    } });
    const c = open(g);
    c.send('long job', 'k34');
    await until(() => c.state.sync?.gens?.['adm-k34'] === 5);
    try {
      await assert.rejects(c.conn.steer('adm-k34', 'also this'));
      await pause(30);
      assert.equal(g.sent.filter(f => f.method === 'session.steer').length, 1, how);
    } finally { c.conn.close(); }
  }
});

test("a quiet chat on a retired owner's connection finds out from its liveness ping, re-attaches, and shows Desktop's next turn", async () => {
  let retired = false;
  const g = gateway({ refuse: (method, params, s) => retired && g.sockets.indexOf(s) === 0 ? 'runtime_retired' : null });
  const c = open(g, { probeMs: 10 });
  await until(live(c));
  try {
    // The owner retires in-process: the socket stays open, but its fanout is gone and every request on it is refused.
    retired = true;
    g.sockets[0].attached = false;
    await until(() => g.sockets.length === 2 && g.sockets[1].attached && live(c)());
    assert.equal(g.sockets.length, 2, 're-attached');
    assert.equal(g.sockets[0].readyState, 3);
    g.foreignTurn('adm-after', 'after the restart', { frames: ['start', 'delta:Hi'] });
    await until(() => c.text('adm-after') === 'Hi');
    assert.equal(c.text('adm-after'), 'Hi');
  } finally { c.conn.close(); }
});

test("an attach's read of a running turn's progress that Hermes can't answer now gets one more try, then the attach goes on without it", async () => {
  // Live frames are held until the attach is done: a busy store must not hold them for the whole retry budget.
  const g = gateway({ snapshot: { running: true, execution_generation: 6, pending: [{ admission_id: 'adm-run', input_id: 'desk-r', text: 'long job', status: 'started', execution_generation: 6, client: DESKTOP }] },
    answer: (method) => method === 'session.events.since' ? { error: 'storage_unavailable' } : undefined });
  const c = open(g);
  await until(live(c));
  try {
    assert.deepEqual(g.sent.filter(f => f.method === 'session.events.since').map(f => f.socket), [0, 0], 'asked once more, on the same connection');
    assert.equal(c.state.sync.conn, 'live', 'attached without it');
    assert.equal(g.sockets.length, 1);
    assert.equal(c.turn('mu-adm-run').text, 'long job', 'the running turn shows from here on');
  } finally { c.conn.close(); }
});

test('the policy: which failures are asked again, and how', () => {
  const { retryOf, GatewayRpcError, BotChatRefused, GatewayTransient } = gw;
  assert.equal(retryOf(new GatewayRpcError('runtime_draining')), 'wait');
  assert.equal(retryOf(new GatewayRpcError('storage_unavailable')), 'wait');
  assert.equal(retryOf(new GatewayTransient('Hermes had a transient error (Internal error).')), 'wait');
  assert.equal(retryOf(new GatewayRpcError('runtime_retired')), 'reconnect');
  assert.equal(retryOf(new Error('connection closed')), 'dropped');
  assert.equal(retryOf(new GatewayRpcError('not_bot_chat')), 'final');
  assert.equal(retryOf(new GatewayRpcError('stale_generation')), 'final');
  assert.equal(retryOf(new BotChatRefused('runtime_draining', 'refused for good')), 'final');
});