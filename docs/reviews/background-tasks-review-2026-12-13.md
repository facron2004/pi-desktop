# 「后台任务」审查与改造方案：先有任务对象，再谈表面

> 审查对象：任务栏（右侧 task rail）的「后台任务 / Background tasks」区块。
> 方法：15 个 agent 的工作流（4 路测绘 → 4 个视角诊断 → 3 个独立方案 → 评审合并 → 2 路核实 → 定稿），对照当前工作树、AGENTS.md、随包 Pi 协议与提交历史。本文只做方案，未修改任何代码。

## 一、诊断（为什么现在这一版还不是你想要的）

一句话：它没有「任务对象」，只有一个套在当前会话 bash/powershell 工具调用上的可见性过滤器。

读者会问的六个问题，现在的答案：

| 读者的问题 | 现在的答案 |
|---|---|
| 长构建还在跑吗？ | 只有当前会话、agent 的 bash/powershell、且跑满 2 秒才出现 |
| 在哪个会话？ | 只有当前会话；别的会话只剩侧栏一个 spinner |
| 成功还是失败？exit code？ | 现场只有 9px 颜色灯；状态词和 exit 只在 tooltip/aria-label；重开没有 exit |
| 输出了什么？ | 任务页只有 16 KB 水合预览或第一页 200 行 |
| 能不能停？ | agent 命令不能单条停，只能结束整轮；唯一能单条 abort 的 `!`/`!!` 不在列表里 |
| 重启后还能找到吗？ | 30 秒后入口消失；Task 页按会重铸的 ToolItem.id 找任务 |

事实依据：

