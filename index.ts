// multiple_trial — server plugin (no-op)
//
// The whole /multiple flow runs inside the TUI plugin (tui.ts): the folder
// copy uses the TUI process filesystem, message history is read through the
// OpenCode client, and the multi-select dialog is a TUI dialog. This server
// part exists only so the package can be loaded from `plugins` in
// opencode.json, which loads every part of the package.

import { Plugin } from "@opencode/plugin"

export default Plugin.define({
  id: "multiple_trial",
  setup() {},
})
