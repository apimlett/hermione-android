// Live mirroring of the shared Bot Chat: while a profile's Bot Chat is open on the phone, turns another
// surface (Desktop, the Webapp, the CLI, the TUI) sends into it show on the phone as they run.
//
// This is the gateway's own multi-surface mechanism, the one the classic CLI uses for its
// "── continued on Desktop ──" lines (hermes_cli/gateway_tools_notify.py:15-18, viewer_turn_event at
// :248-288, label at :291-298):
// - every attached viewer receives every frame of the session (the SessionEvents fanout,
//   gateway/session_events.py:27-31, publish at :159-176);
// - execution frames carry the turn's admission_id and execution_generation (the claim's execution stamp,
//   gateway/session_authority.py:1596-1603, applied by SessionEvents.publish);
// - the owner publishes the pending admission rows in a session.info event on every admission and
//   settlement (gateway/session_authority.py:557-592 _publish_pending; called from _admitted at :912-918),
//   each row with the submitting connection's input_id (its prompt.submit submission_id) and client label
//   (:542-555 _pending_receipt; gateway/session_contract.py:66-80 PendingAdmission).
// A turn is another surface's when its row is neither one of this viewer's own submissions (the CLI's
// mark_own / own_inputs, hermes_cli/gateway_connection.py:149-182) nor an automation.
//
// Differences from the CLI, by design: a turn already running when the phone attaches is shown from the
// replay ring (session.events.since) and the snapshot's open prompts instead of being skipped, and an
// automation turn shows its reply (without a user bubble).
import type { TurnAction } from "./chat-model";
import { attachBotChat, type BotChatIds, DEFAULT_BACKOFF, GatewayChatClient, gatewayActions, GatewayRpcError, GatewaySocket, SHARED_CHAT_CLIENT, type LiveTurn, type SharedChatOptions } from "./gateway-chat";

export type MirrorEvent =
  /** Another surface's turn started (or was already running when the phone attached: inFlight). ``text``
   *  is "" for an automation or hidden turn (no user bubble). */
  | { type: "turn"; admissionId: string; text: string; client: { name?: string; kind?: string } | null; inFlight: boolean }
  /** ``replace``: the in-flight backfill of a turn, its whole progress so far: it replaces what the chat
   *  shows for it (a reopened chat already shows part of it). */
  | { type: "actions"; admissionId: string; actions: TurnAction[]; replace?: boolean }
  /** A fresh attach: the admissions running now. A mirrored reply the chat still shows as running that
   *  isn't listed ended while no mirror was watching (the user left the chat): the app ends it and
   *  reloads history. */
  | { type: "attached"; running: string[] }
  /** The gateway can't replay what the phone missed: reload history (running turns continue). */
  | { type: "resync" }
  /** The bridge or Hermes refuses this Bot Chat for good (even after looking it up again): the mirror has
   *  stopped and won't retry; show `message`. */
  | { type: "refused"; reason: string; message: string };
export type MirrorHandle = { close(): void; pause(): void; resume(): void };

const BACKFILL = 400; // frames of the replay ring read for a turn already running at attach
const HOLD_LIMIT = 256; // frames held for one admission until its pending row says whose it is
const REMEMBERED = 512;

type Shown = LiveTurn & { prompts: Map<string, number> }; // open prompt id -> its execution generation

export class BotChatMirror {
  private sock: GatewaySocket | null = null;
  private closed = false;
  private paused = false;
  private attached = false;
  private epoch: string | undefined;
  private lastSeq = 0;
  private rows = new Map<string, any>();
  private shown = new Map<string, Shown>();
  private ended = new Set<string>();
  private held = new Map<string, any[]>();
  private wake: (() => void) | null = null;
  /** `root` is what the mirror resumes by (stable across compaction); `tip` is the segment events name. */
  private ids: BotChatIds;
  /** Collecting an in-flight backfill: apply() gathers actions here instead of emitting them. */
  private backfill: TurnAction[] | null = null;
  private get sessionId() { return this.ids.tip; }
  constructor(private o: SharedChatOptions, sessionId: string, private emit: (e: MirrorEvent) => void) {
    this.ids = { root: sessionId, tip: sessionId };
  }

  start(): MirrorHandle {
    void this.loop();
    return {
      close: () => this.stop(),
      pause: () => { this.paused = true; this.sock?.close(); },
      resume: () => { if (!this.paused) return; this.paused = false; this.wake?.(); },
    };
  }

  private stop() {
    this.closed = true; this.wake?.(); this.sock?.close();
    for (const adm of this.shown.keys()) GatewayChatClient.forgetLive(adm);
  }

  private sleep(ms: number) {
    return new Promise<void>((r) => {
      const t = setTimeout(() => { this.wake = null; r(); }, ms);
      this.wake = () => { clearTimeout(t); this.wake = null; r(); };
    });
  }

