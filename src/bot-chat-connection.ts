// One gateway connection per open shared Bot Chat (docs/prd/shared-conversation.md, "Sync model v2"). The
// same socket sends the phone's turns, answers prompts, stops and steers, and receives every surface's
// turns. This file is transport only: the attach order, the replay cursor, reconnects with backoff and the
// requests, each under one restart policy (`ask`). What each event means for the chat is chat-sync.ts's
// reducer (host.dispatch).
//
// Mirroring is the gateway's own multi-surface mechanism, the one the classic CLI uses for its
// "── continued on Desktop ──" lines (hermes_cli/gateway_tools_notify.py viewer_turn_event): every attached
// viewer receives every frame of the session (gateway/session_events.py SessionEvents fanout); execution
// frames carry the turn's admission_id and execution_generation; the owner publishes the pending admission
// rows in session.info with each row's input_id (its prompt.submit submission_id) and client label
// (gateway/session_authority.py _publish_pending). A row whose input_id is one of the phone's submission
// keys is the phone's own turn (the CLI's mark_own, hermes_cli/gateway_connection.py).
import type { ApprovalChoice } from "./chat-model";
import { emptySync, generationOf, ownRunning, ownUnsettled, type ChatState, type SyncEvent } from "./chat-sync";
import { attachBotChat, type BotChatIds, DEFAULT_BACKOFF, GatewayRpcError, GatewaySocket, GatewayTransient, retryOf, SHARED_CHAT_CLIENT, type SharedChatOptions } from "./gateway-chat";
import type { TurnInput } from "./run-stream";

export type BotChatHost = { dispatch(ev: SyncEvent): void; chat(): ChatState | undefined };
/** What app-state uses: the turn controls mirror ChatClient's, so the UI code is the same in both modes. */
export type BotChatHandle = {
  send(turnId: string, input: TurnInput, key: string): void;
  approve(runId: string, requestId: string, executionGeneration: number, choice: ApprovalChoice): Promise<unknown>;
  clarify(runId: string, requestId: string, executionGeneration: number, answer: string): Promise<unknown>;
  stop(runId: string): Promise<unknown>;
  steer(runId: string, text: string): Promise<void>;
  /** The app went to the background (true) or came back. In the background the socket is paused unless
   *  the phone's own turn is in flight or a request (an answer tapped on a notification) needs it; it then
   *  keeps it quietly (no reconnecting state, no budget), and pauses again once nothing does. */
  background(on: boolean): void;
  close(): void;
  /** Closed for good (closed by the app, or the Bot Chat was refused): reopening the chat opens a new one. */
  readonly closed: boolean;
};

const BACKFILL = 400; // frames of the replay ring read for turns already running at an attach
const PROBE_MS = 30_000; // an attached connection asks `ping` this often (a retired owner refuses it)
export const TEXT_ONLY = "Images and files can't be sent to the shared Bot Chat from the phone yet. Send the text on its own, or attach it on Hermes Desktop.";

/** How the restart policy (`ask`) may ask a request again. */
type Ask = {
  /** Safe to send again where Hermes may already have acted on it (after a dropped connection or a server
   *  error): it carries a key (a submission key, a prompt id, a generation) or only reads. A steer has none. */
  repeat: boolean;
  /** The phone's own turn (a send, its outcome): it waits for the connection to (re-)attach however long that
   *  takes (the loop's own budget gives the turn up meanwhile, and the turn keeps the connection). Otherwise
   *  it's a person's control: it waits one request deadline for the connection and keeps it, even in the
   *  background, while it's asked. */
  turn?: boolean;
  /** A request of one socket (its client label, its liveness ping, its attach's backfill): asked on that
   *  socket only, params as given; given up when the socket goes (the next connection asks its own). */
  on?: GatewaySocket;
  /** Still wanted? Checked before every try (a send given up on, a turn settled meanwhile). */
  still?: () => boolean;
  /** At most this many tries; default one per backoff step. */
  tries?: number;
};

