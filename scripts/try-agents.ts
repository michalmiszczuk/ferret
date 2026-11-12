// Dev helper: proves Badger (hook normaliser, agent store, routes, hook install). Every check prints `ok: …`; a failed
// check throws. Run: npx tsx scripts/try-agents.ts   (add --serve to keep a demo server up on :4480 for screenshots)
import assert from "node:assert/strict";
import { promises as fs, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isInside, normalizeHookEvent, samePath, toolSummary } from "../src/server/agents/normalize";

const ok = (what: string) => console.log(`ok: ${what}`);
const win = process.platform === "win32";

// ---------------------------------------------------------------- normalise
{
  for (const bad of [[], "x", {}, { hook_event_name: "Stop" }, null, 5]) assert.equal(normalizeHookEvent(bad), null);
  ok("junk bodies are dropped");
  assert.equal(normalizeHookEvent({ session_id: "s", hook_event_name: "Stop", cursor_version: "1.2" }), null);
  ok("Cursor payloads are dropped");
  assert.equal(normalizeHookEvent({ session_id: "s", hook_event_name: "SessionStart", agent_id: "a" }), null);
  ok("SessionStart inside a subagent is dropped");
  const big = normalizeHookEvent({
    session_id: "s", hook_event_name: "PreToolUse", tool_name: "Write", cwd: "c:\\r",
    tool_input: { file_path: "c:\\r\\a.ts", content: "x".repeat(100_000) },
  });
  assert.ok(big && big.toolInput?.file_path === "c:\\r\\a.ts" && !("content" in big.toolInput!));
  ok("Write keeps file_path and drops its content");
  const a = normalizeHookEvent({ session_id: "s", hook_event_name: "Stop" })!;
  const b = normalizeHookEvent({ session_id: "s", hook_event_name: "Stop" })!;
  assert.ok(b.seq > a.seq);
  ok("events get increasing arrival seq");
  if (win) {
    assert.equal(toolSummary("Edit", { file_path: "C:\\r\\src\\a.ts" }, "c:\\r"), "Edit src/a.ts");
    ok("Edit summary is relative to the session folder, any drive-letter case");
    assert.ok(samePath("c:\\Users\\X", "C:\\users\\x"));
    assert.ok(isInside("C:\\h\\sandbox\\a", "c:\\h\\sandbox"));
    assert.ok(!isInside("c:\\h\\sandbox2", "c:\\h\\sandbox"));
    ok("path comparison ignores case and respects folder boundaries");
    const short = os.tmpdir(); // e.g. C:\Users\MICHAM~1\AppData\Local\Temp
    const long = realpathSync.native(short);
    assert.ok(samePath(short, long));
    ok(`8.3 short path matches its long form (${short === long ? "no short name here" : "expanded"})`);
  }
  assert.equal(toolSummary("mcp__review-app__submit_review", {}, ""), "review-app: submit_review");
  assert.equal(toolSummary("Bash", { command: "npm   test\n--x" }, ""), "Bash npm test --x");
  assert.equal(toolSummary("Agent", { description: "review: correctness" }, ""), "Agent review: correctness");
  assert.equal(toolSummary("WebFetch", { url: "https://example.com/a" }, ""), "WebFetch example.com");
  assert.equal(toolSummary("TodoWrite", {}, ""), "TodoWrite");
  ok("tool summaries");
}

