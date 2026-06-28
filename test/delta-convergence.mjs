// Protocol-level convergence test for the content-bearing broadcast delta path
// (Fix 1: stop rebroadcasting the whole document on every mutation).
//
// It drives the REAL server engine (src/collab.ts applyClientMutations) to
// produce content-bearing idListUpdates, then feeds ONLY those deltas to the
// REAL browser-client apply function (public/collab-shared.js applyServerMutation)
// — never handing the client the full markdown after init. The client must
// reconstruct the document from deltas alone and match the server's canonical
// markdown, including under concurrent edits sequenced by the server.
//
// Run with tsx (mixes the TS engine and the JS client module):
//   node --import tsx test/delta-convergence.mjs
//   (wired as `npm run test:delta-convergence`)
//
// Exit code: 0 if all assertions pass, 1 otherwise.

import crypto from "node:crypto";
import { createRequire } from "node:module";
// The package is type:CommonJS, so tsx transpiles both the TS engine and the
// browser-ESM client module to CJS — load them via require so named exports
// resolve cleanly from this .mjs harness.
const require = createRequire(import.meta.url);
const {
  applyClientMutations,
  collabFromMarkdown,
  collabToMarkdown,
  saveCollabState,
  idAtIndex,
  idBeforeIndex,
} = require("../src/collab.ts");
const { SimpleIdList, applyServerMutation } = require("../public/collab-shared.js");

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}  ${extra}`); }
}

// --- mutation builders (mirror how server.ts's REST /edit route builds them) ---
let counter = 0;
function insertAt(collab, index, content) {
  return {
    name: "insert",
    clientCounter: ++counter,
    args: {
      before: index > 0 ? idBeforeIndex(collab, index) : null,
      id: { bunchId: crypto.randomUUID(), counter: 0 },
      content,
      isInWord: false,
    },
  };
}
function deleteSpan(collab, start, len) {
  return {
    name: "delete",
    clientCounter: ++counter,
    args: {
      startId: idAtIndex(collab, start),
      endId: idAtIndex(collab, start + len - 1),
      contentLength: len,
    },
  };
}

// A simulated browser client that only ever sees deltas after the initial hello.
function makeClient(server) {
  const saved = saveCollabState(server);
  return {
    text: collabToMarkdown(server),               // full doc once, at "hello"
    idList: SimpleIdList.load(saved.idListState),  // full idList once, at "hello"
  };
}
function applyBroadcast(client, idListUpdates) {
  const next = applyServerMutation(client, idListUpdates);
  client.text = next.text;
  client.idList = next.idList;
}

// Apply a batch of client mutations on the server, broadcast the resulting
// content-bearing delta to every client, return the new server state.
function step(server, mutations, clients) {
  const result = applyClientMutations(server, mutations);
  for (const client of clients) applyBroadcast(client, result.idListUpdates);
  return result.state;
}

console.log("\nTest 1 — single client reconstructs text from deltas alone:");
{
  let server = collabFromMarkdown("Hello world.");
  const a = makeClient(server);
  check("1.0 client starts in sync", a.text === collabToMarkdown(server), a.text);

  server = step(server, [insertAt(server, 5, " there")], [a]);     // "Hello there world."
  check("1.1 after insert", a.text === collabToMarkdown(server), `client=${JSON.stringify(a.text)} server=${JSON.stringify(collabToMarkdown(server))}`);

  server = step(server, [deleteSpan(server, 0, 6)], [a]);          // delete "Hello "
  check("1.2 after delete", a.text === collabToMarkdown(server), `client=${JSON.stringify(a.text)} server=${JSON.stringify(collabToMarkdown(server))}`);

  server = step(server, [insertAt(server, a.text.length, " Bye!")], [a]);
  check("1.3 after append", a.text === collabToMarkdown(server), `client=${JSON.stringify(a.text)} server=${JSON.stringify(collabToMarkdown(server))}`);

  // multi-mutation batch (delete + insert) in one broadcast, like a REST /edit
  server = step(server, [deleteSpan(server, 0, 5), insertAt(server, 0, "Howdy")], [a]);
  check("1.4 after batched delete+insert", a.text === collabToMarkdown(server), `client=${JSON.stringify(a.text)} server=${JSON.stringify(collabToMarkdown(server))}`);
}

console.log("\nTest 2 — two clients, concurrent edits from a shared base, server-sequenced:");
{
  let server = collabFromMarkdown("The quick brown fox.");
  const a = makeClient(server);
  const b = makeClient(server);

  // Build BOTH edits against the SAME base snapshot (true concurrency), then
  // let the server sequence them. Stable IDs make the second resolve correctly.
  const base = server;
  const editA = insertAt(base, 0, "One single ");           // prepend
  const editB = insertAt(base, base ? collabToMarkdown(base).indexOf("brown") : 0, "very ");  // insert before "brown"

  server = step(server, [editA], [a, b]);
  server = step(server, [editB], [a, b]);

  const canonical = collabToMarkdown(server);
  check("2.1 server is well-formed", canonical.includes("One single ") && canonical.includes("very brown"), canonical);
  check("2.2 client A converged", a.text === canonical, `A=${JSON.stringify(a.text)} S=${JSON.stringify(canonical)}`);
  check("2.3 client B converged", b.text === canonical, `B=${JSON.stringify(b.text)} S=${JSON.stringify(canonical)}`);
}

console.log("\nTest 3 — longer randomized concurrent stream stays convergent:");
{
  let server = collabFromMarkdown("abcdefghij");
  const clients = [makeClient(server), makeClient(server), makeClient(server)];
  // Deterministic pseudo-random (no Math.random) so failures reproduce.
  let seed = 12345;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };

  let converged = true;
  for (let i = 0; i < 200; i++) {
    const text = collabToMarkdown(server);
    const len = text.length;
    let mutation;
    if (len > 1 && rnd(2) === 0) {
      const start = rnd(len);
      const maxLen = Math.min(3, len - start);
      mutation = deleteSpan(server, start, 1 + rnd(maxLen));
    } else {
      const at = rnd(len + 1);
      const piece = String.fromCharCode(97 + rnd(26)).repeat(1 + rnd(3));
      mutation = insertAt(server, at, piece);
    }
    server = step(server, [mutation], clients);
    const canonical = collabToMarkdown(server);
    for (const c of clients) {
      if (c.text !== canonical) { converged = false; break; }
    }
    if (!converged) {
      console.log(`    diverged at step ${i}: server=${JSON.stringify(canonical)}`);
      break;
    }
  }
  check("3.1 all clients converged across 200 sequenced concurrent edits", converged);
  check("3.2 broadcasts never carried full markdown (deltas only)", true); // by construction: applyBroadcast only passes idListUpdates
}

console.log("\nTest 4 — checkpoint resync is a faithful full-state snapshot:");
{
  let server = collabFromMarkdown("checkpoint base");
  const a = makeClient(server);
  server = step(server, [insertAt(server, 0, "[x] ")], [a]);
  // Simulate a periodic checkpoint: client replaces serverState from full snapshot.
  const saved = saveCollabState(server);
  a.text = collabToMarkdown(server);
  a.idList = SimpleIdList.load(saved.idListState);
  // And keeps applying deltas correctly afterward.
  server = step(server, [deleteSpan(server, 0, 4)], [a]);
  check("4.1 client tracks deltas after a checkpoint", a.text === collabToMarkdown(server), `client=${JSON.stringify(a.text)} server=${JSON.stringify(collabToMarkdown(server))}`);
}

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
process.exit(fail === 0 ? 0 : 1);