- 投影只收 `kind === 'tool'` 且 toolName 为 `bash`/`powershell`（`src/renderer/src/lib/task-panel.ts:77-78`），`proposed` 跳过（:80）；运行满 2 秒才出现（:93），结束要求 `durationMs >= 2s`（:101-102），并在 `finishedAt + 30s` 后按墙钟消失（:114, :148-155）；60 条只是 backstop（:31）。
- rail 只读当前会话的 `state.items`（`src/renderer/src/components/TaskPanel.tsx:358-362`）；没有可见行时整段 `return null`（:211）。
- Pi 的 bash 工具是前台阻塞调用：执行完才进入下一次模型请求（`node_modules/@earendil-works/pi-coding-agent/docs/how-pi-works.md:11`）。它只能由整轮 Stop 结束；`abort_bash` 只停客户端经 RPC 启动的 bash，且请求没有 id（AGENTS.md:4584-4588、AGENTS.md:4727-4731、`node_modules/@earendil-works/pi-coding-agent/docs/rpc-commands.md:511-522`）。
- 唯一能单条 abort 的 `!`/`!!` 是 `kind: 'bash'`（`src/renderer/src/store/useAppStore.ts:5598-5606`），被 `kind !== 'tool'` 排除（`task-panel.ts:77`）。能停的不显示，显示的不能停。
- 身份不稳定：任务页按 `ToolItem.id` 找任务（`src/renderer/src/components/TaskRunPanel.tsx:38-42`），而该 id 每次 hydration 重新 mint（`src/renderer/src/lib/thread.ts:722-727、:803-812、:846-860`）；`runTaskId` 只在 `openRun` 写入，切会话从不清空（`src/renderer/src/App.tsx:328、:850-856`）。
- 结果不持久：exit code 只从 live `tool_execution_end` 的 `structuredContent` 读（`thread.ts:1485、:1715-1725`）；Pi 持久化的 `toolResult` 只有 `content/details/usage/durationMs/timestamp`，没有 `structuredContent`（`node_modules/@earendil-works/pi-ai/dist/types.d.ts:454-468`）；hydration 写 `ok`/`error`、`durationMs`、`finishedAt`，不写 `exitCode`/`startedAt`（`thread.ts:831-859`）。
- 任务页把 16 KB 水合预览当全文（`TaskRunPanel.tsx:66`；`src/main/sessions.ts:2999`），不走 transcript 已有的 `resultTruncated → loadToolOutput`（`src/renderer/src/components/conversation/ToolResultPanel.tsx:162-174`），也没有 Copy/Reuse/Run in terminal。
- 跨会话不可见：rail 只读当前 items；`threadsToolsRevision` 已存在但没有消费者（`useAppStore.ts:970`）；侧栏只有 `isStreaming`（`src/renderer/src/lib/session-indicator.ts:38-43`）；系统通知只在 `agent_settled`/阻塞 dialog（`src/main/ipc.ts:3948-3958`）。
- 状态只靠颜色：可见状态槽只有 `StatusSignal`，且 `aria-hidden`（`TaskPanel.tsx:159-161`；`src/renderer/src/components/StatusSignal.tsx:12-14`）；状态词和 exit 只在 `title`/`aria-label`（`TaskPanel.tsx:140-142`）。UI 的 a11y 探针在任务出现之前就跑完了（`tests/ui-regressions.mjs:415` vs `:1123`）。
- 没有回头路：唯一入口是 30 秒内的一行；行没了 section 也没了（`TaskPanel.tsx:211`）；Task 页不是起始卡片、没有 chord（`ToolPanel.tsx:74-78、:83-92、:1000`；AGENTS.md:4577-4582）。
- 打开任务页会把 rail 自动折叠：默认 1480×940、sidebar 240、panel 520 → 主区 720 < 760（`App.tsx:705-710`），200 ms 后卸载 rail（:716-735），rail 同时 `inert`/`aria-hidden`（:2068-2072），而 `openRun` 不移动焦点（:850-856）。键盘用户按 Enter 打开任务后，焦点落在被移除的树上。
- 这个表面已经改过五轮：`4de27b7a → 31cae679 → 80da2347 → e1380914 → 6ad1882a`。每轮改的是投影和表面，不是对象。
- 命名和文档还在漂：同一表面在标题栏叫 task status、View 菜单叫 task panel、快捷键表叫 task status rail、面板 tab 叫 Task、段名是 Background tasks（`App.tsx:1989-1996`、`AppMenuBar.tsx:301`、`Launcher.tsx:425`、`shortcuts.ts:81-84`、`ToolPanel.tsx:74-78`、`TaskPanel.tsx:213`）。AGENTS.md:4592 还说 UI 测 running count，而 `tests/task-panel.test.ts:430-432` 和 `tests/ui-regressions.mjs:1132-1136` 明确禁止它；`docs/user-guide.md:79` 承诺 2 秒/30 秒；`docs/mcode-task-rail-alignment.md:61-76` 还写着 door to the transcript 和 folder tree。

根因：这不是灯、卡片或位置的问题。当前实现没有任务身份、生命周期、所有权或控制面，只有一个以 2 秒/30 秒为边界的可见性窗口。读者要问的「还在跑吗、在哪个会话、成功还是失败、输出了什么、能不能停、重启后还能不能找到」，只有第一个在当前会话内、且是 agent 的 bash/powershell 时才有答案。继续换表面，只会把「不是我想要的」变成「更漂亮的不是我想要的」。

## 二、推荐方案

一句话立意：把「后台任务」从一个 30 秒的墙钟过滤器，改成以 Pi 的 `toolCallId` 为稳定身份、覆盖 agent 命令与 live 的 `!` 命令的命令登记册；rail 只做信号，Commands 页做索引、详情、完整输出与诚实的停止；真正的 detached 后台进程另立一项，不在本轮假装实现。

**对象与状态：**