// ---------------------------------------------------------------- store
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ferret-agents-"));
const CWD = path.join(tmp, "repo");
const SID = "11111111-1111-4111-8111-111111111111";
/** A raw hook payload as Claude Code would POST it. */
const hook = (event: string, extra: Record<string, unknown> = {}) => ({ session_id: SID, hook_event_name: event, cwd: CWD, transcript_path: path.join(tmp, `${SID}.jsonl`), ...extra });
/** The recorded /code-review-like sequence: 7 reviewers spawned in parallel, the main turn stops while they run. */
function reviewSequence(): Record<string, unknown>[] {
  const seqs: Record<string, unknown>[] = [hook("SessionStart", { source: "startup" }), hook("UserPromptSubmit", { prompt: "/code-review" })];
  for (let i = 1; i <= 7; i++)
    seqs.push(hook("PreToolUse", { tool_name: "Agent", tool_use_id: `tu${i}`, tool_input: { description: `review: ${i}`, prompt: `look at ${i}`, subagent_type: "general-purpose" } }));
  for (let i = 1; i <= 7; i++) seqs.push(hook("PostToolUse", { tool_name: "Agent", tool_use_id: `tu${i}`, tool_response: { status: "async_launched", agentId: `ag${i}` } }));
  for (let i = 1; i <= 7; i++) seqs.push(hook("SubagentStart", { agent_id: `ag${i}`, agent_type: "general-purpose" }));
  for (let i = 1; i <= 7; i++) seqs.push(hook("PreToolUse", { agent_id: `ag${i}`, agent_type: "general-purpose", tool_name: "Read", tool_input: { file_path: path.join(CWD, `f${i}.ts`) } }));
  seqs.push(hook("Stop", { last_assistant_message: "Launched 7 reviewers." }));
  return seqs;
}
export { reviewSequence, hook, SID };

