# BetterToolbar

> **v0.2.7 · DSH 0.3.0-rc.5 revalidation (2026-12-25):** the Host and client bundles load as active on DSH Desktop 0.3.0-rc.5 and the Windows toolbar is present. No API or DOM selector change was required; the existing `>=0.2.2-rc.1 <0.4.0-0` range accepts rc.5.

English | [中文](README.zh.md)

Package name: `dsh-session-bettertoolbar`.

Three Windows-style buttons immediately left of the system minimize control in the DSH Desktop titlebar: **Find**, **Refresh**, and **Restart**.

- **Find**: opens an in-window "Find in conversation" bar from the magnifier button (or `Ctrl+F`), highlights every match in the current conversation, and steps through them.
- **Refresh**: the client flashes once (like refreshing Explorer), the page reloads, and a "refreshed" toast appears at the top. Same effect as Ctrl+R, with visible feedback.
- **Restart**: a "restarting…" overlay appears, the client closes and relaunches itself, and a "restarted" toast appears once the new window is up.
- **While a conversation is running**: Refresh and Restart first show a confirmation explaining that the running reply may be interrupted and unfinished output can be lost. Nothing happens unless you confirm.

## Find in conversation

### Entry point and shortcuts

| Action | Behavior |
|---|---|
| Magnifier button in the titlebar | Opens the find bar and focuses the query field (re-focuses if already open) |
| `Ctrl+F` | Opens the find bar and focuses the query field; when already open, re-focuses and selects the query |
| `Enter` / `Shift+Enter` | Next / previous match (wraps around) |
| `Esc` | Closes the find bar, clears every highlight, and returns focus to the element focused before opening |
| `↑` / `↓` / `×` on the bar | Mouse: previous / next / close |

`Ctrl+F` is free in DSH: the shortcut registry has no `Ctrl+F` binding (the only `F` binding is "fork session", which is `Ctrl+Alt+F` on Windows Desktop and `Ctrl+Shift+F` on the Web), and the Electron main process defines no `Ctrl+F`, `findInPage`, or Find menu accelerator. The plugin therefore uses `Ctrl+F` directly instead of falling back to `Ctrl+Shift+F`. If you later bind `Ctrl+F` to a DSH command yourself, the plugin's page-level key listener handles the chord first; change that binding in Shortcuts to avoid the conflict.

Find is enabled only when the Windows caption row is present (`data-windows-titlebar`). Under `dsh web` or a normal browser the plugin does not take over `Ctrl+F`, and the browser's own find-in-page keeps working.

### Search scope

**Searched** — text already rendered in the current main conversation:

- message bodies (your messages and assistant replies, including Markdown);
- code blocks and inline code;
- tool calls and tool results;
- context-injection rows, system-prompt rows, and other conversation text;
- attachment names rendered with a message.

**Not searched** (to avoid noise):