- `TaskRecord` = 一次 shell 调用。来源 `agent`（bash/powershell）与 `you`（`!`/`!!`）。subagent、scheduled、terminal、整轮 run 不混入。
- `TaskTarget = { sessionKey, taskKey }`。agent 命令 `taskKey = toolCallId`（跨 hydration 稳定）；inline 命令 `taskKey = you:${timestamp}:${fnv1a(command)}#n`（live-only，见边界）。
- 状态：`running | completed | failed | stopped | interrupted | unrecorded`。`proposed` 不入册，transcript 继续显示 Not run。
- 2 秒只作 live 行的出现门槛；30 秒只作「刚结束」高亮，不删除。rail 的 Recent 只收「曾经达到 live 门槛（跑满 2 秒）」的任务；完整 shell 调用索引在页里。
- 生命周期映射：settled run 里仍 `running` → `unrecorded`（只改投影，不改写 ToolItem）；aborted run 的 error 结果 → `stopped`；crashed → `interrupted`（live-only）；正常 error → `failed`；ok → `completed`。runId 不匹配只对「双方都有 runId 的 running 项」生效。

**投影：** `taskRecordsOfThread(items, ctx)` 是唯一实现，rail 与页共用；`ctx = { sessionKey, settled, runId, outcome }`，缓存键包含 items identity 与这些状态；`justFinished` 不进缓存，组件用 `useNow` 从 `finishedAt` 派生。不新增 store、不写 `tasks.json`、不新增事件 switch。

**rail：** 常驻段头 + 空态 `No commands running in this conversation.`；live 行（2 秒门槛）带可见状态词与 `exit N`；Recent 折叠组放最近 3 条曾达到门槛的完成任务；Running elsewhere 最多 2 条 live（来自已加载会话，排除 side）；段头 View all commands。没有计数、没有 `+N`（owner 已移除；`tests/task-panel.test.ts:430-432`、`tests/ui-regressions.mjs:1132-1136` 继续禁止）。灯是装饰（`aria-hidden`），状态词进可见文本与 accessible name。折叠与滚动进 `lib/view-state.ts`；首次挂载无条件滚到底，只有用户主动上滚后才停止跟随。

**页：** master-detail；默认是索引，选中后进详情，详情有 Back。scope `This conversation` / `Loaded conversations`（只覆盖已加载的 threads，不叫 All）；状态筛选、50 条/页、`historyTruncated` 时写明「只覆盖最近读取的一段」。详情：状态词/耗时/exit/来源会话、Input、Output（`resultTruncated → loadToolOutput` + Loading…/Try again；live tail + Jump to latest）、Copy command、Copy output、Run in terminal、Reuse this command、Stop the run、Stop your commands。不恢复 Show in conversation；不 import Thread/ToolCard/Markdown/AssistantMessage。

**持久结果：** 在已有 `tool_result` 钩子（`src/main/pi/task-modes.ts:762-774`）为 bash/powershell 返回 `details.desktopShell = { exitCode }`；Pi 会持久化 `details`（`node_modules/@earendil-works/pi-ai/dist/types.d.ts:454-468`），hydration 从 `message.details.desktopShell.exitCode` 读回。`startedAt = finishedAt - durationMs`（`thread.ts:825-840`）。旧会话没有 `desktopShell` 就显示 Completed/Failed 但不带 exit，不伪造 0。inline 命令没有持久 timing（`BashExecutionMessage` 只有 `timestamp`，`node_modules/@earendil-works/pi-coding-agent/dist/core/messages.d.ts:16-29`），重开不承诺用时。

**停止：** agent 命令只提供 **Stop the run**，目标是 `task.target.sessionKey`，文案写明「结束整轮、命令不会恢复、队列消息会被收回/清空」，只在 run 仍 live 时显示；inline 命令只提供 **Stop your commands**，只发 `abort_bash`（不结束 run），并注明它停的是本会话所有你启动的 inline 命令（协议没有 per-id abort，`node_modules/@earendil-works/pi-coding-agent/docs/rpc-commands.md:511-522`）。不画 per-row Stop；不做 Rerun agent 工具。

**命名：** rail = **任务状态栏**（title bar / View 菜单 / launcher / shortcut label 统一）；section 与页 = **命令 / Commands**；后台任务 / Background tasks 留给 v2 的 app-owned executor。修正 AGENTS.md:4592、`docs/user-guide.md:74-83`、`docs/mcode-task-rail-alignment.md:55-76` 的当前行为描述；旧 release note 作为历史不改写，新 release note 写清新契约。

