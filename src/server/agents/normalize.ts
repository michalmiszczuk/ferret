// Turns a raw Claude Code hook payload into a AgentEvent, or drops it. Pure apart from path normalisation.
import { realpathSync } from "node:fs";
import path from "node:path";

export interface AgentEvent {
  /** Arrival time (ms) and arrival order: a status change older than the row's last one is ignored. */
  at: number;
  seq: number;
  /** Hooks version from the hook URL's ?v=. */
  v?: number;
  sessionId: string;
  agentId?: string;
  agentType?: string;
  event: string;
  cwd: string;
  source?: string;
  title?: string;
  toolName?: string;
  toolUseId?: string;
  toolInput?: Record<string, unknown>;
  toolResponse?: unknown;
  notificationType?: string;
  lastMessage?: string;
  error?: string;
  transcriptPath?: string;
  agentTranscriptPath?: string;
}

let seq = 0;

/** Big edit bodies are never needed: only the file path is shown. */
const DROPPED_INPUT_KEYS = new Set(["content", "new_string", "old_string", "edits", "new_source"]);

const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);

export function normalizeHookEvent(body: unknown, opts: { v?: number; now?: number } = {}): AgentEvent | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const sessionId = str(b.session_id);
  const event = str(b.hook_event_name);
  if (!sessionId || !event) return null;
  // Other tools read Claude Code's user settings and fire its hooks with their own payloads.
  if ("cursor_version" in b) return null;
  const agentId = str(b.agent_id);
  if (event === "SessionStart" && agentId) return null;

  let toolInput: Record<string, unknown> | undefined;
  if (b.tool_input && typeof b.tool_input === "object" && !Array.isArray(b.tool_input)) {
    toolInput = {};
    for (const [k, v] of Object.entries(b.tool_input as Record<string, unknown>)) {
      if (!DROPPED_INPUT_KEYS.has(k)) toolInput[k] = v;
    }
  }
  return {
    at: opts.now ?? Date.now(),
    seq: ++seq,
    v: opts.v,
    sessionId,
    agentId,
    agentType: typeof b.agent_type === "string" ? b.agent_type : undefined,
    event,
    cwd: str(b.cwd) ?? "",
    source: str(b.source),
    title: str(b.session_title),
    toolName: str(b.tool_name),
    toolUseId: str(b.tool_use_id),
    toolInput,
    toolResponse: event === "PostToolUse" && b.tool_name === "Agent" ? b.tool_response : undefined,
    notificationType: str(b.notification_type),
    lastMessage: str(b.last_assistant_message),
    error: str(b.error),
    transcriptPath: str(b.transcript_path),
    agentTranscriptPath: str(b.agent_transcript_path),
  };
}

function rel(file: string, cwd: string): string {
  if (cwd && isInside(file, cwd)) return path.relative(path.resolve(cwd), path.resolve(file)).split(path.sep).join("/");
  return file.split(path.sep).join("/");
}

/** One line describing a tool call (spec §5). */
export function toolSummary(toolName: string, input: Record<string, unknown> | undefined, cwd: string): string {
  const i = input ?? {};
  const s = (k: string) => (typeof i[k] === "string" ? (i[k] as string) : "");
  const mcp = /^mcp__(.+?)__(.+)$/.exec(toolName);
  if (mcp) return `${mcp[1]}: ${mcp[2]}`;
  switch (toolName) {
    case "Edit":
    case "Write":
    case "Read":
      return s("file_path") ? `${toolName} ${rel(s("file_path"), cwd)}` : toolName;
    case "NotebookEdit":
      return s("notebook_path") ? `${toolName} ${rel(s("notebook_path"), cwd)}` : toolName;
    case "Bash":
    case "PowerShell":
      return `${toolName} ${s("command").replace(/\s+/g, " ").slice(0, 60)}`.trim();
    case "Agent":
      return `Agent ${s("description")}`.trim();
    case "Grep":
    case "Glob":
      return `${toolName} ${s("pattern")}`.trim();
    case "WebFetch":
      try {
        return `WebFetch ${new URL(s("url")).host}`;
      } catch {
        return "WebFetch";
      }
    default:
      return toolName;
  }
}

/** Comparable form of a path: resolved, 8.3 short names expanded when it exists, lower-cased on Windows. */
export function normPath(p: string): string {
  let r = path.resolve(p);
  try {
    r = realpathSync.native(r);
  } catch {
    // doesn't exist (any more): compare as given
  }
  return process.platform === "win32" ? r.toLowerCase() : r;
}

export function samePath(a: string, b: string): boolean {
  return normPath(a) === normPath(b);
}

export function isInside(child: string, parent: string): boolean {
  const c = normPath(child);
  const p = normPath(parent);
  return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
}