  private async loop() {
    const backoff = this.o.backoff ?? DEFAULT_BACKOFF;
    let failures = 0;
    while (!this.closed) {
      if (this.paused) { await this.sleep(60_000); continue; }
      try {
        const sock = await this.connect();
        failures = 0;
        await new Promise<void>((r) => { sock.onClose = () => r(); if (sock.closed) r(); });
      } catch (e) {
        failures++;
        this.sock?.close();
        if (e instanceof GatewayRpcError && !this.closed) {
          // A refusal, not a dropped connection (a stale id was already looked up again in
          // attachBotChat): retrying would repeat it forever, so stop and say why. Replies it was
          // showing end first: nothing will finish them now (history has their stored form).
          for (const adm of [...this.shown.keys()]) this.finish(adm, [{ type: "done", status: "completed" }]);
          this.stop();
          this.emit({ type: "refused", reason: e.reason, message: e.detail && e.detail !== e.reason ? e.detail : `Hermes refused the Bot Chat (${e.reason}).` });
          return;
        }
      }
      if (this.closed || this.paused) continue;
      await this.sleep(backoff[Math.min(Math.max(failures - 1, 0), backoff.length - 1)]);
    }
  }

  private async connect(): Promise<GatewaySocket> {
    const sock = await GatewaySocket.open(this.o);
    this.sock = sock;
    if (this.closed || this.paused) { sock.close(); return sock; }
    // Live frames wait until the replay is applied: one handled first would raise lastSeq past the
    // replayed frames, and they'd be dropped as already seen.
    let held: any[] | null = [];
    sock.onEvent = (ev) => { if (held) held.push(ev); else this.handle(ev); };
    void sock.request("client.capabilities", { client: SHARED_CHAT_CLIENT }).catch(() => {});
    // Reconnect: the frames missed since the last one seen, then re-attach to the same id (the order
    // the gateway's catch-up expects, gateway/session_events.py:201-213). omit_messages: history comes
    // from the bridge's transcript read; the attach reads no rows (gateway/session_controls.py:816-818).
    const { snap, since, moved, ids } = await attachBotChat(sock, this.o, this.ids,
      this.attached ? { lastSeq: this.lastSeq, ...(this.epoch ? { epoch: this.epoch } : {}) } : undefined);
    if (ids) this.ids = ids;
    let fresh = !this.attached;
    if (this.attached) {
      if (moved || !since || since.snapshot_required) { fresh = true; this.emit({ type: "resync" }); }
      else for (const ev of Array.isArray(since.events) ? since.events : []) this.handle(ev);
    }
    this.attached = true;
    for (const t of this.shown.values()) { t.sock = sock; t.sessionId = this.ids.tip; t.rootId = this.ids.root; }
    this.remember(snap?.pending);
    if (fresh) {
      this.epoch = snap?.replay_epoch; this.lastSeq = Number(snap?.last_sequence ?? 0);
      const pending: any[] = Array.isArray(snap?.pending) ? snap.pending : [];
      const running = pending.filter((r) => r?.status === "started").map((r) => r.admission_id as string);
      this.emit({ type: "attached", running });
      // A turn shown before the gap that is no longer running ended while the phone was away; its
      // text comes from the reloaded history.
      for (const adm of [...this.shown.keys()]) if (!running.includes(adm)) this.finish(adm, [{ type: "done", status: "completed" }]);
      for (const adm of running) await this.inFlight(sock, adm, snap);
    }
    const live = held ?? []; held = null;
    for (const ev of live) this.handle(ev);
    return sock;
  }

  /** A turn already running at attach: its start, its frames so far from the replay ring, its open prompts. */
  private async inFlight(sock: GatewaySocket, adm: string, snap: any) {
    const row = this.rows.get(adm);
    // Shown before a gap: the replay is gone, so the snapshot is the record of its open prompts.
    if (this.shown.has(adm)) { this.syncPrompts(adm, snap); return; }
    if (!row || this.ended.has(adm) || GatewayChatClient.isOwn(adm, row.input_id)) return;
    this.begin(adm, row, true, row.execution_generation);
    const r = await sock.request<any>("session.events.since", { session_id: this.sessionId, last_sequence: Math.max(0, this.lastSeq - BACKFILL), ...(this.epoch ? { replay_epoch: this.epoch } : {}) }).catch(() => null);
    if (r && !r.snapshot_required) {
      const batch: TurnAction[] = [];
      this.backfill = batch;
      try {
        for (const ev of Array.isArray(r.events) ? r.events : [])
          if (ev?.admission_id === adm && ev.type !== "message.start" && Number(ev.seq) <= this.lastSeq) this.apply(adm, ev);
      } finally { this.backfill = null; }
      if (batch.length && this.shown.has(adm)) this.emit({ type: "actions", admissionId: adm, actions: batch, replace: true });
    }
    for (const p of Array.isArray(snap?.prompts) ? snap.prompts : [])
      if (p && p.execution_generation === row.execution_generation && typeof p.prompt_id === "string")
        this.apply(adm, { type: `${p.kind}.request`, payload: p, admission_id: adm, execution_generation: p.execution_generation });
  }

