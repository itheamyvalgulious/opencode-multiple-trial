// multiple_trial — TUI plugin
//
// /multiple 命令：
//   1. 把当前工作目录完整复制一份到同级目录（<name>_copy，已存在则 <name>_copy2 ...）
//   2. 读取当前会话的全部历史用户消息（分页拉取，跨 compact 也完整）
//   3. 弹出可滚动的多选窗口（默认全不选，消息完整换行显示，不截断）
//   4. 确认选择后拼接文本，交给用户选择：编辑后发送 / 直接发送 / 复制到剪贴板 / 取消
//
// 说明：OpenCode v2.2.x 没有提供向输入框写入文本的插件 API（服务端也没有
// /tui/append-prompt 之类的路由），因此不直接操作输入框，改为“剪贴板 / 直接发送”。

import type { Plugin as TuiPluginNS } from "@opencode/plugin/tui"
import { createElement, insert, setProp } from "@opentui/solid"
import { createRoot, createSignal } from "solid-js"
import type { JSX } from "solid-js"
import { access, cp, open } from "node:fs/promises"
import { spawn } from "node:child_process"
import * as path from "node:path"

// ── 小工具 ────────────────────────────────────────────────────────────────

type ElementChild = string | number | boolean | null | undefined | object | (() => ElementChild)

const element = (tag: string, props: Record<string, unknown>, children: ElementChild[] = []) => {
  const node = createElement(tag)
  for (const [key, value] of Object.entries(props)) {
    if (value !== undefined) setProp(node, key, value)
  }
  // 一次性插入完整子节点列表（分次 insert 会让 reconciler 替换兄弟节点）
  insert(node, children)
  return node
}

const text = (props: Record<string, unknown>, children: ElementChild[] = []) => element("text", props, children)
const box = (props: Record<string, unknown>, children: ElementChild[] = []) => element("box", props, children)

const errorMessage = (e: unknown): string => String((e as Error)?.message ?? e)

const toast = (
  context: TuiPluginNS.Context,
  variant: "info" | "success" | "warning" | "error",
  message: string,
) => context.ui.toast.show({ title: "Multiple", message, variant, duration: 5000 })

// ── 主题颜色 ──────────────────────────────────────────────────────────────

type Palette = {
  base: unknown
  muted: unknown
  success: unknown
  cursorFg: unknown
  cursorBg: unknown
  dialogBg: unknown
}

const isColorLike = (value: unknown): boolean => {
  if (typeof value === "string" || typeof value === "number") return true
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const o = value as Record<string, unknown>
    return typeof o.r === "number" && typeof o.g === "number" && typeof o.b === "number"
  }
  return false
}

const pickColor = (
  theme: unknown,
  mode: "dark" | "light",
  paths: readonly (readonly string[])[],
): unknown => {
  const root = (theme && typeof theme === "object" ? theme : {}) as Record<string, unknown>
  const current =
    root.current && typeof root.current === "object" ? (root.current as Record<string, unknown>) : root
  for (const segments of paths) {
    let value: unknown = current
    for (const key of segments) {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        value = undefined
        break
      }
      value = (value as Record<string, unknown>)[key]
    }
    if (value === undefined || value === null) continue
    if (typeof value === "object" && !Array.isArray(value)) {
      const o = value as Record<string, unknown>
      if ("dark" in o || "light" in o) {
        value = o[mode] ?? o.dark ?? o.light
        if (value === undefined || value === null) continue
      }
    }
    if (isColorLike(value)) return value
  }
  return undefined
}

const paletteOf = (context: TuiPluginNS.Context): Palette => {
  const mode = context.themeMode === "light" ? "light" : "dark"
  const theme = context.theme
  return {
    base: pickColor(theme, mode, [["text", "base"], ["text"]]),
    muted: pickColor(theme, mode, [["text", "muted"], ["text", "base"]]),
    success: pickColor(theme, mode, [
      ["text", "feedback", "success", "base"],
      ["text", "success"],
      ["text", "base"],
    ]),
    cursorFg: pickColor(theme, mode, [["text", "base"]]),
    cursorBg: pickColor(theme, mode, [
      ["background", "raised", "base"],
      ["background", "base"],
      ["background"],
    ]),
    dialogBg: pickColor(theme, mode, [["background", "base"], ["background"]]),
  }
}

// ── 宽度计算与换行（CJK 按 2 列） ─────────────────────────────────────────

const charWidth = (cp: number): number => {
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2
  }
  return 1
}

const displayWidth = (value: string): number => {
  let width = 0
  for (const ch of value) width += charWidth(ch.codePointAt(0) ?? 0)
  return width
}

