// Queries the Nakama server's authoritative match registry and prints active
// matches with their size — independent confirmation that a match exists.
import { createRequire } from "module";
const require = createRequire(import.meta.url);
const { Client } = require("@heroiclabs/nakama-js");

const c = new Client("defaultkey", "127.0.0.1", "7350", false);
const s = await c.authenticateDevice("passthebomb-lister-0001", true);
const res = await c.listMatches(s, 10, true); // authoritative matches only
const matches = (res.matches || []).map((m) => ({
  match_id: m.match_id,
  size: m.size,
  authoritative: m.authoritative,
  label: m.label,
}));
console.log("Server reports " + matches.length + " active authoritative match(es):");
console.log(JSON.stringify(matches, null, 2));
process.exit(0);
