// The shared Bot Chat's per-chat state (pure; unit-tested in test/poc-chat-sync.test.mjs). This reducer is
// the one place that decides how the chat changes: gateway events, the phone's own sends and receipts,
// (re)attaches, connection status and history reloads. bot-chat-connection.ts (the socket) and app-state
// (the store and the UI) only feed it events and carry out the effects it returns.
// docs/prd/shared-conversation.md, "Sync model v2".
//
// Identity: a turn is its Hermes admission id. The phone's own reply carries it as `runId` (linked by the
// submission key before the receipt arrives); another surface's turn is `mu-<adm>` (prompt) + `m-<adm>`
// (reply). History rows are `h<bot>:<row id>`. A history reload merges by these ids and never drops a turn
// the phone knows has finished just because the reload doesn't show it yet.
import { applyStream, initialTurn, toAction, type Approval, type AssistantTurn, type Turn, type TurnAction } from "./chat-model";

/** A pending admission row (session.info / the snapshot's `pending`, gateway/session_contract.py PendingAdmission). */
export type PendingRow = { admission_id: string; input_id?: string; text?: string; status?: string; execution_generation?: number;
  client?: { name?: string; kind?: string } | null; automation?: boolean; display_kind?: string | null };
/** An open approval or clarify prompt, as the snapshot lists it and request frames announce it. */
export type OpenPrompt = { kind: string; gen: number; adm?: string; payload: Record<string, unknown> };
export type ConnStatus = "connecting" | "live" | "reconnecting" | "paused" | "refused";
export type SyncMeta = {
  conn: ConnStatus;
  /** The segment events name (it moves on compaction). */
  tip?: string;
  /** Hermes holds the queue behind a Stop (the snapshot says `queue_held`). */
  holdQueue: boolean;
  rows: Record<string, PendingRow>;
  /** The phone's submission keys -> its reply's turn id (the CLI's mark_own: set before sending). */
  own: Record<string, string>;
  /** Admission -> execution generation (Stop, Steer and answers name it). */
  gens: Record<string, number>;
  prompts: Record<string, OpenPrompt>;
  /** Frames of an admission whose pending row (whose turn it is) hasn't arrived yet. */
  held: Record<string, any[]>;
  /** Admissions Hermes ended (a final frame or receipt): late or replayed frames change nothing. An end
   *  the phone decided alone (a lost connection, a refusal, a turn gone at an attach) isn't listed. */
  ended: string[];
};
export type ChatState = { turns: Turn[]; busy: boolean; sync?: SyncMeta };

export type SyncEvent =
  | { type: "status"; status: ConnStatus }
  /** One gateway event, already de-duplicated by sequence and scoped to the Bot Chat. */
  | { type: "frame"; ev: any }
  /** An attach: `fresh` the first of this connection, `gap` a re-attach the gateway couldn't replay.
   *  `backfill`: the replay ring's frames up to the snapshot (running turns rebuild from it). */
  | { type: "attached"; snapshot: any; fresh: boolean; gap: boolean; backfill?: any[] | null }
  | { type: "submit"; turnId: string; key: string }
  | { type: "admitted"; turnId: string; receipt: any }
  | { type: "submitFailed"; turnId: string; code: string; error: string }
  | { type: "receipt"; admissionId: string; receipt: any }
  /** The connection's retry budget ran out with the phone's own turns in flight. With `admissionId`: Hermes
   *  still hasn't said how that one turn ended (restarting), so only it is given up on, for now. */
  | { type: "lost"; error: string; admissionId?: string }
  /** The Bot Chat is refused for good (even after looking it up again). */
  | { type: "refused"; reason: string; message: string }
  | { type: "history"; turns: Turn[] };
export type SyncEffect =
  | { type: "loadHistory" }
  | { type: "approval"; turnId: string; approval: Approval }
  | { type: "settled"; requestId: string }
  | { type: "preview"; text: string }
  | { type: "done"; turnId: string; own: boolean; status: Exclude<AssistantTurn["status"], "streaming">; text: string; error?: string; code?: string };

const HOLD_LIMIT = 256; // frames held for one admission until its pending row says whose it is
const REMEMBERED = 512;

export const emptySync = (): SyncMeta => ({ conn: "connecting", holdQueue: false, rows: {}, own: {}, gens: {}, prompts: {}, held: {}, ended: [] });

