# Browser control over CDP

Use DSH's CDP route on the user's running Vivaldi. Do not launch or close the
browser or substitute Playwright/Puppeteer.

## Choose a task path

- **Read an existing tab:** use `tabs` to find its exact `id`. Collect evidence
  on that tab without reopening it, changing the page, or closing it.
- **Inspect a URL:** `open` it in a separate tab. Collect only the requested
  evidence: a screenshot task needs a verified image, not an assertion.
- **Change a page:** work in a tab this task opened with `open`. Existing tabs
  are read-only. To interact with a page that is already open, `open` the same
  URL taken from `tabs` (the browser's login state carries over) and confirm the
  new page's state; do not assume the original tab's unsaved form or transient
  state is there. Identify the control, act, and verify the requested page state
  before reporting success.

Pass an explicit `tabId` to every page command; an omitted ID on reads selects
the first page, not necessarily the selected tab. `status`, `browsers`, `tabs`,
and `open` take no `tabId`. A tab's `owned` flag in `tabs` is the plugin
connection's ownership, not proof this task created it: write only in a tab
whose ID came from this task's `open`. Keep `eval`, `wait.expression`, and
checks free of side effects on existing tabs. An `assert` with a `click` is a
write. Before opening or raising a tab, note the original tab so you can restore
focus.

## Send and check commands

```bash
# /api answers anonymously only on loopback. A non-loopback DSH_WEB_URL (the
# address advertised to the 远程连接 panel) needs a browser cookie, so use the
# Host's own loopback listener on the same port. A Host bound to a specific
# interface instead has no loopback listener: use $DSH_WEB_URL{{routePath}} with
# the browser's cookie there.
port="${DSH_WEB_URL##*:}"; port="${port%%/*}"
case "$port" in ''|*[!0-9]*) port=3080 ;; esac
base="http://127.0.0.1:${port}{{routePath}}"
cdp() { curl -sS -X POST "${base}?cmd=$1" -H 'content-type: application/json' \
          --data-binary "${2:-{\}}"; }
cdp status  # does not attach to Vivaldi
```

Redefine the helper in each shell call. For dynamic values use `jq -n --arg`;
for literal JSON with complex quoting pass `@-` and a quoted heredoc. Batch
steps only if a failed step prevents dependent commands. Preserve error bodies
(no `curl -f`): even HTTP 200 can mean `{ok:false,error,message}`.
For a known deterministic chain (for example `find` → `click` → `wait` →
`snapshot`), batch it into one shell call guarded by
`jq -er 'select(.ok == true) ...'`, aborting on the first failure while keeping
every write on a tab this task opened.

For a new tab, keep the response and guard the ID before any dependent command:

```bash
reply=$(cdp open '{"url":"https://example.com"}') || exit 1
tab=$(jq -er 'select(.ok == true) | .id | strings | select(length > 0)' <<<"$reply") ||
  { printf '%s\n' "$reply" >&2; exit 1; }
```

Pass `tab` as `tabId`; never fall back to another tab after `open` fails.
`status` and `browsers` do not attach. `status` reporting `connected:false` is
normal: the first page command (including `tabs`) attaches. If the connection
identifies another browser, do not act there. `awaiting-approval` (HTTP 409) is
Chromium's **Allow**, not DSH approval. If permitted, tell the user to click
**Allow** in Vivaldi and retry once after confirmation. Otherwise report the
blocker and stop.

## Read, act, and verify

- **Find a control:** on a large page or with many sidebars, narrow
  `snapshot {tabId,aria:true,selector:"main",interactive:true}`. When the button
  or link text or role is known, use `find {tabId,text,role?,selector?}` to get
  candidates and refs, verify the match, then `click` or `type`. For a full
  outline use `snapshot {tabId,aria:true,limit:40}`; choose by role and
  accessible name, then take its inline `[ref=eN]`. Refs come from the latest
  `snapshot` or `find` and belong to one tab; a new snapshot (including a scoped
  one), navigation, or reconnect clears them. `truncated:true` means the result
  is incomplete, so do not conclude a control is absent from it. Use a selector
  if a control has no ref.
- **Click or fill:** `click {tabId,ref}` or use `selector`. For text, use
  `type {tabId,ref,text}` without submitting. `typed` is not proof of insertion:
  read the actual field value with `eval {tabId,expression}` (its `value` is a
  string). If empty, click to focus and retry once; if partial, inspect before
  correcting. Submit only after the value matches. Newlines and tabs in `text`
  send Enter and Tab; do not embed them if they can submit or leave the field.
  If the page binds single keys as shortcuts (`/`, `?`), pass `insertText:true` to
  insert without key events — keydown-driven widgets then miss it.
- **Attach files:** `upload {tabId,selector,files}` takes absolute paths inside the
  host's `uploadRoots` (this machine: the workspace directory and `/tmp`); other
  paths are refused — report that as a blocker instead of improvising. Mount the
  page's file input first with `click` if it appears only after its upload button.
- **Check the result:** use `wait {tabId,text}` or `{tabId,selector}` for an
  observable condition, not a fixed sleep. A timeout is `{ok:false,waitedMs}`
  without `error`; inspect before retrying. If using `assert`, require
  `ok:true` and `failed:0` on checks that cover the requested state. Example
  body: `{"tabId":"<id>","checks":[{"type":"dom","selector":"#result","text":"Saved"}]}`.
- **Capture evidence:** for Vivaldi's own UI, read [Troubleshooting](references/commands.md#troubleshooting)
  before trying to capture it. On a web page, `activate {tabId}` to raise the tab
  before `shot {tabId}`. Open and verify the returned PNG `path`.
  `console {tabId,level,limit}` returns `entries[]`, optionally filtered by exact
  `level`; `network {tabId,limit}` returns numbered `requests[]`, while
  `network {filter}` takes a URL regex and `network {index}` fetches one request.
  Both capture only after that tab session attaches, so an empty log does not
  prove nothing happened earlier.

Read only the reference section the task needs:

- For `snapshot` scope/`interactive` or `find` fields: [Find controls](references/commands.md#find-controls).
- For `goto`, history, dropdowns, scrolling, keyboard input or viewport changes: [Extra page actions](references/commands.md#extra-page-actions).
- For hidden vs removed elements, CSS or click-assisted checks: [Advanced waits and checks](references/commands.md#advanced-waits-and-checks).
- For network filters/bodies, full-page screenshots or dialogs: [Capture and diagnostics](references/commands.md#capture-and-diagnostics).
- On discovery, `open` or capture failures: [Troubleshooting](references/commands.md#troubleshooting).

## Finish or hand off

Close the tabs this task opened with `close {tabId}` on success or failure;
confirm each close. If you changed focus, `activate` the original tab.
After an idle disconnect, `reconnect`, or `stop`, earlier
tabs are no longer owned; report any tab you could not close.

At a login wall, CAPTCHA, or 2FA prompt, stop and report what the user needs to
do. Do not enter credentials or work around the prompt. If leaving a task tab
for the user, identify it and say why; re-read page state before resuming.
