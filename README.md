# opencode-multiple-trial

[![License: GPL-3.0](https://img.shields.io/badge/License-GPL--3.0-blue.svg)](./LICENSE)
[![OpenCode v2](https://img.shields.io/badge/OpenCode-v2-6C4DFF)](https://opencode.ai)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6)](https://www.typescriptlang.org/)

Pick any past user message from the current session (across compactions), then
copy it to the clipboard, edit and send, or send it directly — all while a
snapshot of the working directory is duplicated in the background.

`English` | [简体中文](./README.zh-CN.md)

## What `/multiple` does

`/multiple` runs four steps in order:

1. **Copy the working directory** — The entire directory is copied to
   `<name>_copy` alongside the original. If that already exists the target
   becomes `<name>_copy2`, `<name>_copy3`, and so on. The copy runs in the
   background; toasts mark the start and the end. It never blocks the later
   steps.

2. **Collect every user message** — All `user`-type messages of the current
   session are fetched via `session.message.list` (paginated, cursor-based).
   Messages from before a compaction are included — OpenCode stores the full
   history on the server even after a compaction trims the model context.
   Messages are ordered by creation time.

3. **Scrollable multi-select dialog** — Every message is displayed with full
   text, line-wrapped (CJK counted as 2 columns). **All items start
   unselected.** Navigation keys:

   | Key | Action |
   | --- | --- |
   | `↑` / `↓` | Move cursor up / down one line |
   | `Page Up` / `Page Down` | Move cursor one viewport up / down |
   | `Home` / `End` | Jump to first / last line |
   | `←` / `→` | Jump to previous / next message header |
   | `Space` | Toggle selection on the current item |
   | `Enter` | Confirm selection |
   | `Esc` | Cancel (or click the "esc 取消" button) |
   | Mouse click | Move cursor to the clicked line and toggle its selection |

4. **Choose what to do with the selected text** — Selected messages are joined
   with double newlines and presented in an action picker:

   | Option | Description |
   | --- | --- |
   | **编辑后发送** | Open an editor, modify, then send to the session |
   | **直接发送** | Send the joined text immediately; if the session is busy, asks whether to queue (`delivery: "queue"`) |
   | **复制到剪贴板** | Copy to system clipboard; falls back to terminal OSC52 |
   | **取消** | Discard |

## Why `/multiple` cannot write into the prompt input

OpenCode v2.2.x does not expose a plugin API to write text into the TUI prompt
input. The `tui.prompt.append` event has no server-side publish endpoint
(`/tui/append-prompt` and `/tui/publish` routes do not exist in that version),
and `@opencode/plugin/tui`'s context offers no prompt read/write interface.
Therefore this plugin uses clipboard copy and direct send as the two available
paths.

## Installation

Load the plugin as a local directory in `opencode.json` (or `opencode.jsonc`):

```jsonc
{
  "plugins": ["/path/to/opencode-plugins/multiple_trial"]
}
```

OpenCode reloads plugins automatically when the config is saved. Type
`/multiple` in an open session to use it.

The package contains two parts:

- **Server part** (`index.ts`) — A no-op stub. It exists only so the package
  can be listed in `opencode.json`'s `plugins` array, which loads every
  entrypoint the package exports.
- **TUI part** (`tui.ts`) — All logic: directory copy, message history
  fetching, the multi-select dialog, and send / copy / queue routines.

## Files

| File | Role |
| --- | --- |
| `index.ts` | Server stub (empty `setup`) — required for plugin loading |
| `tui.ts` | Full `/multiple` implementation (~700 lines) |
| `package.json` | Package metadata and peer dependencies |
| `tsconfig.json` | TypeScript config targeting ESNext with bundler resolution |

## Clipboard fallback order

When you choose **复制到剪贴板**, the plugin tries tools in this order:

1. `wl-copy` (Wayland)
2. `xclip -selection clipboard` (X11)
3. `xsel --clipboard --input` (X11)
4. `pbcopy` (macOS)
5. `clip.exe` (Windows via WSL)
6. OSC52 escape sequence written to `/dev/tty` (terminal-level clipboard)

## Limitations

- **Directory copy runs in the background** — The `cp` call (with
  `preserveTimestamps`) is fire-and-forget. If it fails the only feedback is an
  error toast; it does not abort the dialog flow.
- **Target directory naming** — `_copy`, `_copy2`, `_copy3`, … are tried
  sequentially. There is no collision-detection race; two concurrent
  `/multiple` invocations on the same session may pick the same name because
  each one only checks existence once.
- **Clipboard tools are executed with a 2-second stdin timeout** — If `xclip`
  or `xsel` holds the selection after reading stdin the timeout resolves as
  success automatically; a non-zero exit before the timeout is treated as
  failure.
- **OSC52 is the last resort** — It requires terminal support. If your
  terminal strips or ignores OSC52 sequences the clipboard will stay empty
  and the plugin reports failure.
- **No cross-session history** — Only the **current** session's user messages
  are listed. You cannot pick messages from a different session.

## License

GPL-3.0-only. Not affiliated with the OpenCode team.