/** One gateway event for the turn `admission` -> TurnActions (gateway/session_controls.py shapes). */
export function gatewayActions(ev: any, admission: string | undefined): TurnAction[] {
  const p = ev?.payload ?? {};
  const gen = Number(p.execution_generation ?? ev?.execution_generation ?? 0);
  switch (ev?.type) {
    case "message.delta": return typeof p.text === "string" && p.text ? [{ type: "delta", text: p.text }] : [];
    case "message.interim": return typeof p.text === "string" && p.text.trim() ? [{ type: "interim", text: p.text.trim(), alreadyStreamed: p.already_streamed === true }] : [];
    case "reasoning.available": return typeof p.text === "string" && p.text.trim() ? [{ type: "thought", text: p.text }] : [];
    case "tool.start": return [{ type: "tool", phase: "started", tool: String(p.name ?? "tool"), ...(typeof p.preview === "string" ? { preview: p.preview } : {}) }];
    case "tool.complete": return [{ type: "tool", phase: "completed", tool: String(p.name ?? "tool"), ...(typeof p.summary === "string" ? { preview: p.summary } : {}) }];
    case "approval.request": case "clarify.request":
      return toAction(ev.type, JSON.stringify({ ...p, run_id: admission })).filter((a) => a.type === "approval");
    case "approval.settled": case "clarify.settled":
      return typeof p.prompt_id === "string" ? [{ type: "settled", requestId: p.prompt_id, generation: gen }] : [];
    case "approval.cancelled":
      return (Array.isArray(p.request_ids) ? p.request_ids : []).filter((id: unknown) => typeof id === "string").map((id: string) => ({ type: "settled", requestId: id, generation: gen }));
    case "message.complete": {
      const text = typeof p.text === "string" ? p.text : "";
      // A queued admission Hermes cancels or steers completes with its outcome only (no status).
      if (typeof p.status !== "string" && typeof p.outcome === "string") return outcomeActions(p.outcome, text);
      const status = String(p.status ?? "complete");
      if (status === "complete") return [...(text ? [{ type: "final", text } as TurnAction] : []), { type: "done", status: "completed" }];
      if (status === "interrupted") return [{ type: "done", status: "cancelled" }];
      return [{ type: "done", status: "failed", error: String(p.error ?? p.failure_reason ?? "the turn failed") }];
    }
    default: return [];
  }
}

const STEERED = "Added to the reply that was already running.";
/** How an admission Hermes ended shows, by its terminal outcome (persistence/authority/admissions.py
 *  AdmissionOutcome; a receipt reports `steering` as started). One the app doesn't know is never shown as
 *  a reply, or retried blindly. */
function outcomeActions(outcome: string, text: string): TurnAction[] {
  switch (outcome) {
    case "completed": return [...(text ? [{ type: "final", text } as TurnAction] : []), { type: "done", status: "completed" }];
    case "interrupted": case "cancelled": return [{ type: "done", status: "cancelled" }];
    case "failed": return [{ type: "done", status: "failed", error: "the turn failed" }];
    case "rejected": return [{ type: "done", status: "failed", error: "Hermes didn't take this message (rejected)." }];
    // Its text went into the turn that was running (another surface steered the queued message there).
    case "steered": return [{ type: "final", text: STEERED }, { type: "done", status: "completed" }];
    default: return [{ type: "done", status: "unknown", code: "unknown_execution",
      error: `Hermes ended this turn as "${outcome}", which this app doesn't know. Check it on Hermes before sending it again.` }];
  }
}

/** A prompt.receipt (or prompt.submit) answer -> how the turn ended, if it has. */
export function receiptActions(receipt: any): TurnAction[] {
  if (receipt?.status === "unknown") return [{ type: "done", status: "unknown", code: "unknown_execution",
    error: "Recovery required: Hermes lost track of this turn. It may have done work. Resolve it on Hermes before sending more; don't retry it blindly." }];
  if (receipt?.status !== "terminal") return [];
  return outcomeActions(String(receipt.outcome ?? ""), typeof receipt.result?.final_response === "string" ? receipt.result.final_response : "");
}

// The CLI's surface names (hermes_cli/gateway_tools_notify.py _SURFACE_NAMES): product names, untranslated.
const SURFACES: Record<string, string> = { desktop: "Desktop", tui: "TUI", webapp: "Webapp", mobile: "Mobile" };
export function mirrorLabel(client: { name?: string; kind?: string } | null | undefined): string {
  return (client?.kind && SURFACES[client.kind]) || client?.name || "another device";
}
export const replyId = (adm: string) => `m-${adm}`;
export const promptId = (adm: string) => `mu-${adm}`;
const isA = (t: Turn): t is AssistantTurn => t.role === "assistant";
const textOf = (t: Turn) => ((t as { raw?: string }).raw ?? t.text).trim();