/** 按显示宽度贪心换行：优先在空格处断行，超长词硬切。 */
const wrapLine = (raw: string, width: number): string[] => {
  const limit = Math.max(4, width)
  const source = raw.replace(/\t/g, "    ").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
  const out: string[] = []
  let line = ""
  let lineWidth = 0
  let lastSpace = -1
  for (const ch of source) {
    const cw = charWidth(ch.codePointAt(0) ?? 0)
    if (lineWidth + cw > limit) {
      if (lastSpace > 0) {
        out.push(line.slice(0, lastSpace).replace(/\s+$/, ""))
        line = line.slice(lastSpace + 1)
      } else {
        out.push(line)
        line = ""
      }
      lineWidth = displayWidth(line)
      lastSpace = line.lastIndexOf(" ")
      if (line.length === 0 && ch === " ") continue
    }
    line += ch
    lineWidth += cw
    if (ch === " ") lastSpace = line.length - 1
  }
  out.push(line)
  return out
}

const formatTime = (created: number): string => {
  if (!created) return "--"
  const d = new Date(created)
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

// ── 历史用户消息（跨 compact 分页拉全） ───────────────────────────────────

type UserMessage = { id: string; text: string; created: number }

async function fetchUserMessages(
  context: TuiPluginNS.Context,
  sessionID: string,
): Promise<UserMessage[]> {
  const out: UserMessage[] = []
  let cursor: string | undefined
  for (;;) {
    const page = await context.client.message.list({
      sessionID,
      type: "user",
      limit: 200,
      ...(cursor ? { cursor } : { order: "asc" as const }),
    })
    for (const message of page.data) {
      if (message.type !== "user") continue
      const value = (message.text ?? "").trim()
      if (!value) continue
      out.push({ id: message.id, text: value, created: message.time?.created ?? 0 })
    }
    cursor = page.cursor?.next ?? undefined
    if (!cursor) break
  }
  return out
}

// ── 目录复制 ──────────────────────────────────────────────────────────────

async function uniqueCopyDestination(directory: string): Promise<string> {
  const parent = path.dirname(directory)
  const base = path.basename(directory)
  for (let i = 1; ; i++) {
    const candidate = path.join(parent, i === 1 ? `${base}_copy` : `${base}_copy${i}`)
    try {
      await access(candidate)
    } catch {
      return candidate
    }
  }
}

/** 后台复制：起始与结果各一条 toast，复制期间不阻塞选择弹窗。 */
function startFolderCopy(context: TuiPluginNS.Context, directory: string): void {
  void (async () => {
    try {
      const destination = await uniqueCopyDestination(directory)
      toast(context, "info", `正在复制 ${path.basename(directory)} → ${path.basename(destination)} …`)
      await cp(directory, destination, { recursive: true, preserveTimestamps: true })
      toast(context, "success", `已完整复制到 ${destination}`)
    } catch (e) {
      toast(context, "error", `复制失败: ${errorMessage(e)}`)
    }
  })()
}

// ── 剪贴板写入（优先系统工具，其次终端 OSC52） ────────────────────────────

type ClipboardOutcome = { how: "system" | "terminal" | "failed"; detail?: string }

const trySpawnWrite = (command: string, args: readonly string[], data: string): Promise<boolean> =>
  new Promise<boolean>((resolve) => {
    let settled = false
    const done = (value: boolean) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    let child
    try {
      child = spawn(command, [...args], { stdio: ["pipe", "ignore", "ignore"] })
    } catch {
      done(false)
      return
    }
    // xclip / xsel 之类的工具读完 stdin 后会驻留持有选区，超时即视为成功
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* ignore */
      }
      done(true)
    }, 2000)
    child.on("error", () => {
      clearTimeout(timer)
      done(false)
    })
    child.on("exit", (code) => {
      clearTimeout(timer)
      done(code === 0)
    })
    child.stdin.on("error", () => {
      /* broken pipe 等 */
    })
    child.stdin.end(data)
  })

async function copyToClipboard(data: string): Promise<ClipboardOutcome> {
  const tools: readonly (readonly [string, readonly string[]])[] = [
    ["wl-copy", []],
    ["xclip", ["-selection", "clipboard"]],
    ["xsel", ["--clipboard", "--input"]],
    ["pbcopy", []],
    ["clip.exe", []],
  ]
  for (const [command, args] of tools) {
    if (await trySpawnWrite(command, args, data)) return { how: "system" }
  }
  try {
    const encoded = Buffer.from(data, "utf8").toString("base64")
    const handle = await open("/dev/tty", "w")
    try {
      await handle.write(`\u001b]52;c;${encoded}\u0007`)
    } finally {
      await handle.close()
    }
    return { how: "terminal" }
  } catch (e) {
    return { how: "failed" as const, detail: errorMessage(e) }
  }
}

