# Gordian MCP server

`gordian-mcp` exposes the Gordian browser to any Model Context Protocol client over stdio
(newline-delimited JSON-RPC 2.0, protocol `2025-06-18`; `2025-03-26` is also accepted).

## Client configuration

```json
{
  "mcpServers": {
    "gordian": { "command": "gordian-mcp" }
  }
}
```

Options: `--state-dir <dir>` (default `~/.gordian` or `$GORDIAN_STATE_DIR`) and `--headless`.
The server attaches to a running Gordian app or starts one without taking focus; the app keeps
running after the client disconnects so tasks and logins survive client restarts.

## Tools

| Tool | Purpose |
|---|---|
| `browser_open {url, task?, profile?, isolated?}` | Open a URL in a task (created on first use) and return a snapshot with `@eN` refs |
| `browser_snapshot {task?, scope?}` | Accessibility snapshot of the current page |
| `browser_click` / `browser_fill` / `browser_type` / `browser_press` / `browser_select` / `browser_upload` | Act on an element by ref (`@e12`), CSS selector, `text=…` or `loc=role:…` |
| `browser_wait_for {selector? \| url? \| text?, timeoutMs?}` | Wait for an element, URL or text |
| `browser_screenshot {fullPage?}` | PNG returned as MCP `image` content |
| `browser_eval {expression}` | JSON value of a page expression |
| `tabs_list`, `task_list`, `task_finish {task}` | Inspect and close tasks |
| `task_handoff {task}` / `task_resume {task}` | Give a task to the person at the computer and take it back |
| `approvals_list`, `approvals_wait`, `approvals_resolve` | Answer downloads, permission prompts, dialogs, file choosers and other confirmations |
| `downloads_list`, `profiles_list`, `login_fill`, `background_set` | Downloads, profiles, saved logins, background mode |

Every browser tool takes an optional `task` (default `mcp`). Tasks persist between calls, so refs
from the last snapshot stay usable. Tool failures come back as results with `isError: true`;
unknown tools and invalid arguments are JSON-RPC `-32602` errors.

## Background operation

Agent-started launches never bring the window forward, and pages keep running while the window
is hidden, minimised or covered, or the screen is locked. With background mode on
(`background_set {runInBackground: true}`, `POST /v1/background`, or "Run in Background" in the
profile menu), closing the window hides it and the app keeps serving agents.