**边界（诚实说明）：**

- 跨会话只覆盖已加载的 threads，只 live；完成于别处不通知（v1）。
- phone/tray 保持 run-level（`src/shared/types.ts:1502-1510`、`src/main/remote-access.ts:1477-1505`、`src/main/tray.ts:118-137`），不加命令级路由。
- `!!` 是 session-only：hydration 跳过 `excludeFromContext === true`（`thread.ts:863-867`），重开后不出现。
- inline 的 `fullOutputPath` v1 不读：`loadToolOutput` 只处理 ToolItem；读它会把 Files viewer 的项目外文件门用于新表面（AGENTS.md 非协商项 9），另立决定。
- 跨重启的 Interrupted 不承诺：崩溃时没有 toolResult，hydration 会建成 `proposed`（`thread.ts:797-812`），重开显示 Not run，不是 Interrupted。
- 不新增第二份 store / 不写 session / 不碰 Pi stdout；跨会话只读 threads，所有 session 路径仍走现有校验。

## 三、分阶段实施

### Phase 1 — 对象与投影

改什么：

- 新增 `src/renderer/src/lib/task-registry.ts`：`TaskSource`、`TaskState`、`TaskTarget`、`TaskRecord`、`taskKeyOf`、`taskRecordsOfThread`、`liveTasks`、`recentTasks`、`tasksAcrossThreads`。缓存键 = items identity + settled + runId + outcome；`justFinished` 不进记录。
- 改 `src/renderer/src/lib/task-panel.ts`：删除 `BACKGROUND_COMMAND_LINGER_MS`、`expiresAt`、`visibleBackgroundCommands`；2 秒常量改名 `TASK_LIVE_GRACE_MS`，只作 live 行门槛；`listBackgroundCommands` 改成 registry 的薄包装或删除；保留 `listSubagentTasks` / `listDeliverables` / `summariseDiff`。
- 改 `src/renderer/src/components/TaskPanel.tsx:358-362`：rail 把全部 items（或 agent/you 的 union）交给 registry；subagents/deliverables 继续用 tool-only 数组。

文件：`task-registry.ts`、`task-panel.ts`、`TaskPanel.tsx`、`tests/task-registry.test.ts`、`tests/task-panel.test.ts`、`tests/run.mjs`。

测试/验收：

- 新 `tests/task-registry.test.ts` 并登记进 `tests/run.mjs`（当前只在 :177 列了 `task-panel.test.ts`）：同一 `toolCallId` 在两次 `itemsFromMessages`（有/无 `idBase`）后不变；31 秒/10 分钟前结束的任务仍在页索引里；2 秒前不出现、2 秒后出现；running + settled → unrecorded；aborted + outcome → stopped；crashed → interrupted（live）；proposed 不入册；side 排除。
- 重写 `tests/task-panel.test.ts:130-269`：删掉 30 秒 `expiresAt` 断言，保留 2 秒 grace；断言 Recent 最多 3 条且不按时间过期。

### Phase 2 — rail 信号

改什么：

- `TaskPanel.tsx`：`BackgroundTasksSection → CommandsSection`，常驻；空态；段头 View all commands；live 行可见状态词；Recent 折叠组；Running elsewhere 最多 2 行（会话名 + 命令 + 状态 + 用时）；行方向键走 `lib/row-nav.ts`，roving tabindex；状态变化 `aria-live="polite"`（仅 rail 可见时）。
- `src/renderer/src/styles/task-panel.css`：保留 bounded list，但首次挂载滚到底；加状态词与 24px 目标的规则。
- `src/renderer/src/lib/view-state.ts`：加 `commandsRecentOpen`、`commandsScrollTop`，并更新 `prune`（:49-59）、`clearViewState`（:124-140）、`migrateViewState`（:142-172）。
- `src/renderer/src/lib/i18n.ts`：新增 `Commands`、`No commands running in this conversation.`、`Recent`、`View all commands`、`Running elsewhere`、`No result recorded`、`Interrupted` 等；动态状态词手写中英断言。

