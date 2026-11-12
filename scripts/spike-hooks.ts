// Badger spike: runs one headless Claude chat that spawns a subagent, with http hooks for every event Badger uses pointed
// at a throwaway local server, and appends each raw hook payload as one JSON line to the file given in argv[2].
// Hooks are passed with --settings, so the user's ~/.claude/settings.json is never touched.
//   npx tsx scripts/spike-hooks.ts <out.jsonl>
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, writeFileSync } from "node:fs";
import http from "node:http";

const out = process.argv[2];
if (!out) throw new Error("usage: spike-hooks <out.jsonl>");
writeFileSync(out, "");
const PORT = 4479;
const EVENTS = [
  "SessionStart", "SessionEnd", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure",
  "SubagentStart", "SubagentStop", "PermissionRequest", "Notification", "Stop",
];

const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    appendFileSync(out, body.replace(/\r?\n/g, " ") + "\n");
    res.setHeader("content-type", "application/json");
    res.end("{}");
  });
});
await new Promise<void>((r) => server.listen(PORT, "127.0.0.1", r));

const url = `http://127.0.0.1:${PORT}/hook?v=1`;
const hooks = Object.fromEntries(EVENTS.map((e) => [e, [{ hooks: [{ type: "http", url, timeout: 2 }] }]]));
const sessionId = randomUUID();
const prompt =
  "Use the Agent tool exactly once (subagent_type general-purpose, description 'spike child') to list the files in the current folder with Glob. Then reply with one word: done.";
const args = [
  "-p", "--output-format", "json", "--no-session-persistence", "--session-id", sessionId,
  "--permission-mode", "bypassPermissions", "--model", "claude-haiku-5-5",
  "--settings", `${out}.settings.json`,
];
writeFileSync(`${out}.settings.json`, JSON.stringify({ hooks }));
console.log("session", sessionId);
const child = spawn("claude", args, { shell: process.platform === "win32", cwd: process.cwd(), stdio: ["pipe", "pipe", "inherit"] });
child.stdin.end(prompt);
let stdout = "";
child.stdout.on("data", (c) => (stdout += c));
const code = await new Promise<number | null>((r) => child.on("close", r));
await new Promise((r) => setTimeout(r, 1500)); // late SessionEnd
server.close();
console.log("exit", code, stdout.slice(0, 300));