/** Why Hermes hasn't answered (the last failure of a request). */
function why(e: unknown): string {
  if (e instanceof GatewayRpcError) return e.reason === "storage_unavailable" ? `Hermes's store is busy (${e.reason})` : `Hermes is restarting (${e.reason})`;
  const m = String((e as Error)?.message ?? e).replace(/\.$/, "");
  return e instanceof GatewayTransient ? m : `The connection to Hermes dropped (${m})`;
}
/** The retry budget ran out and Hermes still hasn't answered: the caller shows a state the user can recover from. */
export class NotAnswered extends Error {
  constructor(public last: unknown) { super(`${why(last)}; try again in a moment.`); this.name = "NotAnswered"; }
}
/** No longer wanted (`Ask.still`): dropped without a word. */
class Superseded extends Error {}
const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class BotChatConnection implements BotChatHandle {
  private sock: GatewaySocket | null = null;
  private live = false;
  closed = false;
  private bg = false;
  private attached = false;
  private ids: BotChatIds;
  private epoch: string | undefined;
  private lastSeq = 0;
  /** Sends without a receipt yet; each is submitted (again) under the same key, so Hermes keeps one admission. */
  private outbox: { turnId: string; text: string; key: string; inFlight: boolean }[] = [];
  private wake: (() => void) | null = null;
  /** Connect failures in a row, and whether the phone's own turns were already given up on for them. */
  private failures = 0;
  private lost = false;
  /** Requests waiting for the connection to (re-)attach. */
  private waiting: { resolve: () => void; reject: (e: Error) => void }[] = [];
  /** Controls waiting for the socket or in flight on it (an approval tapped on a notification, say). */
  private using = 0;
  /** The phone's admissions whose outcome is being asked (`settle`). */
  private asking = new Set<string>();
  private probe: ReturnType<typeof setTimeout> | undefined;

  constructor(private o: SharedChatOptions, root: string, private host: BotChatHost) {
    this.ids = { root, tip: root };
  }

  start() { void this.loop(); return this; }

  private ownBusy() { return this.outbox.length > 0 || ownRunning(this.host.chat()).length > 0 || !!this.host.chat()?.busy; }
  /** What keeps the socket in the background: the phone's own turn in flight, or a request. */
  private needed() { return this.ownBusy() || this.using > 0; }

  private sleep(ms: number) {
    return new Promise<void>((r) => {
      const t = setTimeout(() => { this.wake = null; r(); }, ms);
      this.wake = () => { clearTimeout(t); this.wake = null; r(); };
    });
  }

  private async loop() {
    const backoff = this.o.backoff ?? DEFAULT_BACKOFF;
    while (!this.closed) {
      if (this.bg && !this.needed()) { await this.sleep(60_000); continue; }
      try {
        const sock = await this.connect();
        this.failures = 0; this.lost = false;
        await new Promise<void>((r) => { sock.onClose = () => r(); if (sock.closed) r(); });
      } catch (e) {
        this.sock?.close(); // a half-attached socket is never reused
        if (this.closed) return;
        if (e instanceof GatewayRpcError && retryOf(e) === "final") {
          // A refusal, not a dropped connection or a restart (a stale id was already looked up again in
          // attachBotChat): retrying would repeat it forever, so stop and say why.
          this.closed = true; this.live = false; this.rejectWaiting(new Error(e.detail || e.reason));
          this.outbox = [];
          this.host.dispatch({ type: "refused", reason: e.reason, message: e.detail && e.detail !== e.reason ? e.detail : `Hermes refused the Bot Chat (${e.reason}).` });
          return;
        }
        // The attach under the restart policy (retryOf): dropped, unreachable, Hermes restarting (it refuses
        // the attach until its successor is up) or a retired owner's connection: attach again after a wait, on
        // a new socket (nothing was attached on the old one).
        this.failures++;
        if (!this.bg && !this.lost && this.failures >= backoff.length && this.ownBusy()) {
          // The phone's own turns can't wait any longer: they fail as connection_lost (Retry reuses the
          // key, so Hermes keeps one admission). The connection itself keeps trying while it's open.
          this.lost = true; this.outbox = [];
          this.host.dispatch({ type: "lost", error: `Couldn't reach Hermes through the bridge (${(e as Error)?.message ?? e}).` });
        }
      }
      clearTimeout(this.probe);
      this.live = false;
      if (this.closed) return;
      if (!this.bg) this.host.dispatch({ type: "status", status: "reconnecting" });
      if (this.bg && !this.needed()) continue;
      await this.sleep(backoff[Math.min(Math.max(this.failures - 1, 0), backoff.length - 1)]);
    }
  }

  private async connect(): Promise<GatewaySocket> {
    const sock = await GatewaySocket.open(this.o);
    this.sock = sock;
    // Closed while it opened, or paused in the background with nothing that needs it: not attached.
    if (this.closed || (this.bg && !this.needed())) { sock.close(); return sock; }
    // Live frames wait until the replay is applied: one handled first would raise lastSeq past the
    // replayed frames, and they'd be dropped as already seen.
    let held: any[] | null = [];
    sock.onEvent = (ev) => { if (held) held.push(ev); else this.event(ev); };
    // A label for "continued on ..." lines in other surfaces; attribution only, never a grant.
    void this.ask("client.capabilities", { client: SHARED_CHAT_CLIENT }, { repeat: true, on: sock }).catch(() => {});
    // A re-attach asks for the frames missed since the last one seen, then resumes the same id (the
    // order Hermes's catch-up expects, gateway/session_events.py:201-213). omit_messages: history comes
    // from the bridge's transcript read (gateway/session_controls.py:816-818).
    const again = this.attached;
    const { snap, since, moved, ids } = await attachBotChat(sock, this.o, this.ids,
      again ? { lastSeq: this.lastSeq, ...(this.epoch ? { epoch: this.epoch } : {}) } : undefined);
    if (ids) this.ids = ids;
    const replay: any[] | null = again && !moved && since && !since.snapshot_required ? (Array.isArray(since.events) ? since.events : []) : null;
    for (const ev of replay ?? []) this.event(ev);
    let backfill: any[] | null = null;
    if (!replay) {
      this.epoch = snap?.replay_epoch; this.lastSeq = Number(snap?.last_sequence ?? 0);
      // Turns already running: their progress so far is in the replay ring. Its live frames are held meanwhile,
      // so a read Hermes can't answer now gets one more try, then they show from here on.
      const running = (Array.isArray(snap?.pending) ? snap.pending : []).some((r: any) => r?.status === "started");
      if (running) {
        const r = await this.ask<any>("session.events.since", { session_id: this.ids.tip, last_sequence: Math.max(0, this.lastSeq - BACKFILL), ...(this.epoch ? { replay_epoch: this.epoch } : {}) }, { repeat: true, on: sock, tries: 2 }).catch(() => null);
        if (sock.closed) throw new Error("the connection closed while it attached");
        if (r && !r.snapshot_required && Array.isArray(r.events)) backfill = r.events;
      }
    }
    this.attached = true;
    this.host.dispatch({ type: "attached", snapshot: snap ?? {}, fresh: !again, gap: again && !replay, backfill });
    this.live = true;
    this.host.dispatch({ type: "status", status: "live" });
    const live = held; held = null;
    for (const ev of live) this.event(ev);
    for (const w of this.waiting.splice(0)) w.resolve();
    // The phone's own turns that may have ended unseen (running, or given up on as connection_lost):
    // their receipts say how. Never resubmitted.
    for (const adm of ownUnsettled(this.host.chat())) this.settle(adm);
    this.flush();
    this.watch(sock);
    return sock;
  }

  /** Every request the connection makes to Hermes goes through here, under one restart policy (gateway-chat.ts
   *  `retryOf`): Hermes restarting, its store busy or a transient server error: asked again on the same
   *  connection after the next backoff step. A retired owner's connection (`runtime_retired`): closed, so the
   *  loop attaches to the successor, and asked again there. A dropped connection: asked again once re-attached.
   *  Every try sends the same params (submission key, prompt id, generation), so Hermes acts on it once; a
   *  request without a key (`repeat` false) is sent again only after a refusal, which Hermes answers before
   *  acting. One try per backoff step, then `NotAnswered`: the caller shows a state the user can recover from. */
  private async ask<T = any>(method: string, params: Record<string, unknown>, a: Ask): Promise<T> {
    const backoff = this.o.backoff ?? DEFAULT_BACKOFF;
    const hold = !a.turn && !a.on;
    if (hold) this.using++;
    try {
      let last: unknown;
      for (let tries = 0; tries < Math.min(a.tries ?? backoff.length, backoff.length); tries++) {
        if (tries && retryOf(last) === "wait") await delay(backoff[tries - 1]);
        if (this.closed) throw new Error("The Bot Chat connection is closed.");
        const sock = a.on ?? await this.ready(!!a.turn);
        if (a.still && !a.still()) throw new Superseded();
        try { return await sock.request<T>(method, a.on ? params : { session_id: this.ids.tip, ...params }); }
        catch (e) {
          const how = retryOf(e);
          if (how === "final" || this.closed || (!a.repeat && !(e instanceof GatewayRpcError))) throw e;
          last = e;
          // A retired owner's connection: closed, so the loop attaches to the successor.
          if (how === "reconnect" && sock === this.sock && !sock.closed) sock.close();
          if (a.on && how !== "wait") throw e; // its socket is gone: the next connection asks its own
        }
      }
      throw new NotAnswered(last);
    } finally { if (hold) { this.using--; this.pauseIfIdle(); } }
  }

  /** The live socket: now, or once the connection has (re-)attached. A person's control waits one request
   *  deadline for it (a connection paused in the background connects for it); the phone's own turn waits
   *  however long the loop takes, which gives the turn up on its own budget. */
  private ready(turn: boolean): Promise<GatewaySocket> {
    if (this.closed) return Promise.reject(new Error("The Bot Chat connection is closed."));
    if (this.live && this.sock && !this.sock.closed) return Promise.resolve(this.sock);
    if (!turn) this.wake?.();
    return new Promise<GatewaySocket>((resolve, reject) => {
      const t = turn ? undefined : setTimeout(() => { this.waiting = this.waiting.filter((x) => x !== w); reject(new Error("Not connected to Hermes right now; try again in a moment.")); }, this.o.requestMs ?? 20000);
      const w = { resolve: () => { clearTimeout(t); resolve(this.sock!); }, reject: (e: Error) => { clearTimeout(t); reject(e); } };
      this.waiting.push(w);
    });
  }

  /** How one of the phone's own admissions ended (its receipt, with what it said), asked until the chat shows
   *  it settled (a receipt says so, or a frame or history ended it meanwhile) or Hermes refuses the question
   *  itself. Never resubmitted. Hermes still not answering after the retry budget gives the turn up for now, as
   *  a lost connection does (the chat is free; Retry sends the same key); it's asked again after the longest
   *  wait while the app is in the foreground, when the app comes back to it, and at every attach. */
  private settle(adm: string) {
    if (this.asking.has(adm)) return;
    this.asking.add(adm);
    const open = () => !this.closed && ownUnsettled(this.host.chat()).includes(adm);
    void (async () => {
      const backoff = this.o.backoff ?? DEFAULT_BACKOFF;
      try {
        while (open()) {
          try {
            const rc = await this.ask<any>("prompt.receipt", { admission_id: adm, include_result: true }, { repeat: true, turn: true, still: open });
            this.host.dispatch({ type: "receipt", admissionId: adm, receipt: rc });
            return;
          } catch (e) {
            if (!(e instanceof NotAnswered)) return; // Hermes's own answer, settled meanwhile, or the chat closed
            if (ownRunning(this.host.chat()).includes(adm))
              this.host.dispatch({ type: "lost", admissionId: adm, error: `${why(e.last)} and hasn't said how this turn ended yet. Retry sends it again under the same key.` });
            if (this.bg) return; // the next attach asks again
            await delay(backoff[backoff.length - 1]);
          }
        }
      } finally { this.asking.delete(adm); }
    })();
  }

  /** Hermes leaves a retired owner's connection open but refuses everything on it and sends it nothing more,
   *  so a quiet chat would look live while missing every turn. A `ping` now and then (through `ask`, which
   *  attaches to the successor on `runtime_retired`) finds out. */
  private watch(sock: GatewaySocket) {
    const every = this.o.probeMs ?? PROBE_MS;
    clearTimeout(this.probe);
    if (!every) return;
    const tick = () => {
      if (sock.closed || sock !== this.sock || this.closed) return;
      void this.ask("ping", {}, { repeat: true, on: sock }).catch(() => {}).then(() => {
        if (!sock.closed && sock === this.sock && !this.closed) this.probe = setTimeout(tick, every);
      });
    };
    this.probe = setTimeout(tick, every);
  }

  private event(ev: any) {
    if (!ev || (ev.session_id && ev.session_id !== this.ids.tip)) return;
    const seq = Number(ev.seq);
    if (Number.isFinite(seq) && seq > 0) {
      if ((ev.replay_epoch ?? this.epoch) === this.epoch && seq <= this.lastSeq) return; // seen already
      this.lastSeq = seq;
    }
    if (typeof ev.replay_epoch === "string") this.epoch = ev.replay_epoch;
    if (ev.type === "session.replay_gap") { this.sock?.close(); return; } // re-attach, as the CLI does
    this.host.dispatch({ type: "frame", ev });
  }

  /** Submits what has no receipt yet, each under the restart policy (`ask`) with its own key, so Hermes keeps
   *  one admission however often it's sent. Given up on (Hermes still restarting after the retry budget): it
   *  fails as connection_lost, provisionally (Retry sends the same key; the next attach's receipt settles it). */
  private flush() {
    if (!this.live) return;
    for (const item of this.outbox) {
      if (item.inFlight) continue;
      item.inFlight = true;
      const queued = () => this.outbox.includes(item);
      this.ask<any>("prompt.submit", { text: item.text, submission_id: item.key }, { repeat: true, turn: true, still: queued }).then((r) => {
        if (!queued()) return;
        this.outbox = this.outbox.filter((x) => x !== item);
        this.host.dispatch({ type: "admitted", turnId: item.turnId, receipt: r });
        // The same key again (a Retry, or a send whose receipt was lost) on an admission Hermes already
        // ended: the answer has no result, the receipt does.
        if (r?.status === "terminal" && typeof r.admission_id === "string") this.settle(r.admission_id);
      }, (e) => {
        if (this.closed || !queued()) return; // closed, or given up on meanwhile (the loop's budget ran out)
        this.outbox = this.outbox.filter((x) => x !== item);
        if (e instanceof NotAnswered) this.host.dispatch({ type: "submitFailed", turnId: item.turnId, code: "connection_lost", error: `${why(e.last)} and hasn't taken the message yet. Retry sends it again.` });
        else if (e instanceof GatewayRpcError) this.host.dispatch({ type: "submitFailed", turnId: item.turnId, code: e.reason, error: e.detail && e.detail !== e.reason ? e.detail : `Hermes refused the message (${e.reason}).` });
        else this.host.dispatch({ type: "submitFailed", turnId: item.turnId, code: "connection_lost", error: `${why(e)}. Retry sends it again.` });
      });
    }
  }

  send(turnId: string, input: TurnInput, key: string) {
    if (typeof input !== "string") {
      if (input.some((p) => p.type !== "text")) { this.host.dispatch({ type: "submitFailed", turnId, code: "attachments_unsupported", error: TEXT_ONLY }); return; }
      input = input.map((p) => (p.type === "text" ? p.text : "")).join("\n");
    }
    // Marked before sending: its pending row or its first frames may arrive before the receipt.
    this.host.dispatch({ type: "submit", turnId, key });
    if (this.closed) { this.host.dispatch({ type: "submitFailed", turnId, code: "closed", error: "The Bot Chat connection is closed; reopen the chat and try again." }); return; }
    // Each send gets the whole retry budget, even during an outage that already gave up on an earlier one.
    if (!this.live) { this.failures = 0; this.lost = false; }
    this.outbox.push({ turnId, text: input, key, inFlight: false });
    this.wake?.();
    this.flush();
  }

  private rejectWaiting(e: Error) { for (const w of this.waiting.splice(0)) w.reject(e); }
  /** In the background with nothing that needs it: close the socket until something does. */
  private pauseIfIdle() {
    if (!this.bg || this.closed || this.needed()) return false;
    this.live = false; this.sock?.close(); this.host.dispatch({ type: "status", status: "paused" });
    return true;
  }

  /** The generation Stop and Steer must name: the turn's own, never just whatever runs now. */
  private async generation(runId: string): Promise<number> {
    const known = generationOf(this.host.chat()?.sync, runId);
    if (known !== undefined) return known;
    const rc = await this.ask<any>("prompt.receipt", { admission_id: runId }, { repeat: true });
    if (rc?.status === "queued") throw new Error("The turn hasn't started yet.");
    if (rc?.status !== "started" || typeof rc.execution_generation !== "number") throw new Error("This turn already ended.");
    return rc.execution_generation;
  }

  // The controls. Each is keyed, so asking again never applies it twice: an answer by its prompt id (a second
  // answer to a settled prompt reads `already_resolved`, gateway/session_pending_controls.py respond), a Stop by
  // its generation (one execution; once it has ended, `stale_generation`). A steer has no key.
  approve(_runId: string, requestId: string, executionGeneration: number, choice: ApprovalChoice) {
    if (!requestId) return Promise.reject(new Error("This approval has no request id; refresh the chat and try again."));
    return this.ask("approval.respond", { execution_generation: executionGeneration, prompt_id: requestId, choice }, { repeat: true });
  }
  clarify(_runId: string, requestId: string, executionGeneration: number, answer: string) {
    if (!requestId) return Promise.reject(new Error("This question has no request id; refresh the chat and try again."));
    return this.ask("clarify.respond", { execution_generation: executionGeneration, prompt_id: requestId, answer }, { repeat: true });
  }
  /** A Stop holds the queue behind it (Desktop's Stop does too) where the owner supports it. */
  async stop(runId: string) {
    const gen = await this.generation(runId);
    return this.ask("session.interrupt", { execution_generation: gen, ...((this.host.chat()?.sync ?? emptySync()).holdQueue ? { hold_queue: true } : {}) }, { repeat: true });
  }
  async steer(runId: string, text: string) {
    const gen = await this.generation(runId);
    const ack = await this.ask<any>("session.steer", { execution_generation: gen, text }, { repeat: false });
    if (ack?.status === "rejected") throw new Error("Hermes didn't take the addition; send it as a new message.");
  }

  background(on: boolean) {
    this.bg = on;
    if (on && this.pauseIfIdle()) return;
    if (!on && this.live) {
      // Back on a connection that stayed attached (the phone's own turn kept it): the outcomes given up on
      // while away are asked again now, not only at the next attach.
      const chat = this.host.chat(), running = ownRunning(chat);
      for (const adm of ownUnsettled(chat)) if (!running.includes(adm)) this.settle(adm);
    }
    this.wake?.();
  }

  close() {
    this.closed = true; this.live = false;
    clearTimeout(this.probe);
    this.wake?.(); this.sock?.close();
    this.rejectWaiting(new Error("The Bot Chat connection is closed."));
  }
}
