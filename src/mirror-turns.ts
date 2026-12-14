// Mirrored turns in the chat list (pure; unit-tested). Another surface's turn becomes a user bubble
// labelled with where it came from plus a streaming reply, both keyed by its Hermes admission id, and
// merges with reloaded history without duplicates.
import { applyStream, initialTurn, type AssistantTurn, type Turn } from "./chat-model";
import type { MirrorEvent } from "./bot-chat-mirror";

// The CLI's surface names (hermes_cli/gateway_tools_notify.py _SURFACE_NAMES): product names, untranslated.
const SURFACES: Record<string, string> = { desktop: "Desktop", tui: "TUI", webapp: "Webapp", mobile: "Mobile" };
export function mirrorLabel(client: { name?: string; kind?: string } | null | undefined): string {
  return (client?.kind && SURFACES[client.kind]) || client?.name || "another device";
}

const replyId = (adm: string) => `m-${adm}`;
const promptId = (adm: string) => `mu-${adm}`;

/** The user turns since the last assistant turn: what history already shows as waiting for a reply. */
function waitingPrompts(turns: Turn[]): string[] {
  const out: string[] = [];
  for (let i = turns.length - 1; i >= 0 && turns[i].role === "user"; i--) {
    const t = turns[i] as { text: string; raw?: string; local?: boolean };
    if (!t.local) out.push((t.raw ?? t.text).trim());
  }
  return out;
}

/** Mirrored replies the chat still shows as running that aren't in `running` (the admissions a fresh
 *  attach found running): they ended while no mirror was watching. */
export function staleMirrored(turns: Turn[], running: string[]): string[] {
  const out = new Set<string>();
  for (const t of turns)
    if (t.role === "assistant" && t.mirrored && t.runId && t.status === "streaming" && !running.includes(t.runId)) out.add(t.runId);
  return [...out];
}

export function applyMirror(turns: Turn[], ev: MirrorEvent, freshId: () => string, at = Date.now()): Turn[] {
  if (ev.type === "resync" || ev.type === "refused") return turns; // app-state handles both itself
  if (ev.type === "attached") {
    // Ended while the phone wasn't watching: close them, so a history reload (which keeps only running
    // mirrored turns) replaces them with the stored reply.
    return staleMirrored(turns, ev.running).reduce((t, adm) => applyStream(t, replyId(adm), [{ type: "done", status: "completed" }], freshId, at), turns);
  }
  if (ev.type === "actions") {
    if (!ev.replace) return applyStream(turns, replyId(ev.admissionId), ev.actions, freshId, at);
    // The whole progress so far: start the reply over (one bubble) so a reopened chat doesn't show it twice.
    const id = replyId(ev.admissionId);
    const reply = turns.find((t): t is AssistantTurn => t.id === id && t.role === "assistant");
    if (!reply) return turns;
    const reset: AssistantTurn = { ...initialTurn(id), at: reply.at, startedAt: reply.startedAt, runId: reply.runId, mirrored: true, ...(reply.prompt ? { prompt: reply.prompt } : {}) };
    const rest = turns.filter((t) => !(t.role === "assistant" && t.runId === ev.admissionId && t.id !== id)).map((t) => (t.id === id ? reset : t));
    return applyStream(rest, id, ev.actions, freshId, at);
  }
  // A turn already on screen (a replay or a re-attach shows it again) is the same turn.
  if (turns.some((t) => (t.role === "assistant" && t.runId === ev.admissionId) || t.id === replyId(ev.admissionId))) return turns;
  const text = ev.text.trim();
  const showPrompt = !!text && !waitingPrompts(turns).includes(text);
  const prompt: Turn[] = showPrompt ? [{ id: promptId(ev.admissionId), role: "user", text: ev.text, at, via: mirrorLabel(ev.client), mirrorOf: ev.admissionId }] : [];
  const reply: AssistantTurn = { ...initialTurn(replyId(ev.admissionId)), at, startedAt: at, runId: ev.admissionId, mirrored: true, ...(text ? { prompt: ev.text } : {}) };
  return [...turns, ...prompt, reply];
}

/** History reloaded while turns were mirrored: history is the record, so finished mirrored turns give way
 *  to it; a mirrored turn still running is kept after it (its prompt only if history doesn't show it yet). */
export function mergeHistory(history: Turn[], shown: Turn[]): Turn[] {
  const running = new Set(shown.filter((t): t is AssistantTurn => t.role === "assistant" && !!t.runId && t.status === "streaming"
    && shown.some((x) => x.id === replyId(t.runId!))).map((t) => t.runId!));
  const out = keepUnstored(history, shown);
  for (const adm of running) {
    const segments = shown.filter((t) => t.role === "assistant" && t.runId === adm);
    const prompt = shown.find((t) => t.id === promptId(adm));
    if (prompt && !waitingPrompts(out).includes(((prompt as { raw?: string }).raw ?? prompt.text).trim())) out.push(prompt);
    out.push(...segments);
  }
  return out;
}

/** Turns history has no row for but the user should keep seeing: phone-only notes (command output,
 *  "Live updates stopped") and failed or cancelled replies with their error. One shown before a turn
 *  history also has goes back before it; one shown after all of them goes at the end (history's new
 *  rows are the stored form of what came before it). */
function keepUnstored(history: Turn[], shown: Turn[]): Turn[] {
  const stored = new Set(history.map((t) => t.id));
  const keep = (t: Turn) => !stored.has(t.id) && ((t as { local?: boolean }).local || (t.role === "assistant" && (t.status === "failed" || t.status === "cancelled")));
  const out = [...history];
  let pending: Turn[] = [];
  for (const [i, t] of shown.entries()) {
    // A failed phone turn Hermes never stored (refused before admission) keeps its own message.
    const next = shown[i + 1];
    if (t.role === "user" && !stored.has(t.id) && !(t as { mirrorOf?: string }).mirrorOf && next && keep(next) && next.role === "assistant") { pending.push(t); continue; }
    if (stored.has(t.id)) {
      if (pending.length) { out.splice(out.findIndex((x) => x.id === t.id), 0, ...pending); pending = []; }
      continue;
    }
    if (keep(t)) pending.push(t);
  }
  return [...out, ...pending];
}