/** The user turns since the last assistant turn: what the chat already shows as waiting for a reply. */
function waitingPrompts(turns: Turn[]): string[] {
  const out: string[] = [];
  for (let i = turns.length - 1; i >= 0 && turns[i].role === "user"; i--) if (!turns[i].local) out.push(textOf(turns[i]));
  return out;
}

/** The Stop/Steer/answer generation of an admission, if the chat knows it. */
export function generationOf(sync: SyncMeta | undefined, adm: string): number | undefined {
  const g = sync?.gens[adm] ?? sync?.rows[adm]?.execution_generation;
  return typeof g === "number" ? g : undefined;
}
/** The phone's own turns still running (their admission ids; a send not admitted yet has none). */
export function ownRunning(chat: ChatState | undefined): string[] {
  return (chat?.turns ?? []).filter((t): t is AssistantTurn => isA(t) && !t.mirrored && !t.local && t.status === "streaming" && !!t.runId).map((t) => t.runId!);
}

const lostOnPhone = (t: AssistantTurn) => t.status === "failed" && t.errorCode === "connection_lost";
/** The phone's own admitted turns whose end isn't settled: running, or given up on by the phone alone
 *  (connection_lost). Every attach asks their receipts. */
export function ownUnsettled(chat: ChatState | undefined): string[] {
  const turns = chat?.turns ?? [], ended = new Set(chat?.sync?.ended ?? []);
  const out = new Set<string>();
  for (const t of turns) if (isA(t) && !t.mirrored && !t.local && t.runId && !ended.has(t.runId)) {
    const last = [...turns].reverse().find((x): x is AssistantTurn => isA(x) && x.runId === t.runId)!;
    if (last.status === "streaming" || lostOnPhone(last)) out.add(t.runId);
  }
  return [...out];
}

class Draft {
  turns: Turn[];
  sync: SyncMeta;
  effects: SyncEffect[] = [];
  constructor(chat: ChatState, private freshId: () => string, private at: number) {
    this.turns = chat.turns;
    const s = chat.sync ?? emptySync();
    this.sync = { ...s, rows: { ...s.rows }, own: { ...s.own }, gens: { ...s.gens }, prompts: { ...s.prompts }, held: { ...s.held }, ended: [...s.ended] };
  }

  // ---- who a turn belongs to
  /** The first turn of an admission's reply (the anchor applyStream extends from), own or mirrored. */
  private anchor(adm: string): AssistantTurn | undefined {
    const own = this.turns.find((t): t is AssistantTurn => isA(t) && !t.mirrored && t.runId === adm);
    if (own) return own;
    const row = this.sync.rows[adm];
    const byKey = row?.input_id !== undefined ? this.sync.own[row.input_id] : undefined;
    if (byKey) {
      const t = this.turns.find((x): x is AssistantTurn => isA(x) && x.id === byKey);
      if (t && !t.runId) { this.link(t.id, adm); return this.turns.find((x): x is AssistantTurn => x.id === byKey && isA(x)); }
      if (t?.runId === adm) return t;
    }
    return this.turns.find((t): t is AssistantTurn => isA(t) && t.id === replyId(adm));
  }
  private running(adm: string) { return this.turns.some((t) => isA(t) && t.runId === adm && t.status === "streaming"); }
  /** Hermes shows the turn still running (a frame, an attach, a receipt): unless Hermes itself ended it,
   *  it runs here again (its last segment streams on), whatever the phone decided alone. */
  private revive(adm: string) {
    if (this.running(adm) || this.sync.ended.includes(adm)) return;
    const last = [...this.turns].reverse().find((t): t is AssistantTurn => isA(t) && t.runId === adm);
    if (!last) return;
    this.turns = this.turns.map((t) => (t === last ? { ...last, status: "streaming", error: undefined, errorCode: undefined, ...(last.text.trim() ? {} : { note: undefined }) } : t));
  }
  /** A send whose receipt hasn't named its admission yet: unknown frames may be its own. */
  private awaitingReceipt() {
    const ids = new Set(Object.values(this.sync.own));
    return this.turns.some((t) => isA(t) && ids.has(t.id) && !t.runId && t.status === "streaming");
  }
  private link(turnId: string, adm: string) {
    // A mirrored copy of the phone's own admission (shown before it was known to be its own) goes.
    this.turns = this.turns.filter((t) => t.id !== promptId(adm) && !(isA(t) && t.mirrored && t.runId === adm));
    this.turns = applyStream(this.turns, turnId, [{ type: "run", runId: adm }], this.freshId, this.at);
  }