// ── 多选弹窗 ──────────────────────────────────────────────────────────────

type DialogLine = { item: number; kind: "header" | "body" | "sep"; value: string }

type SelectController = {
  move: (delta: number) => void
  page: (delta: number) => void
  edge: (which: "start" | "end") => void
  jump: (direction: -1 | 1) => void
  toggle: () => void
  confirm: () => void
}

let selectController: SelectController | undefined

const guard = (action: (controller: SelectController) => void) => {
  const controller = selectController
  if (!controller) return false
  action(controller)
  return
}

const modalCommands = [
  { bind: "up", title: "Multiple: 上一行", group: "Multiple", run: () => guard((c) => c.move(-1)) },
  { bind: "down", title: "Multiple: 下一行", group: "Multiple", run: () => guard((c) => c.move(1)) },
  { bind: "pageup", title: "Multiple: 上一页", group: "Multiple", run: () => guard((c) => c.page(-1)) },
  { bind: "pagedown", title: "Multiple: 下一页", group: "Multiple", run: () => guard((c) => c.page(1)) },
  { bind: "home", title: "Multiple: 到顶部", group: "Multiple", run: () => guard((c) => c.edge("start")) },
  { bind: "end", title: "Multiple: 到底部", group: "Multiple", run: () => guard((c) => c.edge("end")) },
  { bind: "left", title: "Multiple: 上一条消息", group: "Multiple", run: () => guard((c) => c.jump(-1)) },
  { bind: "right", title: "Multiple: 下一条消息", group: "Multiple", run: () => guard((c) => c.jump(1)) },
  { bind: "space", title: "Multiple: 切换选中", group: "Multiple", run: () => guard((c) => c.toggle()) },
  { bind: "return", title: "Multiple: 确认选择", group: "Multiple", run: () => guard((c) => c.confirm()) },
]

const rendererSize = (context: TuiPluginNS.Context): { width: number; height: number } => {
  const renderer = context.renderer as unknown as { width?: number; height?: number } | undefined
  const width = typeof renderer?.width === "number" && renderer.width > 0 ? renderer.width : 100
  const height = typeof renderer?.height === "number" && renderer.height > 0 ? renderer.height : 30
  return { width, height }
}

/**
 * 可滚动的多选弹窗：消息全文按宽度换行完整展示，空格/点击切换选中，
 * 全部默认不选。返回选中消息文本（按原顺序），取消返回 undefined。
 */