- the chat composer, drafts, and quote/attachment chips inside it;
- buttons, icon buttons, menu items, and other interactive controls;
- the titlebar (including this plugin's buttons), the left sidebar, and the right panel;
- content that is collapsed or hidden (`hidden`, `aria-hidden`);
- terminals (xterm), embedded `iframe` pages, and KaTeX's hidden MathML copy;
- the find bar itself.

Extra rules:

- Only the **current main conversation** is searched; other conversations embedded in the right sidebar are out of scope.
- Matching is case-insensitive and literal (`.`, `*`, etc. are not regex metacharacters).
- Only **rendered** content is searchable: history that has not been loaded is not in the DOM; expanding collapsed content adds it to later searches automatically.
- Search covers the whole rendered conversation DOM, not just the viewport; jumping scrolls the match into view.

### Count, highlights, and jumping

- The list rebuilds as you type. An empty query shows no matches and the status reads "Type to search"; no matches reads "No matches".
- With matches, the status shows "n of m".
- Every match is highlighted yellow, the current one orange, and jumping draws an additional ~0.9 s orange emphasis box while scrolling the match to the center of the viewport.
- Highlights prefer the native **CSS Custom Highlight API** (`CSS.highlights` + `::highlight(dsh-find)` / `::highlight(dsh-find-current)`): no nodes are inserted or rewritten, so the page framework (React) is never disturbed. Without that API the plugin falls back to wrapping matches in `<mark data-dsrr-find>`; closing find or changing the query restores every wrapped node and normalizes the text, leaving the page exactly as it was.

### Live re-index while messages arrive

While the find bar is open, a `MutationObserver` watches the message flow (`[data-chat-flow]`). New messages and streaming output trigger a re-search after a 600 ms throttle; there is no manual "search again" button. Only the message flow is observed, not the whole page, so typing in the composer or button state changes do not cause rescans. Whole-element replacements such as switching sessions or opening/closing the settings panel are caught by a lightweight 1.2 s re-check.

### Long-conversation limits

- Match cap **500**: beyond that the status appends "only the first 500 matches are shown", and Enter / Shift+Enter cycle within those 500.
- Scan caps: 20,000 text nodes, 2,000,000 characters, and 60 ms per rebuild. Hitting one stops the scan and shows "conversation is large; only part of it was searched", so `Ctrl+F` cannot freeze a conversation with thousands of messages.

### Focus and coexistence

- Opening the find bar puts focus in the query field (otherwise you could not type a query). The bar is **non-modal**: click back into the chat composer at any time and keep chatting; the plugin never grabs focus again on its own.
- `Esc` or `×` returns focus to wherever it was before opening (usually the chat composer).
- While an approval dialog, terminal, or embedded page has focus, `Esc` is left to those areas instead of closing the find bar behind them.

## Refresh and restart

Refresh is a plain `location.reload()`.

Restart does not modify DSH itself: the desktop app exposes no restart IPC to the renderer, and closing the window only hides it to the tray. Instead the plugin:

1. writes a `restart-pending.json` marker;
2. starts `relaunch.ps1` through WMI `Win32_Process.Create`, outside the DSH process tree, so it survives the client exit;
3. the worker writes `restart-armed.json` first, and only then does the host tell the page the restart is underway;
4. after 1.5 s the worker terminates the client, waits for it to exit, relaunches `DeepSeek Harness.exe`, and writes `restart-launched.json`;
5. the new client sees pending + launched and shows the "restarted" toast, then clears the markers.

**Cost**: this is a forced restart, not a graceful quit. A few seconds of in-flight output that has not been persisted yet may be lost (session events are persisted as they happen). Avoid restarting in the middle of critical work.

## Requirements

- DSH Desktop 0.2.2-rc.1 through 0.3.x on Windows 10/11 (`engines.dsh: >=0.2.2-rc.1 <0.4.0-0`); verified on 0.3.0-rc.4.
- The buttons and the find bar only render in the Windows caption row (`data-windows-titlebar`); they are hidden under `dsh web` or a normal browser.
- Find's CSS highlighting needs Chromium 105+ (the bundled Electron 44 / Chromium 152 qualifies); older browsers fall back to `<mark>`.
- Find-bar copy follows the interface language (Chinese / English).

DSH 0.3.0-rc.4 only makes the Bash tool's `description` optional at execution and updates terminal cards for that case. This plugin reads the Windows titlebar and conversation DOM and does not depend on the Bash schema, so no code or settings migration was needed.

## Data and logs

`<profile>/data/dsh-session-bettertoolbar/` (the directory name comes from the plugin name in the host code):

- `boot.log`: host startup, route registration, restart requests;
- `restart-pending.json` / `restart-armed.json` / `restart-launched.json`: markers;
- `relaunch.log`: the worker's full log (kills, relaunch result, failures).

If the client does not come back, read `relaunch.log` and start `DeepSeek Harness.exe` manually. Markers expire after five minutes, so a stale one never reports a false "restarted".

## Install

Install as a bundle in the profile (a `link:` dependency plus `dsh.profile.bundles`, like `dsh-approval-brief`):

1. Add this checkout to the profile's `package.json` dependencies under the package name `dsh-session-bettertoolbar`:

   ```json
   {
     "dependencies": {
       "dsh-session-bettertoolbar": "link:<absolute path to this checkout>"
     }
   }
   ```

2. Add `dsh-session-bettertoolbar` to the `dsh.profile.bundles` array;
3. restart DSH once so it loads. Afterwards a page refresh picks up code changes.

## Uninstall

Remove the package (`dsh-session-bettertoolbar`) from the profile's `package.json` dependencies and `dsh.profile.bundles`, delete `node_modules/dsh-session-bettertoolbar`, and restart DSH.