  // ---- applying a turn's actions
  /** `final`: Hermes ended it (a frame or receipt), so it stays ended; else the phone decided alone. */
  private apply(adm: string, actions: TurnAction[], final = true) {
    const head = this.anchor(adm);
    if (!head || !actions.length || !this.running(adm)) return;
    const shown = new Set(this.turns.filter((t): t is AssistantTurn => isA(t) && t.runId === adm && !!t.approval).map((t) => t.approval!.requestId));
    actions = actions.filter((a) => a.type !== "approval" || !shown.has(a.approval.requestId)); // the ring and the snapshot both list it
    if (!actions.length) return;
    this.turns = applyStream(this.turns, head.id, actions, this.freshId, this.at);
    const own = !head.mirrored;
    for (const a of actions) {
      if (a.type === "approval") this.effects.push({ type: "approval", turnId: head.id, approval: { ...a.approval, runId: a.approval.runId ?? adm } });
      if (a.type === "settled") this.effects.push({ type: "settled", requestId: a.requestId });
      if (a.type === "done") {
        if (final) this.end(adm);
        const last = [...this.turns].reverse().find((t): t is AssistantTurn => isA(t) && t.runId === adm);
        const text = this.turns.filter((t): t is AssistantTurn => isA(t) && t.runId === adm).map((t) => t.text).filter(Boolean).join("\n\n");
        this.effects.push({ type: "done", turnId: head.id, own, status: a.status, text, ...(last?.error ? { error: last.error } : {}), ...(last?.errorCode ? { code: last.errorCode } : {}) });
        break;
      }
    }
  }
  private end(adm: string) {
    this.sync.ended = [...this.sync.ended.filter((x) => x !== adm), adm].slice(-REMEMBERED);
    delete this.sync.held[adm];
    for (const [id, p] of Object.entries(this.sync.prompts)) if (p.adm === adm) delete this.sync.prompts[id];
  }
  /** Another surface's turn: its prompt (labelled where it came from) and a streaming reply. */
  private begin(adm: string, row: PendingRow) {
    if (this.turns.some((t) => t.id === replyId(adm))) return;
    const text = row.automation || row.display_kind === "hidden" ? "" : String(row.text ?? "");
    const showPrompt = !!text.trim() && !waitingPrompts(this.turns).includes(text.trim());
    const prompt: Turn[] = showPrompt ? [{ id: promptId(adm), role: "user", text, at: this.at, via: mirrorLabel(row.client), mirrorOf: adm }] : [];
    const reply: AssistantTurn = { ...initialTurn(replyId(adm)), at: this.at, startedAt: this.at, runId: adm, mirrored: true, ...(text ? { prompt: text } : {}) };
    this.turns = [...this.turns, ...prompt, reply];
    if (text.trim()) this.effects.push({ type: "preview", text });
  }