function showSelectDialog(
  context: TuiPluginNS.Context,
  messages: UserMessage[],
): Promise<string[] | undefined> {
  return new Promise((resolve) => {
    const colors = paletteOf(context)
    const size = rendererSize(context)
    // 弹窗 xlarge 内容宽 116（并被终端宽度-2 限制），再留 2 列余量
    const wrapWidth = Math.max(20, Math.min(116, size.width - 2) - 2)
    const viewport = Math.max(4, Math.min(60, size.height - 10))

    const lines: DialogLine[] = []
    messages.forEach((message, index) => {
      lines.push({ item: index, kind: "header", value: `#${index + 1} · ${formatTime(message.created)}` })
      for (const segment of wrapLine(message.text, wrapWidth - 6)) {
        lines.push({ item: index, kind: "body", value: `    ${segment}` })
      }
      lines.push({ item: index, kind: "sep", value: "" })
    })

    const selected = new Set<number>()
    let cursor = 0
    let offset = 0

    const [rows, setRows] = createSignal<JSX.Element[]>([])
    const [status, setStatus] = createSignal("")

    let disposeRoot: (() => void) | undefined
    let closed = false

    const finish = (result?: string[]) => {
      if (closed) return
      closed = true
      selectController = undefined
      disposeRoot?.()
      resolve(result)
      context.ui.dialog.clear()
    }

    const renderRow = (line: DialogLine, absolute: number): JSX.Element => {
      const isCursor = absolute === cursor
      const isSelected = line.kind === "header" && selected.has(line.item)
      const foreground = isCursor
        ? colors.cursorFg
        : isSelected
          ? colors.success
          : line.kind === "body"
            ? colors.base
            : colors.muted
      const label =
        line.kind === "header" ? `${selected.has(line.item) ? "[✓]" : "[ ]"} ${line.value}` : line.value
      return element(
        "text",
        {
          width: "100%",
          height: 1,
          flexShrink: 0,
          wrapMode: "none",
          fg: foreground,
          ...(isCursor ? { bg: colors.cursorBg } : {}),
          onMouseUp: () => {
            if (closed) return
            cursor = absolute
            toggleLine()
          },
        },
        [label || " "],
      ) as unknown as JSX.Element
    }

    const refresh = () => {
      if (closed) return
      if (cursor < 0) cursor = 0
      if (cursor > lines.length - 1) cursor = Math.max(0, lines.length - 1)
      if (cursor < offset) offset = cursor
      if (cursor > offset + viewport - 1) offset = cursor - viewport + 1
      const maxOffset = Math.max(0, lines.length - viewport)
      if (offset > maxOffset) offset = maxOffset
      if (offset < 0) offset = 0
      setRows(
        lines
          .slice(offset, offset + viewport)
          .map((line, index) => renderRow(line, offset + index)),
      )
      const last = Math.min(lines.length, offset + viewport)
      setStatus(
        `已选 ${selected.size}/${messages.length} 条 · 行 ${lines.length === 0 ? 0 : offset + 1}-${last}/${lines.length}`,
      )
    }

    const toggleLine = () => {
      const line = lines[cursor]
      if (!line) return
      if (selected.has(line.item)) selected.delete(line.item)
      else selected.add(line.item)
      refresh()
    }

    const content = createRoot((dispose) => {
      disposeRoot = dispose
      const rowsNode = box({ width: "100%", flexDirection: "column" }, [])
      insert(rowsNode, () => rows())
      const statusNode = text({ fg: colors.muted, flexShrink: 0 }, [])
      insert(statusNode, () => status())
      return box(
        {
          width: "100%",
          flexDirection: "column",
          paddingTop: 1,
          ...(colors.dialogBg !== undefined ? { backgroundColor: colors.dialogBg } : {}),
        },
        [
          text({ fg: colors.base, bold: true, flexShrink: 0 }, [
            `选择要重发的历史消息(共 ${messages.length} 条，默认不选)`,
          ]),
          statusNode,
          box({ height: 1, flexShrink: 0 }, [""]),
          rowsNode,
          box({ height: 1, flexShrink: 0 }, [""]),
          text({ fg: colors.muted, flexShrink: 0, wrapMode: "none" }, [
            "↑/↓ 行 · ←/→ 条 · space/点击 切换 · pgup/pgdn 翻页 · enter 确认 · esc 取消",
          ]),
          box({ flexDirection: "row", gap: 2, flexShrink: 0 }, [
            text({ fg: colors.success, onMouseUp: () => confirmSelection() }, ["⏎ 确认选择"]),
            text({ fg: colors.muted, onMouseUp: () => finish() }, ["esc 取消"]),
          ]),
        ],
      )
    }) as unknown as JSX.Element

    const confirmSelection = () => {
      const chosen: string[] = []
      messages.forEach((message, index) => {
        if (selected.has(index)) chosen.push(message.text)
      })
      finish(chosen)
    }

    refresh()

    selectController = {
      move: (delta) => {
        cursor += delta
        refresh()
      },
      page: (delta) => {
        cursor += delta * Math.max(1, viewport - 2)
        refresh()
      },
      edge: (which) => {
        cursor = which === "start" ? 0 : Math.max(0, lines.length - 1)
        refresh()
      },
      jump: (direction) => {
        const item = lines[cursor]?.item ?? 0
        const target = Math.min(messages.length - 1, Math.max(0, item + direction))
        if (target === item) return
        const index = lines.findIndex((line) => line.item === target && line.kind === "header")
        if (index >= 0) {
          cursor = index
          refresh()
        }
      },
      toggle: toggleLine,
      confirm: confirmSelection,
    }

    context.ui.dialog.show(
      () => content,
      () => {
        // esc / ctrl+c / 点击取消：宿主关闭弹窗时走这里
        if (closed) return
        closed = true
        selectController = undefined
        disposeRoot?.()
        resolve(undefined)
      },
    )
    // show() 会把尺寸重置为 medium，等弹窗生效后再放大
    setTimeout(() => {
      if (closed) return
      context.ui.dialog.set({ size: "xlarge", centered: true })
    }, 0)
  })
}

// ── 发送 / 复制 / 编辑 ────────────────────────────────────────────────────

async function sendPrompt(context: TuiPluginNS.Context, sessionID: string, value: string): Promise<void> {
  try {
    await context.client.session.prompt({ sessionID, text: value })
    toast(context, "success", `已发送 (${value.length} 字符)`)
  } catch (e) {
    const queue = await context.ui.dialog.confirm({
      title: "发送失败",
      message: `${errorMessage(e)}\n\n会话可能正忙，是否排队等待发送？`,
      label: { confirm: "排队发送", cancel: "取消" },
    })
    if (!queue) return
    try {
      await context.client.session.prompt({ sessionID, text: value, delivery: "queue" })
      toast(context, "success", "已排队，会在会话空闲时发送")
    } catch (e2) {
      toast(context, "error", `排队发送失败: ${errorMessage(e2)}`)
    }
  }
}