文件：`TaskPanel.tsx`、`styles/task-panel.css`、`lib/view-state.ts`、`lib/i18n.ts`、`tests/task-panel.test.ts`、`tests/view-state.test.ts`、`tests/ui-regressions.mjs`、`tests/ux-targets-wave5.test.ts`。

测试/验收：

- `tests/view-state.test.ts`：按会话隔离、LRU、clear、draft→file 迁移。
- `tests/task-panel.test.ts`：section 常驻、无 `count--live` 与 `{count} running`、Recent 折叠、状态词、Running elsewhere、空态、方向键。
- `tests/ui-regressions.mjs`：真实任务行 2 秒后出现；状态词可见；切会话后 section 仍在（空态）；9 行 fixture 首次挂载在底部；有任务时再跑一次 `a11yProbe()`，要求零 unnamed/unlabeled/broken/duplicate；880×572 与 1480×940 无横向溢出。
- `tests/ux-targets-wave5.test.ts`：新按钮 ≥24×24。

### Phase 3 — 生命周期与持久结果

改什么：

- `src/renderer/src/lib/thread.ts`：hydration 在 `ok`/`error` 且 `durationMs` 有限时写 `startedAt = max(0, resultTimestamp - durationMs)`；从 `message.details.desktopShell.exitCode` 读 `exitCode`。`mergeReplayedItem`（:927-949）显式 `startedAt: live.startedAt ?? saved.startedAt`、`exitCode: live.exitCode ?? saved.exitCode`、`durationMs: live.durationMs ?? saved.durationMs`；加「live 显式带 undefined」用例。`markAborted(items, options?: { interrupted?: boolean })` 保留 `progress`（不再 `progress: undefined`），crash 写 `interrupted: true`；更新调用点 `useAppStore.ts:5844`（用户 Stop fallback，不写 interrupted）、`:9713`（crashed，写 true）、`:9715`（aborted，不写）。
- `src/main/pi/task-modes.ts:762-774`（可把字符串放 `src/main/pi/shell-result.ts`，像 `turn-undo.ts` 一样内插）：`tool_result` 里对 bash/powershell 合并 `details.desktopShell = { exitCode: event.structuredContent.exit_code }`；不写 `cancelled`（aborted 调用跳过 tool_result，`node_modules/@earendil-works/pi-coding-agent/docs/extensions.md:369`）；与 `recordUndoAfter` 的 `details` 合并，不覆盖 edit/write 的 `desktopUndo`。
- `src/renderer/src/store/useAppStore.ts:9712-9716`：正常 settle 不改 items；registry 把 `running` 映成 `unrecorded`；不反向改写 `ToolItem`。

文件：`thread.ts`、`useAppStore.ts`、`src/main/pi/task-modes.ts` / 新 `shell-result.ts`、`tests/thread.test.ts`、`tests/hydration-merge.test.ts`、`tests/task-modes.test.ts`、`tests/turn-undo.test.ts`。

测试/验收：

- 重开新会话显示 `exit N`；旧会话无 details 不显示 exit、不显示 0。
- 用户 Stop 显示 Stopped 且保留停止前 progress（live）；崩溃显示 Interrupted（live）；正常 settle 里丢 end 的 running 工具显示 No result recorded，ToolItem 仍是 running。
- 重开崩溃的调用显示 Not run（proposed），不承诺 Interrupted。

### Phase 4 — Commands 页（索引 + 详情）

改什么：

