// Merges Ferret's http hooks into Claude Code's user settings (spec §7). Only Ferret's own hook items are touched,
// recognised by their URL; the user's hooks and other tools' hooks stay exactly as they were.
import { isDeepStrictEqual } from "node:util";
import { promises as fs } from "node:fs";
import path from "node:path";
import { HOOK_SUBSCRIPTIONS, HOOKS_VERSION } from "../../shared/agents";

export function hookUrl(port: number): string {
  return `http://127.0.0.1:${port}/api/hooks?v=${HOOKS_VERSION}`;
}

const FERRET_URL = /^http:\/\/127\.0\.0\.1:(\d+)\/api\/hooks(\?|$)/;

export function isFerretHookUrl(u: unknown): boolean {
  return typeof u === "string" && FERRET_URL.test(u);
}

export type InstallResult = { ok: true; changed: boolean } | { ok: false; reason: string; snippet: string };

type Item = Record<string, unknown>;
type Group = { matcher?: string; hooks?: Item[] } & Record<string, unknown>;
type HooksMap = Record<string, Group[]>;

function ferretItem(port: number): Item {
  return { type: "http", url: hookUrl(port), timeout: 2 };
}

function ferretHooks(port: number): HooksMap {
  const out: HooksMap = {};
  for (const s of HOOK_SUBSCRIPTIONS) (out[s.event] ??= []).push({ ...(s.matcher ? { matcher: s.matcher } : {}), hooks: [ferretItem(port)] });
  return out;
}

/** The parsed settings, or why they must not be touched. */
async function readSettings(file: string): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; reason: string }> {
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch {
    return { ok: true, data: {} };
  }
  let data: unknown;
  try {
    data = JSON.parse(text.replace(/^﻿/, ""));
  } catch {
    return { ok: false, reason: `${file} is not valid JSON, so Ferret left it alone.` };
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return { ok: false, reason: `${file} is not a JSON object, so Ferret left it alone.` };
  const hooks = (data as Record<string, unknown>).hooks;
  if (hooks !== undefined) {
    const valid =
      hooks !== null && typeof hooks === "object" && !Array.isArray(hooks) &&
      Object.values(hooks).every((groups) => Array.isArray(groups) && groups.every((g) => g && typeof g === "object" && (g.hooks === undefined || Array.isArray(g.hooks))));
    if (!valid) return { ok: false, reason: `The "hooks" section of ${file} has an unexpected shape, so Ferret left it alone.` };
  }
  return { ok: true, data: data as Record<string, unknown> };
}

/** Hooks with every Ferret item removed; groups and events left empty by that are dropped. */
function withoutFerret(hooks: HooksMap): HooksMap {
  const out: HooksMap = {};
  for (const [event, groups] of Object.entries(hooks)) {
    const kept: Group[] = [];
    for (const g of groups) {
      if (!Array.isArray(g.hooks)) {
        kept.push(g);
        continue;
      }
      const items = g.hooks.filter((i) => !isFerretHookUrl(i?.url));
      if (items.length === g.hooks.length) kept.push(g);
      else if (items.length > 0) kept.push({ ...g, hooks: items });
    }
    if (kept.length) out[event] = kept;
  }
  return out;
}

export async function installHooks(claudeHome: string, port: number): Promise<InstallResult> {
  const file = path.join(claudeHome, "settings.json");
  const snippet = JSON.stringify({ hooks: ferretHooks(port) }, null, 2);
  const read = await readSettings(file);
  if (!read.ok) return { ok: false, reason: read.reason, snippet };
  const original = read.data;
  const hooks = withoutFerret((original.hooks as HooksMap | undefined) ?? {});
  for (const [event, groups] of Object.entries(ferretHooks(port))) hooks[event] = [...(hooks[event] ?? []), ...groups];
  const next = { ...original, hooks };
  if (isDeepStrictEqual(next, original)) return { ok: true, changed: false };

  const text = `${JSON.stringify(next, null, 2)}\n`;
  const tmp = `${file}.ferret-tmp`;
  try {
    await fs.mkdir(claudeHome, { recursive: true });
    await fs.writeFile(tmp, text);
    if (!isDeepStrictEqual(JSON.parse(await fs.readFile(tmp, "utf8")), next)) {
      await fs.rm(tmp, { force: true });
      return { ok: false, reason: `Writing ${file} did not round-trip, so Ferret left it alone.`, snippet };
    }
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    return { ok: false, reason: `Could not write ${file}: ${(err as Error).message}`, snippet };
  }
  return { ok: true, changed: true };
}

export async function hooksState(claudeHome: string, port: number): Promise<"ok" | "missing" | "outdated"> {
  const read = await readSettings(path.join(claudeHome, "settings.json"));
  if (!read.ok) return "missing";
  const hooks = (read.data.hooks as HooksMap | undefined) ?? {};
  const urlsFor = (event: string) =>
    (hooks[event] ?? []).flatMap((g) => (Array.isArray(g.hooks) ? g.hooks : [])).map((i) => i?.url).filter(isFerretHookUrl) as string[];
  const all = HOOK_SUBSCRIPTIONS.map((s) => urlsFor(s.event));
  if (all.every((u) => u.length === 0)) return "missing";
  const current = (u: string) => {
    const m = FERRET_URL.exec(u)!;
    const v = Number(new URL(u).searchParams.get("v") ?? 0);
    return Number(m[1]) === port && v >= HOOKS_VERSION;
  };
  return all.every((u) => u.length > 0 && u.every(current)) ? "ok" : "outdated";
}