  // ---- events
  private remember(rows: unknown) {
    if (!Array.isArray(rows)) return;
    for (const r of rows) if (r && typeof r.admission_id === "string") {
      this.sync.rows[r.admission_id] = r;
      if (typeof r.execution_generation === "number") this.sync.gens[r.admission_id] = r.execution_generation;
    }
    const keys = Object.keys(this.sync.rows);
    for (const k of keys.slice(0, Math.max(0, keys.length - REMEMBERED))) delete this.sync.rows[k];
    for (const adm of Object.keys(this.sync.held)) if (this.sync.rows[adm]) this.release(adm);
  }
  private release(adm: string) {
    const frames = this.sync.held[adm] ?? [];
    delete this.sync.held[adm];
    for (const ev of frames) this.route(adm, ev);
  }
  private trackPrompt(ev: any, adm: string | undefined) {
    const p = ev.payload ?? {};
    if ((ev.type === "approval.request" || ev.type === "clarify.request") && typeof p.prompt_id === "string")
      this.sync.prompts[p.prompt_id] = { kind: ev.type.split(".")[0], gen: Number(p.execution_generation ?? ev.execution_generation ?? 0), adm, payload: p };
    if ((ev.type === "approval.settled" || ev.type === "clarify.settled") && typeof p.prompt_id === "string") delete this.sync.prompts[p.prompt_id];
    if (ev.type === "approval.cancelled" && Array.isArray(p.request_ids)) for (const id of p.request_ids) delete this.sync.prompts[id];
  }
  frame(ev: any) {
    if (!ev || typeof ev !== "object") return;
    if (ev.type === "session.info") { this.remember(ev.payload?.pending); return; }
    let adm: string | undefined = typeof ev.admission_id === "string" && ev.admission_id ? ev.admission_id : undefined;
    // A frame without an admission id belongs to the running turn of its generation, if one is known.
    if (!adm && typeof ev.execution_generation === "number")
      adm = Object.entries(this.sync.gens).find(([a, g]) => g === ev.execution_generation && this.running(a))?.[0];
    this.trackPrompt(ev, adm);
    if (adm) this.route(adm, ev);
  }
  private route(adm: string, ev: any) {
    if (this.sync.ended.includes(adm)) return;
    if (typeof ev.execution_generation === "number") this.sync.gens[adm] = ev.execution_generation;
    if (this.anchor(adm)) { this.revive(adm); this.apply(adm, gatewayActions(ev, adm)); return; }
    const row = this.sync.rows[adm];
    if (!row) {
      // Whose turn this is isn't known yet: hold its frames until its pending row (or the phone's own
      // receipt) says. A turn that ends first, with no send of the phone's waiting, is read from history.
      if (ev.type !== "message.start" && !this.sync.held[adm] && !this.awaitingReceipt()) return;
      const frames = this.sync.held[adm] ?? [];
      this.sync.held[adm] = frames.length < HOLD_LIMIT ? [...frames, ev] : frames;
      if (ev.type === "message.complete" && !this.awaitingReceipt()) { delete this.sync.held[adm]; this.effects.push({ type: "loadHistory" }); }
      return;
    }
    if (ev.type !== "message.start") return; // a turn whose start this connection never saw: history has it
    this.begin(adm, row);
  }

  attached(snap: any, fresh: boolean, gap: boolean, backfill: any[] | null | undefined) {
    snap = snap ?? {};
    if (typeof snap.session_id === "string") this.sync.tip = snap.session_id;
    this.sync.holdQueue = "queue_held" in snap;
    this.remember(snap.pending);
    // The snapshot's open prompts are the truth now (answered elsewhere while away: gone).
    this.sync.prompts = {};
    for (const p of Array.isArray(snap.prompts) ? snap.prompts : [])
      if (p && typeof p.prompt_id === "string") this.sync.prompts[p.prompt_id] = { kind: String(p.kind ?? "approval"), gen: Number(p.execution_generation ?? 0), payload: p };
    const pending: PendingRow[] = Array.isArray(snap.pending) ? snap.pending.filter((r: any) => r && typeof r.admission_id === "string") : [];
    const running = pending.filter((r) => r.status === "started").map((r) => r.admission_id);
    const waiting = new Set(pending.filter((r) => r.status !== "started" && r.status !== "completed" && r.status !== "terminal").map((r) => r.admission_id));
    if (fresh || gap) {
      // Another surface's reply shown as running that no longer runs ended while nothing watched: end it
      // (history has its stored form). The phone's own turns end from their receipts (the connection asks).
      for (const t of this.turns) if (isA(t) && t.mirrored && t.runId && t.status === "streaming" && !running.includes(t.runId) && !waiting.has(t.runId))
        this.apply(t.runId, [{ type: "done", status: "completed" }], false);
      for (const adm of running) {
        if (!this.anchor(adm)) { const row = this.sync.rows[adm]; if (!row || this.sync.ended.includes(adm)) continue; this.begin(adm, row); }
        if (this.sync.ended.includes(adm)) continue; // Hermes ended it; the pending rows just lag
        this.revive(adm); // Hermes runs it: an end the phone decided alone (a lost connection, a refusal) is over
        this.rebuild(adm, snap, backfill);
      }
      // Live frames start after this snapshot's last_sequence, and nothing before it is replayed (a fresh
      // attach has no cursor; a gap couldn't be). A turn that ended before it, after the chat's last history
      // read (the open's read races the attach), is only in history: read it again now, merged by id. That
      // is Hermes's order for an attach without messages: attach, then page the transcript
      // (gateway/session_controls.py, omit_messages).
      this.effects.push({ type: "loadHistory" });
    }
    for (const t of this.turns) if (isA(t) && t.runId && t.status === "streaming" && this.anchor(t.runId)?.id === t.id) this.syncPrompts(t.runId);
  }
  /** A running turn whose whole progress is in the replay ring (its start included): show exactly that,
   *  so a reopened chat or a re-attach after a gap neither doubles nor misses any of it. */
  private rebuild(adm: string, snap: any, backfill: any[] | null | undefined) {
    const last = Number(snap.last_sequence ?? Infinity);
    const frames = (backfill ?? []).filter((ev) => ev?.admission_id === adm && !(Number(ev.seq) > last));
    if (!frames.some((ev) => ev.type === "message.start")) return;
    const head = this.anchor(adm)!;
    const announced = new Set(this.turns.filter((t): t is AssistantTurn => isA(t) && t.runId === adm && !!t.approval).map((t) => t.approval!.requestId));
    const reset: AssistantTurn = { ...initialTurn(head.id), at: head.at, startedAt: head.startedAt, runId: adm, ...(head.mirrored ? { mirrored: true } : {}),
      ...(head.prompt !== undefined ? { prompt: head.prompt } : {}), ...(head.key ? { key: head.key } : {}), ...(head.steers ? { steers: head.steers } : {}), ...(head.attachments ? { attachments: head.attachments } : {}) };
    this.turns = this.turns.filter((t) => !(isA(t) && t.runId === adm && t.id !== head.id)).map((t) => (t.id === head.id ? reset : t));
    const actions = frames.filter((ev) => ev.type !== "message.start").flatMap((ev) => gatewayActions(ev, adm));
    // The ring's prompts are history: only one still open that the chat didn't show yet is announced.
    const before = this.effects.length;
    this.apply(adm, actions);
    this.effects = [...this.effects.slice(0, before), ...this.effects.slice(before).filter((e) =>
      e.type !== "settled" && (e.type !== "approval" || (!!this.sync.prompts[e.approval.requestId] && !announced.has(e.approval.requestId))))];
  }
  /** A running turn's prompts follow the open-prompt list: show the ones asked meanwhile, settle the rest. */
  private syncPrompts(adm: string) {
    const gen = generationOf(this.sync, adm);
    if (gen === undefined) return; // not started (queued): every open prompt is another turn's
    const open = Object.entries(this.sync.prompts).filter(([, p]) => p.gen === gen);
    const listed = new Set(open.map(([id]) => id));
    for (const t of this.turns) if (isA(t) && t.runId === adm && t.approval && !listed.has(t.approval.requestId))
      this.apply(adm, [{ type: "settled", requestId: t.approval.requestId, generation: t.approval.generation }]);
    for (const [, p] of open) { p.adm = adm; this.apply(adm, gatewayActions({ type: `${p.kind}.request`, payload: p.payload }, adm)); }
  }