- 新增 `src/renderer/src/components/CommandsPanel.tsx` + `src/renderer/src/styles/commands.css`：list/detail/Back；scope、filter、50/页、history note；详情 Input/Output；`resultTruncated → loadToolOutput`；live tail；actions；no transcript imports。
- 提取 `useFullToolOutput`（`src/renderer/src/lib/use-tool-output.ts` 或 `components/conversation/use-tool-output.ts`），`ToolResultPanel` 与新页共用；`LogOutput` 加 `follow` prop（默认 false），复用 `sliceLogTail`；reduced motion 用 `lib/motion.ts`。
- `src/renderer/src/App.tsx`：`runTaskId → runTaskTarget: TaskTarget | null`；`openTask(target)` / `openCommands()`；切会话/rekey 时清空或重定向；打开后把焦点交给页标题/Back。
- `src/renderer/src/components/ToolPanel.tsx`：`'task' → 'commands'`；tab Commands；`PAGE_SHORTCUT.commands = 'open-commands'`；去掉 `TABS.filter(entry => entry.view !== 'task')`，让 Commands 成为起始卡片。
- `src/renderer/src/lib/shortcuts.ts`：加 `open-commands` `Ctrl+Alt+K`（已确认未占用；`Ctrl+K` 是 `focus-composer`，:136）；`AppMenuBar.tsx:301`、`Launcher.tsx:425`、`App.tsx:1989-1996` 统一命名。
- 删除 `src/renderer/src/components/TaskRunPanel.tsx`、`src/renderer/src/styles/task-run.css`。

文件：`CommandsPanel.tsx`、`styles/commands.css`、`lib/use-tool-output.ts`、`conversation/LogOutput.tsx`、`App.tsx`、`ToolPanel.tsx`、`lib/shortcuts.ts`、`AppMenuBar.tsx`、`Launcher.tsx`、`tests/commands-page.test.ts`、`tests/run.mjs`，以及被旧名字/chord 钉住的 suites。

测试/验收：

- 新 `tests/commands-page.test.ts`（登记 `tests/run.mjs`）：list/detail/Back、scope/filter、side 排除、global row 先 `await selectSession` 再选中、full output load、live tail、actions、Stop 文案、no Show in conversation、no transcript import。
- 更新 `tests/task-panel.test.ts:441-469、:500-502`、`tests/ui-regressions.mjs:1170-1179` 的旧 Task 页断言。
- 更新 `tests/shortcuts.test.ts`、`tests/lazy-door.test.ts`、`tests/escape-ownership.test.ts`、`tests/menu-toggles-wave21.test.ts:44-73`、`tests/panel-chords-wave27.test.ts:19-36`、`tests/page-chords-wave22.test.ts`、`tests/task-status-door.test.ts`、`tests/tooltip-chords-wave19.test.ts`、`tests/shortcuts-panels-wave18.test.ts`、`tests/launcher-*`、`tests/command-palette.test.ts`。
- UI：真实点击 rail 行打开 `data-view=commands`；列表/详情/Back；16 KB 预览后加载全文；键盘焦点落在页内；关闭面板后回到 rail/toggle；880×572 无溢出。

### Phase 5 — inline `!` / `!!`

改什么：

- `thread.ts` `BashItem`（:159-175）：加 `startedAt`、`finishedAt`、`durationMs`、`cancelled`、`truncated`、`fullOutputPath`、`fullOutputError`；hydration 只读 `cancelled`/`truncated`/`fullOutputPath`/`fullOutputError`（持久化消息没有 timing，`messages.d.ts:16-29`）；`!!` 仍跳过（:863-867）。
- `useAppStore.ts:5574-5734`：entry 写 `startedAt`；RPC 结果类型加 `truncated`/`fullOutputPath`/`fullOutputError`（:5663-5667；`docs/rpc-commands.md:482-490`）；写 `finishedAt`/`durationMs`；新增 `stopInlineCommands(sessionKey)` 只发 `abort_bash`。
- `task-registry.ts`：`source: 'you'`；key 用 `you:${timestamp}:${fnv1a(command)}#n`（live-only）；`cancelled → stopped`、exit 0/nonzero → completed/failed、settled no result → unrecorded。
- `CommandsPanel.tsx`：Your command、`!!` 标 Session only、单个 Stop your commands（copy 说明 session-wide、run 继续）；无 per-row stop；`fullOutputPath` 只显示截断说明，不读。

