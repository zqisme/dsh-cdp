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
write.

Read only the reference section the task needs:

- For `snapshot` scope/`interactive` or `find` fields: [Find controls](references/commands.md#find-controls).
- For file upload (`upload`): [File upload](references/commands.md#file-upload).
- For `goto`, history, `hover`, click options (coordinates, modifiers, double/right-click), `drag`, dropdowns, scrolling, keyboard input, viewport resize, or dark mode/print media (`media`): [Extra page actions](references/commands.md#extra-page-actions).
- For hidden vs removed elements, `wait` variants (`textGone`, `gone`, `expression`), or check types (JS, CSS, pixel, click-assisted): [Advanced waits and checks](references/commands.md#advanced-waits-and-checks).
- For console filters, network filters/bodies, full-page/`out` screenshots, or dialogs: [Capture and diagnostics](references/commands.md#capture-and-diagnostics).
- For Vivaldi UI targets or discovery/`open`/capture failures: [Troubleshooting](references/troubleshooting.md).

## Send and check commands

```bash
# Non-loopback DSH_WEB_URL needs a browser cookie, so target loopback on the same port (if Host binds only a LAN interface with no loopback listener, call $DSH_WEB_URL{{routePath}} with the browser cookie).
port="${DSH_WEB_URL##*:}"; port="${port%%/*}"
case "$port" in ''|*[!0-9]*) port=3080 ;; esac
base="http://127.0.0.1:${port}{{routePath}}"
cdp() { curl -sS -X POST "${base}?cmd=$1" -H 'content-type: application/json' \
          --data-binary "${2:-{\}}"; }
cdp status
```

Redefine the helper in each shell call. For dynamic values use `jq -n --arg`;
for literal JSON with complex quoting pass `@-` and a quoted heredoc. Preserve
error bodies (no `curl -f`): even HTTP 200 can mean `{ok:false,error,message}`.
Batch a deterministic chain (such as `find` → `click` → `wait` → `snapshot`)
into one shell call only when every step is guarded with
`jq -er 'select(.ok == true) ...'` so the first failure stops dependent steps.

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

- **Find a control:** when button/link text or role is known, use
  `find {tabId,text,role?,selector?}` and disambiguate multiple matches by
  `role`/`name`/`tag`/`matchedText` (or narrow with `selector`/`exact`) before
  acting. To inspect structure, use `snapshot {tabId,aria:true,limit:40}` (on
  large pages, narrow with `selector` and `interactive:true`) and take inline
  `[ref=eN]`. Refs belong to one tab: `find` keeps `snapshot` refs valid and its
  own refs in a bounded FIFO pool; a successful `snapshot` with `aria:true`
  (including scoped), navigation, or reconnect invalidates all earlier refs.
  `truncated:true` means results are incomplete — do not conclude a control is
  absent. Use a selector if a control has no ref.
- **Click or fill:** `click {tabId,ref}` or use `selector`. For text, use
  `type {tabId,ref,text}` without submitting. `typed` is not proof of insertion:
  read the actual field value with `eval`. If empty, click to focus and retry
  once; if partial, inspect before correcting. Submit only after the value matches.
  Newlines and tabs in `text` send Enter and Tab; do not embed them if they can
  submit or leave the field.
  If the page binds single keys as shortcuts (`/`, `?`), pass `insertText:true` to
  insert without key events — keydown-driven widgets then miss it.
- **Read page values:** `eval {tabId,expression}` returns `value` as a string;
  when several page values are needed, return one object of only the needed
  fields from one `eval`.
- **Check the result:** use `wait {tabId,text}` or `{tabId,selector}` for an
  observable condition, not a fixed sleep. A timeout is `{ok:false,waitedMs}`
  without `error`; inspect before retrying. If using `assert`, require
  `ok:true` and `failed:0` on checks that cover the requested state. Example
  body: `{"tabId":"<id>","checks":[{"type":"dom","selector":"#result","text":"Saved"}]}`.
- **Capture evidence:** for Vivaldi's own UI, read [Troubleshooting](references/troubleshooting.md)
  before trying to capture it. On a web page, use `shot {tabId}`. Open and verify
  the returned PNG `path`.
  `console {tabId,level,limit}` returns `entries[]`, optionally filtered by exact
  `level`; `network {tabId,limit}` returns numbered `requests[]`, while
  `network {filter}` takes a URL regex and `network {index}` fetches one request.
  Both capture only after that tab session attaches, so an empty log does not
  prove nothing happened earlier.

## Finish or hand off

Close the tabs this task opened with `close {tabId}` on success or failure;
confirm each close. After any disconnect (idle or dropped connection),
`reconnect`, or `stop`, earlier
tabs are no longer owned; report any tab you could not close.

At a login wall, CAPTCHA, or 2FA prompt, stop and report what the user needs to
do. If leaving a task tab for the user, identify it and say why; re-read page
state before resuming.