  submit(turnId: string, key: string) {
    // One key per turn: a Retry under a new key leaves the old submission (Hermes may still run it) to itself.
    for (const [k, id] of Object.entries(this.sync.own)) if (id === turnId && k !== key) delete this.sync.own[k];
    this.sync.own[key] = turnId;
    const keys = Object.keys(this.sync.own);
    for (const k of keys.slice(0, Math.max(0, keys.length - REMEMBERED))) delete this.sync.own[k];
    // Its pending row may already be here (a retried key): link it now.
    const adm = Object.values(this.sync.rows).find((r) => r.input_id === key)?.admission_id;
    if (adm) this.admitted(turnId, { admission_id: adm });
  }
  admitted(turnId: string, receipt: any) {
    const adm = typeof receipt?.admission_id === "string" ? receipt.admission_id : undefined;
    const t = this.turns.find((x): x is AssistantTurn => isA(x) && x.id === turnId);
    if (!adm || !t || t.status !== "streaming") return;
    if (t.runId !== adm) this.link(turnId, adm);
    // Its answer was read after the connection dropped: it waits for the re-attach like the phone's other turns.
    if (this.sync.conn === "reconnecting") this.turns = applyStream(this.turns, turnId, [{ type: "reconnecting" }], this.freshId, this.at);
    // A retried key lands on the admission Hermes already holds: it runs again from here on.
    this.sync.ended = this.sync.ended.filter((x) => x !== adm);
    if (typeof receipt.execution_generation === "number") this.sync.gens[adm] = receipt.execution_generation;
    this.release(adm);
    this.syncPrompts(adm);
    // A resubmitted key can name an admission Hermes already ended. A submit answer says how it ended but
    // not what it said (it has no result): the receipt the connection asks next settles it.
    if (receipt?.status !== "terminal" || receipt.result) this.apply(adm, receiptActions(receipt));
  }
  failOwn(turnId: string, status: "failed", code: string, error: string, final = true) {
    const t = this.turns.find((x): x is AssistantTurn => isA(x) && x.id === turnId);
    if (!t || t.status !== "streaming") return;
    if (t.runId) { this.apply(t.runId, [{ type: "done", status, code, error }], final); return; }
    this.turns = applyStream(this.turns, turnId, [{ type: "done", status, code, error }], this.freshId, this.at);
    this.effects.push({ type: "done", turnId, own: true, status, text: "", error, code });
  }
  receipt(adm: string, receipt: any) {
    if (!this.anchor(adm)) return;
    // Hermes still knows the turn: an end the phone decided alone gives way to what the receipt says.
    if (["started", "terminal", "unknown"].includes(receipt?.status)) this.revive(adm);
    if (typeof receipt?.execution_generation === "number") this.sync.gens[adm] = receipt.execution_generation;
    const settles = this.running(adm);
    this.apply(adm, receiptActions(receipt));
    if (!settles || this.running(adm) || receipt?.status !== "terminal") return;
    // Its end learned late: a history reload read while it still ran here may already show it stored.
    if (this.shownStored(adm)) return;
    // Completed with no stored result (none saved, or no longer kept): its reply is in history.
    if (receipt.outcome === "completed" && !receipt.result) this.effects.push({ type: "loadHistory" });
  }
  /** A finished reply whose stored form the chat already shows (its prompt answered, after the prompt and
   *  before the reply, with the same text, or with anything when it has none) gives way to it. */
  private shownStored(adm: string): boolean {
    const at = this.turns.findIndex((t) => isA(t) && t.runId === adm);
    const head = this.turns[at] as AssistantTurn | undefined;
    const last = [...this.turns].reverse().find((t): t is AssistantTurn => isA(t) && t.runId === adm);
    const prompt = head?.prompt?.trim();
    if (!head || !last || last.status !== "completed" || !prompt) return false;
    let p = at - 1;
    while (p >= 0 && !(this.turns[p].role === "user" && textOf(this.turns[p]) === prompt)) p--;
    if (p < 0) return false;
    const text = textOf(last);
    for (let j = p + 1; j < at && this.turns[j].role !== "user"; j++) {
      const s = this.turns[j];
      if (isA(s) && !s.runId && !s.local && s.status === "completed" && (!text || textOf(s) === text)) {
        this.turns = this.turns.filter((t) => !(isA(t) && t.runId === adm));
        return true;
      }
    }
    return false;
  }
  status(status: ConnStatus) {
    this.sync.conn = status;
    for (const t of this.turns) if (isA(t) && !t.mirrored && t.runId && t.status === "streaming" && this.anchor(t.runId)?.id === t.id)
      this.turns = applyStream(this.turns, t.id, [{ type: status === "reconnecting" ? "reconnecting" : "reconnected" }], this.freshId, this.at);
  }
  /** The phone's own turns in flight (sent, admitted or not). */
  private ownLive(): AssistantTurn[] {
    const keyed = new Set(Object.values(this.sync.own));
    return this.turns.filter((t): t is AssistantTurn => isA(t) && !t.mirrored && !t.local && t.status === "streaming" && (keyed.has(t.id) || !!t.runId))
      .filter((t, _, all) => !t.runId || all.find((x) => x.runId === t.runId) === t);
  }
  lost(error: string, adm?: string) {
    // Provisional: Hermes may still run these. Any sign that it does (a frame, an attach, a receipt) revives them.
    for (const t of this.ownLive()) if (adm === undefined || t.runId === adm) this.failOwn(t.id, "failed", "connection_lost", error, false);
  }
  refused(reason: string, message: string) {
    this.sync.conn = "refused";
    for (const t of this.ownLive()) this.failOwn(t.id, "failed", reason, message, false);
    for (const t of this.turns) if (isA(t) && t.mirrored && t.runId && t.status === "streaming") this.apply(t.runId, [{ type: "done", status: "completed" }], false);
    this.turns = [...this.turns, { ...initialTurn(this.freshId()), status: "failed", error: `Live updates stopped: ${message}`, errorCode: reason, at: this.at, local: true }];
  }
}