async function useComposedText(
  context: TuiPluginNS.Context,
  sessionID: string,
  composed: string,
): Promise<void> {
  for (;;) {
    const choice = await context.ui.dialog.select({
      title: `已选内容 · ${composed.length} 字符`,
      placeholder: "选择处理方式",
      options: [
        { title: "编辑后发送", value: "edit", description: "在编辑框里修改后直接发送到当前会话" },
        { title: "直接发送", value: "send", description: "按选中顺序原文拼接后发送" },
        { title: "复制到剪贴板", value: "copy", description: "复制拼接后的文本，由你自行粘贴" },
        { title: "取消", value: "cancel" },
      ],
    })
    if (!choice || choice === "cancel") return
    if (choice === "send") {
      await sendPrompt(context, sessionID, composed)
      return
    }
    if (choice === "copy") {
      const outcome = await copyToClipboard(composed)
      if (outcome.how === "system") toast(context, "success", "已复制到系统剪贴板")
      else if (outcome.how === "terminal") {
        toast(context, "success", "已通过终端 OSC52 复制(若剪贴板没变化，说明终端不支持)")
      } else toast(context, "error", `复制失败: ${outcome.detail}`)
      return
    }
    const edited = await context.ui.dialog.prompt({
      title: "编辑要发送的内容",
      description: "确认后直接发送到当前会话",
      value: composed,
    })
    if (edited === undefined) continue
    if (!edited.trim()) {
      toast(context, "warning", "内容为空，未发送")
      return
    }
    await sendPrompt(context, sessionID, edited)
    return
  }
}

// ── 命令流程 ──────────────────────────────────────────────────────────────

const currentSessionID = (context: TuiPluginNS.Context): string | undefined => {
  try {
    const route = context.ui.router.current() as { type?: string; sessionID?: string }
    if (route?.type === "session" && route.sessionID) return route.sessionID
  } catch {
    /* ignore */
  }
  return undefined
}

const currentDirectory = (context: TuiPluginNS.Context, sessionID: string): string | undefined => {
  try {
    const location = context.data.session.get(sessionID)?.location as { directory?: string } | undefined
    if (location?.directory) return location.directory
  } catch {
    /* ignore */
  }
  return context.location?.directory ?? context.data.location.default()?.directory
}

async function handleMultipleCommand(context: TuiPluginNS.Context): Promise<void> {
  const sessionID = currentSessionID(context)
  if (!sessionID) {
    toast(context, "error", "请先打开一个会话再运行 /multiple")
    return
  }
  const directory = currentDirectory(context, sessionID)
  if (!directory) {
    toast(context, "error", "无法确定当前工作目录")
    return
  }

  // 1. 复制当前工作目录(后台进行，不阻塞选择)
  startFolderCopy(context, directory)

  // 2. 历史用户消息(跨 compact 完整拉取)
  let messages: UserMessage[]
  try {
    messages = await fetchUserMessages(context, sessionID)
  } catch (e) {
    toast(context, "error", `读取历史消息失败: ${errorMessage(e)}`)
    return
  }
  if (messages.length === 0) {
    toast(context, "warning", "当前会话没有可选的历史用户消息")
    return
  }

  // 3. 多选
  const chosen = await showSelectDialog(context, messages)
  if (!chosen) return
  if (chosen.length === 0) {
    toast(context, "warning", "未选择任何消息")
    return
  }

  // 4. 处理
  await useComposedText(context, sessionID, chosen.join("\n\n"))
}

// ── 插件定义 ──────────────────────────────────────────────────────────────

export default {
  id: "multiple_trial.tui",
  setup(context: TuiPluginNS.Context) {
    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "multiple_trial.command",
          title: "Multiple: 复制目录并重发历史消息",
          group: "Multiple",
          slash: { name: "multiple", arguments: true },
          run: () => {
            void handleMultipleCommand(context).catch((e: unknown) => {
              toast(context, "error", `命令出错: ${errorMessage(e)}`)
            })
          },
        },
      ],
    }))

    // 多选弹窗的按键(mode:"modal" 只在弹窗打开时生效；弹窗关闭时一律放行)
    context.keymap.layer(() => ({
      mode: "modal",
      priority: 5,
      commands: modalCommands,
    }))
  },
} satisfies TuiPluginNS.Definition
