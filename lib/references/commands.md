# CDP command reference

## Find controls

- `snapshot` accepts `selector` or `ref` (one container, not both) to scope the
  outline, and `interactive:true` with `aria:true` to keep only actionable
  roles. A scoped snapshot's `nodes` counts elements in the container; a missing
  container is an error. `interactive:true` without `aria:true` is an error.
- `find {tabId,text?,role?,selector?,ref?,exact?,visibleOnly?,boxes?,limit?}` is
  read-only and returns `{total, returned, truncated, matches[]}`. Each match
  carries `ref`, `role`, `name`, `tag`, `visible`, `disabled`, and optional
  `matchedText` and `box`. `truncated:true` means results are incomplete (more
  candidates may exist or output was trimmed). `text` is a whitespace-normalised, case-insensitive substring match
  by default; `exact:true` requires whole-string equality (also normalised and
  case-insensitive). `role` is an exact case-insensitive match; `text` and
  `role` together are AND. A text match on StaticText folds up to its semantic
  control, adding `matchedText` when the control's name differs.
- `selector`/`ref` scope to one container, and `selector` only matches elements
  in the top-level document. `visibleOnly` defaults to `true` (excludes hidden
  elements, not off-screen ones; pass `false` to include hidden elements).
  `find` does not scroll, so `box` may be negative or outside the viewport.
  `limit` defaults to 20 and is clamped to 1–100. No match returns `matches:[]`.

## File upload

- `upload {tabId,selector,files}` is a write (requires a tab this task opened).
  `files` must be a non-empty array of existing regular-file absolute paths
  inside the host's `uploadRoots` (this machine: the workspace directory and
  `/tmp`; symlinks escaping those roots are refused). Report a refused path as
  a blocker instead of improvising.
- If the page mounts its `<input type="file">` only after clicking an upload
  button, `click` that button first, then run `upload`.

## Extra page actions

These page changes need the `tabId` of a tab opened by this task.

| Command | JSON fields besides `tabId` | Notes |
|---|---|---|
| `goto` | `url`, `settleMs?` | Same tab. Response echoes requested URL; read `location.href` for final URL. |
| `back` / `forward` | — | An end of history is an error. |
| `click` / `hover` | `ref`, `selector`, or `x` + `y` | Exactly one target; `click` also takes `doubleClick?`, `clickCount?`, `button?`, `modifiers?`. |
| `drag` | `fromRef`/`fromSelector`/`fromX`+`fromY` and `toRef`/`toSelector`/`toX`+`toY`, `steps?`, `modifiers?` | Exactly one form per endpoint. Fails if scrolling to one endpoint invalidates the other — scroll with `wheel` or use coordinates. |
| `wheel` | `deltaX`, `deltaY`, `x?`, `y?` | Inspect `scrolled` and `cancelledByPage` before assuming the page moved. |
| `key` | `key`, `ref?` or `selector?` | For example, `Enter` or `Ctrl+A`. A `selector` that matches nothing is an error, not a fallback to the current focus. |
| `type` | `text`, `ref?` or `selector?`, `submit?`, `pressAfter?`, `insertText?`, `delayMs?` | A `selector` that matches nothing is an error, not a fallback to the current focus. |
| `select` | `selector`, `value` or `values`, `byLabel?` | For label matching, use `value:"Beta", byLabel:true`; `byLabel` alone is not a value. |
| `resize` | `width` + `height`, `mobile?`, `deviceScaleFactor?`, or `clear:true` | Capture or verify while active; clear with `resize {tabId,clear:true}` even on failure. |
| `media` | `colorScheme?` (`light`/`dark`), `reducedMotion?` (`no-preference`/`reduce`), `forcedColors?` (`none`/`active`), `contrast?` (`no-preference`/`more`/`less`/`custom`), `media?` (`screen`/`print`) | Per-session emulation; omitting all fields clears the override. |

For coordinates, use viewport CSS pixels from
`snapshot {tabId,aria:true,boxes:true}`, `find {tabId,...,boxes:true}`, or
`getBoundingClientRect()`, not screenshot pixels; confirm coordinates are inside
the viewport before clicking or dragging by coordinates. `open` and `goto` wait
for load (up to 10 s), then `settleMs` (400 ms by default). Use `wait` for
content that renders after load.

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
  JSON values (`1` differs from `"1"`). `pixel` samples the current viewport
  screenshot at `x`,`y` (`<= 1` is a `0..1` fraction of image size; `> 1` is
  screenshot image pixels, affected by `deviceScaleFactor`, not CSS pixels)
  against `color` (`#rrggbb`/`#rgb`/`rgb(...)`/`[r,g,b]`) with optional
  `tolerance` (default 16). A malformed check counts as failed even when the
  command envelope has `ok:true`. Inspect `results` for details.
- A check can carry a preceding `click` (`selector`, `{ref}`, or `{x,y}` in
  viewport CSS pixels). It then requires an owned tab. For navigation or
  asynchronous updates, call `click`, `wait` for the expected state, then
  `assert` separately. A check's optional `waitMs` is only a delay; it does not
  prove readiness.

## Capture and diagnostics

- `shot {tabId,fullPage?:true,out?}`: `fullPage:true` clamps each dimension at
  8000 px and sets `truncated` if clipped (lazy-loaded content can be missing).
  `out` writes to a relative subdirectory under the host's `shotDir` (escaping
  is refused). Returned `width` and `height` are image pixels, not CSS pixels.
- `network.filter` is a regex on the full URL. `network.index` is the number
  returned by the list, not a position in the filtered list. A detail response
  nests the request under `request`; the top-level `url` is the tab URL and the
  body is `request.body`. It may be `null` if the browser no longer has it.
- `console.level` matches exactly (`log`, `debug`, `info`, `warning`, `error`).
  Narrow output with `limit` and `level`/`filter` before requesting large lists.
- `dialog {tabId}` reports `pending` and `dialogs`. On a task-owned tab, the
  default dialog policy dismisses and records JS dialogs under `console.dialogs`;
  an existing user tab's dialog is not answered for them. Report what it asks.
