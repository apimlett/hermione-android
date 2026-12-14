// The app's real LiveBackend against the real hermes-bridge relay (HERMES_BRIDGE_SRC) and its fake
// Hermes gateway: one shared Bot Chat turn end to end over a real WebSocket, including an approval.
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
  const actions = [];
  const chat = be.chat(bot);
  chat.streamTurn(sid, "please approve this", (a) => actions.push(a), { key: "phone-1" });
  await until(() => actions.some((a) => a.type === "approval"));
  const { approval } = actions.find((a) => a.type === "approval");
  assert.deepEqual([approval.runId, approval.requestId, approval.generation, approval.detail, approval.choices], ["adm-phone-1", "p-1", 5, "rm -rf build", ["once", "deny"]]);
  await chat.approve(approval.runId, approval.requestId, approval.generation, "once");
  await until(() => actions.some((a) => a.type === "done"));
  assert.deepEqual(actions.filter((a) => a.type === "delta").map((a) => a.text).join(""), "Hello");
  assert.ok(actions.some((a) => a.type === "settled" && a.requestId === "p-1"));
  assert.deepEqual(actions.filter((a) => a.type === "final" || a.type === "done").map((a) => a.text ?? a.status), ["Hello, done", "completed"]);
});

test("a turn sent from Desktop appears live on the phone through the relay, and its approval is answered from the phone", { skip }, async () => {
  const be = new LiveBackend({ baseUrl: "https://host.example.ts.net", apiKey: "main-key-" + "m".repeat(20), cfClientId: "", cfClientSecret: "", bridgeUrl, bridgeKey },
    { socketFactory: (url, protocols, headers) => new WebSocket(url, { protocols, headers }) });
  const bot = (await be.listBots()).find((b) => b.profile === "default");
  await be.botChatSession(bot);
  const events = [];
  const handle = await be.watchBotChat(bot, (e) => events.push(e));
  assert.ok(handle, "shared mode offers a live mirror");
  await new Promise((r) => setTimeout(r, 300)); // attached
  stack.stdin.write("foreign\n");
  await until(() => events.some((e) => e.type === "actions" && e.actions.some((a) => a.type === "approval")));
  assert.deepEqual(events.find((e) => e.type === "attached"), { type: "attached", running: [] });
  assert.deepEqual(events.find((e) => e.type === "turn"), { type: "turn", admissionId: "adm-desktop-1", text: "hello from the desktop", client: { name: "hermes-desktop", kind: "desktop" }, inFlight: false });
  const actions = events.filter((e) => e.type === "actions").flatMap((e) => e.actions);
  assert.equal(actions.filter((a) => a.type === "delta").map((a) => a.text).join(""), "Desktop");
  const { approval } = actions.find((a) => a.type === "approval");
  await be.chat(bot).approve(approval.runId, approval.requestId, approval.generation, "once");
  await until(() => events.some((e) => e.type === "actions" && e.actions.some((a) => a.type === "done")));
  const tail = events.filter((e) => e.type === "actions").flatMap((e) => e.actions).map((a) => a.type);
  assert.ok(tail.includes("settled"));
  assert.equal(events.filter((e) => e.type === "turn").length, 1);
  handle.close();
});
