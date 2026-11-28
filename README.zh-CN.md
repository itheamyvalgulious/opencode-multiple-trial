# opencode-multiple-trial

[![License: GPL-3.0](https://img.shields.io/badge/License-GPL--3.0-blue.svg)](./LICENSE)
[![OpenCode v2](https://img.shields.io/badge/OpenCode-v2-6C4DFF)](https://opencode.ai)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6)](https://www.typescriptlang.org/)

OpenCode v2 插件：`/multiple` 命令 —— 把当前工作目录完整复制一份，并从当前会话的历史用户消息（跨 compact 完整）里挑选若干条，然后复制到剪贴板 / 编辑后发送 / 直接发送。

[English](./README.md) | `简体中文`

## 功能

`/multiple` 按顺序执行：

1. **复制当前工作目录**：完整复制到同级目录，目标名为 `<目录名>_copy`，已存在则依次为 `_copy2`、`_copy3` …。复制在后台进行，起止各有一条 toast，不阻塞后面的步骤。

2. **读取历史用户消息**：通过 `session.message.list` 分页拉取当前会话全部 `user` 类型消息（`type=user` + 游标翻页），compact 之前的消息同样保留（OpenCode 的 compact 只是不再发给模型，历史仍存储在服务端），按时间正序排列。

3. **多选弹窗**：所有消息完整换行显示（CJK 按 2 列宽计算），**默认全不选**。

   | 按键 | 行为 |
   | --- | --- |
   | `↑` / `↓` | 上下逐行移动 |
   | `Page Up` / `Page Down` | 上/下翻一屏 |
   | `Home` / `End` | 到首行 / 尾行 |
   | `←` / `→` | 跳到上一条 / 下一条消息的开头 |
   | `Space` | 切换当前条目选中状态 |
   | `Enter` | 确认选择 |
   | `Esc` | 取消（或点击「esc 取消」按钮） |
   | 鼠标点击 | 移动光标到点击行并切换选中 |

4. **处理选中内容**（按选中顺序用空行拼接）：

   | 选项 | 说明 |
   | --- | --- |
   | **编辑后发送** | 打开编辑框，改完确认后直接发送到当前会话 |
   | **直接发送** | 原文拼接后直接发送；会话正忙时会询问是否排队（`delivery: queue`） |
   | **复制到剪贴板** | 优先调用系统剪贴板工具（`wl-copy` / `xclip` / `xsel` / `pbcopy` / `clip.exe`），都没有时退回终端 OSC52 序列 |
   | **取消** | 放弃 |

## 为什么不直接写入输入框

OpenCode v2.2.x 没有提供向 TUI 输入框写入文本的插件 API：`tui.prompt.append` 事件在服务端没有任何发布入口（`/tui/append-prompt`、`/tui/publish` 路由在该版本不存在），`@opencode/plugin/tui` 的 context 也没有 prompt 读写接口。因此本插件改为「剪贴板 / 直接发送」两条路径。

## 安装

本地目录插件，在 `opencode.json`（或 `opencode.jsonc`）中加载：

```jsonc
{
  "plugins": ["/path/to/opencode-plugins/multiple_trial"]
}
```

保存配置后 OpenCode 自动重载插件，输入 `/multiple` 即可使用（需先打开一个会话）。

此包包含两部分：

- **Server 部分**（`index.ts`）—— 空实现桩。仅为让包能被 `opencode.json` 的 `plugins` 数组加载而存在，该数组会加载包导出的每个入口。
- **TUI 部分**（`tui.ts`）—— 全部逻辑：目录复制、消息拉取、多选弹窗、发送/复制/排队。

## 文件

| 文件 | 作用 |
| --- | --- |
| `index.ts` | Server 桩（空 `setup`）—— 插件加载所需 |
| `tui.ts` | 完整的 `/multiple` 实现（约 700 行） |
| `package.json` | 包元数据与 peer dependencies |
| `tsconfig.json` | TypeScript 配置，目标 ESNext，bundler 解析 |

## 剪贴板回退顺序

选择「复制到剪贴板」后，插件按以下顺序尝试：

1. `wl-copy`（Wayland）
2. `xclip -selection clipboard`（X11）
3. `xsel --clipboard --input`（X11）
4. `pbcopy`（macOS）
5. `clip.exe`（Windows，通过 WSL）
6. OSC52 转义序列写入 `/dev/tty`（终端级剪贴板）

## 限制

- **目录复制在后台进行** — `cp` 调用（带 `preserveTimestamps`）是触发即忘的。如果失败只有一条错误 toast，不会中止弹窗流程。
- **目标目录命名** — 依次尝试 `_copy`、`_copy2`、`_copy3` …。没有竞态检测；同会话内两次并发的 `/multiple` 调用可能选中相同的目标名，因为每次都只检查一次。
- **剪贴板工具以 2 秒 stdin 超时执行** — 若 `xclip` 或 `xsel` 读完 stdin 后驻留持有选区，超时自动视为成功；超时前以非零码退出则视为失败。
- **OSC52 是最后退路** — 需要终端支持。如果终端丢弃或忽略 OSC52 序列，剪贴板不会变化，插件报告失败。
- **不跨会话** — 仅列出**当前**会话的用户消息。不能从其他会话选择消息。

## 许可证

GPL-3.0-only。与 OpenCode 团队无关联。