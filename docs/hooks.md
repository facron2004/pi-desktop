# Hooks

A hook is a shell command the reader attaches to a Pi event. It observes the
agent; it cannot block a turn or rewrite a tool call.

## Where a hook lives

`<userData>/hooks.json` — for an installed build, `%APPDATA%/Pi Desktop/hooks.json`
on Windows; a development run uses Electron's user-data folder. The Settings
page (`Settings → Extensions → Hooks`) is the editor, and the file is small
enough to read.

```json
{
  "version": 1,
  "hooks": [
    {
      "id": "c87e73cd-2964-47c8-8236-e43618a9c063",
      "event": "agent_settled",
      "tool": "",
      "command": "powershell -NoProfile -File C:\\scripts\\notify.ps1",
      "timeoutMs": 5000,
      "enabled": true
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `id` | Stable row identity; the page mints a UUID. |
| `event` | One of the events below. |
| `tool` | Exact tool name for `tool_call` / `tool_result`; empty means every tool. Other events ignore it. |
| `command` | A command line run through the system shell in the project folder. |
| `timeoutMs` | 1 000–60 000 ms; a command that outlives it has its process tree killed. |
| `enabled` | A disabled rule is kept in the file and never runs. |

The file is validated on every read and save (`src/shared/hooks.ts`). A missing
file is an empty list. A file that does not parse is reported on the page, which
can reset it; the extension itself ignores an unusable file.

## Events

| Event | When |
|---|---|
| `session_start` | Pi has started a session. |
| `agent_start` | A low-level agent run begins. |
| `turn_start` | A model turn begins. |
| `tool_call` | Before a tool executes (`toolCallId`, `toolName`, `input`). |
| `tool_result` | After a tool returns (`toolCallId`, `toolName`, result). |
| `turn_end` | A turn ends. |
| `agent_settled` | Pi will not continue this run on its own. |
| `session_shutdown` | The session runtime is torn down. |

`agent_end` is deliberately not offered: Pi may retry, compact or continue
after it, so `agent_settled` is the final "this run is done" reading.

## What the command receives

- The working directory is the project folder Pi runs in.
- `PI_HOOK_EVENT` is the event name.
- `PI_HOOK_TOOL` is set for `tool_call` / `tool_result` when the event carries a
  tool name.
- stdin is one JSON object. For the tool events it carries `tool`, `toolCallId`,
  a bounded `input` (8 KB) or `result` (4 KB) preview, and `isError`; every other
  event gets `{ "event": "…" }`. A payload that would exceed 64 KB is replaced
  with `{ "event": "…", "truncated": true }`.
- stdout and stderr are discarded. The process is detached, so Pi does not wait
  for it; the Settings page's timeout kills the process tree when it runs too
  long.

The environment is inherited from Pi, with the variables above added. A hook
that needs a secret should read it itself rather than rely on passing it through
the command line.

## Where it runs

The generated extension is loaded by every conversation process, including a
side chat. It is not part of a subagent's narrower child process. Each event
reads the file if its identity changed (mtime, ctime and size), so the page's
saves apply without restarting Pi.

## Safety

Commands run with the reader's own permissions. A hook command is code; the
page warns about it, the file is private to the account, and no hook is created
with a command the reader did not type. Installing a hook is not part of the
marketplace, and a hook is never executed by the page itself.

## Verification

`tests/hooks.test.ts` covers validation, the file round trip, the generated
extension (including a real spawn and the tool filter), the static-extension
launch and the page/bridge wiring. The first release check with a real window
used a `session_start` command that wrote a file in the project folder and
confirmed the row in `Settings → Extensions → Hooks`.
