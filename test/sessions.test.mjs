/** G1: session listing matches on header cwd (not directory encoding), names, snippets, mtime sort. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { invalidateSessions, listSessions } from "./build/rpc.cjs";

function writeSession(file, cwd, { name, userText } = {}) {
  const lines = [JSON.stringify({ type: "session", version: 3, id: path.basename(file), timestamp: "2026-11-30T10:00:00.000Z", cwd })];
  if (name) lines.push(JSON.stringify({ type: "session_info", id: "n1", parentId: null, name }));
  if (userText) {
    lines.push(JSON.stringify({ type: "message", id: "m1", parentId: null, message: { role: "user", content: [{ type: "text", text: userText }] } }));
  }
  fs.writeFileSync(file, lines.join("\n") + "\n");
}

test("listSessions: cwd match via header, name/snippet, mtime sort, foreign dirs excluded", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sess-"));
  const cwd = path.join(root, "workspace"); // arbitrary absolute cwd
  const dirA = path.join(root, "--encoded-a--");
  const dirB = path.join(root, "--encoded-b--");
  fs.mkdirSync(dirA);
  fs.mkdirSync(dirB);
  const older = path.join(dirA, "2026-11-30T10-00-00-000Z_old.jsonl");
  const newer = path.join(dirA, "2026-11-30T11-00-00-000Z_new.jsonl");
  const foreign = path.join(dirB, "2026-11-30T12-00-00-000Z_foreign.jsonl");
  const broken = path.join(dirA, "broken.jsonl");
  // header cwd with different separator/case style must still match on win32
  const headerCwd = process.platform === "win32" ? cwd.replace(/\\/g, "/").toUpperCase() : cwd;
  writeSession(older, headerCwd, { userText: "old question about things" });
  writeSession(newer, headerCwd, { name: "my named session", userText: "new question" });
  writeSession(foreign, path.join(root, "other-workspace"), { userText: "elsewhere" });
  fs.writeFileSync(broken, "{ not json\n");
  fs.utimesSync(older, new Date(1000), new Date(1000));
  fs.utimesSync(newer, new Date(2000), new Date(2000));

  const list = await listSessions(cwd, root);
  assert.equal(list.length, 2);
  assert.equal(list[0].path, newer); // mtime desc
  assert.equal(list[0].name, "my named session");
  assert.equal(list[1].snippet, "old question about things");
  assert.equal(list[1].userMessages, 1);
  fs.rmSync(root, { recursive: true, force: true });
});

test("listSessions: delete + invalidate removes stale entry (N4)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-n4-"));
  const cwd = path.join(root, "ws");
  const dir = path.join(root, "--enc--");
  fs.mkdirSync(dir);
  const file = path.join(dir, "s.jsonl");
  fs.writeFileSync(file, JSON.stringify({ type: "session", id: "s", cwd }) + "\n");
  assert.equal((await listSessions(cwd, root)).length, 1);
  fs.unlinkSync(file);
  assert.equal((await listSessions(cwd, root)).length, 1, "cache stale before invalidate");
  invalidateSessions(root);
  assert.equal((await listSessions(cwd, root)).length, 0, "gone after invalidate");
  fs.rmSync(root, { recursive: true, force: true });
});

test("listSessions: missing root returns empty", async () => {
  const list = await listSessions("/whatever", "/nonexistent-root-xyz");
  assert.deepEqual(list, []);
});