{
  const { AgentStore, INTERRUPT_MARKER } = await import("../src/server/agents/agent-store");
  let clock = Date.parse("2026-11-10T10:00:00Z");
  let tail = "";
  const file = path.join(tmp, "agents.json");
  const store = new AgentStore({ file, now: () => clock, readTail: async () => tail });
  const feed = (b: Record<string, unknown>) => store.apply(normalizeHookEvent(b, { now: clock, v: 1 })!);
  const noJoin = () => ({ reviews: [], proposals: [] });
  const view = () => store.views(noJoin).find((v) => v.sessionId === SID)!;

  reviewSequence().forEach(feed);
  let v = view();
  assert.equal(v.children.length, 7);
  assert.deepEqual(v.children.map((c) => c.description), [1, 2, 3, 4, 5, 6, 7].map((i) => `review: ${i}`));
  assert.ok(v.children.every((c) => c.status === "running" && c.activity?.startsWith("Read f")));
  assert.equal(v.status, "working");
  assert.equal(v.runningChildren, 7);
  ok("7 parallel reviewers: running with live activity; Stop while they run keeps the session working (rule 4)");

  for (let i = 1; i <= 7; i++) feed(hook("SubagentStop", { agent_id: `ag${i}`, agent_type: "general-purpose", last_assistant_message: `found ${i}` }));
  v = view();
  assert.ok(v.children.every((c, i) => c.status === "done" && c.result === `found ${i + 1}`));
  assert.equal(v.status, "idle");
  assert.equal(v.unseen, true);
  ok("all reviewers done with results; session idle and unseen (✓)");

  feed(hook("PostToolUse", { agent_id: "ag3", agent_type: "general-purpose", tool_name: "Read" }));
  assert.equal(view().status, "idle");
  ok("a late subagent event does not revive the idle session (rule 3)");

  store.markSeen(SID);
  assert.equal(view().unseen, false);
  ok("markSeen clears ✓");

  feed(hook("UserPromptSubmit"));
  feed(hook("PermissionRequest", { tool_name: "Bash", tool_input: { command: "npm test" } }));
  v = view();
  assert.equal(v.status, "waiting");
  assert.equal(v.waitingOn, "permission");
  assert.equal(v.activity, "permission: Bash npm test");
  feed(hook("PostToolUse", { tool_name: "Bash" }));
  assert.equal(view().status, "working");
  ok("permission prompt → waiting; the next event clears it (rule 1)");

  feed(hook("PreToolUse", { tool_name: "AskUserQuestion" }));
  assert.equal(view().waitingOn, "question");
  feed(hook("PostToolUse", { tool_name: "AskUserQuestion" }));
  assert.equal(view().status, "working");
  ok("AskUserQuestion → waiting (question) until answered");

  feed(hook("PreToolUse", { tool_name: "Agent", tool_use_id: "tu9", tool_input: { description: "explore", subagent_type: "Explore" } }));
  feed(hook("SubagentStart", { agent_id: "ag9", agent_type: "Explore" }));
  feed(hook("PermissionRequest", { agent_id: "ag9", agent_type: "Explore", tool_name: "WebFetch", tool_input: { url: "https://x.dev/" } }));
  v = view();
  assert.equal(v.status, "waiting");
  assert.equal(v.children.find((c) => c.agentId === "ag9")!.status, "waiting");
  feed(hook("PostToolUse", { agent_id: "ag9", agent_type: "Explore", tool_name: "WebFetch" }));
  assert.equal(view().status, "working");
  ok("a child's permission prompt makes the session show waiting; the child's next event clears it");

  feed(hook("PostToolUse", { tool_name: "Agent", tool_use_id: "tu9", tool_response: { status: "completed", agentId: "ag9", content: [{ type: "text", text: "explored" }] } }));
  assert.equal(view().children.find((c) => c.agentId === "ag9")!.result, "explored");
  ok("foreground Agent result is taken from PostToolUse content");

  feed(hook("Notification", { notification_type: "idle_prompt" }));
  assert.equal(view().status, "idle");
  feed(hook("Notification", { notification_type: "idle_prompt" }));
  assert.equal(view().status, "idle");
  ok("idle_prompt recovers a stuck working session and never means waiting (rule 2)");

  feed(hook("UserPromptSubmit"));
  feed(hook("PreToolUse", { tool_name: "Agent", tool_use_id: "tu10", tool_input: { description: "long", subagent_type: "general-purpose" } }));
  feed(hook("SessionStart", { source: "compact" }));
  v = view();
  assert.equal(v.status, "working");
  assert.equal(v.children.length, 9);
  ok("SessionStart(compact) keeps status and children (rule 5)");

  const late = normalizeHookEvent(hook("Stop"), { now: clock })!;
  feed(hook("PreToolUse", { tool_name: "Read", tool_input: { file_path: "x" } }));
  store.apply({ ...late }); // arrived after a newer event
  assert.equal(view().status, "working");
  ok("an older report arriving late does not change status (rule 6)");

  feed(hook("PreToolUse", { tool_name: "Bash", tool_input: { command: "sleep" } }));
  feed(hook("SubagentStop", { agent_id: "ag10x", agent_type: "" }));
  assert.equal(view().children.length, 9);
  ok("internal agents without a spawn are not shown");

  tail = '{"x":1}\n{"type":"user","message":"' + INTERRUPT_MARKER + ']"}\n';
  clock += 61_000;
  await store.reconcile([{ name: "chat-a", sessionId: SID, cwd: CWD, status: "idle", pid: 4242 }]);
  v = view();
  assert.equal(v.status, "idle");
  assert.equal(v.name, "chat-a");
  ok("Esc interrupt found in the transcript after 60 s silence → idle; registry name applied");

  const OTHER = "22222222-2222-4222-8222-222222222222";
  await store.reconcile([{ name: "chat-b", sessionId: OTHER, cwd: CWD, status: "idle", pid: 5000 }]);
  assert.equal(view().status, "idle"); // one missed read is not enough (I3)
  await store.reconcile([{ name: "chat-b", sessionId: OTHER, cwd: CWD, status: "idle", pid: 5000 }]);
  assert.equal(view().status, "ended");
  assert.equal(store.views(noJoin).find((x) => x.sessionId === OTHER)!.status, "unknown");
  ok("registry entry gone on two reads → ended; a registry chat with no hook events shows unknown");

  feed(hook("UserPromptSubmit"));
  assert.equal(view().status, "working");
  ok("an event revives an ended (resumed) session");

  const FRESH = "33333333-3333-4333-8333-333333333333";
  store.apply(normalizeHookEvent({ session_id: FRESH, hook_event_name: "SessionStart", cwd: CWD, source: "startup" }, { now: clock })!);
  store.apply(normalizeHookEvent({ session_id: FRESH, hook_event_name: "Stop", cwd: CWD }, { now: clock })!);
  assert.equal(store.views(noJoin).find((x) => x.sessionId === FRESH)!.unseen, false);
  ok("a session idle on first sight is not 'done'");

  clock += 5 * 60_000 + 1;
  await store.reconcile([{ name: "chat-b", sessionId: OTHER, cwd: CWD, status: "idle", pid: 5000 }]);
  assert.equal(store.views(noJoin).find((x) => x.sessionId === FRESH)!.status, "ended");
  ok("headless session silent 5 min → ended");

  // ---- final-review fixes (C1, I1, I2, I3, I5) ----
  {
    const S2 = "88888888-8888-4888-8888-888888888888";
    const h2 = (event: string, extra: Record<string, unknown> = {}) => feed({ session_id: S2, hook_event_name: event, cwd: CWD, transcript_path: path.join(tmp, "s2.jsonl"), ...extra });
    const v2 = () => store.views(noJoin).find((x) => x.sessionId === S2)!;
    // C1b: a foreground Agent call that never reported back must not hold the session green after Stop.
    h2("UserPromptSubmit");
    h2("PreToolUse", { tool_name: "Agent", tool_use_id: "fg1", tool_input: { description: "denied one", subagent_type: "Explore" } });
    h2("Stop");
    assert.equal(v2().status, "idle");
    assert.equal(v2().runningChildren, 0);
    ok("C1: a foreground spawn with no result is closed at Stop; session idle");
    // I1: idle_prompt while async children still run keeps the session working.
    h2("UserPromptSubmit");
    h2("PreToolUse", { tool_name: "Agent", tool_use_id: "as1", tool_input: { description: "bg", subagent_type: "general-purpose" } });
    h2("PostToolUse", { tool_name: "Agent", tool_use_id: "as1", tool_response: { status: "async_launched", agentId: "bg1" } });
    h2("Stop");
    h2("Notification", { notification_type: "idle_prompt" });
    assert.equal(v2().status, "working");
    h2("SubagentStop", { agent_id: "bg1", agent_type: "general-purpose", last_assistant_message: "bg done" });
    assert.equal(v2().status, "idle");
    ok("I1: idle_prompt doesn't grey a session waiting for background agents; it goes idle when they finish");
    // I5: an internal agent (empty agent_type) never takes over a pending spawn.
    h2("UserPromptSubmit");
    h2("PreToolUse", { tool_name: "Agent", tool_use_id: "p1", tool_input: { description: "pending", subagent_type: "Explore" } });
    h2("SubagentStart", { agent_id: "internal", agent_type: "" });
    h2("SubagentStart", { agent_id: "real", agent_type: "Explore" });
    const kids = v2().children.filter((c) => c.description === "pending");
    assert.equal(kids.length, 1);
    assert.equal(kids[0].agentId, "real");
    ok("I5: an internal agent doesn't claim a pending spawn");
    // I2: a waiting row whose transcript ends with the interrupt marker goes idle after 60 s silence.
    h2("PermissionRequest", { tool_name: "Bash", tool_input: { command: "rm" } });
    tail = `{"type":"user","message":"${INTERRUPT_MARKER} for tool use]"}\n`;
    clock += 61_000;
    await store.reconcile([{ name: "s2", sessionId: S2, cwd: CWD, status: "busy", pid: 7000 }]);
    assert.equal(v2().status, "idle");
    ok("I2: Esc at a permission prompt → violet row recovers via the transcript");
    // I2b: registry says idle more recently than our last event → a stuck working row goes idle.
    h2("UserPromptSubmit");
    clock += 5_000;
    await store.reconcile([{ name: "s2", sessionId: S2, cwd: CWD, status: "idle", pid: 7000, statusUpdatedAt: clock }]);
    assert.equal(v2().status, "idle");
    ok("I2: the registry's idle status recovers a stuck working row");
    // I3: one missed/unreadable registry read doesn't end a session; null = registry unreadable, skip.
    h2("UserPromptSubmit");
    await store.reconcile(null);
    assert.equal(v2().status, "working");
    await store.reconcile([]);
    assert.equal(v2().status, "working");
    await store.reconcile([]);
    assert.equal(v2().status, "ended");
    ok("I3: unreadable registry skipped; a session ends only after two missed reads in a row");
  }

  await store.flush();
  const again = new AgentStore({ file, now: () => clock });
  await again.load();
  assert.equal(again.views(noJoin).length, store.views(noJoin).length);
  assert.equal(again.hooksVersionSeen(), 1);
  ok("snapshot round-trips");
  // C1a: after a restart nothing is trusted to still be running.
  const R = "99999999-9999-4999-8999-999999999999";
  store.apply(normalizeHookEvent({ session_id: R, hook_event_name: "UserPromptSubmit", cwd: CWD }, { now: clock })!);
  store.apply(normalizeHookEvent({ session_id: R, hook_event_name: "PreToolUse", cwd: CWD, tool_name: "Agent", tool_use_id: "r1", tool_input: { description: "x" } }, { now: clock })!);
  await store.flush();
  const restarted = new AgentStore({ file, now: () => clock });
  await restarted.load();
  const rv = restarted.views(noJoin).find((x) => x.sessionId === R)!;
  assert.equal(rv.status, "unknown");
  assert.equal(rv.runningChildren, 0);
  ok("C1: after a Ferret restart live rows are unknown and no child is still 'running'");
  assert.equal(store.clearEnded(), 4); // chat-a, chat-b and S2 (gone from the registry twice) and the headless one
  ok("clearEnded");
}

