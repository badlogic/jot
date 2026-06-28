// End-to-end smoke test for concurrent agent edits.
//
// Verifies the agent edit path against a running jot server:
//   A. a legacy {oldText,newText} edit (no anchor/base) still applies
//   C. an id-anchored edit applies despite a concurrent edit elsewhere AND a stale base
//   B. a legacy edit with a stale baseCounter -> 409 stale-base, nothing applied
//   D. an anchored edit whose target span changed -> 409, nothing mis-applied
//
// How to run (from the repo root):
//   1. Build:                 npm install && npm run build
//   2. Start a server on :3299 with a FRESH data dir (leave it running):
//        node cli/jot.mjs serve --port=3299 --data=/tmp/jot-test-data
//   3. In another shell:      npm run test:concurrency   (or: node test/concurrency.mjs)
//   4. Clean up:              stop the server, then  rm -rf /tmp/jot-test-data
//
// The data dir must be fresh: the test calls /api/auth/setup, which only works
// before an owner password is configured.
// Override the server URL with JOT_TEST_URL (default http://localhost:3299).
// Exit code: 0 if all assertions pass, 1 otherwise.

import { IdList } from "articulated";

const BASE = process.env.JOT_TEST_URL || "http://localhost:3299";
let cookie = null;

async function api(method, path, body, { raw = false } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${BASE}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  let payload = {}; try { payload = await res.json(); } catch {}
  if (raw) return { status: res.status, ok: res.ok, payload };
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(payload)}`);
  return payload;
}

let pass = 0, fail = 0;
function check(name, cond, extra = "") { if (cond) { pass++; console.log(`  PASS  ${name}`); } else { fail++; console.log(`  FAIL  ${name}  ${extra}`); } }

// --- setup (requires a fresh data dir: setup only works before a password is set) ---
const setup = await api("POST", "/api/auth/setup", { password: "test-pass-123", confirmPassword: "test-pass-123" });
cookie = `md_owner_session=${setup.token}`;
const created = await api("POST", "/api/notes", {});
const id = created.note.id;
await api("PUT", `/api/notes/${id}`, { markdown: "The quick brown fox jumps over the lazy dog." });

async function readState() {
  const c = await api("GET", `/api/notes/${id}/collab`);
  return { counter: c.serverCounter, markdown: c.markdown, idList: IdList.load(c.collabState.idListState) };
}
function anchorFor(idList, markdown, text) {
  const off = markdown.indexOf(text);
  return { startId: idList.at(off), endId: idList.at(off + text.length - 1) };
}

console.log("\nTest A — legacy edit (no anchor, no baseCounter) still works:");
{
  const r = await api("POST", `/api/notes/${id}/edit`, { edits: [{ oldText: "lazy", newText: "sleepy" }] }, { raw: true });
  const after = await readState();
  check("A1 returns ok", r.ok && r.payload.ok === true, JSON.stringify(r.payload));
  check("A2 markdown updated", after.markdown.includes("sleepy") && !after.markdown.includes("lazy"), after.markdown);
}

console.log("\nTest C — anchored edit survives a concurrent edit ELSEWHERE (and a stale base):");
{
  const s = await readState();
  const anchor = anchorFor(s.idList, s.markdown, "brown");
  await api("POST", `/api/notes/${id}/edit`, { edits: [{ oldText: "The ", newText: "One single " }] });
  const r = await api("POST", `/api/notes/${id}/edit`, { baseCounter: s.counter, edits: [{ oldText: "brown", newText: "red", anchor }] }, { raw: true });
  const after = await readState();
  check("C1 anchored edit applied despite stale base + shift", r.ok && r.payload.ok === true, JSON.stringify(r.payload));
  check("C2 'red' present, 'brown' gone", after.markdown.includes("red") && !after.markdown.includes("brown"), after.markdown);
}

console.log("\nTest B — legacy edit with a stale baseCounter is a 409 conflict:");
{
  const s = await readState();
  await api("POST", `/api/notes/${id}/edit`, { edits: [{ oldText: "dog", newText: "wolf" }] });
  const r = await api("POST", `/api/notes/${id}/edit`, { baseCounter: s.counter, edits: [{ oldText: "fox", newText: "cat" }] }, { raw: true });
  check("B1 status 409", r.status === 409, `status=${r.status} ${JSON.stringify(r.payload)}`);
  check("B2 reason stale-base", (r.payload.conflicts || []).some(c => c.reason === "stale-base"), JSON.stringify(r.payload));
  const after = await readState();
  check("B3 nothing applied (no 'cat')", !after.markdown.includes("cat"), after.markdown);
}

console.log("\nTest D — anchored edit whose target span changed is a 409 conflict:");
{
  const s = await readState();
  const anchor = anchorFor(s.idList, s.markdown, "jumps");
  await api("POST", `/api/notes/${id}/edit`, { edits: [{ oldText: "jumps", newText: "leaps" }] });
  const r = await api("POST", `/api/notes/${id}/edit`, { baseCounter: s.counter, edits: [{ oldText: "jumps", newText: "vaults", anchor }] }, { raw: true });
  check("D1 status 409", r.status === 409, `status=${r.status} ${JSON.stringify(r.payload)}`);
  check("D2 conflict reported", (r.payload.conflicts || []).length > 0, JSON.stringify(r.payload));
  const after = await readState();
  check("D3 nothing mis-applied (no 'vaults')", !after.markdown.includes("vaults"), after.markdown);
}

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
process.exit(fail === 0 ? 0 : 1);
