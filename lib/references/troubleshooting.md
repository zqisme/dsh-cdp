# CDP troubleshooting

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
- **Screenshot timeout on a normal page:** `activate {tabId}` and retry once;
  report if no image was obtained. **Other `protocol`/`aborted` errors:** check
  the existing connection and tab state before deciding whether to retry.
- **`open` failed:** the plugin normally closes its new tab. If it reports a
  specific tab it failed to close, you may try `close` on that exact task-created
  tab; do not continue the task on it or pick a different tab as fallback.
- **A page opened a popup:** it was not created by `open`. Leave it alone and
  report it if it affects the task.