文件：`thread.ts`、`useAppStore.ts`、`task-registry.ts`、`CommandsPanel.tsx`、`styles/commands.css`、`tests/session-concurrency.test.ts`、`tests/thread.test.ts`、`tests/task-registry.test.ts`、`tests/ui-regressions.mjs`。

测试/验收：`!` live 出现；`!!` 标 Session only 且重开消失；Stop your commands 只发 `abort_bash`、不发 `abort`、run 继续；重复命令 key 稳定；inline 重开无 timing 不承诺。

### Phase 6 — 通知、文档与门禁

改什么：

- `src/main/desktop-notification.ts` + `src/main/ipc.ts:3927-4008`：加 `BACKGROUND_COMMAND_NOTIFY_MIN_MS = 10_000` 与 `describeBackgroundCommandEnd`；在 `agent_start`/`agent_settled` 维护 active run；`tool_execution_end` 只对 bash/powershell、`durationMs >= 10s`、窗口失焦、`desktopNotifications !== false`、run 仍 active 时调度一次；settle/new run 取消；文案 Command finished / Command failed，绝不 Run finished；不新增 IPC。
- 设置页说明（`AppearanceSettings.tsx`）、i18n、`src/shared/types.ts` 的 `desktopNotifications` 注释。
- 文档：重写 AGENTS.md:4495-4632（含 :4592 的 running count、:4629 的 rail keeps no state → 只保留 view preference）；更新 AGENTS.md:90 布局表（`TaskPanel.tsx`、新增 `CommandsPanel.tsx` / `task-registry.ts`）；`docs/user-guide.md:74-83`；`docs/mcode-task-rail-alignment.md:55-76`；新 release note。phone/tray 保持 run-level，明确写出。
- 性能：新增 `scripts/perf/task-registry.mjs`，登记 `scripts/perf/run.mjs`；检查「每次 revision 只重算变化的线程；无关线程 0 次；页索引有界」；写进 `scripts/perf/README.md`。

文件：`desktop-notification.ts`、`ipc.ts`、`AppearanceSettings.tsx`、`i18n.ts`、`shared/types.ts`、AGENTS.md、`docs/user-guide.md`、`docs/mcode-task-rail-alignment.md`、`docs/releases/`、`scripts/perf/task-registry.mjs`、`scripts/perf/run.mjs`、`scripts/perf/README.md`、`tests/background-notice.test.ts`、`tests/run.mjs`。

测试/验收：

- 新 `tests/background-notice.test.ts`：阈值、非 shell、run 已 settle、窗口聚焦、设置关闭、文案；用假 Notification，不驱动真实 OS 通知。
- 文档 grep：不再出现 30 秒/标题计数/Show in conversation/folder tree 的当前承诺。
- 门禁：`npm run typecheck`、`npm run lint`、`npm test`、`npm run test:ui`、`npm run test:e2e`、`node scripts/rpc-smoke.mjs`、`npm run perf`。

## 四、验收清单

