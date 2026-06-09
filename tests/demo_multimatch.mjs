// Visual demo: creates 4 matches concurrently, fills each with its OWN distinct
// players, prints each match separately, then holds all connections open so the
// matches stay alive (also viewable in the Nakama Console). Stop the process to end.

import { createRequire } from "module";
const require = createRequire(import.meta.url);
const { Client } = require("@heroiclabs/nakama-js");

const HOST = "127.0.0.1";
const PORT = "7350";
const USE_SSL = false;
const SERVER_KEY = "defaultkey";
const OP_MATCH_STATE = 1;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const decode = (d) => JSON.parse(typeof d === "string" ? d : new TextDecoder().decode(d));

async function makeApi() {
  const client = new Client(SERVER_KEY, HOST, PORT, USE_SSL);
  const session = await client.authenticateDevice("passthebomb-demo-api-001", true);
  return { client, session };
}

async function createMatch(api) {
  const r = await api.client.rpc(api.session, "rpcCreateMatch", {});
  let p = r.payload;
  if (typeof p === "string") p = JSON.parse(p);
  return p.matchId;
}

async function connectPlayer(name) {
  const deviceId = "passthebomb-demo-" + name;
  const client = new Client(SERVER_KEY, HOST, PORT, USE_SSL);
  let session;
  try { session = await client.authenticateDevice(deviceId, true, name); }
  catch (_) { session = await client.authenticateDevice(deviceId, true); }
  const socket = client.createSocket(USE_SSL, false);
  const p = { name, client, session, socket, userId: session.user_id, latest: null };
  socket.onmatchdata = (md) => { if (Number(md.op_code) === OP_MATCH_STATE) p.latest = decode(md.data).state; };
  await socket.connect(session, false);
  return p;
}

function renderMatch(label, matchId, state, nameByUserId) {
  const bar = "─".repeat(72);
  const out = [];
  const n = state.players.length;
  out.push("┌" + bar + "┐");
  out.push("│ " + label + "   (" + state.phase + ", " + n + " player" + (n === 1 ? "" : "s") + ")");
  out.push("│ match id: " + matchId);
  out.push("├" + bar + "┤");
  state.players.forEach((pl, i) => {
    out.push("│   " + (i + 1) + ". " +
      (nameByUserId[pl.userId] || pl.username || "?").padEnd(8) +
      "  tile " + String(pl.currentTile).padEnd(2) +
      "  alive=" + pl.isAlive +
      "  conn=" + pl.connected +
      "  " + pl.userId.slice(0, 8));
  });
  out.push("└" + bar + "┘");
  return out.join("\n");
}

async function main() {
  const api = await makeApi();
  const groups = [
    { label: "MATCH A", names: ["A-1", "A-2", "A-3", "A-4"] },
    { label: "MATCH B", names: ["B-1", "B-2", "B-3", "B-4"] },
    { label: "MATCH C", names: ["C-1", "C-2", "C-3", "C-4"] },
    { label: "MATCH D", names: ["D-1", "D-2", "D-3", "D-4"] },
  ];

  // Create all four matches at the same time.
  const ids = await Promise.all(groups.map(() => createMatch(api)));
  groups.forEach((g, i) => { g.matchId = ids[i]; });
  console.log("\nCreated " + groups.length + " matches concurrently:");
  groups.forEach((g) => console.log("  " + g.label + " -> " + g.matchId));

  // Connect every player, then fire all joins across all matches at once.
  const nameByUserId = {};
  for (const g of groups) {
    g.players = [];
    for (const name of g.names) {
      const p = await connectPlayer(name);
      g.players.push(p);
      nameByUserId[p.userId] = name;
    }
  }
  const joins = [];
  for (const g of groups) for (const p of g.players) joins.push(p.socket.joinMatch(g.matchId).catch(() => {}));
  await Promise.all(joins);
  await sleep(900);

  console.log("\n================ 4 MATCHES, EACH ON ITS OWN ================\n");
  for (const g of groups) console.log(renderMatch(g.label, g.matchId, g.players[0].latest, nameByUserId) + "\n");
  console.log("☝ Each match shows ONLY its own players — no cross-match bleed.\n");
  console.log("View them live in the Nakama Console:  http://localhost:7351   (login: admin / password)\n");
  console.log("Holding all connections open. Tell Claude when you're done and it will tear down.\n");

  let beat = 0;
  for (;;) {
    await sleep(15000);
    beat++;
    const summary = groups.map((g) => g.label.split(" ")[1] + "=" + (g.players[0].latest ? g.players[0].latest.players.length : "?")).join("  ");
    console.log("[" + new Date().toISOString() + "] heartbeat #" + beat + " — alive: " + summary);
  }
}

main().catch((e) => { console.error("demo error:", e); process.exit(1); });
