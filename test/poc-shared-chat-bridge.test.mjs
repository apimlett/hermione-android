// The app's real LiveBackend against the real hermes-bridge relay (HERMES_BRIDGE_SRC) and its fake
// Hermes gateway: the open Bot Chat's one connection end to end over a real WebSocket (the phone's turn
// with an approval, and a Desktop turn mirrored live), its events reduced by the real chat-sync.
// Fake gateway only: relay and client behaviour, not live Hermes.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync } from "node:fs";

const SRC = process.env.HERMES_BRIDGE_SRC ?? new URL("../../hermes-bridge", import.meta.url).pathname;
const skip = !existsSync(`${SRC}/src/hermes_bridge/relay.py`) && "hermes-bridge with the shared Bot Chat relay not found (set HERMES_BRIDGE_SRC)";
execSync("./node_modules/.bin/esbuild src/live-backend.ts --bundle --platform=node --format=esm --alias:expo/fetch=./test/fetch-shim.mjs --alias:react-native=./test/native-storage-shim.mjs --alias:expo-secure-store=./test/native-storage-shim.mjs --outfile=node_modules/.cache/poc-shared-chat/live-bridge.mjs --log-level=error");
const mem = new Map();
globalThis.localStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
const { LiveBackend } = await import("../node_modules/.cache/poc-shared-chat/live-bridge.mjs");
execSync("./node_modules/.bin/esbuild src/chat-sync.ts --bundle --platform=node --format=esm --outfile=node_modules/.cache/poc-shared-chat/bridge-chat-sync.mjs --log-level=error");
const { reduceChat } = await import("../node_modules/.cache/poc-shared-chat/bridge-chat-sync.mjs");
/** The chat as app-state keeps it: the reducer's state plus the effects it asked for. */
function chatStore() {
  let n = 0;
  const c = { state: { turns: [], busy: false }, effects: [] };
  c.host = { dispatch: (ev) => { const r = reduceChat(c.state, ev, () => `x${n++}`); c.state = r.chat; c.effects.push(...r.effects); }, chat: () => c.state };
  c.reply = (adm) => c.state.turns.filter((t) => t.role === "assistant" && t.runId === adm);
  return c;
}
let stack, bridgeUrl, bridgeKey, lines;

before(async () => {
  if (skip) return;
  stack = spawn("python3", ["test/bridge_stack.py"], { env: { ...process.env, HERMES_BRIDGE_SRC: SRC, HM_SHARED_CHAT: "1" }, stdio: ["pipe", "pipe", "ignore"] });
  lines = createInterface({ input: stack.stdout });
  const line = await new Promise((res) => lines.once("line", res));
  ({ bridge: bridgeUrl, key: bridgeKey } = JSON.parse(line));
});
after(() => { stack?.stdin.end(); stack?.kill(); });

const until = async (f, ms = 5000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 10)); } };

test("a phone turn runs in the shared Bot Chat through the bridge relay", { skip }, async () => {
  const be = new LiveBackend({ baseUrl: "https://host.example.ts.net", apiKey: "main-key-" + "m".repeat(20), cfClientId: "", cfClientSecret: "", bridgeUrl, bridgeKey },
    { socketFactory: (url, protocols, headers) => new WebSocket(url, { protocols, headers }) });
  const bot = (await be.listBots()).find((b) => b.profile === "default");
  const sid = await be.botChatSession(bot);
  assert.equal(sid, "local-botchat-default");
  const history = await be.chat(bot).messages(sid);
  assert.deepEqual(history.messages.map((m) => m.content), ["hello from desktop", "hi there"]);
  const c = chatStore();
  const conn = await be.openBotChat(bot, c.host);
  c.state = { ...c.state, turns: [{ id: "u1", role: "user", text: "please approve this" }, { id: "a1", role: "assistant", text: "", steps: [], status: "streaming", prompt: "please approve this", key: "phone-1" }] };
  conn.send("a1", "please approve this", "phone-1");
  await until(() => c.reply("adm-phone-1").some((t) => t.approval));
  const { approval } = c.reply("adm-phone-1").find((t) => t.approval);
  assert.deepEqual([approval.runId, approval.requestId, approval.generation, approval.detail, approval.choices], ["adm-phone-1", "p-1", 5, "rm -rf build", ["once", "deny"]]);
  await conn.approve(approval.runId, approval.requestId, approval.generation, "once");
  await until(() => c.reply("adm-phone-1").at(-1).status === "completed");
  assert.ok(c.effects.some((e) => e.type === "settled" && e.requestId === "p-1"));
  assert.equal(c.reply("adm-phone-1").at(-1).text, "Hello, done");
  assert.ok(!c.state.turns.some((t) => t.mirrored), "the phone's own turn is never mirrored");
  conn.close();
});

test("a turn sent from Desktop appears live on the phone through the relay, and its approval is answered from the phone", { skip }, async () => {
  const be = new LiveBackend({ baseUrl: "https://host.example.ts.net", apiKey: "main-key-" + "m".repeat(20), cfClientId: "", cfClientSecret: "", bridgeUrl, bridgeKey },
    { socketFactory: (url, protocols, headers) => new WebSocket(url, { protocols, headers }) });
  const bot = (await be.listBots()).find((b) => b.profile === "default");
  await be.botChatSession(bot);
  const c = chatStore();
  const conn = await be.openBotChat(bot, c.host);
  assert.ok(conn, "shared mode offers the Bot Chat connection");
  await until(() => c.state.sync?.conn === "live");
  stack.stdin.write("foreign\n");
  await until(() => c.reply("adm-desktop-1").some((t) => t.approval));
  const prompt = c.state.turns.find((t) => t.id === "mu-adm-desktop-1");
  assert.deepEqual([prompt.text, prompt.via], ["hello from the desktop", "Desktop"]);
  assert.equal(c.reply("adm-desktop-1").map((t) => t.text).join(""), "Desktop");
  const { approval } = c.reply("adm-desktop-1").find((t) => t.approval);
  await conn.approve(approval.runId, approval.requestId, approval.generation, "once");
  await until(() => c.reply("adm-desktop-1").at(-1).status === "completed");
  assert.ok(c.effects.some((e) => e.type === "settled"));
  assert.equal(c.state.turns.filter((t) => t.id === "mu-adm-desktop-1").length, 1);
  conn.close();
});