1. **身份**：同一 `toolCallId` 在两次 hydration 后不变；任务表面不再用 `ToolItem.id`；inline 选择限定 live。
2. **生命周期**：running/completed/failed/stopped/interrupted/unrecorded 六态；2 秒只作 live 门槛；10 分钟前的完成任务仍在页索引；proposed 不入册。
3. **持久结果**：新会话重开显示 `exit N`；旧会话无 exit 不伪造 0；用户 Stop 显示 Stopped 且 live 保留停止前输出；crash 显示 Interrupted（live）；normal settle 丢 end 显示 No result recorded 且不改写 ToolItem。
4. **rail**：section 常驻、空态、状态词可见、无 running count / `+N`、Recent 最多 3 条且不按时间过期、Running elsewhere 最多 2 条 live、View all commands；9 行首次挂载在底部；折叠/滚动按会话记忆。
5. **Commands 页**：list/detail/Back、This conversation / Loaded conversations、筛选、50/页、`historyTruncated` 说明、完整输出（`loadToolOutput` + Try again）、live tail、Copy/Reuse/Run in terminal/Stop the run/Stop your commands；无 Show in conversation；不 import transcript 组件。
6. **inline**：`!` 进入列表；Stop your commands 只发 `abort_bash`；`!!` Session only 且重开消失；重复命令 key 稳定；`fullOutputPath` 不读。
7. **a11y**：状态词在可见文本与 `aria-label`；失败带 exit；有任务时 `a11yProbe` 零 unnamed/unlabeled/broken/duplicate；24px 目标；880×572 / 1480×940 无横向溢出。
8. **性能**：rail 只在 `activeToolsRevision` / `threadsToolsRevision` 变化时重算；文本 delta 可能 bump（`hasToolItemChange`），但 per-thread cache 只重算变化线程；无第二 store / `tasks.json` / 第二份 session 写入。
9. **文档**：AGENTS/user-guide/mcode 文档与新行为一致；不存在 30 秒/标题计数/Show in conversation/folder tree 的当前承诺。
10. **门禁**：typecheck、lint、test、test:ui、test:e2e、rpc-smoke、perf 全绿；新 suite 都在 `tests/run.mjs`。

## 五、被否决的方向（简短）

- 继续 30 秒窗口再换一次皮：五轮 restyle 已经证明表面不是问题。
- 给 agent bash 行加 per-row Stop：`abort_bash` 不碰工具调用且无 id；按钮只能撒谎。
- Rerun agent 工具：app 不能调用模型的一次 tool call；只提供 Run in terminal / Reuse this command。
- 新建 `tasks.json` / 第二个 store / 第二个事件 switch：违反 events-as-source-of-truth（AGENTS 非协商项 5）。
- 恢复 Show in conversation：owner 已删除（`6ad1882a`；`tests/task-panel.test.ts:514-526`）。
- 把 subagent / scheduled / terminal / 整轮 run 混进一个列表：五套生命周期和停止语义。
- 用 RPC bash 假装 detached 后台进程：无 per-id abort、600 秒客户端超时、输出进 context、随 Pi 进程死亡（`useAppStore.ts:5661`；`docs/rpc-commands.md:497-509`）。
- 保留「后台任务」这个名字给前台命令收据：名字承诺了数据模型做不到的东西；真正的后台进程另立 app-owned executor。
- `+N` 运行中计数：owner 已移除（`tests/task-panel.test.ts:430-432`）。

## 六、待你决定的问题

1. 你说的「后台」是哪一种：A 本会话的长 shell 命令、B 所有已加载会话的 live 工作、还是 C agent 继续做别的事时仍在跑的进程？本方案做 A+B；C 另立 app-owned executor。
2. 段名改成「命令 / Commands」、把「后台任务」留给 C，可以吗？还是要保留名字并直接做 C？
3. rail 保留短列表（live + Recent 3 + Running elsewhere），还是收成一行 + View all？默认短列表。
4. 长命令结束/失败要不要系统通知？只在窗口失焦时？只失败，还是所有 ≥10 秒完成？per-task「Notify when it ends」是否要（需要新 IPC，默认不做）？
5. inline `!`/`!!` 是否进同一个列表？`!!` 只在本次会话可见、重开消失，可以接受吗？`fullOutputPath` 要不要读（会扩展项目外文件门）？
6. 历史范围只覆盖已加载会话，还是要在主进程建全库索引（跨重启/跨项目）？后者是另一个项目。
7. 520px 面板里用「列表 ↔ 详情 + Back」可以吗？还是要并排（需要最大化/更宽面板）？
8. 是否同意删除现在的 Task 页/它的 tab，换成有索引的 Commands 页？
9. 跨重启的崩溃：接受重开后显示 Not run，还是投入一条 durable run-outcome entry 来保留 Interrupted？
10. 别的会话里命令完成时，要不要在 title bar / rail 给一个任务级提示（不是会话 unread 标记）？v1 默认不做。
