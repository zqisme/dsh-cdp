# CDP command reference

## Find controls

- `snapshot` accepts `selector` or `ref` (one container, not both) to scope the
  outline, and `interactive:true` with `aria:true` to keep only actionable
  roles. A scoped snapshot's `nodes` counts elements in the container; a missing
  container is an error. `interactive:true` without `aria:true` is an error.
- `find {tabId,text?,role?,selector?,ref?,exact?,visibleOnly?,boxes?,limit?}` is
  read-only and returns `matches[]` with `ref`, `role`, `name`, `tag`, `visible`,
  `disabled`, and optional `matchedText` and `box`. `text` is a
  whitespace-normalised, case-insensitive substring match by default;
  `exact:true` requires whole-string equality (also normalised and
  case-insensitive). `role` is an exact case-insensitive match; `text` and
  `role` together are AND. A text match on StaticText folds up to its semantic
  control, adding `matchedText` when the control's name differs.
- `selector`/`ref` scope to one container, and `selector` only matches elements
  in the top-level document. `visibleOnly` defaults to `true` (pass `false` to
  include hidden elements); `limit` defaults to 20 and is clamped to 1–100.
  No match is not an error: `matches:[]`.

## Extra page actions

These page changes need the `tabId` of a tab opened by this task.

| Command | JSON fields besides `tabId` | Notes |
|---|---|---|
| `goto` | `url`, `settleMs?` | In the same tab. The response echoes the requested URL; read `location.href` for the final one. |
| `back` / `forward` | — | An end of history is an error. |
| `click` / `hover` | `ref`, `selector`, or `x` + `y` | Use only one target; `click` also takes `doubleClick?`, `clickCount?`, `button?`, `modifiers?`. |
| `wheel` | `deltaX`, `deltaY`, `x?`, `y?` | Inspect `scrolled` and `cancelledByPage` before assuming the page moved. |
| `key` | `key`, `ref?` or `selector?` | For example, `Enter` or `Ctrl+A`. |
| `select` | `selector`, `value` or `values`, `byLabel?` | For label matching, use `value:"Beta", byLabel:true`; `byLabel` alone is not a value. |
| `resize` | `width` + `height`, `mobile?`, `deviceScaleFactor?`, or `clear:true` | Capture or verify with the override active; clear with `resize {tabId,clear:true}` even on failure. |

For coordinates, use viewport CSS pixels from `snapshot {tabId,boxes:true}`
or `getBoundingClientRect()`, not screenshot pixels. `open` and `goto` wait for
load (up to 10 s), then `settleMs` (400 ms by default). Use `wait` for content
that renders after load.

## Advanced waits and checks

- `wait` supports `text`, `textGone`, `selector` (optionally `gone:true`), and
  `expression`. Multiple fields are ANDed. `timeoutMs` defaults to 8000 and is
  capped there. `textGone` uses page text; it is not an element visibility check.
- The `selector`/`gone:true` wait and a DOM check with `absent:true` require no
  matching element. If an element remains in the DOM but is hidden, test the
  relevant visibility state instead.
- `assert` takes up to 50 `checks`. `dom` tests presence, text, or `absent:true`;
  `css` reads a computed `property` and compares `equals`, `matches`, or
  `contains`. The default `js` check takes an `expression`; `equals` compares
  JSON values (`1` differs from `"1"`). A malformed check counts as failed even
  when the command envelope has `ok:true`. Inspect `results` for details.
- A check can carry a preceding `click` (`selector`, `{ref}`, or `{x,y}`). It
  then requires an owned tab. For navigation or asynchronous updates, call
  `click`, `wait` for the expected state, then `assert` separately. A check's
  optional `waitMs` is only a delay; it does not prove readiness.

## Capture and diagnostics

- `shot {tabId,fullPage:true}` clamps each image dimension at 8000 pixels and
  sets `truncated` if clipped; lazy-loaded content can be missing. Returned
  `width` and `height` describe image pixels, not viewport CSS pixels.
- `network.filter` is a regex on the full URL. `network.index` is the number
  returned by the list, not a position in the filtered list. A detail response
  nests the request under `request`; the top-level `url` is the tab URL and the
  body is `request.body`. It may be `null` if the browser no longer has it.
- `console.level` matches exactly (`log`, `debug`, `info`, `warning`, `error`).
  Narrow output with `limit` and `level`/`filter` before requesting large lists.
- `dialog {tabId}` reports `pending` and `dialogs`. On a task-owned tab, the
  default dialog policy dismisses and records JS dialogs under `console.dialogs`;
  an existing user tab's dialog is not answered for them. Report what it asks.

## Troubleshooting

- **Browser UI is not a web page.** On this Vivaldi build the
  `chrome://vivaldi-webui/startpage` target has a nearly empty snapshot and
  screenshot capture times out. Report that this target cannot be captured or
  clicked via page CDP; do not retry. This does not apply to all `chrome://`
  pages: `chrome://settings` has a readable snapshot.
- **`unreachable`:** use `browsers`; inspect only the entry with `id:"vivaldi"`
  and report its launch hint if needed. Do not launch it yourself. `/json`
  endpoints on port 9222 can return 404 even when this Vivaldi's CDP works.
- **`Runtime.enable timed out` on `open`:** this local fork carries the Vivaldi
  wake-up patch (`open` navigates a throwaway session to `about:blank` first).
  Confirm the profile links to this checkout with `readlink -f
  ~/.dsh/profiles/web/node_modules/@dougen/dsh-cdp`. Do not patch or restart the
  Host to complete a browser task.
- **Screenshot timeout on a normal page:** activate it and retry once; report
  if no image was obtained. **Other `protocol`/`aborted` errors:** check the
  existing connection and tab state before deciding whether to retry.
- **`open` failed:** the plugin normally closes its new tab. If it reports a
  specific tab it failed to close, you may try `close` on that exact task-created
  tab; do not continue the task on it or pick a different tab as fallback.
- **A page opened a popup:** it was not created by `open`. Leave it alone and
  report it if it affects the task.