  /** Bring a shown turn's prompts in line with the snapshot: show the ones asked while the phone was
   *  away, settle the ones answered elsewhere. */
  private syncPrompts(adm: string, snap: any) {
    const live = this.shown.get(adm);
    if (!live) return;
    const gen = live.generation ?? this.rows.get(adm)?.execution_generation;
    const listed = new Set<string>();
    for (const p of Array.isArray(snap?.prompts) ? snap.prompts : [])
      if (p && typeof p.prompt_id === "string" && p.execution_generation === gen) {
        listed.add(p.prompt_id);
        this.apply(adm, { type: `${p.kind}.request`, payload: p, admission_id: adm, execution_generation: p.execution_generation });
      }
    const gone = [...live.prompts].filter(([id]) => !listed.has(id));
    if (gone.length) this.apply(adm, { type: "approval.cancelled", payload: { request_ids: gone.map(([id]) => id) }, admission_id: adm, execution_generation: gone[0][1] });
  }

  private remember(rows: unknown) {
    if (!Array.isArray(rows)) return;
    for (const row of rows) if (row && typeof row.admission_id === "string") this.rows.set(row.admission_id, row);
    while (this.rows.size > REMEMBERED) this.rows.delete(this.rows.keys().next().value as string);
    for (const [adm, frames] of [...this.held]) {
      if (!this.rows.has(adm)) continue;
      this.held.delete(adm);
      for (const ev of frames) this.route(ev);
    }
  }

  private handle(ev: any) {
    if (!ev || (ev.session_id && ev.session_id !== this.sessionId)) return;
    const seq = Number(ev.seq);
    if (Number.isFinite(seq) && seq > 0) {
      if ((ev.replay_epoch ?? this.epoch) === this.epoch && seq <= this.lastSeq) return; // seen already
      this.lastSeq = seq;
    }
    if (typeof ev.replay_epoch === "string") this.epoch = ev.replay_epoch;
    if (ev.type === "session.info") { this.remember(ev.payload?.pending); return; }
    if (ev.type === "session.replay_gap") { this.sock?.close(); return; } // re-attach, as the CLI does
    this.route(ev);
  }

  private route(ev: any) {
    const adm = ev?.admission_id;
    if (typeof adm !== "string" || !adm || this.ended.has(adm)) return;
    const row = this.rows.get(adm);
    if (GatewayChatClient.isOwn(adm, row?.input_id)) { this.held.delete(adm); return; }
    if (this.shown.has(adm)) { this.apply(adm, ev); return; }
    if (ev.type !== "message.start" && !this.held.has(adm)) return; // a turn whose start this viewer never saw
    if (!row) { // whose turn it is isn't known yet: hold its frames until its pending row arrives
      const frames = this.held.get(adm) ?? [];
      if (frames.length < HOLD_LIMIT) frames.push(ev);
      this.held.set(adm, frames);
      if (ev.type === "message.complete") { this.held.delete(adm); this.emit({ type: "resync" }); }
      return;
    }
    if (ev.type === "message.start") this.begin(adm, row, false, ev.execution_generation);
  }

  private begin(adm: string, row: any, inFlight: boolean, generation: unknown) {
    const text = row.automation || row.display_kind === "hidden" ? "" : String(row.text ?? "");
    const client = row.client && typeof row.client === "object" ? row.client : null;
    const live: Shown = { sock: this.sock, sessionId: this.sessionId, rootId: this.ids.root, generation: typeof generation === "number" ? generation : undefined, holdQueue: false, prompts: new Map() };
    this.shown.set(adm, live);
    GatewayChatClient.registerLive(adm, live);
    this.emit({ type: "turn", admissionId: adm, text, client, inFlight });
  }

  private apply(adm: string, ev: any) {
    const live = this.shown.get(adm);
    if (!live) return;
    if (typeof ev.execution_generation === "number") live.generation = ev.execution_generation;
    const actions = gatewayActions(ev, adm).filter((a) => {
      if (a.type === "settled") { live.prompts.delete(a.requestId); return true; }
      if (a.type !== "approval") return true;
      if (live.prompts.has(a.approval.requestId)) return false; // the ring and the snapshot both list it
      live.prompts.set(a.approval.requestId, a.approval.generation);
      return true;
    });
    if (!actions.length) return;
    if (this.backfill && !actions.some((a) => a.type === "done")) { this.backfill.push(...actions); return; }
    const replace = !!this.backfill;
    if (this.backfill?.length) { actions.unshift(...this.backfill); this.backfill.length = 0; }
    if (actions.some((a) => a.type === "done")) this.finish(adm, actions, replace);
    else this.emit({ type: "actions", admissionId: adm, actions });
  }

  private finish(adm: string, actions: TurnAction[], replace = false) {
    this.shown.delete(adm);
    this.ended.add(adm);
    while (this.ended.size > REMEMBERED) this.ended.delete(this.ended.values().next().value as string);
    GatewayChatClient.forgetLive(adm);
    this.emit({ type: "actions", admissionId: adm, actions, ...(replace ? { replace: true } : {}) });
  }
}