/** The reducer: one event -> the chat's next state and the effects the app carries out. */
export function reduceChat(chat: ChatState, ev: SyncEvent, freshId: () => string, at = Date.now()): { chat: ChatState; effects: SyncEffect[] } {
  if (ev.type === "history") return { chat: { ...chat, turns: mergeHistory(ev.turns, chat.turns) }, effects: [] };
  const d = new Draft(chat, freshId, at);
  switch (ev.type) {
    case "status": d.status(ev.status); break;
    case "frame": d.frame(ev.ev); break;
    case "attached": d.attached(ev.snapshot, ev.fresh, ev.gap, ev.backfill); break;
    case "submit": d.submit(ev.turnId, ev.key); break;
    case "admitted": d.admitted(ev.turnId, ev.receipt); break;
    // connection_lost: the connection gave up on it alone (Hermes kept restarting), so it stays provisional.
    case "submitFailed": d.failOwn(ev.turnId, "failed", ev.code, ev.error, ev.code !== "connection_lost"); break;
    case "receipt": d.receipt(ev.admissionId, ev.receipt); break;
    case "lost": d.lost(ev.error, ev.admissionId); break;
    case "refused": d.refused(ev.reason, ev.message); break;
  }
  const busy = d.turns.some((t) => isA(t) && !t.mirrored && !t.local && t.status === "streaming");
  return { chat: { ...chat, turns: d.turns, busy, sync: d.sync }, effects: d.effects };
}