// ---------------------------------------------------------------- install
{
  const { installHooks, hooksState, hookUrl } = await import("../src/server/agents/hooks-install");
  const { HOOK_SUBSCRIPTIONS } = await import("../src/shared/agents");
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ferret-claudehome-"));
  const file = path.join(home, "settings.json");
  const read = async () => JSON.parse(await fs.readFile(file, "utf8")) as { hooks: Record<string, { matcher?: string; hooks: { url?: string; command?: string }[] }[]>; [k: string]: unknown };

  assert.equal(await hooksState(home, 4477), "missing");
  assert.deepEqual(await installHooks(home, 4477), { ok: true, changed: true });
  let s = await read();
  for (const sub of HOOK_SUBSCRIPTIONS) assert.ok(s.hooks[sub.event].some((g) => g.matcher === sub.matcher && g.hooks.some((h) => h.url === hookUrl(4477))), sub.event);
  assert.equal(await hooksState(home, 4477), "ok");
  ok("fresh settings → every subscribed event gets Ferret's hook; state ok");
  assert.deepEqual(await installHooks(home, 4477), { ok: true, changed: false });
  ok("second install changes nothing");

  await fs.writeFile(file, JSON.stringify({
    model: "opus",
    hooks: {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: "my-guard.sh" }] },
        { hooks: [{ type: "command", command: "log.sh" }, { type: "http", url: "http://127.0.0.1:4400/api/hooks?v=0", timeout: 5 }] },
      ],
      Stop: [{ hooks: [{ type: "http", url: "http://127.0.0.1:4400/api/hooks" }] }],
    },
  }));
  assert.equal(await hooksState(home, 4477), "outdated");
  await installHooks(home, 4477);
  s = await read();
  assert.equal(s.model, "opus");
  const pre = s.hooks.PreToolUse;
  assert.deepEqual(pre[0], { matcher: "Bash", hooks: [{ type: "command", command: "my-guard.sh" }] });
  assert.deepEqual(pre[1], { hooks: [{ type: "command", command: "log.sh" }] });
  const urls = JSON.stringify(s.hooks).match(/127\.0\.0\.1:\d+\/api\/hooks[^"]*/g) ?? [];
  assert.ok(urls.every((u) => u.startsWith("127.0.0.1:4477/api/hooks?v=")));
  assert.equal(urls.length, HOOK_SUBSCRIPTIONS.length);
  assert.equal(s.hooks.Stop.length, 1);
  assert.equal(await hooksState(home, 4477), "ok");
  ok("user hooks survive (own group and shared group); old-port Ferret hooks replaced; one Ferret hook per event");
  assert.equal(await hooksState(home, 4400), "outdated");
  ok("another port → outdated");

  await fs.writeFile(file, "{ not json");
  const r = await installHooks(home, 4477);
  assert.equal(r.ok, false);
  assert.equal(await fs.readFile(file, "utf8"), "{ not json");
  await fs.writeFile(file, JSON.stringify({ hooks: [] }));
  assert.equal((await installHooks(home, 4477)).ok, false);
  assert.equal(await fs.readFile(file, "utf8"), '{"hooks":[]}');
  ok("invalid file or unexpected hooks shape → not touched, snippet offered");
}

// ---------------------------------------------------------------- http
const serve = process.argv.includes("--serve");
{
  const { startServer } = await import("../src/server/index");
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ferret-agents-home-"));
  const srv = await startServer({
    port: serve ? 4480 : 0, home, listLive: async () => [], log: () => {},
    uiDir: serve ? path.resolve("dist/ui") : undefined,
  });
  const post = (b: unknown, type = "application/json") =>
    fetch(`${srv.url}/api/hooks?v=1`, { method: "POST", headers: { "content-type": type }, body: typeof b === "string" ? b : JSON.stringify(b) });
  const agents = async () => ((await (await fetch(`${srv.url}/api/agents`)).json()) as { sessions: import("../src/shared/agents").AgentSessionView[] }).sessions;
  const settle = () => new Promise((r) => setTimeout(r, 50));

  // SSE: an agents-changed event arrives after a hook POST
  const sse = await fetch(`${srv.url}/api/events`);
  const reader = sse.body!.getReader();
  const gotEvent = (async () => {
    let buf = "";
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += new TextDecoder().decode(value);
      if (buf.includes('"agents-changed"')) return true;
    }
    return false;
  })();

  for (const b of reviewSequence()) assert.equal((await post(b)).status, 200);
  await settle();
  assert.ok(await gotEvent);
  ok("SSE carries agents-changed after a hook POST");
  await reader.cancel();
  let list = await agents();
  assert.equal(list.length, 1);
  assert.equal(list[0].children.length, 7);
  ok("POSTed review sequence → /api/agents shows one session with 7 children");

  const t0 = Date.now();
  const r1 = await post({ ...hook("PreToolUse", { tool_name: "Write", tool_input: { file_path: "a", content: "x".repeat(1_000_000) } }) });
  const ms = Date.now() - t0;
  assert.equal(r1.status, 200);
  assert.ok(ms < 100, `1 MB hook took ${ms} ms`);
  ok(`1 MB hook answered in ${ms} ms`);
  const r2 = await post({ ...hook("Stop"), pad: "x".repeat(3_000_000) });
  assert.equal(r2.status, 200);
  assert.deepEqual(await r2.json(), {});
  ok("3 MB hook body → 200 {} and ignored");
  const before = (await agents()).length;
  const xo = await fetch(`${srv.url}/api/hooks?v=1`, { method: "POST", headers: { "content-type": "text/plain", origin: "https://evil.example" }, body: JSON.stringify({ session_id: "evil", hook_event_name: "Stop", cwd: "x" }) });
  assert.equal(xo.status, 403);
  await settle();
  assert.equal((await agents()).length, before);
  ok("I4: a cross-origin browser POST (Origin header) is refused and ignored");
  assert.equal((await post("not json", "text/plain")).status, 200);
  assert.equal((await post("[1,2]")).status, 200);
  ok("text/plain and junk bodies → 200");

  // Ferret's own runs: courier (sandbox cwd, unknown session) hidden; a job's run shown and linked.
  if (!serve) {
    const { buildClaudeArgs } = await import("../src/server/claude-runner");
    const args = buildClaudeArgs({ prompt: "", cwd: ".", allowedTools: [], outputFormat: "json", timeoutMs: 1, sessionId: "u-1" });
    assert.equal(args[args.indexOf("--session-id") + 1], "u-1");
    ok("buildClaudeArgs passes --session-id");
    const sandbox = srv.jobs.sandboxDir;
    const COURIER = "66666666-6666-4666-8666-666666666666";
    const JOBRUN = "77777777-7777-4777-8777-777777777777";
    // A fake finished job holding JOBRUN (dev-only reach into the manager's maps).
    const jm = srv.jobs as unknown as { jobs: Map<string, unknown>; order: string[] };
    jm.jobs.set("j_test", { id: "j_test", kind: "review", status: "running", createdAt: new Date().toISOString(), label: "Review: agents", sessionId: JOBRUN });
    jm.order.push("j_test");
    await post({ session_id: COURIER, hook_event_name: "UserPromptSubmit", cwd: sandbox });
    await post({ session_id: JOBRUN, hook_event_name: "UserPromptSubmit", cwd: sandbox.toUpperCase() });
    await settle();
    const l = await agents();
    assert.ok(!l.some((x) => x.sessionId === COURIER));
    const jobRow = l.find((x) => x.sessionId === JOBRUN)!;
    assert.deepEqual(jobRow.ferretJob, { id: "j_test", label: "Ferret review" });
    assert.equal(jobRow.name, "Ferret review");
    ok("courier runs hidden; a review job's run shows as 'Ferret review' linked to its job");
    jm.jobs.delete("j_test");
    jm.order.pop();
  }

  if (!serve) {
    await post(hook("SessionEnd"));
    await settle();
    list = await agents();
    assert.equal(list.find((x) => x.sessionId === SID)!.status, "ended");
    const del = (await (await fetch(`${srv.url}/api/agents/ended`, { method: "DELETE" })).json()) as { removed: number };
    assert.equal(del.removed, 1);
    ok("SessionEnd → ended; DELETE /api/agents/ended removes it");
    assert.equal((await fetch(`${srv.url}/api/agents/nope/seen`, { method: "POST" })).status, 404);
    ok("seen on an unknown session → 404");
    await srv.close();
  } else {
    for (let i = 1; i <= 5; i++) await post(hook("SubagentStop", { agent_id: `ag${i}`, agent_type: "general-purpose", last_assistant_message: `Reviewer ${i}: 2 findings in src/server/api.ts` }));
    const B = "44444444-4444-4444-8444-444444444444";
    await post({ session_id: B, hook_event_name: "UserPromptSubmit", cwd: path.join(tmp, "workflowbuilder") });
    await post({ session_id: B, hook_event_name: "PermissionRequest", cwd: path.join(tmp, "workflowbuilder"), tool_name: "Bash", tool_input: { command: "npm run build" } });
    const C = "55555555-5555-4555-8555-555555555555";
    await post({ session_id: C, hook_event_name: "UserPromptSubmit", cwd: path.join(tmp, "becktv") });
    await post({ session_id: C, hook_event_name: "Stop", cwd: path.join(tmp, "becktv"), last_assistant_message: "Plan written to docs/plan.md — 6 tasks." });
    console.log(`serving demo on ${srv.url} — Ctrl+C to stop`);
  }
}

if (!serve) console.log("all ok");
