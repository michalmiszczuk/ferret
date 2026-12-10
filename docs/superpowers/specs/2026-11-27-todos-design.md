# Todos: keep a chat's action items in Ferret

Date: 2026-11-27 · Status: draft for approval

## Why

A long Claude chat often ends a turn with a list of things to do. For example, after a client sync: changes to work already built, new tasks, and questions Claude is waiting on. As the conversation goes on, that list scrolls up and is lost. Michał wants those items kept in Ferret, where each one can be done by hand or sent to a Claude session, and ticked off.

## Goals

- Claude sends a chat's action items to Ferret as one **todo list** (with a title), on `/todos` or when it offers to.
- Ferret shows the lists in a new **Todos** tab next to Reviews and Proposals.
- Each item can be **ticked done by hand**, or **sent to Claude** with a note: by default to the chat it came from, or to any running chat, or to VS Code.
- **Questions for the user** are answered in Ferret; the answer is sent back to the chat.
- When Claude finishes a sent item, it marks it done in Ferret, with a one-line note.

## Non-goals (this version)

- Editing items or adding your own items in Ferret.
- ClickUp sync.
- Ferret picking items out of a chat by itself (for example from Badger's last message). This was considered and set aside for now (see Approaches).

## Anti-goals

- Ferret never acts on its own. Nothing goes to Claude unless the user clicks Send.
- No lost work: a send that fails leaves the item open with the user's note kept.
- Don't make it heavy. It is a checklist, not a project-management tool.

## Constraints

- Follow the proposal mode's patterns. That means a store under `~/.review-app/`, MCP tools on the `review-app` server, a skill installed by **Connect / Update Claude**, server-side delivery into a live chat, server-sent events (SSE) for live updates, and a header mode.
- Local only. No new dependencies.
- POC rules: no new automated tests. Verify with a dev script (`scripts/try-todos.ts`, in the style of `try-agents.ts` and `try-proposal.ts`), the typecheck, the existing suite staying green, and a manual run.
- The user commits by hand.

## Approaches

1. **Claude sends them (picked).** A `todos` skill turns the chat's action items into a list and calls a Ferret tool. The items arrive clean (title, detail, kind) and linked to the chat. The cost is that the user, or Claude, has to trigger it.
2. **Ferret grabs them from Badger.** A "Make todos" button on a chat's row in Badger splits that chat's last message into items. Nothing to type in the chat, but each split costs a headless Claude run and can pick up noise. Kept as a later idea.
3. **Paste.** A box in Ferret where the user pastes text. The simplest to build, and the most manual.

Michał picked 1 ("for now lets claude send them").

## Design

### Data

A **todo list** has these fields:
- `id`, like `t_8f3k2a`;
- `title`, like "Client sync 26 Nov";
- an optional `context` paragraph;
- an optional `repoRoot`;
- `sessionId` and `projectDir`, recorded the same way proposals do, so Ferret knows which chat it came from;
- `createdAt`;
- `items`.

An **item** has these fields:
- `itemId`, like `i1`, `i2`, … (unique in the list);
- `title`, one line;
- an optional `detail`;
- `kind`: `change` (to work already done), `task` (new work) or `question` (Claude needs the user's answer);
- `status`: `open`, `sent` or `done`;
- `note`: the user's last note or answer;
- `resolution`: Claude's one-line note when it finishes or skips;
- `sentTo`: the chat name, or `vscode`;
- `sentToSessionId`: the receiving chat's session id, when Ferret knows it;
- `updatedAt`.

Status rules:
- `open` becomes `sent` when the user sends the item.
- `sent` becomes `done` when Claude reports it done.
- If Claude reports `skipped`, the item goes back to `open`, with Claude's reason shown.
- The user can tick any item done, or untick it back to open, at any time.
- A `question` becomes `done` when its answer is sent, because the answer *is* the action.
- A list is complete when every item is done. Nothing else changes when it completes.
- *(My call)* A `sent` item can be sent again with a new note. The latest send replaces `note`, `sentTo` and `sentToSessionId`.
- *(My call)* The user's tick wins. A `mark_todo` for an item the user already ticked done keeps it done and only records Claude's `resolution`. A `skipped` report moves an item back to `open` only while it is still `sent`. `mark_todo` fails only for an unknown list or item.

Storage is one JSON file per list in `~/.review-app/todos/`, loaded at start like proposals. SSE events tell the UI a list was created, updated or deleted.

### Claude's side

The MCP tools on `review-app` are:
- **`send_todos`** with `{ title, context?, repoRoot?, sessionId, projectDir, items: [{ title, detail?, kind }] }`. It returns `{ todoListId, url, items }`.
- **`mark_todo`** with `{ todoListId, itemId, outcome: "done" | "skipped", note }`. The `note` is one sentence for the user.
- **`get_sent_todos`** with `{ todoListId?, sessionId? }`. It returns the items in `sent` state, with the same full context a delivered message carries. Claude uses it when a message was missed, the same role `get_pending_actions` plays for reviews. *(My call)* With `todoListId`, it returns that list's sent items. Otherwise it returns the items whose `sentToSessionId` is the given `sessionId`, which the skill fills with `${CLAUDE_SESSION_ID}`.

There are two new skills, both added to the list that Connect / Update Claude installs:
- **`todos`** (`/todos`). It collects the action items from the conversation, or from the text after the command, into items with a kind, then calls `send_todos`. It replies with one line, "Todos <id>: N items → <url>", and stops. Its description also tells Claude to **offer** `/todos` in one line when a reply ends with several action items. It never sends without the user saying yes.
- **`apply-todo`**. It handles the messages Ferret delivers. *(My call)* Every delivered message stands on its own, so it works in any chat, not only the one the list came from. It starts with `/apply-todo <listId> <itemId>` and then carries:
  - the list's title and context, and its `repoRoot` when there is one;
  - the item's kind, title and detail;
  - the user's note. For a question, it carries the question and the user's answer instead.

  For a `change` or `task`, Claude does the item, taking the note into account, then calls `mark_todo`. If the item can't or shouldn't be done, it reports `skipped` with the reason. For a `question`, Claude continues the work with the answer. No `mark_todo` is needed, because Ferret already marked the question done. The server records the item as `sent` before it delivers, so `get_sent_todos` can find it if the message is lost.

### Sending an item

The send target is chosen per item. It uses the same picker as sending a finding:
- **The source chat** is the default when it is running. Ferret finds it in the live-session list by the list's `sessionId`.
- **Any other running chat** can be picked instead.
- **VS Code** opens the Claude chat with the message filled in, using the list's `sessionId` when there is one. This works like a finding's VS Code send, including copying the message first.

Delivery into a running chat happens on the server, the way proposal decisions do, with the existing courier. If delivery fails, or the chat isn't running, the item stays `open`, the note is kept, and a toast offers "Copy command".

### Ferret's side (UI)

The Todos tab has a URL of `/t/<id>` and is remembered like the other modes.

```
Reviews | Proposals | Todos
───────────────────────────────────────────────────────────
Client sync 26 Nov   3/11   │ ☐ New layer shows New only       change
  becktv-20 · 2 h ago       │ ☐ New clears on next baseline    change
BECK-964 follow-ups  0/4    │ ? "Clears New": previous only?   question
                            │ ☑ Rename Remove → Delete…        done
                            │ ─────────────────────────────────────
                            │ detail text…   · Claude: <resolution>
                            │ [ note / answer box              ]
                            │ to: becktv-20 ▾  [Send to Claude ▶]  [Done ✓]
```

- **Left:** the lists, newest first. Each shows its title, done/total, the source chat's name and its age.
- **Right:** the open list's items, grouped by status: open and sent first, then done (collapsed).
- **Selected item:** its detail, Claude's resolution if any, the note or answer box, the target picker, **Send to Claude**, and **Done** (or **Reopen**). A question item's button reads **Send answer**.
- **Keys:** `j`/`k` move, `x` toggles done, `n` focuses the note, `Ctrl+Enter` sends.
- **Removing lists:** the header menu has Delete list and Clear all, as for proposals.
- **Badger:** a chat's row also links its todo lists, the same way it links reviews and proposals.

## Left to the builder

- Exact styling, within the existing tokens.
- Exact id formats and item grouping details.
- Toast wording.
- Where the shared item-and-status types live.
- Whether the target picker is shared with findings or copied.