/** History reloaded: it is the record for every row it has, matched by id. A turn the chat shows that
 *  history doesn't have yet stays, in place: notes, running turns, failed or cancelled ones, and finished
 *  ones whose stored rows haven't landed (a lagging reload never drops a reply the phone saw finish). A
 *  finished turn gives way only when history has its stored form, after the last row the chat already had
 *  before it: the same text (it then keeps the id the chat showed it under), or its prompt's row answered by
 *  a reply. Later reloads converge on history. */
export function mergeHistory(history: Turn[], shown: Turn[]): Turn[] {
  const pos = new Map(history.map((t, i) => [t.id, i]));
  const known = new Set(shown.map((t) => t.id));
  // Rows the chat already shows by id, and rows matched in order to the finished live turns they store
  // (same text). A matched row keeps the id the chat showed it under (reactions and quotes key on it).
  const taken = new Set(history.flatMap((t, i) => (known.has(t.id) ? [i] : [])));
  const rows = [...history];
  const live = shown.filter((t) => !pos.has(t.id) && !t.local && !(isA(t) && t.status === "streaming"));
  let from = 0;
  for (const [i, row] of history.entries()) {
    if (known.has(row.id)) continue;
    const k = live.findIndex((t, j) => j >= from && t.role === row.role && textOf(t) === textOf(row));
    if (k < 0) continue;
    const t = live[k];
    rows[i] = { ...row, id: t.id, ...(t.role === "user" && t.via ? { via: t.via, mirrorOf: t.mirrorOf } : {}) } as Turn;
    pos.set(t.id, i); taken.add(i); from = k + 1;
  }
  // Per shown turn: the last history row the chat already had before it. Its stored form can only come after.
  let last = -1;
  const floor = shown.map((t) => { const f = last; const p = pos.get(t.id); if (p !== undefined && p > last) last = p; return f; });
  const answered = (prompt: string, f: number) => history.some((t, k) => k >= f && t.role === "user" && textOf(t) === prompt.trim() && history[k + 1]?.role === "assistant");
  const covered = (t: AssistantTurn, f: number) => t.prompt !== undefined && t.prompt.trim()
    ? answered(t.prompt, f) : history.some((x, k) => k > f && isA(x) && !taken.has(k));
  // A reply the phone gave up on alone (connection_lost) is settled by history like a finished one.
  const keepReply = (t: AssistantTurn, f: number) => (t.status !== "completed" && !lostOnPhone(t)) || !covered(t, f);
  const keep = shown.map((t, i) => {
    if (pos.has(t.id)) return false;
    if (t.local) return true;
    if (isA(t)) return keepReply(t, floor[i]);
    // A prompt stays while a reply of its own (up to the next prompt) stays, or while history hasn't answered it.
    const after = shown.slice(i + 1);
    const end = after.findIndex((x) => x.role === "user");
    const replies = (end < 0 ? after : after.slice(0, end)).map((x) => [x, shown.indexOf(x)] as const).filter((e): e is readonly [AssistantTurn, number] => isA(e[0]) && !e[0].local);
    return replies.length ? replies.some(([r, j]) => !pos.has(r.id) && keepReply(r, floor[j])) : !answered(textOf(t), floor[i]);
  });
  const out = [...rows];
  let pending: Turn[] = [];
  for (const [i, t] of shown.entries()) {
    if (keep[i]) { pending.push(t); continue; }
    const p = pos.get(t.id);
    if (p === undefined || !pending.length) continue;
    // Kept turns shown before a stored one go back before it.
    out.splice(out.indexOf(rows[p]), 0, ...pending); pending = [];
  }
  return [...out, ...pending];
}
