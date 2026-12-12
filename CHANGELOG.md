# 更新日志

## 未发布

### 手机远程控制重做：更快、更安静、更像一个应用

- **新视觉是一套安静的仪器**：近黑画布与浅灰分组卡片、1px 细线、墨色主按钮；珊瑚色只留给品牌和活着的东西（运行点、等待回答）。用户消息改成中性气泡，不再和回答抢强调色；工具行收成图标 + 动词 + 对象 + 状态 + 时长的一行。
- **首页重排**：品牌头部 + 搜索 + 安装 chip；「正在运行」里等待回答的行带警示色左边线并排在前面，最近列表排除已在运行带中的会话，同一对话不再出现两次；首次看到一份会话库不再整列未读点（`seedSeen` 记录每一行）；加载画骨架，空库才说空。
- **对话页拆成三个订阅者**：bar 只跟名称/运行相位，transcript 只跟 items，dock 只跟草稿与控件。输入不再重渲染整段对话，流式一帧不再重建输入区；`stableRowNodes` 让未变化的行复用上一帧的 React element。对话路由单独分包：首包 508.6 → 281.4 KB（gzip 157 → 88 KB），打开对话才加载 228.6 KB 的对话引擎。
- **发送先行**：点击发送立刻画出自己的气泡，Pi 回显同文时由真实消息替换，20 秒无回显兜底清除；`agent_start` 给运行行一个自己的秒表，停止后归零。
- **输入区只有一个圆形控件**：有草稿时发送，运行中且为空时停止；运行中 AppBar 另有停止按钮，所以写着草稿也能停。文本框自适应到 150px 后内部滚动，IME 组合期间的 Enter 不发送。
- **问题停在输入区上方**：选项是编号行，`(Recommended)` 显示成「推荐」标签但答案仍是 Pi 给出的原字符串；新增「或写下你的回答…」，`select` 也接受读者自己的话，输入会清掉已选项。
- **活动轮询跟着答案走**：有运行中的行 4 秒一次，空闲 12 秒，页面隐藏停表、回到前台立刻问一次，同一时刻只有一个请求在途。
- **预览 mock** 现在会登记新对话并让新会话自己结束，手机端的新建对话流程可以在本地完整走通。
- 契约写进 `docs/remote-mobile-app.md` §7–§8；`tests/remote-app.test.ts` 新增行元素复用、运行带排序与去重、发送先行、三订阅者与分包、单按钮发送/停止、自适应轮询与自定义回答的断言。

### 项目检查退场，Pi CLI 路径可以选文件

- **项目检查整体移除**：欢迎页、任务栏与提交对话框不再出现「项目检查」，`ProjectCheckService`、`project-checks.json` 读写与相关 IPC 一并删除。已有设置里的 `checks` 字段会被忽略，并在下一次保存设置时消失；已存在的 `project-checks.json` 不再读取，可以手动删除。
- **Pi CLI 路径给出文件选择器**：设置 → 常规 → Pi CLI 路径旁新增「浏览…」，打开系统文件选择器，从上次填写的路径开始，列出 Pi CLI 的 Windows 启动器（`.exe`、`.cmd`、`.bat`）与脚本（`.js`、`.mjs`、`.cjs`），同时保留「所有文件」。选中的绝对路径仍通过同一个设置字段保存；输入框、Enter/失焦提交、Escape 还原与「重置」都不变。

## v0.14.0 · 2026-12-11

### Wave 48 设置里的扩展货架：插件、技能、MCP 与钩子

本版把已安装的扩展资源搬进设置，成为一排独立的页面：插件、技能、MCP 各有自己的入口，已安装的条目从一行原始标识变成摘要卡片，点开详情才读完整元数据。另新增「钩子」——把一条命令绑定到 Pi 的事件。随包内置的 Pi 从 1.9.0 升到 **1.9.1**。会话格式与设置没有迁移，升级即可用。

- **设置 → 扩展是四个独立页面**：设置新增「扩展」分组，插件、技能、MCP、钩子各占一行、各是一页，而不是一个页面里的四个 tab。插件与技能页复用市场的 `ResourceManager`，只钉住一种资源、隐藏筛选行，顶部是「浏览市场」「创建或安装」与刷新；MCP 由 Pi 配置，所以只有刷新。四个页面都走 `lazyDoor` 懒加载，出现在设置搜索里。
- **已安装条目是摘要，详情才展开**：插件/技能行不再打印 `npm:` / `git:` / `skills:` 原始来源，而是显示包自己的描述、版本与「N 个技能 / N 个扩展」；来源标识、作者、包目录、`SKILL.md` 里的技能名称与描述、`pi.extensions` 条目都收进 `ResourceDetails` 详情表（portal 到窗口、焦点陷阱、`aria-modal`）。元数据读取有上限：manifest 512 KB、`SKILL.md` 64 KB，每个资源最多 30 个技能、20 个扩展，凭证值永远不出现。
- **MCP 能力来自 Pi 的缓存**：`mcp-cache.json`（上限 4 MB）里的工具/资源/提示词数量、前 40 个工具名与描述、缓存时间和「能力发现失败」都读进详情表；从未连接过的服务器不显示 0，而是「能力未知」。环境变量与请求头只列键名。行上的启停显示「正在更新…」，移除只让被按的那一行转圈。
- **钩子是一条命令与一个事件**：`设置 → 扩展 → 钩子` 编辑用户数据目录的 `hooks.json`。规则由 Pi 事件（`session_start`、`agent_start`、`turn_start`、`tool_call`、`tool_result`、`turn_end`、`agent_settled`、`session_shutdown`）、两个工具事件可选的精确工具名、一条 shell 命令、1–60 秒超时与启用开关组成，最多 50 条。`pi-desktop-hooks.mjs` 是每个会话都加载的第十一个静态扩展：它在事件到来时重读文件，按事件与工具匹配，在项目目录里 fire-and-forget 地启动命令，命令拿到 `PI_HOOK_EVENT`（工具事件另有 `PI_HOOK_TOOL`）和标准输入上的 JSON 负载；超时后进程树会被结束（Windows 用 `taskkill /T`）。钩子不阻塞对话、不改工具调用、不写 Pi 的 stdout；它随下一次事件生效，不需要重启 Pi。`docs/hooks.md` 是完整参考，`tests/hooks.test.ts` 覆盖校验、文件往返、真实 spawn 与页面接线。
- **创建结果的提示可以打开文件**：新建插件/技能后的 toast 带一个 Open 动作（读作「打开已创建的文件」），失败时说明打不开的原因；导出的 toast 沿用「打开导出的文件」。

### Wave 49 项目检查：命令跟着项目走

每个项目现在可以带自己的检查命令，并在三处露面：欢迎页的「项目检查」折叠区、对话右侧任务栏，以及提交对话框。

- **最多 12 条有名字的命令**：名称 ≤80 字符、命令 ≤2,000 字符（不允许换行或 NUL），在项目主目录中通过系统 shell 运行。运行时持有项目的独占工作目录锁——与桌面 Git 写入同一把锁——所以检查不会和 agent 的写入交错，这个目录里排队的提示词会等检查结束。一个项目同时只跑一项，最多四个项目并行；「运行全部检查」持同一把锁按顺序跑，某项失败不中止后面的检查；「停止全部检查」清空排队，只终止当前那条。
- **三处入口，同一个快照**：新对话欢迎页在问候语下有一个可折叠的「项目检查」入口（没有检查时也能先配置），任务栏在「后台任务」与「子智能体」之间显示同一份检查列表（仅当会话属于已注册且路径匹配的工作区），提交对话框在项目至少有一条检查时显示只读的检查卡片，并注明「检查使用当前工作区，包括未暂存的改动。」。三处共享同一服务快照，结果一致；检查不会自动运行，也不会阻止提交——提交按钮不读取检查结果。
- **结果只有四种，外加重跑提示**：通过 / 失败 / 已停止 / 待重跑，另有运行中、已排队、未执行。每次运行开始与结束都记录工作区指纹：Git 仓库里是 HEAD、分支和每个脏文件的 git 状态加 mode/inode/size/mtime/ctime（已经修改过的文件再次变化也能看见），非 Git 目录是有界的全量走查。运行期间工作区变了，结果存为「待重跑」并保留真实退出码，原因写「检查执行期间，工作区发生了变化。」；运行结束后工作区变了，下一次列表把已通过/失败的结果标为「待重跑」，原因写「检查结束后，工作区发生了变化。」；结束时无法确认工作区则标为「待重跑 / Pi 无法确认工作区状态。」，恢复可读且指纹一致时会回到「通过」。改动命令会让旧结果与日志立即失效。
- **检查日志可以交给 Pi**：每项检查保留最新一次结果与日志末尾 96 KB（运行中每 750 ms 刷新），历史保存在用户数据目录的 `project-checks.json`（版本 1、≤8 MiB、最多 64 条结果，原子写入）。日志对话框可以停止运行中的检查，也可以把日志（最多 120 行 / 6,000 字符）连同状态与命令放进输入框，作为下一次提示词的上下文；对话已切换或草稿以 `!` / `/` 开头时会拒绝并说明原因。每条命令 30 分钟超时，超时写进日志并按失败处理；退出应用会终止检查并等待结果落盘，日志读取绑定 `runId`，旧对话框读不到重跑后的输出。
- **worktree 会继承检查命令**：新建 worktree 后，新检出会注册为项目并复制源项目的检查列表（不切换当前项目，结果与日志从空开始）；已在别的项目里注册的目录保留自己的列表。项目是仓库子目录时，worktree 从仓库根目录打开，这时会明确提示「工作树从仓库根目录打开，项目子目录的检查命令未复制。」；保存新项目失败也不会回滚已经成功的 checkout，只带一条 warning。IPC 处理器仍按 workspace id 与 expected root 解析项目，和所有写操作一样。
- **提交对话框会记住一次没推出去的提交**：「提交并推送」里提交成功而推送失败时，对话框不再关闭：标题变成「推送提交」，正文显示「已保存本地提交。」与短哈希，底部只留「重试推送」（推送中读「正在推送…」）。如果当前分支已不是提交时的分支，重试会被禁用并提示「请切回原分支后重试推送。」，切回后恢复；重试在途时对话框不能关闭。推送成功后对话框才关闭。

### Wave 50 本轮撤销：先预览，再整轮还原

改动摘要里的「撤销」不再是对每个文件 `git checkout HEAD --`：那会连同读者自己的修改一起丢掉，而且在写之前什么也不说。现在它是一轮为单位的预览。

- **先记录这一轮到底改了什么**：任务模式扩展在每次顶层内置 `edit` / `write` 调用前，通过有界且 `realpath` 校验过的句柄读取文件内容；成功后重读文件，把 `details.desktopUndo = { path, before, after, editPatch? }` 附在工具结果上。`edit` 必须能由 `before` 与自己的 patch 复现 `after`，`write` 必须等于它收到的内容。符号链接、硬链接、`.git` 路径、非 UTF-8 文件、重叠编辑与缺失记录都会被跳过；记录上限是单文件 128 KB、单轮 768 KB。
- **预览先算清楚，再问一次**：`git:undoTurn` 先只读地给出每个文件的差异——本轮新建的文件标为「将移除此文件」——确认后才写。它把「本轮之后到当前」的增量与「本轮改写」的逆增量放在 Pi 结果的那个坐标空间里合并，所以这一轮被撤销，而你在轮前或轮后做的、不与它重叠的修改仍然保留；CRLF 保持原样，暂存区不被动。任何重叠、一个被新建后又改过的文件、或同一文件不连续的记录，都会让整轮成为冲突——一个字节也不写。版本过期时拒绝并要求重新预览；缺少可用记录时说明原因。
- **摘要头先说这一轮的分量**：`Edited N files` 下面现在直接给出本轮合计的 `+新增` / `-删除` 行数（等宽数字，仅在非零时出现）；「查看更改」回到唯一的入口，计数下面不再有第二条链接。确认对话框在写入期间不会被 Cancel、Escape、遮罩或关闭按钮打断，按钮读作「正在应用…」；hunk 与整文件回退同样读作「正在还原…」，失败的 diff 重试读作「正在重试…」。
- **任务页不再多一扇回对话的门**：任务页头部只保留状态、时间与退出码，`Show in conversation` 及其 `pi:reveal-tool-call` 监听器一起退场——任务栏那一行就是入口，完整记录本来就在对话里。

### Wave 51 模型管理是一张工作台

模型管理从「列表整页换成表单」改成一张左右分栏的卡片：左边是提供商列表，右边始终是所选提供商的表单。

- **列表不再消失**：左栏把本应用保存的提供商放在「已配置的提供商」，Pi 自己配置的放在「由 Pi 管理」，底部虚线行是「添加提供商」。卡片最多 1180px 宽，左栏 200–264px，高 420–740px，两栏各自滚动；表单正文滚动，底部提示、Cancel 与「保存并使用」留在卡片地面。页面打开时自动选中当前默认提供商（只自动一次，读者自己选过就不再抢）。
- **离开编辑器要先回答**：切换提供商、添加新的或关闭有未保存修改的表单时，表单留在原地并询问「有未保存的修改」；「继续编辑」或「放弃修改」。保存进行中，切换与 Cancel 都无效。打开另一个提供商前先取消上一个草稿，迟到的模型列表响应不会装进新的表单。
- **参数分成两组，能力是直接点选的**：`Token limits`（上下文窗口、最大输出）在上，`Capabilities`（推理、输入、输出、工具支持）在下，各是一个命名分组；两个数字字段只在面板自身宽度达到 24rem 时并排（容器查询），不看窗口。每个能力是一行紧凑的分段控件：`Follow Pi` / 支持 / 不支持，输入输出各有文字、图片等选项；空值就是 `Follow Pi`，控件不再打印一个光秃秃的 `Default`。来源标签只在真有来源时出现（上游、Pi 目录、手动），六个「未提供」小标签退场。
- **价格是可展开的披露行**，箭头会转；每个自定义模型行在启用开关旁多一个安静的删除按钮，命名模型删除前会问一次「移除这个模型？」，空行直接离开；删完后键盘落在接替它的那一行。详情底部的「设为默认」与删除共用一个守卫。页面上不再有三处重复的「Default」标签——默认模型就是详情里没有「设为默认」的那一个。
- **每个动作都说自己的等待**：检测连通性读「正在测试…」，获取模型列表读「正在获取…」，保存读「保存中…」，提供商删除在头部转圈并读「正在删除…」，测试连接失败仍留在表单里。

### Wave 52 每个等待都有自己的词

这一轮把「按了没反应」的地方逐个补上名字：按钮、行和确认框在写入期间说自己正在做什么，而不是保持原样或只灰掉。

- **确认框在写入期间关不掉**：`ConfirmDialog` 新增 `confirmBusy` / `confirmDisabled` / 可空的确认标签与 children 槽；写入进行中，Cancel、Escape、遮罩、关闭 X 全部无效。撤销预览、hunk/整文件还原、放弃队列、清除侧边对话、移除 worktree 等都用同一条规则。
- **侧栏的每一行都知道自己在等什么**：删除会话先关确认再等运行时停止，那一行的转圈与动作位都读「正在删除…」；运行处于 aborting 时停止键变成「正在停止…」且不再发送第二次；重命名字段在文件答复前只读并读作「正在重命名…」，Escape/Enter 不关闭，失败时草稿留下再试。归档列表没有转圈位，所以同一等待直接替换删除/取消归档按钮。移除项目显示「正在移除…」并锁住该行；只有真正排在运行后面的项目才显示「等待中…」，而且不再是一个挂满所有项目名的点。
- **目标栏、提问卡与输入框**：目标栏的暂停/恢复/删除/保存分别读「正在暂停…」「正在恢复…」「正在删除…」「保存中…」，只有被按的图标在忙；提问卡在回答发出时只让被按的那个控件改词（Send / Cancel 读「正在发送…」，是/否/批准等保持自己的词并追加「 · 正在发送…」），其他选项与自定义回答框禁用。输入框的召回读「正在取回…」、放弃读「正在放弃…」并让确认框留到 Pi 丢掉队列；发送按钮在消息发出时读「正在发送…」、附件还在读取时读「正在添加文件…」，空闲时是「发送消息」；重启与错误横幅的 Try again 都读「正在重启…」。编辑已发送的提示词时，Send 读「正在发送…」，Cancel 与文本域禁用，Escape 也关不掉这次写入。
- **分支、提交历史、会话树、定时任务、子智能体与蜂群**：新建分支的提交读「正在创建…」，切换分支/打开 worktree 在菜单里读「正在切换…」，删除 worktree 的确认读「正在移除…」，通用的 Working… 退场；提交历史、提交详情与刷新读「正在刷新…」，复制补丁读「正在复制…」；会话树的 Fork 读「正在创建分支…」并禁用其他行；定时任务的停止只在自己是那次等待时读「正在停止…」，删除读「正在删除…」，暂停与恢复分别读「正在暂停…」「正在恢复…」；子智能体的停止读「正在停止…」，蜂群只让被按的 worker 改词，Stop all 只有整队都在停止时才改词。Review 页的暂存/取消暂存/复制补丁/刷新共用一颗忙碌转圈，文案随动作变化。
- **图片、文件与设置页**：图片另存的按钮在系统对话框打开期间读「正在保存…」，灯箱的 Save 写完后读「已保存」；应用菜单导出对话时读「正在导出…」并转圈，完成后回到「更多」；生成图缩略图重试读「正在重试…」；文件树与查看器的加载有「正在加载…」；权限芯片与默认权限行读「正在更新…」，常规页的开关（本地历史压缩、插件、托盘）在写入期间读「正在更新…」并锁住其他开关，完整访问的确认框在写入期间留读「保存中…」；项目信任只让被按的选择读「保存中…」；远程访问的开关读「正在更新…」，配对码读「正在创建…」，移除手机读「正在移除…」；IM 频道移除与侧边对话清除同样各自有词。手机上，发送读「发送中…」，回答读「正在发送回答…」，停止读「正在停止…」，重命名读「保存中…」，重连重试读「重试中…」。
- **任务轨道只剩一盏呼吸的灯**：「N running」计数退场，运行中的红绿灯以 1.6 秒的透明度缓慢呼吸（减少动态效果时静止），结束的灯保持不动；全程没有第二颗「live dot」。
- **插话就在它被发送的那一刻出现**：发送到正在运行的对话时，气泡立刻以 pending + steering 写进转录，而不是等 Pi 回答 `disposition`——Pi 可能在某段 `agent_settled` 处理里拖上几分钟。之后 Pi 的 `message_start` 原地替换它，不添第二份；中止或失败的一轮保留它（Pi 的 steering 队列还在，下一轮会读），只有崩溃的一轮才丢掉（那是唯一连队列一起没掉的死亡）。

### Wave 53 外观、常规与个性化

- **主题可以导入**：外观页的 Theme 行在导出/复制旁新增「导入主题」：粘贴 JSON 或选择文件，校验后一次写入。接受已知预设、`custom` / `default`、6 位 `#RRGGBB`、Pi 的 tone 名和有长度上限的字体族；`default` 清掉 Default 行会清的那些颜色，只有颜色没有预设时变成自定义主题。无效 JSON 与「不是 Pi Desktop 主题」分开报错。
- **减少动态效果**：外观 → 高级新增开关。开着时根节点写 `data-reduce-motion`，CSS 把动画与过渡时长归零（仍保留一个极短时长，让 `transitionend` 继续触发），JS 的缓动滚动、面板最大化过渡与流式文字的逐字显示都改走同一个标志；关闭时跟随系统。
- **终端字号可以单独设**：外观 → 高级的终端字号提供「跟随应用文字大小」加 11/12/13/14/16/18px；存储范围是 9–24 的整数，超出或不合法就回到跟随。改变后 xterm 立即改字号、重新适配网格并告诉 PTY 新的列行数，不重启 shell。
- **常规页恢复 Pi CLI 路径**：等宽路径字段，失焦或 Enter 才提交（半截路径不是一次写入），Escape 还原，Reset 回到内置版本；主进程拒绝相对路径并保留草稿让读者改正，保存成功后 About 页的版本会刷新。
- **个性化是唯一有「保存」的设置页**：指令文本域保留草稿，右侧主按钮保存（写入时读「保存中…」），旁边安静地显示「已保存」/「有未保存的修改」；自动保存的计时器退场。离开设置页时仍会冲刷未保存的草稿，编辑到一半关掉也不会丢最后几个字。
- **设置的导航与搜索跟上**：十六个分区、六个分组，左栏从 264px 收到 224px；搜索索引补上外观三项与扩展四页，命中「终端字号」或「减少动态效果」会先展开折叠的「高级」再定位。从插件/技能页「浏览市场」离开设置时，键盘落在市场页本身，而不是 `<body>`。
- **图片生成的默认值**：「设置 → 智能体与对话」可以设置新图片请求的模型、尺寸、质量与输出目录；目录按项目解析，绝对路径、盘符或 `..` 在保存和写入时都会被拒绝，默认 `output/generated`。运行时把目录通过 `PI_DESKTOP_IMAGE_OUTPUT_DIR` 传给 Pi 里的静态扩展，子智能体继承同一个目录。
- **搜索框只有一个清除按钮**：`type="search"` 字段自带的取消字形与应用自己的清除按钮并排出现过两个 ×；共享样式里统一隐藏浏览器那个，各页面的局部副本一并退场。

### 启动与工程

- **内置 Pi 1.9.1**：`@earendil-works/pi-coding-agent` 及其 `pi-*` 依赖随包更新到 1.9.1。
- **电脑操作的窗口列表走快路径**：`list_windows` 在常驻助手的 stdin 上只发一个数字请求 id，编译后的 C# 直接按固定形状拼 JSON（标题用框架自带的编码器），不再反射序列化每个窗口；一次 `EnumWindows` 回调复用一块固定的 UTF-16 缓冲区（`GetWindowTextW`，`ExactSpelling`），线程在短查询时提高调度优先级、截图与输入动作保持原优先级。三次 25 项闸门（16 逻辑处理器，Computer Use 检查期间八个 CPU 密集 worker）：全新进程 1 151/998/1 207 ms，热调用中位数 0.33/0.29/0.34 ms，加速比 3 482/3 396/3 578 倍；此前的加载闸门是热 1.83 ms、798 倍。
- **项目之外的文件也能读**：Files 查看器以前对每个不属于任何项目的绝对路径回答「无法读取」；现在 `readFileForViewer` 先走当前项目的验证句柄，再走其他已注册项目的同一道门，最后才用 `openExternalFile` 读取读者自己点名的项目外文件（同一个已打开句柄、512 KB 上限、不执行内容）。相对路径、目录、Windows 设备名与 UNC 路径仍被拒绝；项目内被门拒绝的硬链接/逃逸链接不会从这个门重试。
- **会话搜索的命中会落到它自己身上**：在折叠的历史与插话之间，Enter 会把当前匹配滚到可见位置并高亮，而不是停在最早的一处；同一段回复里的第二次出现也能逐个走过。
- **已结束的回复会追赶显示，而不是一次打完积压**：回复落定后，逐字显示继续把剩余文字补完，而不是把整段积压一口气刷到屏幕上。
- **工程**：lint 忽略 `.claude` 与 `.claude/worktrees/`（代理工作树有自己的 tsconfig，会把整次运行变成解析错误）。新增 9 个测试套件（`plugins-settings`、`resource-details`、`hooks`、`theme-import`、`terminal-font`、`turn-undo`、`project-checks`、`file-change-summary`、`personalization-save`），另有 31 个既有套件跟进这一批的措辞与行为。本版验证：`npm run lint` 0 error / 29 warning（均为 `react-hooks/exhaustive-deps` 一类建议）；`npm run typecheck` 通过；单元测试 2 597 项（2 590 通过 / 0 失败 / 7 跳过）；`npm run build` 通过。

## v0.13.8 · 2026-12-11

### Wave 46 界面：任务栏的后台任务、一条边的失败行、一年的用量与可搜索的归档

本版把几处「用久了才知道缺什么」的地方补齐：任务栏只列真正跑得久的后台命令、并且点得开；失败只用一条边线说话；用量页画出一年的热力图；归档会话变成一张可以搜索和筛选的列表。另有文件栏与设置导航两处小的版式修正。随包内置的 Pi 从 1.8.0 升到 **1.9.0**。会话格式与设置没有迁移，升级即可用。

- **后台任务只留得住的那种**：一条命令要跑满两秒才进入任务栏，结束后保留三十秒让人看见结果，然后离开；每一行是「shell 图形 + 命令 + 一个红绿灯 + 时钟」，运行中是琥珀色、完成是绿色、失败是红色、被停止是灰色。点一行在右侧工具面板打开它的任务页：完整命令（Input）与最新输出（Output，按行分页），右上角「在对话中显示」。标题只数运行中的任务；空闲的栏不刷新。
- **失败是一条边线，不是一张红卡片**：失败的答复改成一条 2px 的 `--status-danger` 边线，消息用次级墨色、最多两行，完整内容留在 tooltip；行上不再有第二个图标和红色底。会话级错误横幅是同一行的高度版本：同样的边线、顶部一条发丝线、16px 的危险图标、Try again 与 Dismiss 两个安静的恢复动作；欢迎页复用同一个横幅，不再有第二份标记。
- **侧栏的失败标记**：失败会话行改用失败横幅上的 `CircleAlert` 图形（14px 槽里的 12px 字形），不再是「未读」旁边第二个红点——错误与未读以前是两个色相的同一个点，只能靠颜色区分。
- **用量页画出一年**：`UsageSettings` 用按天分档的热力图铺出过去一年，按步骤排行，模型排行折叠在「显示更多」之后；气泡是应用自己的反转配色；失败文案统一走 `errorTextOr`，不再手写 `instanceof Error`。
- **上下文条把构成画进填充里**：`.ctx__fill` 按 system prompt / tool definitions / messages 分色，和图例用同一组 `--ctx-*` token；只有提示词脚手架、其余类别未知时不分色，保留强调色，未知的余量不会穿上某个类别的颜色。浅色主题把三个标记加深，免得落进轨道里看不见。
- **首 token 延迟在新位置测量**：扩展在 provider 请求前与第一个非空文本增量处各打一次点，只把时长通过保留状态键发出；渲染进程自己的 `turn_start → 首个 text_delta` 读数作为后备，源读数到达后替换它。两分钟没等到首个文本的边界在两个读取方都按停滞丢弃（`MAX_TTFT_MS`），不会把平均值拖坏；样本版本 10 丢弃旧的、从 `agent_start` 起算的读数。
- **归档会话是一张可搜索的列表**：搜索框查名称与第一条提示，时间与项目两个筛选，按项目分组（项目名与计数靠右），工具栏下方写清「共 N 条归档，当前显示 M 条」；筛选没有命中时给 Clear filters，项目筛选最后一张卡片被恢复后回退到 All projects。下拉是设置页自己的 `settings-select`，Escape 先清查询再关页面。
- **商店的「使用…」把条目放进输入框的 chip 里**：点击后打开一个新对话，输入框上方是条目自己的胶囊（skill 仍不显示 `skill:` 前缀），发送时变成 `/skill:<name>` 命令或一句点名插件的提示；不再把文本直接写进 textarea，读者已经写了一半的提示不会被覆盖。
- **工具面板最大化是一次宽度过渡**：面板靠同一条右边缘，左边缘用一条 `width` 过渡滑出去；恢复时先保持固定盒，等宽度落回停靠列再交还网格，背后的会话不在视口里重排。拖拽超过 760px 上限也进入同一个门。
- **工具卡里的代码换行，不再从行号下面滑过**：`.snippet` 预留 5.2em 的行号槽，代码从槽后开始并整行换行；gutter 不再粘在横向滚动的代码上遮住每行开头。
- **用量行在第一个读数之前就占好位置**：会话一有提示词（转录里有、运行已开、或正在读历史）就画一条同高的静默占位，首个读数到达时输入框不跳。
- **文件栏先写文件名**：`splitPathForDisplay` 把显示路径拆成「所在目录 + 文件名」，目录是变暗且可截断的那一半，文件名以行自己的字重 `flex: 0 0 auto` 永不收缩，完整地址留在 tooltip。
- **设置导航留出内边距**：左侧导航有 12px 的内缩，选中的行不再一路顶到分隔线；搜索框与分组标题共用同一条文字列。
- **内置 Pi 1.9.0**：`@earendil-works/pi-coding-agent` 随包 CLI 一并更新。

### Wave 47 电脑操作：一个常驻助手，而不是每次启动一个进程

`computer` 工具以前每执行一次动作（移动、点击、按键、枚举窗口、截图）都要写一个 PowerShell 脚本、启动 `powershell.exe`、把 C# 互操作类重新编译一遍。在真实桌面上这是每次 1.0–1.6 秒，而动作本身不到一毫秒。本版让一个会话只拥有一个助手进程：C# 只编译一次，之后从 stdin 读一行 JSON、往 stdout 写一行 JSON，动作分派也在编译后的 C# 里完成，不再经过 PowerShell 管道。

- **预热与生命周期**：`session_start` / `agent_start` 时若 `getActiveTools()` 里有 `computer`，扩展就预热助手；第一次真正调用因此不用再等启动（未预热时第一次约 923 ms）。助手崩溃、请求超时或管道出错会在下一次调用时重建；工具离开 loadout、会话关闭或闲置五分钟后停止。被取消或已退休的请求不会再唤醒它（`generation` 计数），停止中的会话也不会被旧队列拉起来。
- **截图只抓一次**：一次 `StretchBlt` 直接缩放进 32 位 DIB，再从这些像素编 JPEG quality 95；旧路径分配全尺寸位图、做双三次缩放再 PNG 编码——单是 PNG 编码器就 380 ms，产物 2.8 MB 对 0.5 MB。抓屏用的 DC 与 DIB 在每次失败时释放，不会在长会话里攒住 GDI 句柄。
- **实测**（同一台 2560×1600 桌面）：窗口枚举 1 283.71 ms → **0.61 ms**（2 107x）；光标移动到当前位置 1 050.27 ms → **0.15 ms**（6 880x）；截图 1 298.25 ms → **46.44 ms**（28x，余下的是操作系统抓屏的下限）。
- **闸门**：新增 `scripts/perf/computer-use.mjs` 与 `computer-use` 检查——整个运行只允许一个 PowerShell 进程、窗口枚举中位数不超过 10 ms、比每次新起进程至少快 200 倍、截图不超过 500 ms 且必须是 JPEG。`tests/computer-use.test.ts` 覆盖常驻助手、预热与停止、按键解析、截图结果，以及取消/退休的请求不能重启助手。

### 启动与工程

- **启动读取的期限与提示**：Pi 加载资源、跑完 `session_start` 钩子之后才读第一条命令，原来的 30 秒期限会把一个正常的慢启动读成失败。首次 `get_state` 的期限改为 90 秒（`STARTUP_STATE_TIMEOUT_MS`），超时抛 `PiRpcTimeoutError`，界面读作「Pi did not start in time. Try again.」；第一次发送可以加入一个已经超过 30 秒的预热，不再把预热判死。
- **性能闸门数请求，不数扫描**：`getToolOutputStats()` 同时给出 `calls`（请求数）与 `scans`（对会话文件的物理扫描次数，尾部窗口命中是一次、回落头部是两次）；闸门断言 `calls`，并保留两遍扫描的上限，两种事实都能被看见。
- **真实渲染器验收跟上插话契约**：错误横幅现在只有恢复动作（Try again + Dismiss），队列卡只列 follow-up；两条检查改成断言现在的契约，并按名字拒绝插话出现在队列里。
- **新增测试**：`tests/context-composition.test.ts`、`failure-notice-wave39.test.ts`、`panel-maximize-transition.test.ts`、`usage-page-wave40.test.ts`、`usage-line.test.ts`、`ask-choice` 的续篇，以及 `tests/computer-use.test.ts` 的取消/退休用例与 `tests/runtime-session-path.test.ts` 的慢预热用例。本版验证：`npm run lint` 0 error / 29 warning（均为 `react-hooks/exhaustive-deps` 一类建议）；`npm run typecheck` 通过；单元测试 **2 509 项**（2 502 通过 / 0 失败 / 7 跳过）；`npm run build` 通过。发布会由发布工作流在干净的 runner 上再跑一遍 lint / typecheck / 单元测试，并打包与校验产物。

## v0.13.7 · 2026-12-09

### Wave 42 问答：推荐的选择、行里的答案、收尾的一段结论

本版把「Agent 向用户提问」这条链路按 Codex 自己的会话日志重做了一遍：问题里的**推荐项**第一次看得见、也预选好了；问完之后的答案不再藏在折叠卡片里，问答那一行自己就带着结论；答复到达后与整轮收尾时，模型被要求先说结论。依据是 [docs/research/codex-ask-user.md](docs/research/codex-ask-user.md)——对 5 个 Codex rollout 会话（148 MB）逐字挖出的工具契约、真实调用、答复回流信封与 95 条 final_answer 的形状。协议与会话格式没有变化，升级即可用。

- **提问会推荐一个选择**：Pi 的 `select` 只把选项当纯字符串传来，没有放「推荐」的字段，所以按 Codex 的做法把推荐写进标签——`desktop_ask_user` 的工具指南要求模型把会选的那项**放第一**并在标签末尾写 `(Recommended)`。卡片把它读回来：`src/shared/ask-choice.ts` 是唯一的读取者（中英文括号、大小写皆可），标签去掉后缀照常显示，那一行多一个安静的「推荐选项」标签，并且**打开时就预选该行**（没有标记时仍是第一行）；Pi 收到的答案永远是它自己给的字符串。`details.recommended` 另存一条事实，转录里因此能回答「读者是不是走了推荐那条路」。两个只差后缀的选项算重复、直接拒绝。
- **问答那一行自己带着答案**：回答之后，工具行末尾出现 `→ <选择>`（`tool-link__answer`，UI 字体、可省略号），不用展开卡片就知道问了什么、定了什么；打字回答的则以自定义回答显示。展开仍是完整卡片：每个选项、推荐标签、被打勾的那项、自定义回答。
- **答复之后先说决定**：提问工具的指南新增「答复到达后，用一句话复述**用户实际选的那一项**（不是你的推荐），再继续干活；不要重复选项、不要重问」；并写明「多选题只走这个工具，不要写成正文里的 A/B/C」——Codex 的 493 条 assistant 正文里一次都没有出现过提问，正是这条约束。
- **一轮收尾说的是结论**：新增全局 `ANSWER_SUMMARY_GUIDELINE`（与既有的 `PROGRESS_COMMENTARY_GUIDELINE` 一起，在每种模式下每轮只加一次）：首行写「现在为真的是什么」并给出关键数字/文件/命令，只留读者需要的分节，末行交代**未验证或仍未完成**的部分；不许用「好的 / 我将 / 总结一下」开场，也不许把工具步骤再复述一遍——过程在上方已经折叠。依据是 Codex 95 条 final_answer 的统计（95/95 首句是「对象 + 已完成的变化」，90/95 带证据链接，末段交代未做项）与它自己 base 指令里的「final answer 必须自包含，因为 commentary 会被折叠」。
- **选项写成一行的取舍**：指南要求每个选项是「做什么 + 代价」的一句话，而不是一个孤零零的名词；2–4 个通常够用。这也来自日志里真实选项的写法。
- **手机端同一套读法**：`DialogCard` 用同一个 `askChoiceOf` 读标签，推荐行带「推荐」小标，回给 Pi 的仍是原始字符串。
- **调研**：[docs/research/codex-ask-user.md](docs/research/codex-ask-user.md) 逐字引用了两个问答工具的 schema、真实调用的写法、答复信封与 `questionItemId` 的 `(tool, call_id, index)` 编码、以及 95 条 final_answer 的结构统计；第 6 节是 10 条可执行结论。最重要的一条反证：这套问答链路在 3,313 次工具调用里只被用过 **2 次**，`(Recommended)` 后缀在真实选项里出现 **0/5**——所以本版没有把「标记文本」当成唯一依据，而是把推荐同时落成结构化字段。

### Wave 43 插话就是插话：进对话，不多算一轮

运行中插话（steer）以前有两处不像「直接输入」：消息先是挂在输入框上方的一张「排队」卡片里（Pi 的 `queue_update` 把 steering 也报成队列），而且它会以一条新的 user 消息计入底部那行的「N 轮」——于是一句补充被读成第二次提问。本版把两处都改掉。

- **插话进对话，不进队列卡**：Pi 接受 steer（`disposition: 'queued'`）的那一刻，`sendPrompt` 就把这条气泡写进转录（`pending` + `steering`），Pi 稍后在自己的下一步用 `message_start` 回显时，同一个气泡原地变成记录（`findPendingUser`），不会出现第二份。运行结束仍未送达的（停止、崩溃，Pi 丢掉自己的队列）由 `agent_settled` 里的 `dropUndeliveredSteers` 一并收走——它替模型记下了一条它从未读到的消息。输入框上方的队列卡从此只列 **follow-up**（真正要等这一轮结束的消息），steering 不再出现在那里。
- **插话的气泡看起来就是发出去了**：`MessageItem` 对 `steering` 的待确认气泡不再变暗、不再写「等待发送」，而是照常显示它自己的时刻——消息已经在 agent 手里，只是还没被读到。
- **轮次只数读者写下的提问**：`lib/session-metrics.ts` 里 `turnCount` 现在跳过 `steering` 的 user 消息，并把 Pi 自己的 `userMessages`（它把插话也算一条 user 消息）减去看得见的插话数；因此底部那行不会因为补了一句就从「1 轮」跳到「2 轮」。转录里的折叠本来就是这样（`lib/turns.ts` 把 steer 并入它打断的那一轮），现在是数字也一致。

### Wave 44 性能：提交按需读、会话按字节存、终端按帧发

本版把几处「每次都要读一整份」的地方改成「要的时候只读需要的那部分」，并把目录占用的等待与队列收敛成一条确定的通道：提交详情不再随身带整份 patch、会话消息缓存按字节记账、终端输出按帧合并、变更图谱换成拓扑序。协议与会话格式没有变化。

- **提交详情按需读**：`git:commitDetail` 只返回元数据与文件列表，复制补丁时才走新的 `git:commitPatch`；三条提交读取各有一张 in-flight 去重表，同一份读取不会并发做两遍；刷新一个仓库会清掉以它开头的进行中读取（`clearPrefixedFlights`）。
- **变更图谱先父后子**：图的顺序从「按日期铺」改成拓扑序（`(date, -index)` 最大堆，O(N log N)，上限 `MAX_CHANGE_GRAPH_COMMITS`），父子不再可能倒置，平手时仍是新→旧。
- **会话消息缓存按字节记账**：条目按估算字节（`estimateValueBytes`，深度截断）记入 `MAX_SESSION_BYTES` 预算，超出即淘汰；超过单文件上限的会话不进缓存；工具输出回读先扫文件尾部 4 MB，长会话里「打开某一行」不再从头读整个文件。
- **终端输出按帧合并**：PTY 每 8 ms（或高水位字节/chunk）把同一会话的输出合成一批上报，前端一次渲染；resize 去重（同样的 cols/rows 不再发），切换标签不再抢走焦点。
- **目录占用的等待有了确定的出口**：跨进程租约清不掉时不再假装释放——本地占用保留、500 ms 后重试，直到磁盘上的租约确实消失；列队 drain 变成单通道（`draining`/`drainAgain`），一次提示不会被派两遍，通道里的异常被记日志并重新排队，而不是变成未处理的 rejection（那会直接退出应用）。
- **权限冻结改成保护**：批准过的工具输入改为「值不可写、容器仍可扩展」（`protect`），修好了 bash 调用在 Pi 注入 `timeout` 字段时抛 `object is not extensible`、导致每次 bash 都失败的回归；`event.input` 本身也换成不可写属性。

### Wave 45 界面：每个「没内容」都给出下一步

本版把几处「没有内容就什么也没有」的界面补上下一步，并给几条静默失败加上出口。

- **任务栏的后台命令可以点**：单独的 `BackgroundTasksSection`（memo），列表只在出现新行且读者仍在底部时下滚、切换会话重置；点一行在 transcript 里展开并定位到那条命令（`pi:reveal-tool-call`）。
- **定时任务**：读取失败给出 Try again；空列表给出下一步（Clear search / Show all / 新建）；详情错误单独一行；有未保存编辑时切换被拦下并把焦点放回原处。
- **会话树过滤**：没有匹配时给 Clear the filter，并把焦点按回过滤框。
- **欢迎页**：模型目录探测失败时不再显示「还没有配置模型」的误导提示。
- **线程错误横幅**：带 Try again（重启该会话的 Pi）与 Dismiss。
- **设置页占满整窗时**：菜单、命令面板与会话动作不再发往会话；重命名只在标题栏存在时可用；打开会话树、会话内搜索与压缩会先离开设置页。
- **托盘图标常驻**：「托盘持久化」这个开关以前同时管两件事——显示图标、关窗后继续运行——所以关掉它连图标也一起消失。现在托盘图标始终在（截图与测试运行的实例除外），开关只决定关窗做什么：开着时关窗收进托盘、进程继续跑，关着时关窗就是退出；托盘菜单、退出入口与单实例锁不变，设置里的措辞也随之改成「关窗后继续运行」。
- **一轮不会提前写成结束**：`agent_settled` 之后到达的实时事件会重开这一轮（`lib/run-revival.ts`），长回合不会在屏幕上提前显示「Worked for …」。
- **紧凑工具行以图形开头**：工具行前面不再有 disclosure caret，一行就是「图形 + 动词 + 对象」。
- **新建项目**：创建表单先问文件夹，信任在创建之后单独询问；信任仍按文件夹记住。
- **手机端**：作答对话框时防重复提交（`answeringDialog`）；新建会话失败按项目显示一行错误；会话分页状态按会话保存、切换会话回到最新一页。

本版验证：`npm run lint` 0 error / 29 warning（均为 `react-hooks/exhaustive-deps` 一类建议）；`npm run typecheck` 通过；单元测试 **2 469 项**（2 462 通过 / 0 失败 / 7 跳过）；`npm run build` 通过；真实渲染器用 `output/audit/check-ask-choice.mjs`、`output/audit/check-steer.mjs` 量到推荐标签与预选行、问答行里的决定、插话不排队且不多算一轮。安装包的打包与 `scripts/verify-package.cjs` 校验由发布工作流在干净的 runner 上执行，同一套 lint / typecheck / 单元测试也随发布再跑一遍。

## v0.13.6 · 2026-12-09

### UX Wave 41 商店、信任、就地编辑

本版把「插件与技能」页改成一间真正的商店，给新建的项目补上一道信任选择，并让几处反复出现的界面动作落到它们该在的位置：提示词的铅笔改成在气泡里就地编辑、设置页占满整窗、标题栏的子会话只有名字没有返回箭头。随包内置的 Pi 从 1.6.0 升到 **1.8.0**；音乐面板退役。会话格式与设置没有迁移，升级即可用。

- **插件与技能页是一间两列的商店**：页眉只有 **插件 / 技能** 两个 tabs 与 Refresh / Create / Manage，搜索居中，下面是目录自己的分类 chips（`marketplaceCategories` 会把未知分类追加在已知顺序之后，实时目录的新分类不会被藏起来），再往下是两列卡片行：图标、名称与一行描述、一行元信息（仓库、月下载、更新时间）和一个动作。页面收窄到 880px、搜索 560px，窗口小于 920px 时退回一列。主题与提示词模板不再占 tab——它们是 Pi 读取的文件，不是这一页安装的包。
- **已安装的包给出「使用…」**：卡片动作按安装状态切换，已安装时是主色的 **使用…**（不再是禁用的「已安装」灰色），点击后离开商店、打开一个新对话，输入框里已经放好这个插件/skill：Pi 发布了对应的 `/skill:<name>` 命令时插入该命令，否则插入一句点名它的提示；按一次发送就能开始用它。未安装仍是「安装」+ 确认 + `pi install`。安装判定读 Pi 的 `packages` 设置与本地记录，npm 名、仓库、安装源任一拼写都能对上。
- **点卡片打开详情**：整张卡片是详情面板的门（Enter / 空格亦可），面板给出完整描述、作者/仓库/npm 包名、月下载或星标、语言、许可证、更新时间、分类与标签、`pi install` 安装命令，以及 GitHub、关闭、安装/使用三个动作；安装进度与错误也在面板里就近显示，Esc、遮罩与 × 都能把它收起来。
- **新建项目之后询问是否信任这个工作区**：新建完成会弹出一道独立的选择（不是创建表单里的一个开关），三个出口：不信任、沿用设置里的默认、信任此工作区；关掉弹窗等于不作选择。每个文件夹记住自己的选择（大小写与路径归一化后按目录键保存），它决定这个项目里的 `.pi/extensions`、`.pi/settings.json`、项目 skills、MCP 服务器与 agent presets 是否加载，也决定 Pi 启动时带 `--approve` 还是 `--no-approve`；设置页的「项目安全」仍可改默认策略。信任只影响这一个文件夹，不波及同一项目的其他窗口。
- **已发送的提示词就地编辑**：铅笔不再先把分支 rewind、把 prompt 搬回输入框（点错一下就会藏掉后面整段对话），而是在气泡里打开这条消息自己的编辑器：原文、取消、发送，光标在末尾；打开期间会话不动，取消或 Esc 原样归还。发送时 `submitMessageEdit` 把会话树回退到这条消息之前，再把改好的文本作为**同一个会话**的下一轮发出；空文本在 rewind 前被拒绝，发送失败则把文本留在输入框。取回输入框那条门（连同撤销窗口）仍留给旧流程与无回答轮次的重跑。
- **新会话打开时不再退回欢迎页**：prompt 被 Pi 接受、到它作为第一条消息回到屏幕上之间有一段时间（冷启动要几秒），此前因为只看 `items.length`，这段时间会画出「新聊天」的问候，读者看着自己的消息消失又落在新聊天上，等待行、停止键与错误横幅都不在视野里。`conversationOpening` 把这一轮的运行状态并入判断，从 prompt 被接受那一刻就画 transcript。
- **设置页占满整个窗口**：设置不再是叠在会话上的对话框，而是自己的整窗页面（左侧分区、右侧内容），文件从 `SettingsDialog` 更名为 `SettingsScreen`；打开设置时侧栏与工具面板不画，关闭后回到原来的会话与面板状态。
- **标题栏**：会话自己的动作（⋯ 菜单、任务状态门）挪到名字旁边，不再和窗口按钮挤在一端；打开子代理时标题栏是 `对话标题 › 子代理名`，**没有返回箭头**——标题本身就是返回的门（可点、可键盘聚焦），子代理那一级只有名字与状态。
- **命令面板与列表**：命令行改成「名字 + 一句说明」，skill 按它自己的名字显示（不再每条都写 `skill:` 前缀），图标是字形而不是色块；方向键只滚动列表本身，不会连带滚动外面的卡片。
- **系统通知**：Windows toast 以前把应用写成 `electron.app.Pi Desktop` 并把大图标挂在左侧；现在通知使用应用自己的名字，标记只显示一次。
- **任务栏**：已经结束的后台命令保留在列表里并写清它是怎么结束的（不再完成后消失），列表在自己六行高的窗口里滚动。
- **变更图谱**：历史每次只取一页（「再往前」按页走，不再一次铺满），点一行才打开这条提交的详情，再点一次收起；没有单独的加载按钮。
- **音乐面板移除**：桌面播放器、媒体键、音乐设置与相关样式一并退场（`src/main/music.ts`、`MusicPanel`、`useMusicMediaKeys` 等 10 个文件），侧栏与设置里不再有入口。
- **内置 Pi 1.8.0**：`@earendil-works/pi-coding-agent` 从 1.6.0 升到 1.8.0，随包 CLI 一并更新。
- **工程**：新增 `tests/project-trust.test.ts`、`new-chat-opening.test.ts`、`notification-identity.test.ts`、`command-palette.test.ts`、`command-label.test.ts`、`native-tooltip.test.ts`、`reveal-scroll.test.ts`、`task-status-door.test.ts` 等；`tests/marketplace.test.ts` 补了未知分类的追加顺序；`tests/ui-regressions.mjs` 与各 wave 断言同步到新的商店、标题栏与信任弹窗。本版验证：`npm run lint` 0 error / 29 warning；`npm run typecheck` 通过；`npm run build` 通过；发布标签之后由发布工作流在干净的 runner 上跑一遍 lint / typecheck / 单元测试，并在那里打包与校验产物。

## v0.13.5 · 2026-12-07

### UX Wave 40 该看见的看见，该安静的安静

本版是一轮界面版本：补上两处「该看见的没看见」、退掉一处「不该闪的在闪」、把一条没有回答的轮次留在它自己的会话里，再把两个浮层摆回它们该在的位置——发出去的图片在气泡里显示成图片本身、运行中的呼吸圆点与图标光环一起退场、编辑一条没有回答的轮次会直接在原会话重跑、提问卡片变成输入框的上半部分、system tooltip 改成反色的标签。没有协议、会话格式或设置迁移的变化，升级不需要迁移。

- **发出去的图片显示成图片**：`MessageItem` 以前把用户消息的附件画成一个固定 24px 的图片图标，只表示「这里有个附件」，所以一条基本就是截图的 prompt 看起来像张坏图。现在附件直接用 `ImageButton` 画图（点击仍打开灯箱）：一张图按自身比例铺满气泡宽度、最高 220px（图和气泡同宽，不留空档），多张图变成 104×104 的方形缩略图，气泡 456px 上限不变，再大的截图也顶不掉文字。`Lightbox` 的 `compact` 标记分支随之删除（退回那枚图标会失败在 `tests/ux-visual-wave2.test.ts` 与 `tests/ui-regressions.mjs`），缩略图带 `loading="lazy" decoding="async"`，长会话不会一次解码全部历史图片。
- **运行中的行是文字，不是标记**：实时行原本共享一个 6px 的呼吸圆点（运行摘要、运行状态行、流式思考行），运行中的工具行还在图标背后加一圈呼吸光环；三处一起动，让整页读起来是「忙」而不是「在工作」。`LiveDot` 与光环一起退场：运行状态用文字和省略号说话，运行中的行只留图标上的 accent 墨色（静止，落定时用颜色过渡回归），异常相位保留 Hand / X / 警示 / 时钟 / 勾选图形，运行状态行对 working / writing / tool_running / retrying / compacting 不再画图标。文字脉冲与省略号保留——它们才是「还在进行」的提示。
- **提问卡片是输入框的上半部分**：`desktop_ask_user` 的卡片此前是一个盖在输入框上的抽屉——和输入框各有一条边、各自投影，中间那道接缝把它读成一个对话框。现在是 Codex 的 bottom pane：整宽、与输入框同一条边（输入框让出上边框与上方圆角），投影只挂在 `.composer-stack` 上，卡片自己没有关闭按钮（footer 的取消与 Escape 是唯一出口）；标题降到正文字号，选项是 36px 的行，选中的行用安静的灰色水洗（`--bg-active`，accent 留给发送），超过 80 个字符的提问按正文而不是粗体标题读。
- **tooltip 是唯一反色的浮层**：替换 OS `title` 的气泡以前用浮层表面加一条强边框，在浅色主题里读起来像页面上的另一张卡片。现在 `--tip-*` 一对 token 定义它的两套：浅色主题是反色纸（近黑底 #1b1b1b、白字、无可见边框、软投影），深色主题不能再反色（黑药丸在 #16181d 上会消失），所以它比 overlay 高一级（#2c3038 加 14% 白 hairline）；`forced-colors` 映射到 `Canvas` / `CanvasText`，正文路径用 `--tip-ink-muted`（旧的 `--text-secondary` 在黑色上读不清）。
- **没有回答的一轮，编辑后直接在原会话重跑**：一条 provider 在第一个 token 前就断掉、进程丢失、或应用停在一轮永远没有回答的运行上的消息，此前「编辑」只把 prompt 取回输入框：对话被清空、`rewindUndo` 也没有内容可撤销，读者唯一的路是开一个新会话——于是同一段对话变成两个 JSONL。现在这类轮次在 rewind 之后由 `editMessageFrom` 直接在**原来的会话**里重发（判据是这条用户消息之后没有任何 assistant / tool / bash 产出），并提示 *Message re-sent in this conversation*；真正有过回答的轮次保留原来的取回 + 撤销窗口。`tests/session-concurrency.test.ts` 钉住两条路径（同一会话、不出现 `rewindUndo`）。
- **输入框里的附件不再借队列的分隔带**：图片与文件附件原本复用 `.composer__queue` 的包装，于是它们在输入框上沿画出一条分隔线和下凹底色——那是「排队等待发送的消息」的样子，不是正在写的这条消息的一部分。附件改用自己的 `.composer__attachments-row`（只留内边距，没有分隔线、没有底色），队列仍保留自己的带子。
- **工程**：`tests/ui-regressions.mjs` 改为断言「附件画的是真 `<img>`、宽于图标且不超过边界、点击仍开预览」，并改为断言「没有 `.live-dot`、运行行图标没有光环、accent 墨色与文字脉冲仍在」；`tests/ux-visual-wave2.test.ts` 钉住缩略图的一段声明与「附件必须画图、不许退回标记」；`tests/ask-dock.test.ts`、`tests/hover-tip.test.ts` 覆盖新的提问卡片与 tooltip 一对 token；`tests/session-concurrency.test.ts` 覆盖死轮重跑。本版验证：`npm run lint` 0 error / 29 warning；`npm run typecheck` 通过；单元测试 **2 345 项**（2 338 通过 / 0 失败 / 7 跳过）；`npm run build` 通过；`npm run dist` 产出的 x64 包通过 `scripts/verify-package.cjs`。真实渲染器回归由 CI 执行；发布标签之后发布工作流再跑一遍 lint / typecheck / 单元测试，并在 runner 上重新打包与校验产物。

## v0.13.4 · 2026-12-07

### 性能 Wave 39：一次解析、一次格式化、一次写入

本版把「每帧都做」或「每次刷新都做」的四件事改成「发生一次只做一次」：Markdown 解析、Intl 格式化器、会话列表的路径键、记忆库的写入。二十个 perf 提交的实测读数与不变量记录在 [docs/performance-baseline.md](docs/performance-baseline.md)；没有协议、会话格式或设置迁移的变化，升级不需要迁移。发布前做了一轮完整 code review，修掉的问题列在本节末尾。

- **一条回复只解析一次 Markdown**：`react-markdown` 在每次 render 里新建 processor 并重解析整篇文档，所以重开的 400 轮会话付 400 次解析，会话内搜索每敲一个键再付一次。`lib/markdown-render.ts` 接管这条流水线（`remark-parse` → 插件 → `remark-rehype` → raw HTML/URL 处理 → `hast-util-to-jsx-runtime`），每个插件集一个 processor，hast 树按（插件集，文本）缓存，且缓存的是**变换后**的树（无 raw 节点、URL 已净化，二次处理幂等）。400 条回复：首次 330 ms / 400 次解析，重挂载 **117 ms / 0 次解析**（`react-markdown` 同场 318 ms / 400 次解析）；真实应用里 400 轮重挂载的长任务 **331–403 ms → 128–150 ms**。手机端改走同一条门（`PHONE_COMPONENTS` 提到模块常量），400 条回复重渲染 489–715 ms/401 次解析 → **20–106 ms/0 次解析**，且 6 篇语料与旧管线逐字节一致。
- **所有时钟、日期与分组数字共用一个格式化器**：`toLocale*` 每次调用都会构造一个 `Intl` 实例（Windows 上约 0.3 ms），一条 transcript 一次重渲染要格式化几百个值。`lib/intl.ts` 按 locale 与形状各留一个实例：607 个值 **164.7 ms → 4.5 ms**（3 个格式化器），400 轮重挂载 1 061 ms → 699–791 ms。同一轮扫出一个真实缺陷：`Intl.DateTimeFormat(locale, {})` 只有日期、与 `toLocaleString()` 不同，定时任务的「什么时候跑」曾因此丢时间——现在几个默认形状把字段写全，单测与 `toLocale*` 对读。`scripts/lint.mjs` 从此拒绝在 `lib/intl.ts` 之外手写 `new Intl.*` 或 `toLocale*String`。
- **会话列表按目录取键，不再逐文件格式化路径**：每轮落定后的刷新里，每条会话都要自己的 canonical key，`canonicalKnownPath` 会对整条路径 resolve/parse/归一化——6 000 个文件 54.2 ms——而每个项目目录还要一次 `realpath`。文件是已枚举目录的子项，所以目录的 canonical 形式只算一次、每个文件只是一次 join 加大小写折叠；目录本身也不必 `realpath`：名字来自会话根自己的 `readdir`，dirent 说 `isDirectory()` 的就是真目录（链接不是）。链接仍走完整检查。6 000 条会话的刷新 **128.5 ms → 57.8 ms**，路径格式化 6 000 → 10，目录 realpath 10 → 0（门禁在回退时报 “a cold listing formatted 303 paths”）。
- **手机端：一次列出所有项目，burst 只写一次缓存**：`/api/home` 与 `/api/activity` 一次回答 24 个项目的会话，原本逐个项目调列表，每个都付列表的固定成本，实测 **508–545 ms → 151–183 ms**（同样的 1 440 行，一次列举代替 24 次）。项目的读路由（项目页、`/api/session`、每次 reconnect）改为从保留的列表回答（同一个 60 s 界；目录枚举仍在，所以别的 Pi 进程新建/删除的会话仍能被发现）。流式回答的离线 transcript 缓存从「每帧写一次」改为「一个 burst 写一次」：60 帧 **27–37 ms → 0.4 ms**、写入 8.3 MB → 138 KB；超上限的会话从 79.91 ms → 1.16 ms 且不再序列化。
- **记忆库只写变化**：多数轮次没有可记的内容，却仍重写 72 KB 的 `memories.json` 与摘要，并且每次写入都 `mkdir` 一遍。现在空合并直接返回（一个轮次写 1 个文件、0 次建目录，此前 3 个文件、7 次 `mkdir`），目录每进程只建一次（遇 `ENOENT` 忘掉证明、重建、重试）；学习记录与记忆列表改成紧凑 JSON，一轮落定省下 84 KB 缩进（289 → 205 KB、76 → 59 KB）；抽取的提交与版本标记合并进同一个锁事务，205 KB 的记录一轮只解析一次（26 ms → 18–24 ms）；改写自己的 note 时不再列举 rollout 目录（省掉一次 readdir 加约 200 次 stat）。
- **Load all 每帧走 40 轮，而不是每两帧 20 轮**：一次 400 轮的 commit 会冻住约 457 ms，所以它按页走；一步的成本主要是固定的一帧加已挂载行的重建。400 轮 **835–838 ms → 448–465 ms**，800 轮 **1 963–1 987 ms → 1 058–1 175 ms**，两次都没有超过 50 ms 的长任务。
- **子代理更新只重建变化的行**：运行中子任务每次更新都带一份重新解析的 `messages`，整条 transcript 于是每行都是新对象、`buildTurns` 从第一处不同开始全量重建。复用规则移到 `lib/reuse-items.ts` 供桌面与手机共用：一次更新在 240 行、60 轮的子任务上保留 239 行与 59 轮、只重建 1 轮；40 次更新重建 99 轮，而此前是 2 400 轮。
- **指针掠过 tooltip 宿主不再强制排版**：`getClientRects()` 在 pointermove 里触发同步 reflow（实测中位 0.8 ms、尾部 3.1 ms），现在只读 `isConnected`；「宿主是否还在」交给每帧一次、合并到单个 rAF 的 MutationObserver，它同时观察 class/style/hidden，所以被属性隐藏的宿主仍会在一帧内收起气泡。
- **发布前的 code review 修复**：`aborting` 在 `agent_settled` 时清除（停止一轮后，下一次输入前的权限对话框与扩展对话框不再被静默拒绝）；lint 的格式化器规则报告文件内**每一处**而不是第一处；会话目录名只在大小写不敏感的文件系统上折叠；手机快照窗口滑动时，复用行要求 `order` 一致；Service Worker 只把成功响应当作应用外壳缓存（远程访问关闭时的错误页不会再被离线启动读到）；发布流程不再为 draft/prerelease 改写 README 下载链接，推送 README 前 rebase 并重试（发布作业要跑十来分钟，默认分支可能已前进）；`package-lock.json` 补齐 8 个新增直接依赖（此前锁文件根清单与 `package.json` 不一致，`npm ci` 靠传递依赖凑巧通过）。有一个 P2 留到下一版：切换目标模式后，已落定的轮次因为 memo 不比较 `goalRound` 而保留旧摘要；直接补这个比较会让目标结束后（扩展把模式切回 `default`）的历史目标轮改读「Worked for」，与「目标轮读 Elapsed」的约定冲突——正确做法是让摘要看「这一轮是不是目标轮」而不是当前模式，改动面比本版合适。
- **工程**：新增 `scripts/perf/markdown-cache.mjs`、`format-clock.mjs`、`memory-store.mjs`、`remote-render.mjs`、`remote-cache.mjs`、`subagent-projection.mjs` 与 `tests/markdown-render.test.ts`、`remote-storage-cache.test.ts`、`hover-tip.test.ts` 等；`tests/markdown-render.test.ts` 用 13 篇语料逐元素对比 `react-markdown` 的输出。本版验证：`npm run lint` 0 error / 29 warning；`npm run typecheck` 通过；单元测试 2 344 项（2 337 通过 / 0 失败 / 7 跳过）；`npm run build` 通过；`npm run dist` 产出的 x64 包通过 `scripts/verify-package.cjs`（asar 版本 0.13.4、renderer 211 个文件、remote 14 个文件、21 995 个 asar 条目）。真实渲染器回归与性能门禁由 CI 执行。

## v0.13.3 · 2026-12-05

### UX Wave 38 目标模式每轮只报「已用时」

目标模式里，没有用户消息而自动开始的一轮会在计时前写一句 *Continued automatically* 或 *Resumed goal*（「已自动继续」/「已恢复目标」），后面再接同一个时长——于是同一个目标的多轮读起来像两类事件，而且那句话描述的是「这一轮怎么开始的」，不是「这一轮花了多久」。

- **每轮统一一个读数**：所有目标轮次（包括首轮与自动续跑）的摘要都读作 **已用时 N 秒**（英文 `Elapsed`），时长仍在旁边按 秒/分/时 自动格式化；不再出现续跑标语，也不再有一轮写「用时」、另一轮写别的话。
- **清掉旧词条**：`Resumed goal` / `Continued automatically` 两条翻译与组件分支一并删除，防止它们再被别处引用。
- **实测**：`node tests/run.mjs --only=goal-elapsed-row` 通过；`tests/ui-regressions.mjs` 在真实渲染器里读到手动恢复轮次的标签为 `Elapsed`，并断言页面上不再出现任一旧标语。
- **工程**：新增 `tests/goal-elapsed-row-wave38.test.ts`，登记到 `tests/run.mjs`。本版验证：typecheck 通过、lint 0 error / 29 warning、2 313 项单元测试、`npm run build`、`npm run test:ui` 89 / 89 通过。

本版把「界面上的每一块面、每一条动作」都补上了可发现性与键盘入口，并把一路审计插件市场得来的文案与错误处理修齐。二十个 wave 的细节保留在下面各节；没有协议、会话格式或设置迁移的变化，升级不需要迁移。

- **快捷键覆盖全部页面与侧表面**：工具栏 `Ctrl+J`、任务状态栏 `Ctrl+Alt+T`、评审页 `Ctrl+Alt+R`、图片/集群 `Ctrl+Alt+I` / `Ctrl+Alt+S`、定时任务/插件市场 `Ctrl+Shift+S` / `Ctrl+Shift+M`，以及变更/项目文件/浏览器/音乐四条页面键；快捷键列表、设置页、启动器、View 菜单、面板起始卡片与页签 tooltip 都显示读者自己的绑定。
- **View 菜单成为所有页面的索引并分成四组**（侧表面 / 面板页 / 桌面页 / 会话工具，3 / 9 / 2 / 3），启动器同时列出两块桌面页并标出按键。
- **插件市场**：创建流程端到端可用（三种模式各自的表单、自定义脚手架路径、同名拒绝），菜单承诺改为真实落点（agent 目录），成功 toast 带 **Open** 打开脚手架，安装确认框显示将信任的确切来源（`npm:…` / `git:github.com/…`）、限流横幅改成可行动的建议（「等一分钟再试」），Manage 空列表给出 **Browse the marketplace**，错误横幅不再泄露 Electron IPC 包装。
- **工程**：`errorText`/`errorTextOr` 统一所有 catch 值的屏幕文字；新增二十余个测试文件，`npm test` 到 2 312 项；AGENTS.md 与 CHANGELOG 记录每条规则和实测读数。

### UX Wave 37 创建成功的提示能带你去看文件

自定义创建成功后的 toast 已经打印了脚手架的绝对路径，但一张会消失的卡片里只有路径、没有门——读者看到 `…\.pi\agent\extensions\probe-plugin.ts` 却只能自己去文件管理器里找。

- **Toast 带 Open 动作**：页面内 toast 增加可选 `openPath`；自定义创建把脚手架路径传进去，toast 渲染 **Open** 按钮，调用 `window.pi.shell.openPath` 打开该文件；失败时用翻译后的错误提示替换。应用级 `AppToast` 本就有 `openPath`，页面内这份现在也有了同样的能力。
- **实测**：`output/audit/check-create-resource.mjs` 读到 toast 为 `Created <path> Open`，按钮 aria-label 为 *Open the created file*；同名二次创建仍被拒绝。
- **工程**：新增 `tests/create-toast-open-wave37.test.ts`（标记、CSS 钩子、两条翻译），登记到 `tests/run.mjs`。本版验证：typecheck 通过、lint 0 error / 29 warning、2 312 项单元测试（2 305 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过。

### UX Wave 36 安装确认框说清楚要信任什么

审计 npm / GitHub 安装模式（中文界面、隔离 profile）：确认框完整翻译（标题 `安装 left-pad？`、正文中文、按钮 `取消 / 安装`），Cancel 只关掉确认框、Create 对话框仍在、没有开始安装——行为正确。但确认框只显示**名字**，不显示将要获取的来源；读者在决定是否信任第三方代码时，最需要看到的恰恰是来源。

- **两扇门都带上来源**：市场卡片用条目自己的 `install`（`npm:…` / `git:github.com/…`）；Create 对话框按模式生成 `npm:<name>` 或 `git:github.com/<owner/repo>`，作为 `ConfirmDialog` 的 detail 行。
- **实测**：`output/audit/check-install-confirm.mjs` 读到 `detail: "npm:left-pad"`，其余中文文案与按钮不变；Cancel 后 Create 对话框仍在（`createDialogStillOpen: true`）。
- **工程**：新增 `tests/install-confirm-source-wave36.test.ts`（两处接线），登记到 `tests/run.mjs`。本版验证：typecheck 通过、lint 0 error / 29 warning、2 311 项单元测试（2 304 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过。

### UX Wave 35 Create 菜单承诺的位置与代码一致

本轮把 Create 流程完整跑了一遍（隔离 profile、真实渲染器）：选择三种模式都会打开对应表单；自定义创建后 toast 给出 `…\.pi\agent\extensions\probe-plugin.ts` 路径、对话框关闭；再次用同名创建被拒绝（`Plugin "probe-plugin" already exists.`）——流程本身没有缺陷。

但菜单文案与代码不一致：自定义项写着 *Create a plugin or skill in this project*，而 `createResource` 实际写入 **Pi agent 目录**（`agentDir/extensions` 或 `agentDir/skills`），属于用户级文件，不是项目文件。

- **文案改为** *Create a plugin or skill in this app's agent folder*（中文「在应用的 agent 目录中创建插件或技能。」），与主进程的落点一致。
- **实测**：`output/audit/check-create-tabs.mjs` 读到三条菜单描述（自定义项为新文案），并确认每个模式打开自己的标签页（自定义 = 两个输入 + 文本域；npm / GitHub = 一个输入）。
- **工程**：新增 `tests/create-copy-wave35.test.ts`（文案、翻译与 `createResource` 的落点互证），登记到 `tests/run.mjs`。本版验证：typecheck 通过、lint 0 error / 29 warning、2 310 项单元测试（2 303 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过。

### UX Wave 34 空的 Manage 列表给出下一步

审计插件市场的 Manage 视图（真实渲染器、隔离 profile）：Back to marketplace、Refresh、Plugins/Skills/MCP/Subagent 四个筛选与计数都在；但「没有安装任何插件」只是页面上的一句话，唯一能做的是点顶部返回。空状态应该在读者看的地方给出下一步。

- **空状态带操作**：插件与技能两个空区块各加一个 **Browse the marketplace** 按钮，调用页面自己的 `onBack`，直接回到目录。
- **实测**：`output/audit/check-marketplace-manage.mjs` 读到 `No plugins are installed.Browse the marketplace`、按钮存在，点击后回到市场（`returnedToMarketplace: true`）；同时确认 Back to marketplace、Refresh 与四个筛选均在。
- **工程**：新增 `tests/manage-empty-wave34.test.ts`（标记与翻译），登记到 `tests/run.mjs`。本版验证：typecheck 通过、lint 0 error / 29 warning、2 309 项单元测试（2 302 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过。

### UX Wave 33 被限流时，横幅告诉读者该做什么

上一轮把横幅从 IPC 包装里救出来，它现在读作 *The Pi package catalog answered HTTP 403.* ——准确，但没用：Retry 就在旁边，读者需要知道的是「等一分钟再试」。本轮审计市场页时这条恰好被真实限流复现。

- **`describeMarketplaceError`**（[marketplace-error.ts](src/renderer/src/lib/marketplace-error.ts)）把 403 / 429 映射为 *The package catalog is rate-limiting requests. Try again in a minute.*（含中文翻译），其它失败保留自己的原因。
- **两条失败路径都走它**：页面级错误横幅与「加载更多」的 toast；卡片仍保留已加载内容（限流时 46 张）。
- **实测**：`output/audit/check-marketplace-search.mjs` 在真实限流下读到 46 张卡片 + 友好横幅（`The package catalog is rate-limiting requests. Try again in a minute.Retry`）。
- **工程**：新增 `tests/marketplace-rate-limit-wave33.test.ts`（映射、翻译、两条接线），登记到 `tests/run.mjs`。本版验证：typecheck 通过、lint 0 error / 29 warning、2 308 项单元测试（2 301 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过。

### UX Wave 32 所有报错都走同一条「值变文字」规则

上一轮修好了市场横幅里的 IPC 包装泄漏，但同样的手写转换散落在二十多处：设置页、定时任务、终端、toast、Provider 卡片、更新器——每一处在跨桥失败时都会把 `Error invoking remote method '…':` 读给用户。

- **`errorText(cause)` 与 `errorTextOr(cause, fallback)`** 进入 [ipc-error.ts](src/renderer/src/lib/ipc-error.ts)：前者是「任意 catch 值 → 屏幕文字」的唯一转换（Error 取 message，其它取 String，随后剥掉 IPC 包装）；后者供设置页用翻译文案兜底，同时保留「非 Error 用 fallback」的原语义。
- **统一替换**：`App`、`AppToast`、`useAppStore`、`useProviders`、`app-update`、`Marketplace`、`MemorySettings`、`ResourceManager`、`SettingsDialog`、`TerminalPanel`、`ScheduledTasksDialog`、`EditProjectDialog`、`CommitDialog`、`ImChannelSettings`、`RemoteAccessSettings` 全部改走 helper；Compaction 分类器继续复用 `unwrapIpcError`。
- **实测**：`output/audit/check-marketplace-search.mjs` 仍读到限流横幅为纯原因文本；`tests/ipc-error-wave31.test.ts` 新增 `errorText`/`errorTextOr` 行为断言，并**扫描整个 `src/renderer/src`**，除 `ipc-error.ts` 外任何文件再出现手写转换即失败。
- **工程**：typecheck 通过、lint 0 error / 29 warning、2 306 项单元测试（2 299 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过。

### UX Wave 31 出错时的横幅只读原因，不读通道

审计插件市场页时（真实渲染器、隔离 profile）发现：首次加载 46 张卡片正常；随后一次筛选请求被 GitHub 限流，页面保留了旧卡片并在横幅里显示——**但原文把 Electron 的 IPC 包装也读了出来**：`Error invoking remote method 'marketplace:piCatalog': Error: The Pi package catalog answered HTTP 403.`

- **一个共享的 `unwrapIpcError`**（`lib/ipc-error.ts`）：剥掉 `Error invoking remote method '…':` 与随后的 `Error:` 前缀（最多四轮），让读者看到真正的原因。Compaction 分类器原本私藏同一套正则，改为复用该 helper。
- **市场横幅**改用该 helper：限流时仍保留已加载的卡片，横幅读作 *The Pi package catalog answered HTTP 403.* 并带 Retry。
- **实测**：`output/audit/check-marketplace-search.mjs` 在限流后读到 `cards: 46`、banner 为上面的纯原因文本（旧版本带完整 IPC 前缀）。
- **工程**：新增 `tests/ipc-error-wave31.test.ts`（helper、横幅接线、分类器复用），登记到 `tests/run.mjs`。本版验证：typecheck 通过、lint 0 error / 29 warning、2 304 项单元测试（2 297 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过。

### UX Wave 30 快捷键列表打开即可搜索

`Ctrl+/` 的快捷键弹窗几乎总是用来查东西，但搜索框要按 Tab 才进得去——弹窗打开后键盘焦点落在别处，读者得先摸一次 Tab。

- **打开即聚焦搜索框**：`ShortcutsList` 在 mount 的下一帧把焦点交给搜索框（等弹窗自身的焦点安置完成），且只在 `searchable` 时执行——设置页内嵌的那份不抢页面焦点。
- **Escape 清空但不关闭**，焦点留在搜索框；空状态的 Clear 同样把焦点还回去。
- **实测**：`output/audit/check-shortcut-focus.mjs` 中 `Ctrl+/` 打开后 active element 即搜索框，输入 `tools panel` 把 42 行过滤到 1 行，Escape 恢复 42 行且焦点未丢（`escapeClearedAndKeptFocus: true`）。
- **工程**：新增 `tests/shortcut-search-focus-wave30.test.ts`（聚焦 effect 与清空路径），登记到 `tests/run.mjs`。本版验证：typecheck 通过、lint 0 error / 29 warning、2 301 项单元测试（2 294 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过。

### UX Wave 29 视图菜单读成四组，而不是十九条

上一轮把每个页面都放进 View 菜单后，它成了十九行的长列表——能找，但要一行行扫。分隔线现在把它切成四组：

- **侧表面**（侧栏、工具栏、任务面板）→ **面板页**（侧聊、变更、评审、项目文件、浏览器、图片、集群、音乐、终端）→ **桌面页**（定时任务、插件市场）→ **会话工具**（会话树、搜索会话、压缩）。
- 终端归入页面组（它就是一个打开的页面）；Compact 与会话树、搜索同组，不再孤零零占一段。分组只动顺序与分隔线，十七行的动作、快捷键与 disabled 规则不变。
- **实测**：`output/audit/check-menu-groups.mjs` 读到 3 条分隔线、组大小 `3 / 9 / 2 / 3`：`Hide sidebar` 起头、`Terminal` 收页面组、`Scheduled tasks` 在第二条分隔线后、`Compact` 收尾。
- **工程**：扩展 `tests/menu-toggles-wave21.test.ts`（顺序、分隔线、Compact 归属）。本版验证：typecheck 通过、lint 0 error / 29 warning、2 300 项单元测试（2 293 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过。

### UX Wave 28 Review 页有了自己的键，面板再无空位

上一轮面板卡片只剩 Review 一个空位——它是唯一没有 chord 的页面。越过它，「每块页面都有自己的键」这句话才完整。

- **`Ctrl+Alt+R` 打开评审页**：进入唯一 `SHORTCUTS` 表（快捷键弹窗与设置页可见），keydown effect 调用 `openReview`，View 菜单新增 *Review* 行（与 *Review changes* 并列），并加入 `PAGE_SHORTCUT` 映射，使面板 Review 卡片与页签 tooltip 都显示键。
- **实测**：`output/audit/check-review-chord.mjs` 按下 chord 后 `data-view="review"`；Review 卡片读到 `Ctrl+Alt+R`；把 binding 改为 `Ctrl+Alt+G` 后，卡片与 View 菜单行都变为 `Ctrl+Alt+G`（`reboundFollowsBinding: true`）。
- **工程**：扩展 `tests/panel-chords-wave27.test.ts`、`tests/page-chords-wave22.test.ts`、`tests/menu-toggles-wave21.test.ts`，并修正 `tests/desk-chords-wave24.test.ts` 中 keydown 依赖顺序的断言（新 opener 插在其间）；README 与使用指南快捷键表同步。本版验证：typecheck 通过、lint 0 error / 29 warning、2 299 项单元测试（2 292 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过。

### UX Wave 27 面板卡片与页签也报出各自的键

面板起始页此前只有「侧聊」「终端」两张卡片带快捷键；后来拿到 chord 的六个页面（变更、项目文件、浏览器、音乐、图片、集群）在卡片上仍没有键。读者在选页面的地方，恰恰最该看到键。

- **一张 view→shortcut 映射**：`ToolPanel.tsx` 的 `PAGE_SHORTCUT` 同时供起始页卡片（`keysFor` 读读者绑定）与已打开页签的 tooltip（`withChordHint`）使用；Review 没有 chord，卡片保持安静。
- **实测**：`output/audit/check-panel-page-chords.mjs` 读到八张卡片的键：`Ctrl+Shift+E`、`Ctrl+Alt+B`、`Ctrl+Shift+R`、`Ctrl+Alt+S`、`Ctrl+Alt+I`、`Ctrl+Alt+M`、`Ctrl+Shift+L`、`` Ctrl+` ``；把文件页改为 `Ctrl+Shift+Y` 后，Files 卡片与页签标题（`Browse the project files (Ctrl + Shift + Y)`）同步跟随。
- **工程**：新增 `tests/panel-chords-wave27.test.ts`（映射与两处调用），登记到 `tests/run.mjs`。本版验证：typecheck 通过、lint 0 error / 29 warning、2 298 项单元测试（2 291 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过。

### UX Wave 26 视图菜单成为所有页面的索引

上一轮补了桌面页的 chord，但 View 菜单仍只列 Review changes / Project files / Browser / Music；Images、Swarm、定时任务、插件市场只能靠 chord 或调色板找到，菜单里看不见。

- **四条新行**：Images（`Ctrl+Alt+I`）、Swarm（`Ctrl+Alt+S`）、Scheduled tasks（`Ctrl+Shift+S`）、Plugin and skill marketplace（`Ctrl+Shift+M`），全部带 chord 列，并调用与其它入口相同的 opener（`openImages` / `openSwarm` / `openScheduledTasks` / `openMarketplace`）。
- **实测**：`output/audit/check-menu-toggles.mjs` 打开 View 菜单读到 16 行，其中 `Images Ctrl+Alt+I`、`Swarm Ctrl+Alt+S`、`Scheduled tasks Ctrl+Shift+S`、`Plugin and skill marketplace Ctrl+Shift+M`；点击 Images 行后 `data-view="images"`（`imagesOpened: true`）。
- **工程**：扩展 `tests/menu-toggles-wave21.test.ts`（新行、props 类型、App 接线）。本版验证：typecheck 通过、lint 0 error / 29 warning、2 297 项单元测试（2 290 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过。

### UX Wave 25 启动器列出两块桌面页并标出按键

上一版给定时任务与插件市场配了 chord，但启动器里只有市场一条，且不显示按键；定时任务在调色板里根本搜不到。

- **两条并列的 View 动作**：Plugin and skill marketplace、Scheduled tasks，各自用 `hint: chordOf(...)` 显示绑定；定时任务通过新增的 `shell.openScheduledTasks`（幂等打开，而非 toggle——在调色板里选中一条动作意味着「去那里」）。
- **实测**：`output/audit/check-launcher-desk.mjs` 打开启动器输入查询，读到两行提示分别为 `Ctrl+Shift+S`、`Ctrl+Shift+M`，点击后 `deskPage` 分别变为 `scheduled`、`marketplace`。
- **工程**：扩展 `tests/desk-chords-wave24.test.ts`（启动器行、提示、shell 字段与依赖）。本版验证：typecheck 通过、lint 0 error / 29 warning、2 296 项单元测试（2 289 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过。

### UX Wave 24 两块桌面页有了开合键

定时任务与插件市场不在面板里，它们的唯一入口是侧栏底部两个按钮——键盘读者没有直达方式。而且这次先做了一次端到端审计：真实渲染器从「新建任务」填写标题与提示、点击创建，任务出现在列表与 `scheduledTasks.list()` 中，删除后两处都消失（`check-scheduled-create.mjs`：`pageOpened/listedInPage/persisted/removed/goneAfterRemove` 全为 true），流程本身没有发现缺陷。

- **两条 chord**：`Ctrl+Shift+S` 开合定时任务、`Ctrl+Shift+M` 开合插件市场；进入唯一 `SHORTCUTS` 表（快捷键弹窗与设置页可见），并调用与侧栏按钮相同的 toggle（`toggleScheduledTasks` / `toggleMarketplace`）——再按一次即关闭，避免「只能开、不能用键盘回」的半扇门。
- **侧栏提示**：底部两个按钮的 tooltip 通过 `withChordHint` 显示读者自己的绑定。
- **实测**：`output/audit/check-desk-chords.mjs` 读到 `Scheduled tasks (Ctrl + Shift + S)`、`Plugins & skills (Ctrl + Shift + M)`，两页各自打开后关闭（`deskPage` 回到 `null`）。
- **工程**：新增 `tests/desk-chords-wave24.test.ts`（绑定、toggle、侧栏提示），登记到 `tests/run.mjs`；`tests/ui-regressions.mjs` 改为按侧栏行（`.sidebar__scheduled-entry button`）定位定时任务入口——标题现在带 chord，按精确 title 查找会静默点空（本轮就是这样发现并修好的）。README 与使用指南快捷键表同步。本版验证：typecheck 通过、lint 0 error / 29 warning、2 295 项单元测试（2 288 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过。

### UX Wave 23 图片页与集群页也有了快捷键

上一版补齐了 View 菜单的四页，但面板条上还剩图片与集群两页只能靠点按。

- **两条 chord**：`Ctrl+Alt+I` 图片页、`Ctrl+Alt+S` 集群页；进入唯一 `SHORTCUTS` 表，keydown effect 调用 `openImages` / `openSwarm`（均已列入依赖）。
- **至此每块面板页都有自己的键**：侧聊 `Ctrl+Shift+L`、终端 `Ctrl+\``、变更 `Ctrl+Shift+R`、项目文件 `Ctrl+Shift+E`、浏览器 `Ctrl+Alt+B`、音乐 `Ctrl+Alt+M`、图片 `Ctrl+Alt+I`、集群 `Ctrl+Alt+S`。
- **实测**：[check-page-chords.mjs](output/audit/check-page-chords.mjs) 扩展为六页，逐个读取 `data-view`，六次全部命中。
- **工程**：扩展 `tests/page-chords-wave22.test.ts`；README 与使用指南快捷键表同步。本版验证：typecheck 通过、lint 0 error / 29 warning、2 293 项单元测试（2 286 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过。

### UX Wave 22 视图菜单的四个页面有了快捷键

View 菜单里还有四行没有键——变更文件、项目文件、浏览器、音乐；打开它们只能靠菜单、启动器或面板页签，键盘读者没有一路直达。

- **四条 chord**：`Ctrl+Shift+R` 变更文件页、`Ctrl+Shift+E` 项目文件页、`Ctrl+Alt+B` 浏览器页、`Ctrl+Alt+M` 音乐页。全部进入唯一 `SHORTCUTS` 表（快捷键弹窗与设置页可见），并在 keydown effect 中调用对应 opener（`openChanges` / `openFiles` / `openBrowser` / `openMusic`，均已列入依赖）。View 菜单对应行右列显示绑定。
- **实测**：`output/audit/check-page-chords.mjs` 逐个按下 chord，读取面板自己的 `data-view`：`files` / `changes` / `browser` / `music` 四次都命中。
- **工程**：新增 `tests/page-chords-wave22.test.ts`（绑定、处理器、菜单提示），登记到 `tests/run.mjs`；README 与使用指南快捷键表同步。本版验证：typecheck 通过、lint 0 error / 29 warning、2 293 项单元测试（2 286 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过。

### UX Wave 21 视图菜单列出三块侧表面

菜单里的 View 早已给侧栏写了 `Ctrl+B`、终端写了 `Ctrl+``，但**工具栏在这一版之前根本没有菜单项**，任务面板的条目也不显示快捷键——读者只能在角落按钮和启动器之间寻找。

- **三条相邻的开关**：显示/隐藏侧栏、显示/隐藏工具栏、显示/隐藏任务面板，各自在菜单右列显示读者自己的绑定；三者调用与角落按钮相同的 handler（`togglePanelFromCorner`、`toggleTaskPanel`），标签随状态翻转（工具栏打开且未被最大化遮挡时显示 Hide）。
- **实测**：`output/audit/check-menu-toggles.mjs` 打开 View 菜单读到 `Hide sidebar Ctrl+B`、`Show tools panel Ctrl+J`、`Hide task panel Ctrl+Alt+T`；点击工具栏条目后面板打开，同一行变为 `Hide tools panel Ctrl+J`。
- **工程**：新增 `tests/menu-toggles-wave21.test.ts`（菜单条目、chord、shell 接线），登记到 `tests/run.mjs`。本版验证：typecheck 通过、lint 0 error / 29 warning、2 291 项单元测试（2 284 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过。

### UX Wave 20 侧栏按钮也报出自己的快捷键

上一版只给工具栏/任务栏角落按钮加了 chord 提示。侧栏里最常用的两个门——新聊天与设置——悬停时仍不显示快捷键。

- **一个共享帮助函数**：`withChordHint(label, id, bindings)` 进入 [shortcuts.ts](src/renderer/src/lib/shortcuts.ts)，内部用 `keysFor` + `formatChord`，无绑定时返回纯动作名；`App` 的 `withChord` 改为委托它，不再保留第二份实现。
- **侧栏接入**：两处「新聊天」按钮（平铺视图与无项目分组）与底部「设置」按钮的 tooltip 都带上读者自己的绑定；`aria-label` 仍是纯动作名。
- **实测**：`output/audit/check-sidebar-chords.mjs` 读到 `New chat (Ctrl + N)`（aria-label 为 `New chat`）、`Settings (Ctrl + ,)`；通过设置把新聊天改为 `Ctrl+Shift+N` 后，侧栏提示变为 `New chat (Ctrl + Shift + N)`（`reboundFollowsBinding: true`）。
- **工程**：扩展 `tests/tooltip-chords-wave19.test.ts`（共享帮助函数的纯函数行为 + 侧栏接线），登记不变。本版验证：typecheck 通过、lint 0 error / 29 warning、2 290 项单元测试（2 283 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过。

### UX Wave 19 按钮提示里写着它的快捷键

上一版给工具栏与任务状态栏配了 chord，但角落按钮的提示还只写「显示工具栏」。读者把指针悬停在按钮上时，最想知道的就是「有没有快捷键」。

- **提示追加绑定键**：`App` 的 `withChord(label, id)` 用 `keysFor(id, shortcutBindings)` + `formatChord` 生成提示，所以**读者自定义过的绑定**会显示出来，而不是表里的默认值；无绑定时只显示动作名。已应用到工具栏角落按钮、任务状态栏按钮。
- **可访问名称保持干净**：`aria-label` 仍是纯动作名，chord 只作为 tooltip 细节——读屏软件不该把按键读成控件用途的一部分。
- **实测**：`output/audit/check-tooltip-chords.mjs` 读到 `Show tools panel (Ctrl + J)`、`Hide task status (Ctrl + Alt + T)`；通过设置把工具栏快捷键改为 `Ctrl+Shift+J` 后，同一按钮的提示变为 `Show tools panel (Ctrl + Shift + J)`，aria-label 不变。
- **工程**：新增 `tests/tooltip-chords-wave19.test.ts`（帮助函数与两处调用），登记到 `tests/run.mjs`。本版验证：typecheck 通过、lint 0 error / 29 warning、2 289 项单元测试（2 282 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过。

### UX Wave 18 两侧表面有了快捷键

上一版把工具栏与任务状态栏放进启动器，但角落按钮和启动器仍是仅有的门；键盘读者要开合它们还是得打开启动器再搜索。这一版给两侧各配了一个 chord。

- **`Ctrl+J` 开合工具栏、`Ctrl+Alt+T` 开合任务状态栏**：两条 chord 进入唯一 `SHORTCUTS` 表（快捷键弹窗与设置页自动显示），并调用与角落按钮、启动器命令**完全相同的 handler**（`togglePanelFromCorner`、`toggleTaskPanel`）——一扇门，三种手势。keydown effect 的依赖数组补上两个 toggle，避免闭包捕获旧状态。
- **可发现**：README 与使用指南的快捷键表同步。
- **实测**：`output/audit/check-panel-chords.mjs` 在有内容的会话上各按两次：工具栏打开后关闭；任务状态栏隐藏后恢复。
- **工程**：新增 `tests/shortcuts-panels-wave18.test.ts`（chord 绑定、中文标签、App 接线与依赖），登记到 `tests/run.mjs`。本版验证：typecheck 通过、lint 0 error / 29 warning、2 288 项单元测试（2 281 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过。

### UX Wave 17 启动器也能开合两侧

工具面板原本只有右下角切换按钮这一个门，任务栏只有标题栏里的小按钮，两者都没有快捷键。键盘读者（或不想找角落按钮的人）没有办法开合它们。

- **两条启动器命令**：显示/隐藏工具栏、显示/隐藏任务状态；它们调用与角落按钮**同一批 handler**（`togglePanelFromCorner`、`toggleTaskPanel`），因此两扇门对「打开」的定义不会漂移。
- **标题随状态翻转**：命令文字由 `panelOpen` / `railOpen` 决定（显示↔隐藏）。任务栏在会话没有内容、或由桌面页占据主舞台时不出现，对应命令也会被过滤掉（`railAvailable = hasItems && !deskPage`）。
- **实测**：`output/audit/check-launcher-panels.mjs` 用一个有内容的会话验证：启动器显示工具栏 → `data-drawer="open"` 且面板出现；再次执行 → 面板关闭；任务栏初始打开，执行隐藏后 `data-open` 消失，再执行显示后恢复；每一步标题都正确显示 Show/Hide。
- **工程**：新增 `tests/launcher-panels-wave17.test.ts`（shell 字段、命令、门控），登记到 `tests/run.mjs`。本版验证：typecheck 通过、lint 0 error / 29 warning、2 286 项单元测试（2 279 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过。

### UX Wave 16 启动器补上刚学会的路

第 5、7 轮加的「键盘走遍会话 / 面板页」以及项目行的「在文件管理器中显示」，此前只存在于快捷键表与侧栏悬停里。这一版把启动器缺的几条路补上。

- **上一 / 下一个会话**：两条命令带着实际绑定的 chord（`Ctrl+Alt+↓` / `Ctrl+Alt+↑`）作为提示，执行时派发与 chord 相同的 `pi:step-conversation` 事件；只有存在多个会话时才出现（单会话会绕回自己，没有意义）。
- **显示项目文件夹 / 复制项目路径**：项目组新增两条命令，前者调用 `shell.openInExplorer`，后者把当前项目路径写入剪贴板（剪贴板不可用时沿用既有 toast）；没有打开项目时不出现。
- **实测**：`output/audit/check-launcher-actions.mjs` 用两个真实会话验证：启动器搜索并执行「下一个会话」后视图切换、再执行「上一个会话」回到原会话；行内提示显示 `Ctrl+Alt+↓`；「复制项目路径」执行后没有错误 toast；「显示项目文件夹」在列表中可见（未点击，避免测试时真的弹出资源管理器）。
- **工程**：新增 `tests/launcher-actions-wave16.test.ts`（命令 id、方向、chord 提示、门控与中文翻译），登记到 `tests/run.mjs`。本版验证：typecheck 通过、lint 0 error / 29 warning、2 284 项单元测试（2 277 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过。

### UX Wave 15 差异页也记得你读到哪个文件

Wave 11 让 Files 页记住打开的预览与滚动位置；同样的问题存在于「文件更改」页：未提交的 git 改动由 `ReviewView` 的 fallback 列出，选中的文件只存在组件 state 里——切到终端页再回来，视图会退回列表里的第一个文件。

- **选中项按会话记忆**：`ReviewView` 通过 `lib/panel-memory.ts` 的 `rememberPageFile` / `readPageFile` 读写选中文件，作用域为 `review:<会话或项目>`；Inspector 自己的「会话改动」面板同样使用 `changes:<会话或项目>`。换会话或换项目会读取各自的记录，清除选择也会清除记录。
- **实测**：`output/audit/check-changes-memory.mjs` 在一个有两个修改文件（`a.txt` / `b.txt`）的真实仓库里选中 `b.txt`，切到终端页再切回「文件更改」：修复前回到 `a.txt`，修复后仍为 `b.txt`。
- **工程**：`tests/panel-memory.test.ts` 增补两个作用域的纯函数测试与两处接线断言（共 5 项）。本版验证：typecheck 通过、lint 0 error / 29 warning、2 282 项单元测试（2 275 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过。

### UX Wave 14 拖入文件夹即打开项目

打开项目原先只有三条路：项目选择器、启动器和项目对话框。桌面应用最老的手势——把文件夹拖进窗口——没有接。这一版补上了。

- **拖到窗口任意位置即可打开**：App 监听窗口的 `dragover` / `dragleave` / `drop`；已被控件处理的拖放（输入框自己的附件拖放）和对话框打开时的拖放都不抢。路径来源依次是文件自身路径（`fs.pathForFile`）、拖放携带的 `text/uri-list`、最后的纯文本路径；URI 列表也让这个手势无需真实操作系统拖放就能验证。
- **只接受文件夹**：渲染进程无法 `stat`，于是 `workspaces:add` 在注册前检查是否为目录，否则抛出「Choose a folder to open it as a project」，拖放失败会以 toast 说明；拖入当前已打开的项目是无操作。
- **看得见的落点**：指针悬停期间整个窗口覆盖 `.drop-open` 标记（虚线强调色边框 + 「拖入文件夹以打开项目」卡片），位于对话框之下、不接收点击，减少动态偏好下不淡入；指针移到输入框时标记收起，让输入框保留自己的拖放状态。
- **实测**：`output/audit/check-drop-folder.mjs` 用一次真实形态的拖放（`Files` 项 + `text/uri-list`）验证：标记出现且文案正确、输入框拖放仍归输入框且标记收起、文件夹在 **24–41 ms** 内打开并写入项目列表、拖入普通文件保持当前项目并弹出拒绝提示、`https://` URI 不改变任何状态。
- **工程**：新增 `lib/drop-path.ts` 与 `tests/ux-drop-folder-wave14.test.ts`（路径解析、窗口接线、主进程目录校验），登记到 `tests/run.mjs`；用户指南与 README 补充该手势。本版验证：typecheck 通过、lint 0 error / 29 warning、2 280 项单元测试（2 273 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过。

### UX Wave 13 设置页与差异视图也走同一扇门

Wave 12 把 App 里的懒加载表面换成了 `lazyDoor`，但组件内部还有 18 处 `React.lazy` 各自付同样的首挂载往返。实测设置对话框：外壳 **13 ms** 打开，内容却是 **323 ms** 才出现第一页，切到未加载过的「记忆」页再等 **329 ms**——读者看到的是一个空白设置面板。

- **12 个设置页**（通用 / 智能体 / 模型 / 外观 / 用量 / 快捷键 / 个性化 / 远程 / IM / 记忆 / 归档 / 关于）全部改走 `lazyDoor`，fallback 为 `FeatureLoading`。首屏 **323 → 46 ms**，切页 **329 → 11 ms**。
- **其余懒加载面**同样接入：工具结果里的差异视图 `DiffView`（首次展开 diff 不再等 320 ms）、Mermaid 图（首个图直接出现）、TaskPanel 的提交 / 提交详情 / 提交历史对话框、侧栏项目图标选择器。
- **工程**：`tests/lazy-door.test.ts` 扩展为「全渲染器不得再出现 `React.lazy`」并逐处断言；`tests/task-panel.test.ts` 与 `tests/workspace-panel.test.ts` 的「懒加载」断言改为 `lazyDoor(`，仍保证分块不回归进入口包。本版验证：typecheck 通过、lint 0 error / 29 warning、2 277 项单元测试（2 270 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过。

### UX Wave 12 打开对话框不再等 React 的 suspense

上一版给对话框加了「先回答再加载」的胶囊，但那只治了没有反馈的问题：首次按 `Ctrl+Shift+P`、`Ctrl+,`、`Ctrl+Shift+T` 仍要等 **约 320 ms** 才看到对话框。现在这根因被找到并移除了。

- **根因不是模块加载**：`output/audit/check-lazy-preload.mjs` 先把 Launcher 分块及全部图标依赖 `import()` 完（共 6 ms），再按快捷键，首次打开仍要 **320 ms**，第二次只要 **11 ms**。等待发生在 `React.lazy` 自己的首挂载往返（渲染时启动 loader，promise 落地后经调度器重试），不在磁盘。
- **`lib/lazy-door.tsx`**：替代 `React.lazy` 的门——在 effect 里启动 loader，用自己的 state 触发重渲染，fallback 由门自己渲染（对话框用 `OverlayLoading`、面板页用 `FeatureLoading`）。仍然保持代码分割：不打开就不加载。
- **全部 16 个懒加载表面接入**：六个对话框 + MCP/EditProject/Extension 与工具面板各页。
- **实测冷打开**：Launcher **20 ms**、Settings **11 ms**、Session tree **11 ms**（此前 319–333 ms）；工具面板页面首开 **63–64 ms**（此前约 370 ms）。热打开仍是 11 ms，胶囊的 120 ms 延迟保证热打开不会闪出「Loading…」；只有真正从慢磁盘冷加载分块时才会看到它。
- **工程**：新增 `tests/lazy-door.test.ts`（门的实现规则、全部表面走门、`React.lazy` 不得回归），登记到 `tests/run.mjs`；AGENTS.md 的对话框一节改写为完整根因与读数。本版验证：typecheck 通过、lint 0 error / 29 warning、2 277 项单元测试（2 270 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过。

### UX Wave 11 页签记得你读到哪

工具面板一次只画一页：切到终端页时文件页会整体卸载，于是**读过的文件、展开的目录、滚到的位置都没了**。上一版刚把页签做成真正可切换的标签页，这一版让它像一个标签页那样**记得状态**。

- **文件预览会回来**：离开 Files 页时把当前预览存进 `App` 的 `filesFileRef`，回来时放回（`inspectorFile`）；关闭该页签或切换项目才丢弃。此前 `handlePanelViewChange` 直接 `setInspectorFile(null)`，注释说「回来能看到同一个预览」，代码却在离开时就清空了。
- **滚动位置会回来**：`lib/panel-memory.ts` 用有界 Map 记录 `<文件>#code` / `<文件>#md` 的偏移；FileViewer 在 `[file]` 清理时保存**读过的最后位置**（不是从被替换的旧节点读，高亮会把代码元素换掉，从旧节点读到 0 会覆盖真实位置），回来时恢复到真正在滚动的那个元素（代码面或 Markdown 文档面）。`line` 跳转优先于记忆位置。
- **展开的目录会回来**：目录展开集合按项目根写入 `localStorage`（空集合删除记录），离开页面、重启应用后回到同一项目，树还是原样。
- **实测**：`output/audit/check-panel-memory.mjs` 在真实渲染器里展开 `src`、打开 3 000 行的 `src/big.js`、滚到 620，切到终端页再切回 Files：`expandedAfter: "true"`、`scrollRestored: 620`、`scrollKept: true`、树的展开记录已持久化（`treeRecorded: true`）。
- **工程**：新增 `lib/panel-memory.ts` 与 `tests/panel-memory.test.ts`（记录/读取/淘汰、按项目存储、三处接线），登记到 `tests/run.mjs`；本版验证：typecheck 通过、lint 0 error / 29 warning、2 275 项单元测试（2 268 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过。

### UX Wave 10 工具面板的页签像页签

工具面板的页已经有自己的关闭按钮，但两个所有标签页应用都有的手势它不认：**中键点击页签**不关闭，想换页得先把焦点移进页签条。对一个经常同时开着文件、改动、终端、浏览器几页的读者，这是每天都在用的动作。

- **中键关闭**：页签外壳监听 `onAuxClick`（`button === 1`），走与关闭按钮相同的 `closeTab` 路径（含关闭后的键盘落点）；终端页里的 shell 页签同样支持。
- **`Ctrl+Tab` / `Ctrl+Shift+Tab` 走页签**：shell 派发 `pi:step-page`，面板用 `adjacentTabId`（`lib/tab-focus.ts`）回答——首尾循环；当前页已不在条上时向前落在第一页、向后落在最后一页。该 chord 在文本输入框里也生效：它是视图导航，不是输入，和浏览器的页签切换一致。
- **可发现**：两条 chord 进入唯一 `SHORTCUTS` 表，快捷键弹窗与设置页自动显示；README 与使用指南的快捷键表同步。
- **实测**：`output/audit/check-page-tabs-wave10.mjs` 打开三个页（Terminal / New tab / Files），`Ctrl+Tab` 依次走到 New tab → Files → Terminal（回绕），`Ctrl+Shift+Tab` 回到 Files；中键点击当前页使页签数 3 → 2；终端里再开一个 shell 后中键点击一个 shell 页签，页签条消失（只剩一个 shell 时本就不显示），存活的终端面板数仍为 1。
- **工程**：`lib/tab-focus.ts` 新增 `adjacentTabId`，`tests/tab-focus.test.ts` 增补纯函数与两处接线；本版验证：typecheck 通过、lint 0 error / 29 warning、2 272 项单元测试（2 265 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过。

### UX Wave 9 会走的相对时间

「刚刚」「2 分钟后」「1 小时前」这类相对时间原先在渲染时读一次 `Date.now()`，于是**页面开着不动就会冻住**：定时任务页会把一小时前已经跑过的任务一直写成「in 2 minutes」，开着的会话搜索对话框也一直写「just now」，直到别的原因触发重渲染。

- **一个慢时钟**：新增 `hooks/useNow.ts`，默认每 30 秒 tick 一次（分钟粒度够了），并在 `visibilitychange` 回到可见时立即补读一次——后台窗口的定时器会被节流，电脑睡眠一小时再回来也不该显示睡前的时间。
- **读数跟着时钟走**：`formatRelativeTime(timestamp, language, now = Date.now())` 接受第三个参数；定时任务页的列表与详情（`formatRelative`、`taskState`、`runStatusLabel`）、归档会话设置页、提交历史与提交详情、市场页（含卡片）以及侧栏搜索对话框的结果都从 `useNow()` 取时钟。定时任务页的「Ended」状态也随同一个时钟判断，不再依赖某次偶然重渲染。
- **实测**：`output/audit/check-now-tick.mjs` 在真实渲染器里写入一个「2 小时后运行」的定时任务，打开定时任务页读到 `(in 2 hours)`；把页面时钟推进 3 小时并触发可见性事件后，同一行变成 `(1 hour ago)`（`changed: true`）。
- **工程**：新增 `tests/now-clock.test.ts`（纯函数读时钟、钩子的 tick/可见性/清理、六处界面接线），登记到 `tests/run.mjs`；AGENTS.md 的 Style 一节记录「相对时间是时钟读数」的规则。本版验证：typecheck 通过、lint 0 error / 29 warning、2 270 项单元测试（2 263 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过。

### UX Wave 8 键盘走遍会话

`Alt+↑/↓` 只在当前会话里跳轮次，换会话只能靠指针或先打开命令面板；对一个长时间挂着多个会话的读者来说，这是最常用动作里唯一没有键盘门的一步。

- **`Ctrl+Alt+↑/↓` 切换会话**：按侧栏**当前画出来的顺序**走——项目折叠、置顶行、归档筛选都算在内，首尾循环。侧栏自己回答这个请求（`pi:step-conversation` 事件），shell 不猜列表；当活动会话被折叠、不在 DOM 里时，回退到 store 的「非归档、最近更新」顺序，所以按键不会失效。
- **一步到位**：`lib/conversation-nav.ts` 的纯函数决定下一会话（越界循环；列表里找不到当前会话时向前落在第一行、向后落在最后一行），`tests/conversation-nav.test.ts` 覆盖两端、未知当前、单条与空列表，并钉住 shell 的派发与侧栏的行遍历。
- **可发现**：快捷键表与设置页从同一张 `SHORTCUTS` 表生成，新增两行「上一个 / 下一个对话」；`docs/user-guide.md` 与 `README.md` 的快捷键表同步。
- **工程**：`tests/run.mjs` 登记 `tests/conversation-nav.test.ts`。本版验证：typecheck 通过、lint 0 error / 29 warning、2 267 项单元测试（2 260 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过；`output/audit/check-conversation-keys.mjs` 用两个真实会话实测：侧栏画出 2 行，`Ctrl+Alt+↓` 7 ms 打开下一行、`Ctrl+Alt+↑` 6 ms 回到上一行，两次都等于侧栏顺序里的相邻行。

### UX Wave 7 冷启动的入口先回答

每个可打开的对话框都是从入口包拆出去的懒加载块。第一次按 `Ctrl+Shift+P`、`Ctrl+,`、`Ctrl+Shift+T` 或 MCP 入口时，读者要等这个从未打开过的模块到达；这些 Suspense 边界原先写的是 `fallback={null}`，于是等待期间**没有任何反馈**——实测约 320 ms 里窗口看起来像是没收到按键。

- **入口先回答**：新增 `components/OverlayLoading.tsx`，在这些边界上画一个固定在窗口中央的小胶囊「Loading…」。它延迟 120 ms 才出现，所以热打开（11 ms）不会闪；`role="status"`、`aria-live="polite"`，`pointer-events: none`，它是一枚标记而不是一层遮罩——全窗口表面仍然只属于对话框自己的 scrim。首按实测：反馈 137 ms、对话框 319 ms；热按：无胶囊、对话框 11 ms。
- **扩展提问不套用**：扩展对话框是阻塞式提问，不是读者主动打开的入口，保持 `fallback={null}`，由它自己的提问卡说明等待。
- **动效与主题**：胶囊使用 `surface-overlay`、`border-strong`、`shadow-lg` 与 `--z-modal`；`prefers-reduced-motion` 下不淡入，不额外引入颜色字面量。
- **工程**：新增 `tests/ux-doors-wave7.test.ts`（六个边界、120 ms 延迟、状态语义与样式；钉住扩展对话框仍为 `null`），登记到 `tests/run.mjs`；AGENTS.md 的 launcher 一节记录这条规则与两个读数。本版验证：typecheck 通过、lint 0 error / 29 warning、2 264 项单元测试（2 257 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过；`output/audit/check-door-feedback.mjs` 量得上述冷/热两组读数。

### UX Wave 6 音乐播放器成为桌面播放器

在 Wave 5 的覆盖审计之后，这一轮沿「流程体验」补音乐页：它已经有页面、文件夹扫描和跨页面继续播放的音频元素，但缺少一个桌面播放器其余的契约。

- **硬件媒体键**：新增 `lib/music-keys.ts`（MediaPlayPause / MediaPlay / MediaPause、上一首、下一首）与 `hooks/useMusicMediaKeys.ts`，在窗口级监听——面板收起到别的页面也能暂停、切歌；只有载入曲目后才响应，因此不会吞掉系统里其他播放器的媒体键。
- **系统媒体会话补全**：`MediaSession` 的 `stop`、`seekto`、`seekbackward`、`seekforward`（使用平台给出的偏移量）接到同一个 `seekMusic`；`setPositionState` 随 `timeupdate` 每秒同步并按 duration 夹紧；metadata 补上 artist / album，`playbackState` 跟随播放状态。此前系统媒体浮层会显示一条拖不动的进度条。
- **不打开面板也能控制播放**：有曲目时命令面板（`Ctrl+Shift+P`）多出「播放/暂停音乐」「下一首」「上一首」三条（Music 分组），可搜索、可键盘执行。
- **播放中的 Music 页有标记**：面板切到其他页面时，Music 标签仍带 accent 圆点，并以 `aria-label="Music — playing"` 向读屏说明；页面内的当前曲目使用 `role="status"` 的礼貌播报区域，切歌会被读出。
- **键盘跳转真正可用**：seek 滑杆的 `step` 从 0.1 秒改为 1 秒（此前按 40 次方向键才前进 4 秒），两个滑杆都带 `aria-valuetext`（`0:12 / 3:45`、`80%`）。
- **工程**：新增 `tests/ux-music-wave6.test.ts`、`src/renderer/src/lib/music-keys.ts`、`src/renderer/src/hooks/useMusicMediaKeys.ts`，登记到 `tests/run.mjs`；`tests/music.test.ts` 增加 MediaSession 处理器、position state、metadata 与媒体会话 seek 的行为断言；AGENTS.md 新增「The music page」一节。本版验证：typecheck 通过、lint 0 error / 29 warning、2 261 项单元测试（2 254 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过；`output/audit/check-music-wave6.mjs` 在 3 个 WAV 的临时目录上实测：3 首曲目、媒体键暂停/恢复、下一首、切页后标签圆点与 aria-label、启动器三条播放命令全部通过。

### UX Wave 5 指针可达性与覆盖面审计

Wave 4 合入之后，这一轮先做了一遍覆盖面审计：主界面、启动器、11 个设置页、会话树、快捷键表、搜索、两个桌面页、8 个工具面板页、侧边对话与模型选择器，共 32 个界面，在默认窗口和 125% 字号下都量未命名控件、未标注字段、悬空 ARIA、重名 id、未命名 listbox、隐藏焦点、指针目标尺寸与横向溢出。审计发现两处真实问题并已修掉。

- **每个可交互目标的指针尺寸至少 24×24**（WCAG 2.5.8）：项目 chip 的文件夹/X 原先是 13×13 的盒子，chip 名字按钮只有 18.57px 行高，侧栏项目图标控件是 20×20，diff 的 hunk 操作 23px 高、行号链接在 22px 的行里。现在 chip 的 glyph 拥有 24px 盒子（11px 图标仍居中，chip 让出左内边距，图标位置与总宽都不变），名字按钮撑满 chip 的 24px 高度，侧栏图标控件 24×24 罩住原 20px 图标，`--leading-diff` 从 1.8 提到 2（12px 代码即 24px 行高，行号链接达标），浮层 hunk 操作固定 24px。新增 `tests/ux-targets-wave5.test.ts` 钉住这些数值。
- **会话树的叶子行不再画一个禁用按钮**：叶子没有可展开的内容，原先把 chevron 渲染成 `disabled` 按钮，只有装饰性圆点，于是成为无障碍树里的未命名控件。现在叶子槽位是无交互的 `aria-hidden` span，只有有子节点的行才是带名称与 `aria-expanded` 的按钮；`tests/session-tree.test.ts` 覆盖两种形状，`check-a11y` 的 `sessionTree.counts.unnamed` 由 1 变 0。
- **审计结果**：修复前只有指针目标不合格——主界面 2 处（并出现在每个背景层里）、Changes/Review 页 58 处；修复后 32 个界面在两种字号下全部为 0，其余检查（未命名控件、标签、ARIA 引用、重名 id、listbox 语义、隐藏焦点、横向溢出）也全部为 0。审计脚本是 `output/audit/check-ux-wave5.mjs`（工作区临时脚本，不提交）。
- **工程**：新增 `tests/ux-targets-wave5.test.ts` 并登记到 `tests/run.mjs`，`tests/session-tree.test.ts` 增补叶子行断言，`tests/ux-flows-wave2.test.ts` 的旧断言改为新结构；AGENTS.md 的 Style 与 session tree 两节记录指针目标与叶子槽位的规则。本版验证：typecheck 通过、lint 0 error / 29 warning、2 255 项单元测试（2 248 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过、Wave 5 审计 32 / 32 界面为 0。

### UX Wave 4 合入

UX Wave 4 此前已在 `ux/wave4-integrated` 完成并测试，但一直没有进入主线；本版把它合入，并补上一条列表交互规则（指针不动时不得抢走键盘高亮）。覆盖对话、终端、浏览器、图片查看器、设置、启动与持久化，全部是行为修复，没有协议变化。

- **对话框不会在 Pi 放弃之后还挂着**：带 `timeout` 的扩展对话框由 Pi 自己结束，且不发 cancel 记录。store 记录请求到达时间，在截止后 300 ms 剪掉陈旧条目并收尾本轮运行阶段，不发送迟到的 `respondUi`。
- **终端跟随应用主题与字号**：新增 `lib/terminal-theme.ts`，从 token 解析背景、前景、光标与选区，16 色 ANSI 在明暗画布上均达 WCAG AA，对比度模式下 `minimumContrastRatio` 为 7。主题、预设、自定义颜色与字体缩放在不重启 shell 的情况下生效，字号变化同时 `fit` 并通知 PTY 新网格；缓冲区 URL 可 Ctrl/Cmd 点击（含宽字符列映射）；shell 退出后禁用粘贴；同名标签用目录区分，完整路径留在 tooltip。
- **浏览器栏补齐浏览器的日常动作**：裸主机、`:port`、localhost 与 IPv4 自动补协议；缩放、停止与复制 URL；允许的 http(s) 弹窗在当前视图打开而不是静默丢弃；聚焦页面时 Ctrl+L / R / B / \` / , 与 Ctrl+Shift+P 等转发给外壳，页面不再困住键盘。
- **图片查看器可拖拽平移、滚轮缩放、复制图片**，读取中有加载指示，读不出时给出原因和重试；生成图片的缩略图读取失败保留占位并允许单独重试，不再让整条图片带消失。
- **首次没有模型时指路**：Welcome 与模型选择器在确认为空后给出「打开模型设置」，`pi:open-settings` 只接受 `SETTINGS_PAGE_IDS` 里的页，未知页回落到常规设置。
- **拖出的宽度不再回弹**：侧栏 200–460px、面板 360–760px，拖动、键盘步进与已存值都夹紧；写入设置完成前保持拖出的宽度，双击复位，最大化时没有把手。
- **预热的草稿不会被误升级**：`refreshState` 不再把仅预热的草稿迁到 Pi 宣告但尚未写出的路径，真正采用预热进程时才读取扩展命令；没有内容的对话导出时直接提示，不启动 Pi。
- **列表只跟随真正移动的指针**：两条列表都会把高亮行滚进视野，滚动会把新行送到静止指针下并触发 mouseover/mouseenter；旧实现把它当成选择，按 End 跳到第 21 条后高亮又被拉回第 15 条。新增 `lib/pointer-hover.ts`：跟随 mousemove，且只在位置真的变化时选择。实测同一指针位置下 End → 20、Home → 0，真实移动仍选中第 5 行；渲染器验收里此前红在这一条，现在通过。
- **工程**：新增 `tests/ux-controls-wave4.test.ts`、`tests/ux-state-wave4.test.ts`、`tests/ux-term-browser-wave4.test.ts`、`src/renderer/src/lib/terminal-theme.ts`、`src/renderer/src/lib/pointer-hover.ts`，登记到 `tests/run.mjs`；AGENTS.md 记录 Wave 4 的规则（定时对话框、宽度写入、指针悬停、终端主题、浏览器栏、图片查看器、首次配置）。本版验证：typecheck 通过、lint 0 error / 29 warning、2 251 项单元测试（2 244 通过 / 0 失败 / 7 跳过）、`npm run build`、`npm run test:ui` 89 / 89 通过。

## v0.13.1 · 2026-12-04

本版是一个功能版：右侧工具面板多了一个**音乐播放器**页（选一个文件夹，边听边干活），目标模式的**运行时长改由目标自己记账**（暂停、重启都从已累计的时长继续，且暂停时不再计时），回答的 **tok/s 改成按本轮 run 的窗口计算**（重启插进一轮中间时曾报出 1,449 tok/s）。子智能体现在在对话区打开而不是占面板一页；对话区、审阅页、侧栏与助手回复的排版继续按 Codex 的形状收敛。

- **音乐播放器**：面板新增「音乐」页——选文件夹、扫描、播放、队列，含播放/暂停、上一首/下一首、拖动进度、音量静音、随机、单曲循环/列表循环、按名字过滤，以及从文件菜单、命令面板（`Ctrl+Shift+P`）和面板工具列表三个入口。渲染进程不碰磁盘，`<audio>` 也无法从 `file://` 读本地路径，所以主进程用私有 `pi-media` 方案提供音频（标准、安全、可流式，启动建窗口前就注册），`Range` 请求照做，长曲边读边放；每个请求都按「读者选的那一个文件夹」解析——先看字面路径，再把两侧规范化，链接指不到外面。扫描封顶 5 000 首 / 50 000 项 / 12 层深，跳过从不放音乐的目录（`node_modules`、会话存储、点目录），被截断会明说而不是装作扫完了。`src/main/music.ts` 不引 Electron，所以 `tests/music.test.ts` 直接测遍历与 Range 解析；文件夹存在设置里（`musicFolder`）。播放队列在 `lib/music-player.ts`（一个很小的外部 store，让 `<audio>` 自己管时间），显示规则（随机顺序、循环、过滤、标题回落路径）在 `lib/music-display.ts`。
- **目标的计时属于目标**：运行时长搬进目标自己的会话条目（`elapsedMs` 累计 + `runStartedAt` 当前段），`agent_start` 开段、`agent_settle` 折入，暂停与完成在读者动作那一刻就关段——所以暂停、恢复、重启应用读到的都是同一个数，而不是「这一轮从零开始」。**暂停、受阻、完成的目标不再计时**：此前读数会在段还开着时继续加 `now - runStartedAt`，goal 的自身读数缺失时又回退到 store 里那轮 run 的实时时钟（暂停后那轮 run 可能还在收尾），于是「已暂停」旁边挂着一个每秒 +1 的时钟；现在规则只看状态，只有 `active` 才计 `now`，整条优先级（目标总额 → 实时 run → 已结束轮的 duration → 转写里最后一轮）收进一个可测的 `goalBarClockMs`。同时在恢复时**不再补种**：过去会给「早于这个时钟的目标」按「最后一条提示 → 最后一条记录」估一个总额，那段时间里绝大部分是应用关着、目标暂停的空转（一位读者的目标因此被估成 28 小时），现在这类目标不编造总额，先用转写里能证明的最后一轮。构建产物实测：暂停态（仍带一个未闭合段、store 里 run 还活着）3 秒前后都是「4 分」，同一份数据改成 active 后从 5 分走到 5 分 3 秒。
- **tok/s 的分子只算本轮 run 产出**：一轮可以在中途开始——应用重启时目标还在干活，对话在同一句提示处重开，转写里留着上一个进程写的回答，而新 run 的 `generationMs` 从零起算；此前分子把这一轮自提示以来的所有回答都算进去、分母只有新的窗口，真实目标上曾报出 **1,449 tok/s**。`runOutputSince` 只累加带当前 `run.runId` 的已完成助手条目（并停在最后一条用户消息处，因为「插话」会重置窗口但不换 run）；没有 run 标识的转写（冷开的、重开的）保留整轮，因为它的已存窗口本来就是按整轮量的。
- **子智能体在对话区打开**：面板里的「子智能体」页去掉了；一个对话的子任务就是它任务栏里的 Subagents 行，点一行在对话区打开这个子会话——转写换成子会话的，标题栏变成 `会话 › 子会话`，会话名就是返回按钮，任务栏仍作为索引留在旁边。切换会话、新建对话或打开桌面页都会把它关掉。
- **审阅页的文件列回到右侧，且可以折叠**：Wave 3 加的 `@container (max-width: 560px)` 会把文件列压到 diff 下面（而右侧面板恰好常在 560px 附近打开），于是页面读成「一大段 diff + 底下一条文件横条」。窄面板现在**缩窄**这一列（`min(220px, 45%)`）而不是竖排；工具栏新增折叠开关（`PanelRight*`，复用早已翻译好却没人用的「显示/隐藏文件树」），折叠后 diff 占满整个面板，同一个按钮再把它收回。实测：展开时列 220px / diff 299px，折叠后列 `display: none`、diff 519px。
- **对话区排版（Codex 形状）**：助手回复的行距 21px、块间 14px（段内紧、块间松），表格改成画布上的横线表（无外框、无圆角、无表头底色、表头下一条线、每行一条细线、按 GFM 的 `align` 对齐），行内代码是软底片而不是带框徽章，行内链接用自己的墨色加点状下划线（悬停/聚焦才转 accent），反引号里的文件引用穿 `FileIcon` 的徽章并在回复字号里印 `文件 (line N)`；围栏代码块是「抬起的纸」——绝对定位的工具栏静止时透明且不挡点击，悬停或聚焦自己才出现，代码右侧留 40px 空槽；读者自己的消息是中性灰气泡（16px 圆角、18px 行高、456px 上限）而不是带 accent 的卡片；折叠后的一轮在答案下方留一行说明（「编辑文件 · 运行命令」），以及「一个提示只带一个时间」——提示上方那枚右对齐的时间戳退役，提示行自己的时钟保留。
- **工程**：新增 `src/main/music.ts`、`src/shared/music.ts`、`src/renderer/src/components/MusicPanel.tsx`、`src/renderer/src/lib/music-player.ts`、`src/renderer/src/lib/music-display.ts`、`src/renderer/src/styles/music.css` 与 `tests/music.test.ts`（已登记到 `tests/run.mjs`），`tests/settings.test.ts` 覆盖 `musicFolder`，`tests/session-metrics.test.ts` 覆盖 tok/s 的窗口与 run 作用域，`tests/goal-display.test.ts` 与 `tests/task-modes.test.ts` 覆盖目标时钟（暂停冻结、恢复续算、旧目标从零开始），`tests/ux-core-wave3.test.ts` 钉住审阅页文件列的位置、折叠开关与 `display: none` 规则。AGENTS.md 补上目标的持久时钟与 tok/s 分子两条规则，`docs/user-guide.md` 的目标模式一节同步改写。

## v0.13.0 · 2026-12-04

本版是一轮以「同样的界面，少做重复的活」为主题的性能与正确性发布：会话库的读取、刷新、搜索、Git 读数、手机端刷新、启动与 IPC 都改成「一次读过的不再读第二遍」，渲染侧补齐了流式 Markdown 的尾部快速路径、重写文件的行 diff 与长列表 / 长文件 / 长日志的分页。没有协议、数据格式或会话存储的变化，升级不需要迁移。手机端第一次连接与首页刷新不再按项目逐个请求。所有计数都记在 `docs/performance-baseline.md`，闸门是 `npm run perf`。

- **会话列表与刷新**：「每次启动、每一轮结束都重走整个库」改成读一次、记住、增量刷新。6 000 个会话的首次列表 13.9 s → **0.85 s**（16×），一轮结束后的刷新 13.9 s → **0.13 s**（105×），刷新负载从「整份列表」变成「变了的那些行」（新增 `tests/session-delta.test.ts`）；成熟库首次列表 **2.7 ms**（只读 1 个会话，其余复用）；目录遍历自己枚举过的会话不再重复 `realpath`（6 000 次路径解析 8.2 s → **21 ms**），链接仍走完整校验；会话索引跨启动保留，冷列表打开每个会话一次、不解析任何路径；列表缓存 60 s 后作废，跨进程写入不会读到陈旧数据。Usage 页 156 会话 / 251 MB 从 1.9 s 到 **72–93 ms**。
- **搜索**：内容搜索的侧车索引在启动时预热最新的若干个，其余在后台分页补齐，命中的候选并行扫描——真实库首次查询 992 ms → **700 ms**，小库带预热侧车 **5 ms**（0 次读取），后台分页完成后首次查询 **69 ms、0 个会话被读**，后续查询 110 ms / 40 次读取 → **12 ms、0 个文件**；查询结果精确等于直接扫描（`scripts/perf/search-index-launch.mjs` 持有计数）。
- **会话读取（重开一个对话）**：桥接负载改为**预览**——工具输出只带前 16 KB、不重复图片块、不放子智能体子转录，打开行时再按需读取（同时打开的多行合并为一次扫描，12 个展开行 140 ms → 18 ms）；最大的真实会话桥接量 23.8 MB → **0.2 MB**（112×），16 个展开行重开 1.54 s → **0.19 s**。**实时事件永不被截断**——截断只是重开对话时的副本（`markTruncatedToolOutputs`）。
- **Git 读数**：工作区根在磁盘上找而不是起 git 进程；`±` 行数作为第二个进程按需取；同一文件 diff 读一次即可（改动或暂存才重读），提交按哈希永久缓存，历史读数在引用未变时复用，面板刚打开不再重读，一轮只在工具真的写了文件、且只读一次；变更图谱不再要求 `--topo-order`（20 万提交 836 ms → **7 ms**），两条 git 命令并行发出；非仓库目录的 `git status` 从 4 个进程降到 2 个。启动时的更新检查挪到启动完成后（启动自身 IPC ≈6 s → **424–562 ms**），一轮自己的 IPC 750–960 ms → **254–300 ms 且 0 个 git 进程**。
- **流式渲染的尾部**：一条回复里「已经写完的块」只解析一次，本版把这条规则扩到四个此前只能整段重解析的形状——**紧凑项目符号列表**（在同一层的新条目处切开：有序列表永不切，因为 CommonMark 忽略后续编号，全写 `1.` 的列表会在切点从 1 重来；嵌套条目也不切，缩进在独立块里没有意义）、**引用段落**、**GFM 表格**、**四空格缩进代码块**，以及开围栏的增量扫描（8 万行日志重扫 2.3 ms → 扩展 0.58 ms）。表格只在「就是 GFM 会画的那张表」时才直接绘制：单元格含 Markdown 会解释的字符、表头与分隔行列数不等、下一行开启另一个块，都留在 Markdown 路径；单元格用与解析路径相同的 `align` 属性，对齐不会在块结束时翻转。**落定的回复最后一个块仍留在 tail 里，所以这两条快速路径只在仍在增长时使用**——已结束的回复回到 Markdown，表格里的行内格式会被解析、长缩进块整块绘出。1 200 项 / 95 KB 的紧凑列表 60 帧 2 769 ms → **156 ms**（18×），80 行表格 1 071 ms → **25 ms**（43×），800 行缩进代码 169 ms → **4 ms**（44×）。手机端共用同一套形状判断（`streamingTailFastPath`），并且也只在本条消息仍在流式时使用；两端的列表 / 引用接缝补了 `ul + ul` / `blockquote + blockquote` 的边距。
- **重写文件的行 diff 不再卡住渲染器**：两端几乎没有共同行的文件不再进 Myers——`linearReplacement` 一遍扫描给出「整份删除 + 整份新增」，4 000 行从 3.1 s 后一片空白变成 **5.7 ms**（540×）；保留了部分行的文件用唯一行做锚点分段对齐，每五行保留一行的 4 000 行文件 1 754 ms → **10.7 ms**，计数（3 200 / 3 200）与 git 一致；锚点覆盖率不足二十分之一时不再切分（一个移动的唯一行曾把 1/1 的改动报成 1 000/1 000）。**Myers 先跑 60 ms**：大文件改一行这种最常见形状回到 7.5 ms（先跑线性两遍时慢 6–7×），只有 Myers 跑不完才交给线性通道。CRLF 文件的行文本保留 `\r`，「复制这段 hunk / 回退这段 hunk」写回的补丁重新能被 `git apply` 接受。
- **长列表 / 长文件 / 长日志只挂载一页**：单列会话列表只挂前 40 行（当前会话与等待中的行始终保留），过滤不再把整个库挂回来，归档分组同样分页——6 000 行的列 150×；文件查看器只挂前 400 行，按「展开显示」翻页，跳到第 N 行时窗口包含该行且翻页仍在增长（此前点击后前十五次无反应），高亮等到窗口覆盖全文才做；正在执行的命令日志保留 `outputLines` 计数，分页停在页边界而不是每次重数整份日志（100 000 行 4.7 ms → **0.01 ms**），所有重写 `output` 的路径统一走 `withBashOutput`，计数不会与文本漂移。
- **工程**：新增 `tests/session-delta.test.ts`、`tests/git-diff-cache.test.ts`、`tests/git-history-cache.test.ts`、`tests/file-search.test.ts`、`tests/code-window.test.ts` 与八套 perf 脚本（列表、hydrate、工具输出批读、git diff / 提交 / 历史 / 变更图谱、文件搜索、IPC、启动窗口）并登记到 `tests/run.mjs` 与 `npm run perf`；`docs/performance-baseline.md` 记录了每条路径的测量脚本与前后读数；AGENTS.md 补上流式尾部的拒绝规则、列表 / 文件 / 日志的分页规则与刷新缓存的不变式；`tests/ui-regressions.mjs` 的 `settleBox` 先等元素自身的入场动画结束再测量（`pop` 起始 `scale(0.985)`，248px 的卡片会被量成 244px，负载下曾把渲染器验收判红）。会话目录里指向同一文件的链接与目标只列出一行——一个文件就是一个会话，链接与目标共享同一个规范键，真实文件命名这一行（链接排在真实文件之后读取，否则 `readdir` 顺序会决定行上写哪个名字）；这条只在允许创建符号链接的机器上才会跑到，本机是跳过的，CI 第一次运行就把它判红。CI 用的 Node 22 下还有一处只有它才会触发的挂起：后台搜索预热用 unref 的分页计时器（退出不该等它），测试 await 它时进程会在计时器触发前退出（Node 24 不会），测试改为在等待期间握住一个句柄。本版验证：lint 0 error / 32 warning、typecheck 通过、2,184 项单元测试（2,177 通过 / 0 失败 / 7 跳过）、`npm run perf` 全部在预算内、`npm run build` 与 `npm run test:ui` 通过。

## v0.12.2 · 2026-12-03

- **变更图谱重做**：从「当前分支最近 50 条提交的扁平哈希列表」变成整仓历史的五列表格——图谱、提交说明、时间、作者、提交。左侧按 `git log --topo-order --branches --remotes --tags HEAD` 画真实泳道：每个分支一条彩色线，提交是实心点，合并提交是空心圈，分支从主线分离或并回时画曲线；颜色属于泳道存续期而不是列号（同一列被复用会换新颜色）。提交说明前按种类给引用标签——本地分支绿、`HEAD` 蓝、远程跟踪灰、标签橙。选中一行后，下方固定详情栏回答作者、提交（可复制）、时间与父提交（可复制），并给出「查看变更」（打开原来的文件 / diff 弹窗）与「添加到上下文」（把 `commit <短哈希> — <标题>` 写进输入框，随下一条消息发给模型）两个动作；表格高度随历史自适应，最多 760px 后行在固定表头下滚动。数据来自新的只读命令 `git:changeGraph`，同时读 `for-each-ref` 取引用：附注标签 peel 到提交，本地分支与远程引用按命名空间区分（`%D` 的缩写分不清两者）；`git:log` 仍只列当前分支，提交表单不变。泳道布局是纯函数 `lib/commit-graph.ts`，`tests/commit-graph.test.ts` 覆盖线性、分支尖、合并、列复用与 merge base，`tests/git-log.test.ts` 覆盖父提交、引用顺序与标签解析。
- **目标栏的运行时长按天 / 时 / 分 / 秒分级**：`formatElapsed` 抽到 `lib/elapsed.ts`，目标栏时钟与回合摘要的「用时」共用：`42秒`、`3分 12秒`、`1小时 9分 21秒`、`2天 3小时 5分 12秒`。有哪一级就显示到哪一级，中间零位保留（`1小时 0分 5秒`），末尾零位省略（`1小时`），跨夜目标不再读成四位数分钟。
- **输出速度（tok/s）改按回答自身的生成窗口计算**：此前用 Pi 的 `durationMs`（从请求到结束，排队、prefill 与首 token 等待都在里面），智能体回合里短回答被等待拖低——真实 50 条回答的会话里，300 token 以内的回答按它只有 29 t/s，同一模型长回答是 115 t/s。现在用渲染器已记录的生成窗口（首 token 到块结束，工具间隔不计）：本轮窗口优先，上一轮读数在下一条回答到达前继续显示，Pi 的时长只作为从未在此运行过的转录的兜底。
- **回复表格按内容宽度排布，项目菜单浮层取外壳圆角**：助手回复里的表格不再被拉满阅读列——`max-content` 配 `max-width: 100%`，两列表格不会把短列挤成一字一行，第一列也不再被钉成单行（长标识在单元格内换行，真正更宽的表仍在消息内横向滚动）。项目菜单浮层从 `--r-md` 升到 `--r-lg`，其行、动作与搜索框聚焦环从 `--r-xs` 升到 `--r-sm`（14px 面板压在 4px 行上是两个互不相干的对象），`docs/design-contract.md` 记录这条例外，新增浮层仍按 `--r-md`。
- **工程**：新增 `tests/commit-graph.test.ts`、`tests/git-log.test.ts`、`tests/elapsed-format.test.ts` 并登记到 `tests/run.mjs`；`tests/ux-flows-wave2.test.ts` 的变更图谱断言改到新结构；`tests/ui-regressions.mjs` 与 `tests/ux-visual-wave2.test.ts` 补表格宽度与菜单圆角用例；`output/audit/check-change-graph.mjs` 在真实应用里量了新对话框（中文浅色、英文深色、32 条提交滚动三种）。本版验证：lint 0 error / 32 warning、typecheck 通过、2,122 项单元测试（2,116 通过 / 0 失败 / 6 跳过）、`npm run build` 与 `npm run test:ui` 通过。

## v0.12.1 · 2026-12-03

- **外观新增 StepCode 字体预设，四个命名预设终于可以选**：`stepcode` 预设直接点名 Geist（西文）与苹方（中文），而不是像 StepCode 那样依赖一条「在装了苹方的 Windows 上碰巧命中」的回退链——装没装苹方、苹方排不排在雅黑之前，都不再改变结果；在构建产物里实测，该预设的栈与 StepCode 自己的栈渲染同一段文字逐像素相同（0 个像素不同）。顺带修掉一个可达性问题：`Modern Sans` / `Chinese First` / `Monospace Code` / `Classic Serif` 过去只在系统字体探测失败时才进选择器，也就是在能正常探测的机器上一个都选不到；现在它们固定渲染成 System default 与「常用推荐」之间的「字体预设」分组。
- **界面正文行高对齐 StepCode**：`--leading-body` 由 21px（14 × 1.5）改为 22.4px（14 × 1.6），其余字阶仍按 MCode 的 standard preset（UI 14 / code 12）；`docs/design-contract.md` 与 `docs/mcode-typography-alignment.md` 记录了这一项离开 MCode 数值的原因。
- **输入框底部信息条的图标与间距**：`Gauge` / `Database` 在 12px 下无法辨认（前者是缺口圆圈、后者三道棱），换成 `Activity`（轮/步计数）、`Zap`（tok/s）与 `Sigma`（Token 总量，`Hash` 读起来只是个井号）；每个控件的 mark 就是它打开卡片的标题 mark，触发器与面板同一套图示。两个读数之间统一用淡圆点分隔（此前右半边两个数字靠 `--sp-3` 留白，读成两列），「Cache hit rate」在条上缩为「Cache」而卡片保留完整标签，未测得的速率保留槽位并写上单位（`— tok/s`：既不让破折号读成分隔符，也不让居中行在首次测到速率时横向跳位），上下文环在条内按 1.9 单位重述线宽（20 单位画布缩到 12px 时原 2.4 单位会画成 1.44px，比旁边 1px 的图标重一半），与输入框的间距 4px → 6px。
- **工程**：ESLint 忽略 `.agents/`——它被 git 忽略但会被 `eslint .` 扫到，兄弟 worktree 自带 tsconfig 会让整轮 lint 因「多个候选 rootDir」报解析错误（CI 看不到该目录，所以只有本机会红）；新增 `tests/ui-font.test.ts` 的预设用例与 `tests/usage-line.test.ts` 的三条信息条用例（三枚 mark、卡片标题一致、空速率、两个分隔符）。

## v0.12.0 · 2026-12-03

- **手机端成为可安装的 App（PWA）**：`src/remote/` 重写为独立 App——hash 路由（刷新、主屏图标、Android 返回键都落在原处）、首页三段（正在运行 / 最近 / 项目）、跨项目后台运行状态（新增 `GET /api/activity`，仅前台轮询）、对话阅读（Markdown 只解析流式尾巴、代码块与长输出分页、工具行、思考折叠、错误行截断）、离线与断线（先注册事件流再读快照并合并并发帧、指数退避、回到前台立即重试、静默流判死重连、断网不清空转录、有界本地缓存）、安装与配对引导（iOS 独立窗口；Android 在 HTTP 下只能快捷方式，界面如实说明）、会话操作（重命名、停止、新对话）。主进程静态资源白名单按文件给 MIME 与缓存策略，修好写坏的 CSP，新增 `GET /api/status` 与 `POST /api/session/name`（与桌面侧边栏同一条落盘路径）。新增 `npm run remote:preview`（mock API 预览）、`npm run icon:remote`、契约 `docs/remote-mobile-app.md`、测试 `tests/remote-app.test.ts` 与扩充后的 `tests/remote-access.test.ts`。已知限制：局域网 HTTP 不是 secure context，没有 Service Worker、Android 无法独立安装；推送不在本版。
- **目标栏按反馈收窄**：去掉灰底气泡（整条 bar 无填充无阴影，按钮悬停也只提亮墨色），保留 1px 描边；「受阻」的恢复键可点（`goalCanToggleRun` 允许 blocked，complete 仍不可重开）；运行时长三层读数——运行中逐秒（优先单调时钟）、结束后用记录的时长（不再要求起始时间戳）、重开应用后从转录量出最后一轮，无可量的一轮则不显示；运行中边缘按 live dot 的节奏呼吸，reduced motion 下静止。
- **用量卡片一个总数**：子智能体的输入/输出/缓存读/缓存写按种类并入对应行，总数与明细自洽、命中率按合并后的 prompt 重算；删除独立「子智能体」行，不再显示价格，悬停提示「含子智能体」。三张用量卡片统一为 250px 紧凑卡。
- **性能：会话读写走增量并成为门禁**：会话元数据与对话投影在追加时只解析新增尾部（分叉回落全量，不可信的追加直接重读），搜索保留文本不再重复读文件，`MainConversationMirror` 改为读者请求时拼接流式块；启动不再等同步子进程（用户目录 ACL 检查转异步，ESLint 禁止主进程/预加载的 `execFileSync`/`execSync`/`spawnSync`，仅豁免两处有理由的调用）。新增 `npm run perf`（12 项预算）与 `docs/performance-baseline.md`，CI 增加 `perf` job 与长会话 DOM 节点闸门。
- **界面细节**：会话悬停卡片固定 248px / 90px 以内的紧凑尺寸，日期紧凑数字；归档设置、分支菜单、添加菜单与侧边对话同步的空态/错误态修正。
- **验证**：lint 0 error / 32 warning、typecheck 通过、2,101 项单元测试（2,095 通过、6 跳过）、89 项真实渲染器回归（Windows）、`npm run perf` 12 项全在预算内、`npm run build` 通过。

## v0.11.29 · 2026-12-02

- **目标栏只剩三个控件，运行时长与受阻原因回到同一条线**：条上原本四个图标动作，第四个展开「目标详情」浮层；现在只有编辑、暂停/恢复、删除，什么都不再打开面板。浮层里那两样没有丢：受阻原因接在目标后面同一行（超出省略、全文在 tooltip——「受阻」不写原因就是死路），运行时长成为同一行的只读读数（`goalElapsedMs` 落在 `src/shared/goal-display.ts`，无 DOM 可测）：运行中逐秒走，结束后停在这一轮记录的用时，从磁盘恢复、没有对应回合的目标不显示时钟，而不是从应用启动算起。删除在目标运行中也可以点——扩展的 `clear` 不再要求空闲：目标立刻离开会话（条消失、`desktop_goal_finish` 退出装载、下一次请求不再带目标上下文），正在跑的回合自己跑完，结算边界找不到活动目标就不再开下一轮（中断这一回合仍是输入框的停止按钮）；模型已经决定汇报时，晚到的 `desktop_goal_finish` 回 terminate 而不是它想绕开的工具错误；编辑没被 Pi 接受时给一条 toast 而不是静默失败。`tests/goal-display.test.ts`（运行中 / 已结束 / 从未启动 / 时钟倒退）、`tests/task-modes.test.ts`（运行中删除、晚到汇报）与 `tests/ui-regressions.mjs`（三个控件、冷目标的内联受阻原因、运行中删除）固定，`docs/user-guide.md` 的目标模式一节同步改写。
- **桌面集成：原生菜单与窗口消息队列**：macOS 现在有一份本地化的原生菜单（`src/main/menu.ts`），镜像 `AppMenuBar` 的动作并补上 App / Edit / Window 的标准 role；渲染器自己拥有的快捷键用 `registerAccelerator: false`，菜单只显示组合键，不抢 `shortcutBindings`、模态守卫和对话框内的 `Cmd+F`。Windows / Linux 仍然 `setApplicationMenu(null)`，Electron 自带的 `Ctrl+R`、`Ctrl+Shift+I`、`Ctrl+W` 就此摘掉；改语言时经 `syncMenu` 重建。主进程→渲染器的跳转（托盘打开对话、通知打开对话或回复、菜单动作）改走 `WindowMessageQueue`：窗口在启动、重载、隐藏崩溃后重建期间按序缓存，`app:startup-ready` 时一次 flush（上限 16 条，超了丢最旧），`before-quit` 清空——以前它们直接发往一个正在重载的窗口，等于一次点击凭空消失。同一条链上，隐藏期间崩掉的窗口再次被唤醒时重载，`ErrorBoundary` 增加 `resetKey` 与「复制错误」；远程访问启动或绑定失败不再把磁盘上的 `enabled=true` 改写成 false（离线开机先失败，联网后仍会自己恢复），只清掉配对码。
- **流式帧上的重复劳动被清掉**：用量条与上下文环不再订阅整条 `items`，改订阅一份不含流式文本的修订签名（`usageMetricsSignature`：会话键、工具修订、条目数、最后一条已结束回答、run 字段）并缓存尾部回答，60fps 的文字增量不再触发逐帧重算与重渲染；标题栏的对话标题从「每个增量都重扫一遍转录」改成按会话/元数据/会话名记忆的选择器（`activeConversationTitle` 与等待中的提问签名各一份缓存）。计划清单的解析改成增量：已解析前缀按「首个 32 字符锚点 + 边界锚点」判定是追加还是整体替换，围栏状态跨帧携带，只重解析尾巴，长回复从 O(L²) 回到 O(delta)，条目身份保持不变，右侧「进度」不会因为一次文本增量重挂。子智能体面板同理：`itemsFromMessages` 新增 `{ idBase }` 命名空间，条目按内容（消息时间戳、`toolCallId`）命名，同一份快照重新投影后 id 不变，运行中的子会话不再每来一个事件就把整段转录拆掉重建。长输出新增「查看末尾」（`sliceLogTail` 只切出最后一页，不把整段日志拆成数组），分页按钮会说明还剩多少行；`HoverTip` 在宿主断开或零尺寸时（Chromium 在节点卸载、祖先 `display: none` 时会吞掉 `pointerout`）主动收掉气泡，`FileChangeSummary` 的预览给 150ms 关闭宽限，`AppToast` 的 live region 常驻、替换时按单调 id 重挂并重新核对悬停/聚焦的计时暂停，复制按钮的计时器随卸载清理。
- **失败要说清楚是哪一种**：`git` 子进程的失败现在分类：找不到 `git`、超时、输出超出上限各有自己的话，`Command failed: git …` 这种没有信息的尾巴被丢掉；"not a git repository" 仍读成「没有仓库」（`isRepo: false`），而操作型失败会带 `git.error`，Review 页把它显示出来并给一个 `Try again`。`git show HEAD:<path>` 只在文件或提交真的不在 HEAD 时当作「旧侧为空」，其余失败如实报错，而不是把整个文件画成新增。Git 一律带 `GIT_TERMINAL_PROMPT=0`，push/pull 不会挂着占住工作区锁。改动文件树里，一个文件夹按它第一个文件的类型着色（只装新增文件的文件夹读作「新增」而不是「修改」）。微信通道不允许两个已启用通道共用一个监听端口（启动前就拒绝），`EADDRINUSE` / `EACCES` / `EADDRNOTAVAIL` 翻译成能操作的提示；通道启动后的状态以适配器自己报告的为准，不再一律写「已连接」（飞书的 connecting / error 因此不再被覆盖）。远程访问同样把三种 errno 连同端口说清楚；设置页里的 npm 失败摘要压到最多 4 行错误、500 字符，不再是 4 KB 的 `npm http` 噪声。尚未落盘的活跃会话可以走 RPC 重命名（`hotOnly`），手动重命名撞上锁会如实抛出 `SessionFileLockError`，而不是静默返回 false。
- **中文界面补齐，按键记录不再被输入法与键盘布局偷走**：`zh-CN` 词表净增 46 条（新增 49 条映射，删掉 `Goal details` / `Blocker` / `Completion summary` 三条——随目标详情浮层退场——另有 3 条既有译文改写），补的是渲染器里漏掉的界面串和主进程直接发过来、最终落在 toast / 设置里的守卫消息；推理强度等级（Off…Max）、重试与「重试失败」、上下文压缩与分支摘要、Git / 远程访问 / 微信端口错误、模型提供商校验、置顶与删除的 `{name}` 模板都按界面语言出字。新增的 `tests/i18n-coverage.test.ts` 用四条检查把这件事变成门禁：渲染器里字面量 `t('…')` 必须在表里、任何词条不许翻译成自己、主进程发到界面的消息与 `skipped:` 读数必须有中文、不属于本项目的文本（git / Pi / 提供商）原样透传。快捷键录制改用「物理键」兜底：macOS 的 Option 会产生 `Dead` 或组合字符（`π`、`˚`），中日韩输入法会产生 `Process` 或全角标点（`，`），`chordFromEvent` 在这些情况下回退到 `event.code`（`KeyA` / `Digit1` / `Comma` …），映射不出物理键时仍然拒绝绑定，而不是存进去一个永远按不出来的组合；录制框同时忽略输入法的 `keyCode 229`。设置页里 `Ctrl+F` 现在聚焦设置搜索，而不是什么都不做（`Ctrl+Shift+F` 仍然留给对话搜索）。
- **助手回复的 Markdown 排版收紧**：样式表只对 `.assistant__text .md` 生效，回复读起来是一份文档、不是一摞面板：嵌套列表紧接着上面那一项（`li > ul` / `li > ol` 取 `--sp-1` 上、`--sp-2` 下，列表结束的那一项不再补一段尾巴）；回复表格自带安静的框（1px `--border-subtle` 描边、`--r-md` 圆角、`border-collapse: separate`，横向滚动落在表格自身，单元格 `--sp-2` / `--sp-3` 且只保留需要的分隔线，表头一层 `--surface-sunken`）；行内代码保持 `1px` / `--sp-1` 的记号，不再长成徽章；引用保持 `--sp-4` 的缩进。围栏代码被刻意排除在外：`.code-block` 本来就自带表面，长行在块内横向滚动，不会把阅读列撑宽。`tests/ux-visual-wave2.test.ts` 逐条钉住这些声明，`tests/ui-regressions.mjs` 量真实渲染结果：一段代表性回复的阅读列 ≤ 740px、嵌套列表尾距 ≤ 6px、表格 10px 圆角 / `separate` / 单元格 8px、行内代码 4px、代码块不宽于列宽，且页面没有横向溢出。
- **工程**：新增 `tests/ux-core-wave3.test.ts`、`tests/ux-main-wave3.test.ts`、`tests/ux-state-wave3.test.ts` 三套并登记到 `tests/run.mjs`（现在 16 套）；`tests/ui-regressions.mjs` 增加输出样式的实测量（Windows 88 → 89 项，其他平台 82 → 83 项），`tests/git-status.test.ts`、`tests/file-status.test.ts`、`tests/im-channels.test.ts`、`tests/remote-access.test.ts`、`tests/subagents.test.ts`、`tests/task-modes.test.ts`、`tests/shortcuts.test.ts`、`tests/settings-search.test.ts` 各自补上本版行为的用例。lint 0 error / 34 warning、typecheck 通过、2,065 项单元测试（5 项跳过）、89 项真实渲染器回归全部通过。

## v0.11.28 · 2026-12-02

- **CI 恢复绿色**：真实渲染器验收在 `main` 上自 v0.11.25 起连续失败，根因是两个环境耦合。其一，runner 的桌面比读者的小，应用把 1480×940 的默认窗口夹到工作区后，问题卡片只剩 456px——而卡片是 `min(100%, 560px)`，"卡片必须比输入框窄"这条在那个宽度上不可能成立。其二，修完第一层才暴露的那条：runner 报告 `prefers-reduced-motion: reduce`，整个样式表的动画计算值都变成 `none`，"实时圆点会呼吸"按名字比较必然失败。现在套件用 `PI_DESKTOP_UI_SIZE`（默认 `1480x940`）固定视口，主进程 `harnessWindowSize()` 原样接受并跳过裁剪，并用调试协议把动效偏好回答成 `no-preference`——测的是渲染器视口和读者的动效设置，不是 runner 的电源方案。窄窗口（`PI_DESKTOP_UI_SIZE=880x572`）仍然能过，因为任何尺寸都成立的那条不变量（卡片不得溢出输入框）保留在检查里。
- **引入 ESLint，与原有约定脚本分工**：`scripts/lint.mjs` 继续零依赖地看字节（BOM、换行、行尾空白、`readline`/stdout/渲染器越界），新增的 `eslint.config.mjs` 看语法树（未使用绑定、死赋值、Hook 顺序、丢失的 `cause`）。`npm run lint` 顺序跑两者，CI 与发布流程因此自动纳入，工作流文件不用改。`no-restricted-imports` 在 `src/main`、`src/preload` 直接禁止 `readline` 导入，AGENTS.md 的第一条非协商从散文变成拦截。
- **79 项基线问题清零**：多数是未使用的绑定、死初始化与缺失的 `cause`（重抛时保留原始错误，报错更好查）。有两处刻意不按规则改：`providers/ipc.ts` 与微信桥抛的是**脱敏后**的消息，而 Node 打印错误时会打印 `cause`，加上等于把刚被抹掉的 API key / bridge token 写回日志，因此保留原样并写明理由；4 处 `prefer-const` 是"闭包先注册、赋值在后"（`finish`、`cleanup`、SSE 心跳、`onCompromised`），改 `const` 会掉进时序未初始化或让前置守卫变成死代码，同样保留并写明理由。另外把 `ToolCard` 的 `useGeneratedImageAsReference` 改名为 `referenceGeneratedImage`——它是从点击回调里调用的普通事件派发函数，`use` 前缀让 React 规则（正确地）拒绝这次调用，也让读者去找根本不存在的状态。`react-hooks/exhaustive-deps` 保留为警告（33 条）：补上它要求的依赖会改变行为，属于改 effect 那个人的决定，不是门禁。
- **工程**：新增 `harnessWindowSize()` 的单元测试（原样接受、跳过裁剪、拒绝不可能的值）；AGENTS.md 增加「两个 linter」与「渲染器套件在固定窗口里测量」两节，`docs/development.md` 补三条 lint 命令并在 CI/提交说明里纳入；lint、typecheck、2,018 项单元测试（5 项跳过）、87 项真实渲染器回归，以及 CI 的两个 job（类型检查与单元测试、真实渲染器验收）全部通过。本版基本没有界面变化，属于工程与质量。

## v0.11.27 · 2026-12-01

- **新对话在你打字时就已经启动**：应用打开时那个新对话、以及 `Ctrl+N` 新建的空白对话，在输入框出现后立刻（零延迟定时器，不再等 1 秒、也不再完全不启动）启动内置 Pi，第一次发送不再先付一遍 Pi 的启动时间——本机冷启动审计：预热过的对话从发送到模型 **130 ms**，同一台机器上没有预热时是 **1,472 ms**；预热在输入框出现后 208 ms 就开始（预算 1,000 ms），而这条链路的整体开销在装载七套扩展与三个 MCP 服务器时可达 4.3 秒、冷缓存 13 秒。发送时接管这个正在预热的进程而不是另起一个，离开没用过的对话会把它停掉；在空白对话上再点「新对话」不再丢弃正在预热的进程，例外只有已经报过错的空白对话。
- **对话只在第一次真正用到时才落到文件**：预热的进程会宣布 Pi 将要写入的 JSONL 路径，但应用不再把草稿绑定到那个还没写出来的文件（`adoptAnnouncedFile`）——否则对话记录、输入框草稿和侧栏都会指向一个还列不出来的路径。`get_state` 这类读取既不解绑也不绑定，渲染层也不会因为一次预热的就绪读数而刷新或换 key。Plan 模式的初始状态改为随第一次回合写入（`before_agent_start`），不再在会话启动时落盘，所以一个只被预热、从未使用的空白对话不会在磁盘上留下空会话。
- **启动不再等 Windows 的 ACL 工具**：`secureUserDataDirectoryAsync` 在模块加载时就与 Electron 自身的启动重叠运行，`start()` 在创建窗口前仍然 await 它——窗口永远不会盖在未受限的目录上，但启动不必再额外付出 `whoami` + `icacls` 的时间（串行形状本机实测中位 331 ms）。同一处新增可选的启动分档计时（`PI_DESKTOP_BOOT_TRACE=1`），从渲染器请求开始记到 Pi 回答第一个状态读数。
- **对话列表读取有 20 秒上限**：`bootstrap` 要等对话列表才放开启动画面，而主进程会扫遍所有会话目录；遇到睡着的磁盘或网络家目录时，应用曾永久停在不可操作的启动画面上。现在超时保留上一次的列表并给一条警告提示，下一次刷新再试。
- **切换对话时项目立刻跟着走**：选中对话时在同一帧解析它所在的目录（`workspaceOfSession`）并写入 `workspace`，不再等 `activeWorkspaceId` 的 settings 写回——在此之前，那一刻的新对话、Git 读取或运行时启动会落在你刚刚离开的目录里。settings 的回答改用 `projectEpoch` 把关：新对话、同一目录里换对话这类纯视图变化不再丢弃它，更新的项目切换仍然优先；项目已经打开时点它不写任何 settings；`switchProject` 被更新的一次导航抢走时返回 `undefined`，「在这个项目里新对话」随之停下而不是落到别处。侧栏的改名与改图标改为在 await 之后写「当前」的项目（`patchActiveWorkspace`），不会把你已经离开的项目又拉回来。
- **新对话不再吞掉没发出去的草稿**：Pi 从未写过的对话在侧栏没有行，它的草稿只能通过项目的 `lastDraftKeys` 指针找到；以前每次新建都会换一个 `draft:` id，把提示词留在身后。现在「新对话」与 `Ctrl+N` 会打开这个还存着内容的草稿（没内容才新建 id），去别的对话转一圈回来也能找回它。代价是刻意保留的：从未发送过的对话里，「新对话」不再是清空输入框的办法。
- **侧栏定位更可靠，侧边对话不再无声丢字**：侧栏只在选中行真的滚动到视野里之后才标记「已定位」，以前先标记后滚动，一次刷新就能取消这次定位；侧边对话的清空一律先确认（以前只有存在消息时才问，只写了一个还没发的提示词时会被无声清掉）；`/side <问题>` 被拒绝时提示词会放回主输入框，而不是只剩一条错误提示。
- **工程**：新增 `tests/new-chat-prewarm.test.ts`、`tests/session-switch-lifecycle.test.ts` 并登记到 `tests/run.mjs`；`tests/supervisor.test.ts` 固定「预热不绑定、发送只绑定一次」，`tests/task-modes.test.ts` 固定 Plan 初始状态随首次回合落盘；AGENTS.md 补上启动预算、预热规则、ACL 不阻塞启动与项目跟随对话四条设计说明；lint、typecheck、2,016 项单元测试（5 项跳过）与真实渲染器回归全部通过。

## v0.11.26 · 2026-11-30

- **正在进行的内容统一活动图形**：实时运行摘要、运行状态行与流式思考行戴上同一种呼吸的 accent 圆点，重试、压缩等仍在进行的相位不再没有图标；正在运行的工具行图标变为 accent 色并带一圈呼吸光环，行文字脉冲保留，结束时以颜色/透明度缓动回归而不是跳变；减弱动效下圆点与光环静止但保持可见。
- **每种工作一个专属图标**：新增 `lib/tool-icons.ts` 图形注册表，按工具名而非笼统类型给每次调用配图形——读文件、列目录、搜文本、找文件、写新页、改文件、两种终端、MCP 插头、子智能体、群体、清单、目标、计划、提问、生图，computer 调用按具体动作（指针/键盘/相机）出图；工具批量摘要头按批次主类型出图；未知扩展工具按类型兜底而不是问号；运行中 accent + 光环、完成回归安静墨色、失败/中止保留红警与禁止图形，图标词汇只此一份。
- **问答框**：停靠的问题卡片戴上与提问工具行相同的问号气泡图形，标题与选项文字精确落在同一列（图形/数字 chip 一列、文字一列）；在自答行打字即视为选中——该行带与选中选项一致的 accent 底与描边、铅笔 chip 填充 accent，任何时刻卡片上只有一行是「答案」；未选中行的数字 chip 悬停时提亮一档，不再融进行底色。
- **工程**：新增 `tests/tool-icons.test.ts`（图形词汇与接线）并登记 `tests/run.mjs`；`tests/ui-regressions.mjs` 固定实时圆点、运行光环与问答卡状态；lint、typecheck、1,993 项单元测试（5 项跳过）与 87 项真实渲染器回归全部通过。

## v0.11.25 · 2026-11-30

- **两轮 UX 审查修复**：集中修复 Wave 1 / Wave 2 发现的问题，覆盖对话与输入（多行历史召回、斜杠/@ 弹层 Escape、文件拖入、对话内搜索、侧边对话）、窗口/面板/导航（搜索浮层、编辑菜单 IPC、命令面板、图片缩放、面板恢复、托盘键盘、文件树、分支/项目选择器）、对话框/设置/主题/i18n（确认对话框、导入通道、Popover、定时任务、外观、用量设置、快捷键、编辑项目、远程访问）、对比度/响应式/滚动条（WCAG AA、高对比度、窄窗口芯片、滚动条箭头）、运行时/主窗口/流式/远程 Web UI（导出白名单、窗口边界、崩溃恢复、流式重挂载）、工作流与多智能体（提交、市场、蜂群、子智能体、模型、Review、Lightbox、记忆、MCP、会话树）。
- **用量行运行中保留读数**：运行、重试或长任务期间不再只剩上下文环，轮次/速度与 Token/缓存命中保持显示，上下文环继续作为实时窗口用量。
- **工程**：新增六套 Wave 1/2 UX 回归测试并登记到 `tests/run.mjs`；lint、typecheck 与 1,989 项单元测试（5 项跳过）通过。

## v0.11.24 · 2026-11-29

- **侧边对话不再有入口**：选中文字后的「在侧边追问」、回复下方与工具调用行上的同一个按钮、回合结束文件变更摘要里的「在侧边对话中审查」、目标栏与任务栏的「拆解」按钮、工具面板 Changes 栏的审查入口，以及侧边对话自己的「Review」「Break down」和空态五个起步卡片，全部移除；提示词预设机制一并删除。面板本身和打开它的方式（`Ctrl+Shift+L`、菜单、命令面板、工具面板标签、`/side`）保留，侧边对话从此只从你自己输入的问题开始；反向的「填入主对话 / 排队到主对话」保持原样。
- **提问保留你按下 Enter 的位置**：输入框里的换行现在会出现在发送后的气泡里，而不是被 Markdown 当成空格吞掉；回复仍按标准 Markdown 阅读。
- **输入框最多五行**：提示词超过五行后改用框内滚动，长提示不再把上方的对话挤出屏幕；上限写成行数，跟随字体缩放。
- **运行标签只让省略号动**：等待时的文字保持静止，只有三个点依次呼吸；`减少动态效果` 下保持静止。
- **工程**：新增「侧边对话没有任何入口」与「输入框五行上限」两套单元测试；真实渲染器验收额外检查回复行与侧边对话空态不再提供入口。

## v0.11.23 · 2026-11-28

- **用量条只在回合结束后出现**：输入框下方那行读数（轮数与步数、生成速度、Token、缓存命中率）在该轮结束前不再显示——运行中、以及你中途插话期间，那里只保留上下文圆环。整行高度不变，读数出现时输入框不会跳动。
- **插话直接进入当前这一轮**：运行中按 Enter 或发送键，这条消息一律作为引导插入正在进行的回合，Pi 在下一步读到，不再「排到下一轮」；设置里的「跟进处理方式（排队 / 引导）」随之移除，旧配置文件仍能正常读取。
- **问答卡是一张整体滚动的卡片**：问题与选项共用一个滚动区，细滚动条贴在卡片右缘，取消与发送固定在底部；装得下的问题不再出现内嵌滚动条；选中行改为强调色浅底与填充的序号圆点，长问题按正文排版；运行中的滚动按钮也不再压在卡片上沿。
- **切换对话不再闪一帧旧状态**：思考、工具调用与回合过程的展开状态，以及工具卡片的「完整输出」，都在该对话首帧之前读取，切到另一个会话不会先画出上一个会话的展开状态。
- **Pi 标志跟随主题**：标志的品牌色改由样式表填充，切换明暗主题时不再停在旧颜色。
- **工程**：真实渲染器验收里命令面板的按键检查会先等对话键稳定再开始，草稿落盘改名时不再误报；新增用量行时机与插话投递的单元测试。

## v0.11.22 · 2026-11-27

- **提问停在输入框上**：模型或扩展发起单选提问时，问答卡停在该对话的输入框上方（侧边对话停在其侧边输入框），不再压暗并盖住正文；选项之外还可以直接写下自己的回答，发送的就是这段文字，记录里以「自定义回答」显示。计划审阅、工具授权、输入/编辑请求以及别的对话的提问仍是居中对话框。
- **安装版可以单独升级内置 Pi**：「检查更新」现在同时查询 npm 上最新的内置 Pi；发现新版本时可在「关于」页升级，新版本安装到应用数据目录并由应用启动，不改动安装目录里的文件。升级需要机器上有 npm，安装或校验失败会保留当前可用的 CLI；手动检查的「已是最新」提示也会说明内置服务另有更新。
- **定时任务记住对话归属**：任务可以选择每次新建对话或续用同一对话；更换项目后下一次运行在新项目里新建对话，不再续用旧项目会话；续用前会核对已保存会话确实属于当前项目，等待恢复期间也可以停止。
- **一轮结束后只留下答案**：已结束的回合默认折叠过程（评论、工具与思考），保留回答与运行摘要，摘要箭头可以展开；运行中的回合始终展开。
- **模型芯片立即回应选择**：模型与推理强度在命令发出前就显示所选值，Pi 确认后以它的记录为准；被拒绝时回滚并报错，只有 Pi 接受后才写入默认偏好。
- **错误提示收紧为两行**：内联错误行与对话错误条最多显示两行，完整内容留在 tooltip，不再附带复制按钮或侧边对话诊断入口。
- **侧栏「对话」标题就是折叠开关**：标题与箭头合成一个控件、不画背景；打开/收起状态按列表分别记住，搜索时自动展开。
- **项目文件夹编辑补齐**：编辑项目时文件夹列表始终有「添加文件夹」一行，主文件夹用「主要」标记，其余可一键「设为主要」，移除按钮带完整路径提示。
- **会话与导出的边界更严**：冷改名会在写入前核对文件身份（设备、inode、大小、时间、硬链接），文件被替换时拒绝写入；Markdown 导出在历史被截断时写明「较早消息可能缺失」，导出目标在写入过程中被改动则拒绝覆盖。
- **工程**：新增仓库规范检查 `npm run lint`，CI 与发布流程都会先运行；清理了文档空白、BOM 与文件末尾换行。

## v0.11.21 · 2026-11-27

- **键盘可达性收尾**：Diff 行号、分屏行、变更文件列表、提交历史与提交详情文件、工具栏标签条、对话轨道各自只保留一个 Tab 停靠点，方向键逐行走、Home/End 到首尾；关闭标签后焦点回到标签条；Escape 逐层归属——先清空过滤器、再关闭浮层，关闭浮层不再误触「停止运行」。
- **应用级快捷键不再吞键**：输入框里的 `Ctrl+N`、`Ctrl+F` 与 `Alt+↑/↓` 不再抢走焦点或滚动正文；`Ctrl+Shift+F` 可从任何位置打开对话搜索（折叠的侧栏会自动展开）；打开某一层的那个键，在该层内部也能把它关掉（设置、快捷键列表、会话树、命令面板），终端自己的 `Ctrl+`` 同理，关闭后键盘交还面板角落的开关。
- **终端成为完整表面**：`Ctrl+Shift+C` 复制选区（空选区时把键还给 shell，`Ctrl+C` 仍能中断命令）、`Ctrl+Shift+V` 粘贴（阻止浏览器二次粘贴）、`Ctrl+Shift+Home/End` 跳到缓冲区首尾；右键菜单提供复制 / 粘贴 / 清屏，Escape 关闭并把键盘交还 shell。
- **图片页补齐动作与缩放**：可「另存一份」「用系统查看器打开」；新增缩小 / 适应 / 放大与 `+` / `-` / `0` 键盘缩放，放大后从左上角排布，可用滚动条或方向键平移；同时修复 Browser 与 Images 页在工具面板里**完全没有加载样式**的问题（样式表原先只被 Inspector 导入）。
- **错误与空态都能自救**：浏览器页打不开的页面会写明地址与原因并提供重试，空视图提示该在地址栏输入什么；Diff 读取失败可重试，且重试会丢弃该文件的缓存；定时任务写了一半时切换行 / 新建 / 关闭会先内联询问，不再静默丢弃。
- **草稿与搜索状态**：侧边对话的草稿（含附件）与主草稿一样能跨重启恢复；`@` 列表按原因给出五种空态并说明结果是否被截断；命令面板与文件列表支持 Home/End 与 PageUp/PageDown，Shift+Tab 退出列表而不是插入。

## v0.11.20 · 2026-11-26

- **键盘可以走完整个界面**：侧栏、会话树、文件树、设置搜索、会话轨道、会话搜索、全文搜索、子智能体目录、定时任务列表和项目图标选择器都支持方向键，并各自只保留一个 Tab 停靠点；终端标签条成为真正的 tablist（左右键切换），图片条用方向键逐张切换。
- **焦点跟着动作走**：新对话聚焦输入框，新建定时任务从名称开始，打开对话时侧栏自动展开并滚到该行；正文成为可聚焦滚动区（`role="region"`），PageUp/PageDown/Home/End 可直接翻阅；最大化工具面板时对话区与任务栏为 `inert`。
- **空状态与失败态都有下一步**：首次使用的项目树提供「打开项目」、空对话列表提供「新对话」，文件、全文搜索、图片与定时任务页的空状态提供「打开项目」；文件、图片（含解码失败）和会话树读取失败提供「重试」，启动失败的欢迎页也可以重试；错误信息可一键复制。
- **设置搜索与导出**：设置搜索可按名称定位页面、打开并闪烁命中项（`Ctrl+F`、上下键、live region 结果计数）；会话可导出为 Markdown，导出成功与 HTML 成功的提示卡可再次打开文件，提示在悬停/聚焦时暂停计时；中文界面中主进程消息先翻译再插值。
- **历史、队列与响应性**：折叠历史支持一次 Load all（逐帧分页）；回答可从自身行复制为 Markdown；排队提示可撤回或丢弃而不打断当前回合；模型选择、停止和终端转交不再因冷启动或串行超时卡住。

## v0.11.19 · 2026-11-26

- **已归档对话按项目分组，可折叠**：设置 → 已归档对话 不再是平铺的一列，而是每个项目一个标题行（项目名 + 该组对话数），对话挂在它下面。组顺序跟随侧栏的项目顺序，项目顺序里没有的文件夹用自身名字兜底，「无项目对话」始终排在最后——和侧栏归档区用的是同一套分组规则，两处读起来一致。
- **标题行就是折叠开关**：左侧 caret（收起朝右、展开朝下）、项目名和数量，带 `aria-expanded`；折叠只隐藏该组对话，标题行本身留在原处，随时点回来。展开/收起状态记在 localStorage 里，关掉设置再打开不会重置，默认全部展开。
- 组内行不再重复项目名（标题已经说明），保留相对时间与消息数。
- 附：本版同时包含 v0.11.18 的内容（设置 → 关于 的「应用版本」一行只显示版本号）。

## v0.11.17 · 2026-11-25

- **更新检查不再依赖 GitHub API 的匿名配额**：版本号仍从 `/releases/latest` 的网页跳转读取（不占 API），安装包大小改为对公开下载地址发 `HEAD`，摘要改为读取发布里的 `SHA256SUMS.txt`；REST API 依旧优先尝试（能拿到 GitHub 自己的 digest 并校验 draft / prerelease），只有返回 403 / 429（配额耗尽）时才改用公开文件，5xx 仍然按错误处理。这样即使同一网络里多次启动应用、把「每小时 60 次」的匿名额度用完，更新也不会再报「Could not read the update release (HTTP 403)」而失败。
- 说明：配额是按出口 IP 共享的，同一网络下所有应用实例、重启和测试都会消耗；本版把每次启动检查的 API 消耗从 2 次降为 0 次。

## v0.11.16 · 2026-11-25

- **侧边对话**：每个主对话旁边多了一个只读的伴聊面板。它有自己的 Pi 进程和自己的会话文件（`_side-chats/`），按主对话绑定；每轮对话前会把主对话的最新摘要注入它的上下文，需要细节时用 `inspect_main_conversation` 读完整轮次、工具输出和 diff，用 `inspect_main_changes` 读本次会话或工作区未提交的改动。可以把选中的正文、某个回合、工具调用、报错或文件 diff 作为引用丢进去，也能用预设一次问清「解释当前进展 / 总结决策 / 诊断错误 / 拆解计划 / 审查会话改动 / 审查工作区改动」。`/side [问题]`、`Ctrl+Shift+L`、标题栏按钮、任务轨「进度」里的拆解按钮和右键菜单都能打开；它不能写文件、执行命令或调用 MCP，模型与推理强度按侧边对话单独保存，不会改掉应用默认。
- **蜂群页面重做**：分成概览、智能体、派发三个视图。概览给出读数、每个 worker 的任务 lane 和最新活动流；智能体可按状态筛选、展开实时输出/报告、方向键移动、逐个停止；派发是按状态筛选的派发日志，点一行打开该子任务对话。从历史名册读出的 worker 显示「之前活跃」而不是「运行中」，「进行中 / 排队中」读实时队伍而非派发日志。
- **模型切换不再卡住**：选择后立刻收起菜单并在芯片上转圈等待，不再让菜单挂在唯一焦点里；`runtime.has`、冷启动、`set_model`、设置写入和快照刷新都有期限，失败会释放「正在切换」锁，下一次点击可以正常重试。
- **更新与安装更稳**：安装负载先复制到暂存目录、逐个校验长度（`app.asar` 以 `noAsar` 读文件而非包），校验通过才交换，失败能从备份恢复；被中断的安装不再留下接近完整的副本反复重试。
- **其余修复**：内存账本写入加重入保护并隔离损坏文件；长会话的元数据读取、全文搜索索引与 folded 匹配修正；定时任务可停止、损坏的 `scheduled-tasks.json` 会被隔离而不是永久卡死；关闭终端标签无条件释放原生 PTY；RPC 参数、权限与子智能体的边界测试补齐。

## v0.11.15 · 2026-11-24

- **消息编辑可以撤销**：编辑一条已发送的消息时，会在输入框上方显示一条「撤销」行，点击即回到编辑前的分支——被编辑掉的那段对话不会丢，重新打开会话也仍然停在你编辑的位置。发送新消息后该行自动消失（回去会丢掉那条消息，所以不再提供）。
- **修复终端句柄泄漏**：在 Windows 上关闭一个终端标签会漏掉一个 ConPTY 原生句柄和一条工作线程——「杀进程树」成功的那一刻，退出事件恰好把清理记录移走，导致释放原生 PTY 的那次调用被永远跳过。现在关闭标签时无条件释放，长会话开着不再慢慢累积。
- **标题栏只显示会话名**：移除标题旁的「子智能体」徽标——右侧任务轨已经列出同样的子任务清单，徽标只是重复了一份，还挤占会话名的空间。子智能体的入口保留在任务轨与右侧「子智能体」页。
- **蜂群工作面板**：蜂群模式的 worker 面板与右侧面板对齐重做，worker 逐个可停（带行内确认），派发历史与任务轨读同一份数据。
- **子智能体头像**：每个子智能体任务按批次分配一个固定头像（礼帽 / 单片眼镜 / 猫 / 翅膀的 Pi 标记），任务轨、子智能体页与子会话头部使用同一个。
- **侧栏「项目」列表不再折叠**：项目行就是读者打开侧栏要看的树本身，把它折起来藏掉了正主；「对话」列表保持可折叠，折叠箭头移到列表头右端，展开朝下、折起朝右。
- **目标栏的目标是纯标签**：点击文字不再打开编辑器，操作行里的铅笔才是编辑入口（与上一版行为一致，界面提示更明确）。

## v0.11.14 · 2026-11-24

- **检查更新不再用更新弹窗**：有更新时按原来的逻辑出现在「设置」旁的圆形按钮上（下载进度环、就绪、重启安装都在那里）；已是最新版本或检查失败时，弹一条只有一个「知道了」的提示（标题 + 说明 + 当前版本号），不再把整块窗口挡在对话前面。
- **「立即检查」按钮只用文案表示状态**：去掉左侧的转圈图标，两个状态就是「立即检查」和「检查中…」；按钮宽度不跳。
- **修复「重启并安装」后卡在 100% 无法操作**：更新弹窗移除后不再有能困住点击的模态层；安装器成功启动后应用 15 秒内一定退出（安装器是独立进程）；若重启没有发生（比如安装程序在等系统授权），设置旁的按钮 20 秒后自动回到可重试状态并写明原因，而不是一直转圈。

## v0.11.13 · 2026-11-24

- **蜂群任务进入子智能体视图**：蜂群模式下每次派活都是一个工具调用，`wait: false` 的异步派发显示为「已派发」；子智能体面板、标题栏角标与右侧「蜂群」页读同一份任务列表，点一行即可打开该子任务。
- **文件图标记号**：文件树的类型标识从七种扩到二十余种（HTML、Vue、Svelte、Python、Rust、Go、C / C++ / C#、Java、Kotlin、Swift、Ruby、PHP、SQL 等），标记字号随长度自适应；类型表与语法高亮共用同一份语言数据，不再各写一套。
- **进度清单会自己收尾**：用 `desktop_todo` 维护的任务，如果最终回复里列出了同样步骤并勾选了已验证项，右侧「进度」会按最终回复补齐，不再停在旧的完成度上；同时要求模型在回复前先同步一次清单。
- **模式快捷键不再写多余提示**：`/plan`、`/goal`、`/swarm`、`/plugin` 这类由扩展直接处理的命令不再往对话里塞一条「Pi 已直接处理」——它们自己会发状态；其他被直接处理的命令改为随界面语言显示「Pi 已接收 …」。
- **更新按钮的进度环**：下载校验完成后圆环立即消失，不再显示满环；安装阶段文案改为「正在重启安装…」，避免满环一直挂着像没装完。

## v0.11.12 · 2026-11-24

- **重新打包发布**：本版的可执行内容与 **v0.11.11** 完全一致。正在开发的「侧边对话」（托盘弹窗卡片、侧栏分组折叠）留在 `wip/side-conversation` 分支上，没有进入本版；发布线按相同的代码重新出包，与开发线分开。功能清单见 v0.11.11，无新增改动。

## v0.11.11 · 2026-11-23

- **子智能体从「模式」变成工具**：默认、目标、蜂群、插件四种工作模式都带上了 `subagent` 工具，需要独立任务时直接委派，不必先切到「子智能体模式」；计划模式仍然只读并禁止委派。模式列表、`/subagent` 命令、启动器动作与已保存的模式选项一并移除，旧的子智能体模式会话重新打开时回到默认模式。
- **目标条进入输入框列**：目标条不再在会话区和输入框上方各画一次，只保留输入框上方的一行，与输入框同宽并有清晰间隙。状态词前的靶心改为按状态着色的图标块，运行时长与阻塞原因移进「目标详情」浮层（从上方展开，带编辑入口）。
- **添加菜单**：`+` 菜单改为与输入框同宽的宽面板，一行一项，名称与说明同行显示，过长时省略；新增蜂群模式与插件模式入口，任务运行中相关行禁用，键盘焦点跟着当前页移动。
- **图片附件**：用户消息里的图片不再展开成大图预览，而是固定大小的一枚图片图标，点击仍打开原图；Pi 写给模型的 `[Image: 原始尺寸…]` 说明不再出现在气泡里。图片参数设置在点「停止」或清空队列时按 id 取消，不会在之后把参考图提示补发出去，草稿与附件原样留在输入框；清空队列也只把用户提示放回输入框，不会恢复这类临时命令。
- **目录租约**：读取目录租约注册表临时失败时不再当成「空注册表」或损坏文件处理，而是保留现有租约并重试释放；Git 写操作会等待正在进行的释放完成再判断能否占用，等待注册表锁的会话写入与 Git 操作排同一个先进先出队列，后来的写入不能抢先。
- **设置文件**：读取设置时的临时 I/O 错误（如文件被占用）不再被当成「内容损坏」而用默认值覆盖磁盘上的设置；保存会如实报错，磁盘上的工作区、置顶会话与语言等设置保持不变。
- **会话全文搜索**：建索引期间会话文件被删除或替换时，旧文件的命中不再出现在结果里——返回前会按文件名与文件身份复核来源仍然存在。
- **定时任务**：只有保存的运行记录与仍然存活的租约匹配时才跳过本次到期执行。先取租约、后保存运行的短暂空档，或崩溃进程留下的租约，都不会吞掉这一次执行；租约清理后调度器照常补跑。
- **记忆自动学习**：关闭自动学习会取消已经开始的启动批次；即使在这批返回前又打开开关，旧批次也不会继续写入记忆，重新打开的自动学习从新批次开始。
- **内置 Pi 升级**：升级只有在装好的 CLI 真的能启动、并打印出目标版本时才报告 100%；版本不符或启动失败都会如实报错，不再出现「进度满格但 agent 还是旧的」。
- **子智能体行**：任务栏里的子智能体行改用与交付文件一致的 20px 图标块，按排队 / 运行 / 完成 / 失败着色，不再是行尾的一个圆点。

## v0.11.10 · 2026-11-23

- **IM 频道**：新增「设置 → IM 频道」，把飞书和微信接入 Pi 对话。飞书走自建应用官方长连接（无需公网 IP 与解密逻辑），微信通过开源 wechatbot-webhook 桥接服务收发消息（应用本身不注入微信进程）。每条频道绑定一个项目中的一个对话：IM 里发的消息即对话指令，任务完成时自动推送最终回答，Pi 需要确认时主动提醒；支持 `/help`、`/status`、`/stop`、`/new` 命令。密钥保存在本机 0600 权限文件中，设置页只显示掩码，编辑时留空即保留原密钥。
- **手机远程控制补全**：配对手机不再只能看和发——运行中的对话可从手机直接停止；Pi 的选择 / 确认 / 输入 / 编辑对话框直接在手机上回答（桌面与手机谁先答都行，另一侧自动关闭卡片）；会话列表可发起新对话，第一条消息发出后自动进入该会话。重连时未关闭的对话框会从快照恢复。
- **对话框应答广播**：应答扩展对话框时，桌面主进程向所有转发过该对话框的表面（手机、IM 频道）广播关闭事件，杜绝"桌面已答复、手机还挂着等待卡片"的歧义。
- **内置 Pi 升级到 1.6.0**：随应用分发的 agent 本体升级到 Pi 1.6.0，终端、更新与草稿几处随之调整。
- **大段回答逐帧显现**：有的服务端会把整整一段正文放在一个增量里，原先会在同一帧全部刷出；现在按屏幕刷新逐帧推进可见部分，正常节奏的流式输出仍即时显示，标点与代码块也不会先于构成它的文字出现。
- **终端标签自带目录**：每个终端标签记住创建时所在的项目目录，切换视图不会把正在跑的 shell 和 scrollback 重开；关闭标签会结束它的整棵进程树（Windows 上连同子进程），退出应用会等 PTY 清理完成再收尾。
- **草稿与附件**：草稿快照超出浏览器存储配额时，改用上一次快照里仍然挂着的图片重试，即使退化成纯文本与文件引用也能保住更早的草稿；粘贴的图片落在粘贴那一刻的会话目录，之后切换项目不会把它写到别处。
- **更新提示只静音该版本**：关掉某个版本的更新提示后，只有那一个版本不再打扰，下一个版本照常提示。
- **编辑用户消息后可以继续**：会话内回退会写入一条分支记录，重新打开这个会话仍停在你编辑的位置，而不是回到原分支末尾。
- **「等待模型响应」只在还没有输出时出现**：这一轮一旦有了思考、正文或工具行，等待下一段内容时只显示「正在处理…」，不再把等待文案压在已经能读的答案上面。
- **项目列表**：项目管理对话框去掉了与侧栏重复的「添加文件夹」按钮；新添加的项目文件夹固定排在列表第一行（即使另一个窗口同时写了顺序），已存在的文件夹重开时位置不变。
- **应用提示居中**：「项目已创建」这类浮动提示改为在窗口正中出现，不再从右上角滑入；它依旧不挤压输入框、不挡住背后的点击。
- **目标标记**：目标条、模式切换按钮与添加菜单里的靶心图标中心改为实心，小尺寸下不再露出一点背景。

## v0.11.9 · 2026-11-23

- **检查更新图标**：设置按钮旁的更新按钮改为强调色实心圆钮，图标始终是下载图标；圆内的进度环实时显示下载百分比，下载并校验完成后圆环闭合，此时点一下即重启安装，不再换成重启箭头或改变配色。重新打开应用仍会显示「可以重启安装」，不会重复下载同一个版本。下载与安装拆成两步：后台只负责把安装包取回并校验，不会打断正在运行的任务；复用缓存与安装前都会重新核对 SHA-256，被强杀留下的下载暂存目录会在下次下载或下次成功检查时清掉。
- **「自动检查更新」开关对安装版开放**：设置 → 关于页的自动检查开关不再只出现在开发入口，安装版也可以选择在后台检查并下载新版本；关闭后只有手动「立即检查」和帮助菜单会访问网络。检查失败不会再抹掉上一次查到的新版本。
- **内置服务版本重新自动检查**：开发入口启动时和每 12 小时会单独检查内置 Pi CLI 的版本，不再受「自动检查更新」开关影响——内置服务是应用驱动的 agent，版本过旧不是「少了个功能」，而是答错。安装版的内置服务随应用发布，这一项直接从本地读取、不联网；开关打开时仍然会自动升级内置服务，检查失败也不会抹掉上一次查到的新版本。另外修掉一个把启动检查结果丢掉的问题：启动时 `info` 与设置到达会重建调度 effect，旧代码在这个窗口里把已经回来的答案丢弃，于是即便真的查到了新版本，关于页也一直什么都不显示。
- **用量趋势改为最新在前**：设置 → 用量的「近 7 天每日消耗趋势」改为今天的行排在最上面，打开就能看到最近一天花了多少，不必再滚到表底；数据本身仍按时间正序存放，热力图照旧按日期取值。
- **外观主题预设**：六套主题各自使用产品自己的强调色与画布色，修掉「ChatGPT 与 Claude 用同一块陶土色、Pi 与 GitHub 用同一个纯白画布」这两组重名主题——四套外观其实只有两种样子。颜色集中到 `src/shared/theme-presets.ts`，由测试保证每套强调色与画布色互不相同。
- **发送与草稿**：发送改由 store 统一受理（`submitComposerDraft`），按会话记录「正在提交」状态，取代组件里那份容易和会话切换错位的锁。已提交的草稿在 Pi 接受之前继续留在输入框与磁盘上，接受后只清掉仍是这一次提交的那份内容——等待期间继续输入的字不会被抹掉。
- **Git 面板绑定项目目录**：分支菜单、评审面板、差异视图与改动摘要的读取和写回都带上目标项目的根目录，从一个项目切到另一个项目时，不再可能把上一个项目的 diff、回滚或撤销套用到当前项目上；晚到的旧请求也不会覆盖新项目的读数。
- **对话框内的菜单层级**：从设置页等全窗口对话框里打开的下拉菜单，原先被画在对话框卡片后面（portal 到 body 后拿不到对话框的层级），现在检测到自己处在一个 `.modal-layer` 内时提升到对话框之上。
- **侧栏归档分组**：单列表模式下，归档会话不再混在普通会话里，而是统一放到底部并按项目分组显示标题——那一列本来没有项目行，归档行最容易看不出属于哪个目录。
- **删除单条记忆需要确认**：记忆页的删除图标不再直接生效，而是先问一句并引用这条记忆自己的文字（截断到 120 字），避免在一列相似条目里点错就永久丢失。
- **长期存放的文件会自愈**：`scheduled-tasks.json` 读不出来时改名成 `scheduled-tasks.corrupt-<时间戳>-<id>.json` 并从空列表继续，不再因为锁死指纹而让定时任务页永久空白；记忆的 `rollout_summaries/` 限制在 200 个文件 / 8 MiB，超出时优先删除最旧的，单条超过整体预算时只丢它自己。
- **快捷键保存基线**：改快捷键时把当前已保存的绑定一起提交，连续快速修改不会因为读到旧快照而互相覆盖。

## v0.11.8 · 2026-11-22

- **终端不再随视图切换重启**：打开另一个项目里的对话或切换项目时，正在运行的 shell（构建、ssh 会话）和 scrollback 都会保留——终端标签绑定它创建时的项目目录，视图变化不再杀进程。
- **定时任务可随时停止**：运行中的任务在详情页新增「停止运行」动作，只停这一次运行、保留原调度（启用状态与下次执行时间不变）；删除任务也会停掉它正在跑的那次运行，不再留下无人可见的 agent。
- **窗口控件**：设置页等全窗口层打开时，最小化与最大化恢复可用；只有关闭按钮在「正在等待回答」的层出现时才受守卫。
- **对话阅读**：思考内容按段落排版，步骤之间的空行收紧为面板自身的间距。
- **侧栏标识**：应用名改为像素字标（TUI 风格），跟随主题取色，`i` 的点保留品牌珊瑚色；随附独立矢量 `build/wordmark-pixel.svg`，组件与资产两处绘制由测试守护一致。

## v0.11.7 · 2026-11-22

- **蜂群模式**：新增蜂群任务模式，主持会话可组建一组常驻工作者并跨轮次持续协作；右侧工具面板新增「蜂群」页，实时显示每个工作者的状态、当前任务与输出，可在页内单独或全部停止。
- **提问与计划评审**：Agent 可用 `desktop_ask_user` 以 2–5 个选项向用户提问，问题与最终选择都留在对话记录里（未选择时明确标注）；计划模式改为评审流程——计划正文在对话框中阅读，可「继续规划」或明确批准，批准前不放开写入工具。
- **目标模式与思考过程**：目标自动续跑加上限与空转检测（连续无进展即暂停并说明原因），每轮独立计时并在对话中保留轮次分隔，目标条支持暂停 / 恢复 / 完成 / 清除与详情弹层；Pi 返回的思考文本按轮折叠为一行「思考内容」，默认收起、展开后才挂载正文，被提供商隐藏的思考不进入对话。
- **过程与状态呈现**：工具调用改为内联分组（图标 + 动词 + 计数），失败原因固定显示在运行摘要下方（即使过程被折叠），运行摘要可显示「准备请求 / 等待模型响应」并共享同一行计时。
- **工作区文件工具**：内置 `grep` / `find` / `ls`（Windows 另有 `powershell`）默认可用，并为模型补充使用指引与 Windows 路径 / glob 归一化。
- **通知、托盘与更新**：桌面通知带上回复首句，支持在通知内联回复并打开对应会话，按界面语言本地化；托盘弹窗在图标被收进溢出区时按指针位置弹出并在首帧绘制后才显示；版本检查结果落盘，离线重启仍能看到上次发现的版本；静默更新改用 robocopy 拷贝载荷，失败时自动重新启动旧版本；新增 GitHub Actions 发布工作流与发布资产整理脚本。
- **侧栏与性能**：归档会话可原地恢复，全文检索遵循归档筛选（主进程过滤，长会话走索引也一致）；悬停卡片的摘除统一按帧合并，流式输出时不再逐帧强制布局；重开会话把磁盘历史与已到达的实时事件合并，不再丢帧或重复；会话进程停止后撤回其发布的实时读数。

## v0.11.6 · 2026-11-20

- **Windows 安装与更新**：使用新版安装、卸载向导。应用内更新显示安装包大小和下载进度，静默更新沿用现有安装路径。
- **会话导航**：系统托盘可查看运行中和最近的会话并直接打开。侧栏新增工作区树、单列表和归档筛选。
- **对话与输入**：改进草稿恢复、Markdown 流式渲染和会话统计。对话链接可选择在应用内或系统浏览器打开。
- **界面与性能**：对话工作区和工具面板的右边与底边贴齐窗口，优化 Git 状态读取、会话索引和设置页加载。

## v0.11.5 · 2026-11-18

- **输入框内置图片生成**：移除右侧工具栏的独立图片生成页，将 `/image`（`/图片`）、添加菜单与命令启动器的生图入口直接整合到输入框内，支持参考图附件、模型芯片以及比例 / 质量 / 数量（1–4 张）参数面板，并通过 `/desktop-image` 在单次运行内传递一次性选项（在 Plan 模式下亦自动放行当次 `generate_image` 且免弹窗确认）。
- **对话内生图卡片与灯箱操作**：`generate_image` 结果直接作为卡片呈现在回复正文下方（不收入过程折叠），自动跨已登记项目目录加载内联预览，支持「设为参考图」、在文件管理器中定位及一键复用提示词；灯箱预览同步新增「设为参考图」与「在文件管理器中显示」，顶部关闭栏下移避让原生窗口标题按钮。
- **未读与失败标记跨重启持久化**：后台及定时任务结束后留下的未读与失败标记会写入本地存储，重启应用后侧栏会话行、项目行与启动器仍保留提示，直至打开对应会话或发起新运行；展开的项目行也会保留未读、失败或等待输入指示点，并在悬停操作按钮时左移而不隐藏。
- **扩展市场与子智能体交互改进**：扩展市场安装超时从 180 秒放宽至 300 秒，安装卡片展示实时 CLI 进度条与耗时，并过滤 npm deprecation 警告以突出实际失败原因；子智能体列表改为限高滚动与单行省略摘要，全仓库文案及文档将「子代理」统一为「子智能体」。
- **交互细节与视觉精简**：侧栏嵌入模式下单个终端隐藏多余标签栏并在右上角悬浮操作按钮；项目选择器支持点击图标直接退出当前项目；用户消息操作栏贴合气泡并禁用重复悬停提示，纯图标按钮回退读取 `aria-label` 作为气泡文本且在状态文案切换后原地刷新；对话流精简行悬停底色、去重错误与已结束思考行，外链补充右上箭头并在刚发送提示时保留上一轮 TPS 速度；内置 `@earendil-works/pi-coding-agent` 依赖声明同步至 `^1.5.2`。

## v0.11.4 · 2026-11-17

- **多会话并行体验**：系统通知改用会话名作标题，完成/需要输入时可直接点击跳转到对应会话；用户主动停止的运行不再发通知。
- **后台会话完成提示**：窗口聚焦时，其他会话完成或失败会弹出带会话名的应用内提示，点击即可切换到该会话；窗口失焦时仍由系统通知承担。
- **排队消息可见**：同目录排队期间，已发送但尚未交给 Pi 的消息以「等待发送」气泡保留在对话中，Pi 接收后就地转正，取消排队时回到输入框。
- **快速停止运行**：侧边栏运行中的会话行新增行内停止按钮（悬停/聚焦显示，触屏常显），无需进入「更多」菜单。
- **排队进度更明确**：等待提示追加当前占用会话的已运行时长。
- **修复**：后台会话的临时记录不再借用当前视图的项目路径。

## v0.11.3 · 2026-11-16

- **同目录多会话并行**：工作目录锁升级为共享/独占双模式——同一项目的多个会话可并行运行，桌面 Git 写操作独占排队并提示等待来源与位置，跨窗口共享同一把锁；排队提示支持点击跳转到占用的会话。
- **应用提示重构**：全局提示改为右上角浮动卡片（成功/警告/错误三态、可关闭），不再挤压输入框布局。
- **删除会话改为永久删除**：不再移入回收站；归档仍是可逆操作，删除确认文案明确说明不可恢复。
- **模型用时统计修复**：重开会话不再把本地计时与 Pi 记录的每条回复时长重复相加（此前 24 分钟的会话会显示 48 分钟）；transcript 完整时以 Pi 的时长为准。
- **消息编辑改为会话内回退**：编辑用户消息在当前会话树内回退到该消息之前，不再新建会话；旧分支保留在会话树中。
- **输入区文件附件**：非图片文件通过添加菜单、拖放或粘贴成为附件芯片，发送时才插入 `@"绝对路径"` 引用；旧草稿中的独立引用行会自动归一为附件。
- **代码高亮与语言识别增强**：高亮语言表与文件类型图标映射独立为共享模块，新增 PowerShell、Terraform、Zig 等语言别名与同步渲染路径。
- **市场已安装判定修复**：从官方目录安装的包即使不在内置快照中也正确显示「已安装」，并覆盖纯技能集合的检测。
- **自动标题稳定性**：新一轮开始时中止在途的标题生成，避免与重命名竞争或阻塞队列。
- **限流重试预算**：Pi 默认 3 次短退避不足以等满按分钟限流的窗口，启动前将重试预算提升为最多 8 次、基础 60 秒。
- **用户数据目录 ACL 修复**：启动时只读检查、必要时修复，避免无条件重置继承 ACE 导致启动阻塞 60–90 秒。

## v0.11.2 · 2026-11-14

- **多 RPC 并行与并发交互优化**：`SessionSupervisor` 新增空闲进程 LRU 淘汰策略（上限 4 个空闲实例），保护运行中、磁盘写入中、工作区排队与存在待确认 UI 对话框的会话不被误回收；主进程 `bridgeRuntime` 增加流式增量微任务合并与结构化事件前同步 flush，并为 `runtime:stderr` 增加 `ownerId` 归因；前端 `useAppStore` 与 `Sidebar` 优化单帧原子合并、后台会话惰性绑定、删除墓碑防护与会话行记忆化，并清理残留暂存文件。
- **应用内更新与自动安装（Windows）**：在帮助菜单与更新弹窗支持检测 GitHub Release 新版本、下载安装包、校验 SHA-256 摘要并自动启动安装程序；同时支持直达发布页下载。
- **扩展市场接入 Pi 官方包目录**：新增对 `pi.dev/packages` 官方 npm 包目录的搜索、分页浏览、月下载量排序与实时 CLI 安装进度输出。
- **图片生成能力与工具面板**：新增项目级图片生成面板（支持模型、尺寸、质量、数量与历史预览）及 Agent 图片生成工具支持。
- **标题栏子智能体入口与协同改进**：顶部标题栏新增子智能体状态摘要与跳转面板；远程访问端增强发送与会话恢复状态同步。
- **快捷键自定义、文件树双索引与阅读体验**：支持搜索与应用快捷键重绑定；文件树区分「变更文件」与「全部文件」视图；对话支持按会话独立记忆滚动位置并分类提示上下文压缩失败原因；内置 `@earendil-works/pi-coding-agent` 至 **1.5.2**。

## v0.11.1 · 2026-11-13

- **矩阵启动动画**：三色 Pi 图标以 16×16 方格循环点亮，HTML 首屏覆盖初始化过程；主界面就绪后淡出，并适配明暗主题与减少动态效果。提前显示加载窗口，避免长时间等待会话恢复后才出现界面。
- **流式对话排版**：去掉正文下方重复的常规运行状态，过程摘要与正文左对齐，顶部耗时改为轻量单行；重试、等待确认与断线提示继续保留。
- **Mermaid 图表**：Markdown 图表代码块支持实时渲染、缩放、全屏、查看源码与导出 SVG；输入框提供 13 种图表提示模板，Pi 进程内置作图规范，另附可安装的 Mermaid 插件。
- **产品经理插件套件**：新增文档与优先级、竞品情报、用户反馈、定价研究及 MCP 连接配方五个独立插件，提供确定性工具与配套技能。
- **定时任务**：改进列表与详情编辑；任务可固定模型和推理强度，也可跟随应用默认值；已结束的一次性任务支持编辑，运行中的修改在下次生效。
- **运行与会话可靠性**：修复中止失败后状态卡住、历史搜索命中未加载正文、项目移除状态竞态及排队任务清理；子智能体开始工具操作后不再自动重试，并加强 worktree 目录边界检查。
- **界面与安全**：精简上下文读数面板，完善键盘焦点与搜索退出，统一原生标题栏高度，插件市场增加头像与安装状态同步，扩展 MCP URL 参数脱敏范围。
- **回归验证**：恢复旧格式流式消息的兼容更新；归一化对照测试使用独立会话状态，并限制并发测试进程以避免 Windows 启动探测相互争抢资源。

## v0.11.0 · 2026-11-12

- **命名子智能体（Agent 预设）**：`~/.pi/agent/agents/*.md` 与项目 `.pi/agents/*.md`（仅项目信任开启时）可定义角色；frontmatter 的 `description` 作为路由信号注入工具说明，正文追加到子智能体系统提示，并可预设 `model` / `thinking` / `tools` / `timeoutMs`。优先级为「调用参数 > 命名 agent > 批次默认 > 设置 > 会话」；未知 agent 名在启动子进程之前失败，并列出可用名字。目录与文件均做 `realpath` 逃逸校验，非法或超限的预设直接跳过。
- **子智能体 worktree 隔离**：`worktree: true` 让任务在自己的 git worktree 与分支里运行，并行写任务不再互相覆盖。worktree 固定在项目内以维持 cwd 沙箱；有改动或新提交时保留并报告分支，完全干净则自动清理；`/desktop-subagent-worktree-remove` 可按名移除。
- **子智能体用量统计**：子智能体的 token 与成本作为独立读数显示在用量面板，不并入父会话总量（子智能体是独立进程，混算会让缓存命中率失真）。
- **侧栏悬停卡片**：会话行与项目行不再使用系统 `title` 提示，改为卡片展示创建时间、对话数与路径。卡片在 portal 中按行的矩形定位，不会被子列表裁切，也不会遮住被描述的行；点击聚焦不会弹卡，键盘聚焦立即可见。
- **上下文压缩错误分类**：区分超时、无历史可压缩、已压缩过、用户取消与真实的模型失败；良性结果只弹提示，真实失败保留详情并保持面板打开以便重试。
- **TTFT 按请求测量**：改为一次模型请求从发起到首个可见文本的时间，工具执行与重试退避不再计入；单次请求超过两分钟视为停滞并丢弃该样本。计时数据升到 v10，丢弃旧的整轮口径样本，同时保留模型、工具、运行与生成耗时。
- **中文命令别名**：应用命令可用中文名输入（如 `/计划`、`/子智能体`），命令面板、添加菜单与错误提示一并本地化。
- **字体与显示**：新增仅覆盖 CJK 的本地字体回退，避免中文落到 Windows 衬线字体；代码与 diff 统一使用 `--font-mono`；Token 缩写统一使用大写 `K`。
- **桌面页与工具面板**：打开「插件与技能」或「定时任务」页时隐藏角落的工具面板开关并关闭面板，避免把会话控件留在与该会话无关的页面上。
- **历史分页**：会话历史改为每次多显示 20 轮，并按会话记住首个可见轮次。

## v0.10.21 · 2026-11-12

- **会话内搜索性能**：流式更新时复用未变化轮次的搜索结果，只重扫发生变化的轮次；不再因中间快照回收而退化为重扫整段会话。

## v0.10.20 · 2026-11-12

- **流式统计性能**：会话指标不再随着计时器每秒重扫完整对话；运行中的模型用时以单调时钟增量显示。
- **会话内搜索性能**：流式输出期间将搜索索引刷新限制为每 120 毫秒一次，仍即时响应查询词和会话切换。
- **隔离打包目录**：`npm run dist -- --config.directories.output=...` 的构建参数透传到 electron-builder；包校验脚本也可接收归档路径。

## v0.10.19 · 2026-11-12

- **用量统计准确性**：模型用时按会话累计本地测量值，并通过消息时间戳和轮次 ID 关联可见历史，避免分支、长会话尾部及重复计数问题。
- **工具用时可靠性**：优先使用 Pi 报告或客户端单调时钟测得的时长；两者都不可用时不再用可能跨越休眠或系统时钟调整的墙钟差值填充。

## v0.10.18 · 2026-11-12

- **会话搜索**：限制过长查询；索引文件分块读取和扫描；删除会话时等待索引写入结束并清理 sidecar，避免后台任务重新创建已删除索引。
- **长会话界面**：限制会话轨道预览；增量维护轮次元数据；搜索结果按页展示，减少流式更新和历史列表的重复工作。
- **输入与本地状态边界**：限制编辑器内联图片总量、Marketplace 与定时任务文件大小、记忆账本条目数及错误文本长度；项目设置通过已验证的工作区句柄读取。
- **远程推送性能**：将授权状态文件检查限制为最多每 250 毫秒一次，同时保留空闲轮询刷新。

## v0.10.17 · 2026-11-12

- **远程访问性能与边界**：流式事件推送通过状态文件指纹避免反复读取和解析 JSON，并拒绝过大的远程访问状态文件。
- **定时任务性能**：轮询通过文件指纹跳过未变化任务文件的解析；只在任务到期时检查运行锁，并减少无待恢复任务时的锁检查。

## v0.10.16 · 2026-11-12

- **会话搜索**：取消固定只检查最新 240 个会话的限制；并发收集候选文件元数据，同时继续拒绝越出会话根目录的符号链接。
- **子 Agent**：支持取消排队中的任务；任务栏和子 Agent 树提供停止按钮；改进 `outputSchema` 校验与 JSON 结果解析。
- **计时保存**：恢复长会话尾部读取后错位的计时样本；通过有界 journal 和定期压缩保存样本，避免 localStorage 键持续增长。

## v0.10.15 · 2026-11-11

- **构建互斥**：开发、构建、打包和 UI 检查共用构建锁；中断时终止整个子进程树，避免并发写入 `out/` 造成缺文件。
- **子 Agent 可靠性**：为排队与运行中的任务增加超时和按任务取消；只有未产生模型或工具事件的启动失败会重试。任务可用 `outputSchema` 校验结构化结果，深度或属性过大的 schema 会明确失败；任务栏与详情显示短标签、实时回复和超时状态。
- **Pi CLI 更新**：开发版更新过程显示进度，并在更新期间等待已有 CLI 命令结束、停止空闲 Pi 进程；打包版继续随应用版本更新。
- **计时与会话轨道**：TTFT 改为在 Pi 进程内计量 `agent_start` 到首段文本；用户轮次计时键避免同毫秒消息冲突，同时修复会话轨道最后一轮回复不刷新的问题。

## v0.10.14 · 2026-11-11

- **TTFT 统计**：按每次模型请求统计从 `turn_start` 到首个非空文本、思考或工具参数增量的时间；排队、重试等待和工具间隔不计入，并清除旧口径样本。
- **子 Agent 启动**：当 Pi 脚本路径不可用时，沿用应用解析出的 Pi 命令及参数，避免退回到系统 PATH 中未安装的 `pi`。
- **任务面板**：非 Git 工作区不再显示更改、提交和提交历史入口。
- **应用图标**：更新统一的三色 Pi 标记并刷新 Windows 任务栏图标，同时保留原 NSIS 安装身份以支持升级。

## v0.10.13 · 2026-11-11

- **Windows 启动**：通过 `cross-spawn` 启动 `.cmd` 与 `.bat` shim，避免 Pi CLI 在 Windows 上无法启动。
- **进程日志**：stderr 诊断尾部限制为 256 KiB 和 200 行，避免异常输出占用过多内存。
- **隔离运行**：`PI_DESKTOP_USER_DATA` 同时隔离 HOME、Pi 配置和会话目录，不读取系统用户目录中的 Pi 数据。

## v0.10.12 · 2026-11-11

- **配置写入可靠性**：为 Pi agent 设置、Marketplace、MCP 和提供商文件增加跨进程锁与原子替换，降低同时运行多个窗口或 Pi 进程时互相覆盖配置的风险。
- **远程访问状态**：启动过程中若另一个应用进程关闭了远程访问，当前进程会跟随已保存状态并停止监听，不会再次启用。
- **损坏值恢复**：设置文件含合法 JSON 但工作区路径或字符串字段类型异常时，回退到安全默认值，避免启动和新会话流程崩溃。
- **用量统计**：TPS 只配对已完成回答的 Token 与生成时间；流式回答期间复用完成样本，避免每个文本增量都重新汇总整段会话。
- **回归测试稳定性**：隔离用量测试的会话目录，并补齐运行状态测试所需的文档事件监听桩。

## v0.10.11 · 2026-11-11

- **流式回复性能**：增量解析已完成的 Markdown 区块，长回复生成时只重新解析尾部内容。
- **工作区并发可靠性**：按路径串行处理添加和移除；跨窗口设置合并会保留移除记录，避免旧状态把已删除项目加回来。
- **会话生命周期**：串行化 Pi 运行中的会话文件重绑定与停止清理；避免状态刷新竞态覆盖较新的会话状态，并清理删除会话的缓存。
- **设置与任务清理**：模型选择和提供商变更按序写入；提供商配置校验失败时避免部分落盘，定时任务锁释放失败时仍继续清理运行槽。

## v0.10.10 · 2026-11-11

- **队列内存保护**：限制每个工作目录与全局的待执行任务数，并为排队请求设置总载荷上限，避免连续提交导致内存无界增长。
- **会话状态性能**：使用反向索引处理会话别名迁移，降低大规模会话重键的扫描成本；改进非活动会话 LRU 处理，并在淘汰或删除会话时回收对应的视图和流状态。
- **运行状态修复**：会话重键时迁移自动重试标记，并在运行启动或停止时清理旧标记。

## v0.10.9 · 2026-11-11

- **会话目录兼容**：切换自定义聊天目录后，最近 16 个目录仍可用于列出、搜索、统计、删除和恢复旧会话；新聊天继续保存到当前目录。
- **文件浏览与搜索**：为工作区文件列表和搜索补充扫描上限与截断状态，界面可以区分完整结果和受限结果；继续通过已验证的文件句柄读取内容。
- **终端与运行生命周期**：为终端输出增加序号确认与背压处理，修复启动和窗口关闭时的资源清理；改进 RPC、子 Agent 和定时任务的可靠性与状态边界。
- **工具与集成可靠性**：强化 Git、Marketplace、提供商网络请求和会话操作的输入校验、取消处理与错误恢复。

## v0.10.8 · 2026-11-10

- **应用更新**：设置页检查 GitHub 最新发行版并提供下载页入口；打包应用使用随 Pi Desktop 更新的 Pi CLI，避免向 `app.asar` 执行 npm 安装。
- **会话与工作区安全**：会话运行绑定到所属工作区；移除工作区时停止其运行并阻止关闭期间的新启动；文件定位、打开和用量查询限制在已授权路径内。
- **运行与界面可靠性**：修正开发启动时继承的 Electron 环境变量，完善 RPC smoke 脚本的 UTF-8 分块解码，并修复最大化面板覆盖层中的会话轨道显示。

## v0.10.5 · 2026-11-10

- **长会话侧边栏性能**：增量更新活动会话的摘要，并复用会话路径索引，减少侧边栏更新时对长 transcript 和会话列表的重复扫描。

## v0.10.4 · 2026-11-10

- **长会话流式性能**：同一帧积压的多个 Pi 事件共用一次 transcript 数组副本；消息去重和终端输出更新通过索引定位，避免反复扫描历史记录。批处理中仍按每个事件保留各自的会话、运行和轮次上下文。

## v0.10.3 · 2026-11-10

- **长会话性能**：流式更新按变更位置重建受影响的回合，并缓存会话项索引；隐藏历史计数、会话轨道和分支目标不再在每个增量上重复扫描整段对话。
- **Git 文件名安全**：单文件暂存、取消暂存、差异和还原操作将文件名按字面路径处理，避免特殊文件名被解释成 pathspec 并误操作其他文件。
- **缓存与删除清理**：限制高亮缓存的条目数和单项代码大小；删除会话时同步清除对应的展开状态。

## v0.10.2 · 2026-11-09

- **手机伴侣会话引用**：会话列表和详情查询不再把浏览过的每个文件永久保存在主进程；仅活跃事件流保留引用，最后一条流关闭后立即释放。
- **自动标题状态**：限制长时间运行期间保留的会话与草稿标记数量；清理被淘汰会话的等待任务，并在读取重试耗尽时释放重试与草稿状态。

## v0.10.1 · 2026-11-09

- 修复手机伴侣设置页的安全提示没有按中文界面翻译的问题，并增加回归测试，确保完整提示内容始终送入翻译流程。

## v0.10.0 · 2026-11-09

- **会话记忆**：从已结束对话中提取可复用的项目知识与明确偏好，按项目或全局管理；设置页可查看、删除和清空，默认跳过使用过外部工具的对话，并在写入前脱敏。
- **手机伴侣**：可用一次性配对码连接可信局域网中的手机，查看已登记项目与会话、阅读记录并发送消息；手机请求继续遵循会话的 Pi 权限。局域网传输使用 HTTP，不加密。
- **定时任务**：支持一次、每日和每周计划；每次执行都使用独立 Pi 会话，并跨应用实例协调运行、记录完成、失败或中止状态。
- **项目安全与 Agent 默认值**：项目本地配置默认不信任，设置后才加载；集中配置新会话的模型、推理强度、权限与任务模式，并单独控制电脑操作能力。
- **Git 与工作区**：分支菜单补充 worktree 创建、切换和移除；目录写操作与会话运行共享跨进程锁，避免 Pi、Git 操作和多个桌面实例同时改写重叠工作区。
- **会话与工具可靠性**：强化会话文件和工作区文件的路径校验及句柄复用；改进长会话读取、搜索索引和取消过期搜索；补充上下文用量拆分、技能发现、会话标题同步与流状态回归。
- **桌面体验**：完善任务进度、分支与文件面板、远程移动界面和设置文案，保持项目、会话和后台运行状态相互独立。

## v0.9.1 · 2026-11-07

- **会话统计**：用量摘要拆为两处：轮次/步骤、TPS 与 Token/缓存命中率留在输入框下方；点击生成读数可查看模型耗时、工具耗时、平均 TTFT 与输出速度。新增客户端计时并按会话保存，Pi 提供工具耗时则优先使用；没有历史样本时明确显示未记录，不补造数据。
- **上下文面板**：重开旧会话时，改用最新助手消息的 Token 用量和所选模型上下文窗口估算占用；Pi 的实时窗口数据优先，面板注明读数来源，避免显示空值或错误百分比。
- **归档会话**：会话可从侧栏归档，并在设置的「已归档会话」页恢复；归档只隐藏侧栏入口，不删除磁盘上的会话文件。
- **桌面通知**：将系统通知改为应用内的悬浮卡片，跟随浅色/深色主题，最多堆叠三条；点击可返回对话，通知可单独关闭。
- **运行时审阅与子智能体**：文件差异在工具修改完成后及时刷新；右侧子智能体页可打开对应对话，并持续显示最新进度和输出。
- **自动标题**：修复标题带句号时被误拒绝、图片请求缺少标题输入、首轮快速追问导致跳过等情况；读取会话记录时短暂重试，标题模型失败时用脱敏后的首条请求兜底。
- **界面修整**：继续整理快捷键、设置、用量面板、工具行、市场和窄窗口布局，修复若干对齐与刷新问题。

## v0.9.0 · 2026-11-06

- 新增「插件与技能」市场页：47 个插件与 25 个技能来自 GitHub 与 pi.dev 目录，可搜索、按分类/星标筛选、按星数或更新时间排序；支持「我的」只看已安装。安装全部走 `pi install`，渲染进程只传条目 id，主进程回查快照后再执行，安装前一律二次确认。刷新走四条 GitHub topic 搜索，结果原子写入 `marketplace-cache.json`，离线时仍可用内置快照。「管理」页可启用/停用/移除已装包，并直接开关或删除 MCP 服务器。
- 修复插件市场安装全部失败：无项目时安装命令的 cwd 是 `<userData>/chats`，而该目录从未被创建，Windows 上 `spawn` 遇到不存在的 cwd 会抛 `spawn <exe> ENOENT` —— 错误信息指向可执行文件，看起来像「Pi 找不到」。现在 `projectlessRoot()` 会先建目录，`runPiCli` 在目标目录消失时回退到 `process.cwd()`，并补了 `tests/pi-cli.test.ts` 回归。
- 侧栏项目不再「用哪个置顶」：顺序改由 `settings.projectOrder` 保存，覆盖已登记项目与仅从会话发现的项目；`lastOpenedAt` 只记活跃时间，不再参与排序，`dedupeWorkspaces` 去重时保留原位置。项目行拖动改为移动 4px 即开始（去掉长按 420ms），带插入线、边缘自动滚动与指针捕获，动作菜单另有「上移 / 下移」。
- 会话流：重试、压缩等 notice 归入「过程」，与工具/思考一起折叠 —— 已完成的回合不再把一串「重试成功，已继续对话」留在折叠之外；只有 notice 的回合也仍可展开查看。
- 输入框下方新增居中的用量行：左侧上下文圆环（点击打开 Pi 的上下文用量面板，含压缩入口与自动压缩/重试开关），右侧一行可点击摘要（用量、缓存命中率、生成速度、首字延迟），点击展开用量明细浮窗，含 Token 拆分与费用、命中率公式、生成口径说明、消息统计。TTFT/TPS 由客户端在首个文本增量与 `message_end` 之间计时后派生，不伪造历史会话的时间数据。
- 任务状态栏改为内容自适应高度（不再固定撑满），并给收起/展开加上宽度与透明度过渡；干净工作树时「变更」行不再显示孤零零的 0。
- 「插件与技能」「定时任务」改为独立 desk page：进入后不再残留聊天输入框、目标栏、计划条与任务栏；定时任务删除改为行内二次确认，不再弹系统对话框。
- 设置去掉「插件」页（内容已由市场「管理」页与「常规 → 项目安全」承担），新增「键盘快捷键」页；`Ctrl+,` 打开设置，快捷键表统一到 `lib/shortcuts.ts`，与 `Ctrl+/` 弹窗共用同一份渲染，两处不会再走样。
- 用量热力图恢复 12px 小格并按列均分铺满整行，间距回到 4px。
- 修复按钮重影：定时任务行内确认时图标按钮与确认条挤在同一槽位导致叠字；工具面板标签关闭按钮残留旧规则的 `margin-right` 与绝对定位冲突而偏移。
- 新增 `docs/marketplace.md`；`AGENTS.md` 补充项目顺序、desk page、设置与快捷键、一次性 Pi CLI 进程、用量行等约定。

## v0.8.3 · 2026-11-05

- 使用情况页再次重排，对齐参考界面的读数方式：消耗总览改成两行四列 —— 上排总成本、总请求数、真实消耗 Tokens、缓存命中率，下排新增输入、输出、缓存写入、缓存命中；「真实消耗 Tokens」加下划线强调，三个需要解释的数字带内联提示气泡（自定义浮窗，不是系统 tooltip）。热力图改为近 180 天，单元格随列宽铺满整行，不再出现横向滚动条；模型用量分布右侧改为限高抽屉，超出部分下滑查看，左侧柱状图的柱子按标签行预留高度，最左侧那根不再顶出绘图区（原先 `height: 100%` 的柱子加上标签会高出绘图区 20px，看起来跟旁边不对齐）。同时清掉上一版遗留的周期卡片、用量明细与模型列表样式。
- 窗口按钮区域不再只在主界面与标题栏一致：打开的对话框会盖住整条标题栏，现在按遮罩合成后的颜色发给系统，设置等浮窗打开时那一块与同一行其余部分同色。关于页卡片与页面同色。
- 设置「常规」新增「托盘持久化」开关：打开后关闭主窗口不再退出，而是收进系统托盘 —— 托盘图标单击或双击把窗口叫回来，右键菜单是「显示主窗口 / 退出」（跟随界面语言）。隐藏只在托盘图标真的在时发生：图标缺失、截图脚本与真正的退出仍然照旧关闭窗口，不给用户留下回不来的应用。托盘模式还会持有单实例锁，再启动一次不会开出第二个看不见的窗口，而是把已经在托盘里的那个叫到前台；托盘关掉时不持锁，行为与以前一致。
- 任务栏图标换成 Pi 像素标：开发运行时进程是 `electron.exe`，窗口没有自己的图标时任务栏画的就是 Electron 原生图标。窗口现在带上了 `build/icon-pixel.ico`，但光有图标还不够 —— Windows 会把 AppUserModelID 连同「第一次登记时的名字和图标」一起缓存下来，之后谁都换不回来：`dev.pi.desktop` 这个 id 最早是被一个还带着 electron.exe 图标的开发运行占下的，它于是永远停在 Electron 原生标上；改 exe 里的图标、刷新图标缓存、重建开始菜单快捷方式都换不掉它。真正起作用的是两件事：① 换一个 shell 从没见过的 id（`dev.pi.desktop.v2`，与 `electron-builder.yml` 的 `appId` 一致）；② 这个 id 只挂在窗口上，不挂进程 —— `app.setAppUserModelId` 会把这个 id 按**可执行文件**的图标登记给进程，窗口再声明同一个 id 就继承那份登记、自己给的 `appIconPath` 被忽略。两条都做到之后，任务栏按钮与 Alt-Tab 都是像素标，按钮标题也从 "Electron" 变成 "Pi Desktop"。托盘图标取 .ico 里 32px 那一帧，不再被拉伸成糊的。.ico 的帧目录解析集中到 `src/main/ico.ts`，`native-icons.ts` 读程序图标也走同一段代码，不再有两份解析。
- 修复窗口取色在无 DOM 环境下抛错：`syncWindowChrome` 直接调用 `getComputedStyle` 与 `document.querySelectorAll`，而单元测试的 DOM 替身只有 `documentElement` 与动画帧，于是 `bootstrap()` 中途抛错、运行态停在 `idle`（19 项用例失败）。现在这两处按能力守卫，测不到布局时退回「只报主题」，主流程不再中断。
- 验证：`npm run typecheck`、`npm run build` 通过；`npm test` **409 项全部通过**。设置浮窗打开时窗口按钮色为遮罩合成后的 `#bbbdbf`，关闭后回到标题栏的 `#f7f7f3`。托盘开关在「常规」里可点并落盘（`trayPersistent: true`），关窗后进程存活、窗口隐藏；运行中窗口的图标句柄导出为 48×48 与 24×24 的 Pi 像素标。任务栏本身也做了实测：用 `PrintWindow` 渲染 `Shell_TrayWnd` 抓下真实任务栏，开发运行与打包版的按钮都是 Pi 像素标、标题是 "Pi Desktop"；对照实验（同进程开多个窗口，只改窗口 id 与进程 id 的关系）确认了上面两条规则 —— 只有「窗口 id 与进程 id 不同」或「根本不设进程 id」时任务栏才画像素标。打包产物 `release/win-unpacked` 的 `resources/` 已带 `icon-pixel.ico`，打包版运行起来取到的是同一个像素标，关窗后同样收进托盘。

## v0.8.2 · 2026-11-04

- 任务栏「交付物」不再是目录树，改成一张平铺的文件清单：没有目录行、没有缩进、行上不显示路径。每行就是一个 20px 图标位加一个文件名，所以名字全部同列、行高一致，顺序按会话里实际写入的先后；完整路径留在悬停 tooltip 与点击目标里。唯一例外是两个产物重名（`server/store.js` 与 `web/store.js`），那两行才在右侧标出各自所在目录，因为只凭名字分不开。规则在 `lib/task-panel.ts` 的 `listDeliverables`。之前那套按目录折叠的树被彻底去掉：它把每个目录变成一行、把目录里的文件往里挂一级，而写到项目外的绝对路径（聊天文件在 `C:/Users/…/pi-desktop/chats/`）会被拆成 `C:` → `Users` → `Facron` → `AppData` → `Roaming` → `pi-desktop` → `chats` 七行目录套一个文件，全是噪声。界面回归第七条用例改为量：目录行为 0、每行同列同高、重名两行带目录、其余行不带、`title` 仍是完整路径；`output/audit/rail-check.mjs` 打印这些数字并导出截图。
- 修复「已编辑 N 个文件」卡片出现得太早：会话还没跑完，卡片就已经把当轮改过的文件统计出来了，看起来像这轮工作已经结束。现在这张卡片是一轮的结语，只在对话落定后出现（`Thread.tsx` 里 `turnChanges.length > 0 && !liveTail`）；运行中每个文件仍由上方的工具行逐条显示，一点信息都不少。界面回归补了一条：把运行状态置为未落定，确认卡片不在；置为落定，确认卡片出现。
- 流式正文改为按 Markdown 块分段渲染：已完成段落只解析一次，每个增量只重解析正在写的尾部（`lib/streaming-markdown.ts`、`StreamingText.tsx`）；同一帧里的连续文本增量在进入 reducer 前合并，长回答不再每帧复制一遍整段 transcript。任务栏的交付物只扫描路径、不再每帧为每次编辑构建行级 diff；会话轨道也按轮缓存，已完成轮次的提示不再随流式增量重算。
- 修复 Markdown 代码块一直没有落到 `CodeBlock` 的问题：`pre` 渲染器原先用 `child.type === 'code'` 判断子元素，但 react-markdown 会先把 `code` 映射成自定义组件，判断永远不成立，于是代码块只有裸 `<pre>`，没有语言标签、复制/追问按钮和语法高亮。现在 `pre` 直接读取代码子元素的 `className`，代码块恢复完整渲染。
- 完成态摘要移到回合顶部，改为参考界面的单行样式：「已完成，用时 8分43秒」配一个折叠箭头；展开时显示当轮工具/思考过程，收起时只保留最终回复。摘要不再使用横线分隔，也不再压在答案前面或落到回合末尾。
- 修复启动时可能停在「打开项目文件夹」却没有对话框可操作的空状态：当没有可恢复的项目时直接进入无项目新对话并持久化 `activeWorkspaceId: null`；欢迎页不再显示打开项目按钮，输入框始终可用。
- 模型切换不再冷启动 Pi：在尚无进程的草稿或已保存会话上切换模型只保存选择（草稿随下一条消息启动，已保存会话在下次启动时补发 `set_model`），不再为了换模型先等一个 Pi 进程启动；模型面板的推理档位改为读取 Pi 的本地 `models.json` 与随包 provider 目录，首次查询从约 4.5 秒降到几毫秒，已有实时状态的会话也不再重复查询目录。
- 模型选择器补齐常用操作：最近使用的模型排在列表顶部，其余模型默认收进「其他模型」；搜索按分隔符分词（“sonnet 4”能匹配 `claude-sonnet-4`），上下键移动高亮、回车确认，最近选择记在本地（最多 20 个，列表显示前 3 个）。
- 设置页细节：关于页进入时不再自动显示「正在检查」，只有点击才检查；外观前景改为纯黑，项目名使用更浅一级的颜色；项目安全与电脑操作的开关统一回到右侧；子智能体模型选择器缩短；移除外观高级里重复的界面语言；色调缩为「正常对比度 / 强对比度」并补上强对比 token。
- 使用情况页重新排布：消耗总览压缩成一行指标并由一个周期选择器控制，显示请求数、总成本、输入、输出、缓存命中与缓存命中率；热力图颗粒放大，悬停改用自定义浮窗显示当天 Token 与缓存命中率；模型用量分布改为左侧彩色柱状图、右侧模型明细；关于页卡片与页面背景同色，系统窗口按钮区域与标题栏颜色统一。
## v0.8.1 · 2026-11-04

- 新聊天下方新增「插件」入口，紧接其下新增「定时任务」入口；两项均以纯黑色显示。定时任务支持一次性、每天和每周执行，在选定项目中为每次运行新建独立对话，并可编辑、暂停、立即运行或删除。
- 新增局域网手机远程访问：扫码一次性配对后，可在手机浏览器选择项目和已有会话、查看实时对话并发送消息；设备凭证可在桌面端撤销。服务默认关闭，并提示局域网 HTTP 未加密。
- 「插件」入口直接打开设置里的插件页（MCP 服务器、项目扩展信任、已加载的技能与插件命令），不必先进设置再找那一栏。
- 设置新增「智能体与会话」页，对齐参考应用的那一整页：Agent 默认值（默认模型 / 默认权限 / 默认推理强度 / 默认计划模式）、子智能体（模型与推理强度，留空即跟随会话）、输入框（自动提及粘贴的图片）、消息折叠（自动折叠工作过程、工具调用汇总）、会话标题（自动生成标题）。每一行都是说明在左、控件在右，全部即时保存；两个模型选择器读提供程序目录并按 provider 分组，没有 Pi 进程也能选。
- 新会话默认值真的会落到进程上：扩展源码按进程重新生成，所以默认计划模式在「Pi 没有可恢复的 sessionFile」时烘进 `task-modes` 扩展，首轮请求之前工具表就已是只读的（`read`/`grep`/`find`/`ls` + 计划工具）。已经打开或从磁盘恢复的对话保留自己记录的模式，设置变更也不广播 `/desktop-mode` 去打断正在跑的会话。
- 子智能体模型与推理强度烘进 `subagent` 扩展，优先级是「调用自带参数 > 设置 > 发起任务的会话」；留空时子进程 argv 与改动前逐字节相同。写进设置的值必须是 `provider/id` 与 Pi 的小写档位名，别的形状一律降级为空——那是 argv 里的字符串，不接受自由文本。
- 折叠与工具汇总都是投影，不是新状态：`autoFoldProcess` 只决定 `ProcessTrail` 那条已有的折叠默认值（开=已结束的过程保持折叠，正是今天的行为；关=一直展开），`toolCallSummary` 只让运行中的连续调用先汇成一行、点开才逐条显示。没有新增事件分支，没动 `lib/thread.ts`，重开会话渲染一致。
- 粘贴图片可选「自动提及」：新增 `fs:savePastedImage`，把剪贴板里的图存进当前工作目录（无项目时存进 `<userData>/chats`），并以 `@相对/路径 ` 落进输入框，与手工挑选的 mention 同一个形状；附件通路不变，`wx` 写入不覆盖同名，目录不可写时只降级成「仅附件」。开关在 `addFiles` 上，拖进来的图片同样生效。
- 自动生成标题：首个问答结束后用一次 `pi --print --no-session --no-tools …` 的独立进程为新对话取名，命名仍走原来的门（热会话 `set_session_name`，冷会话追加一条 `session_info`），绝不自己写 JSONL。中止、草稿、已有名字、已试过的会话一律跳过；模型回复只当数据（压成一行、去引号、限长、拒绝以句号结尾的拒绝语），失败最多留一行日志。默认关，因为它会额外花一次模型调用。
- 修掉一处会静默失效的组合：网关提供程序的模型 id 本身带斜杠（`openrouter/anthropic/claude-…`），而新加的校验只允许一个斜杠，于是选择器能选、设置里能存、子智能体却什么也不做。id 半边现在允许斜杠，`tests/subagent.test.ts` 补了这条。
- 验证：本次 `npm run typecheck` 与 `npm run dist` 通过；本次打包未运行测试套件。
- 新增 Codex 风格「记忆」：会话结束后由后台独立 Pi 进程提取持久偏好、项目知识与失败经验，按项目隔离并以 UTF-8 字节限长注入新会话；设置页可查看、删除、清空，或用「从最近对话学习」补学。默认跳过使用过 MCP、网页搜索或电脑操作的对话，并支持单独设置提取模型。
- 界面字体与字号 1:1 对齐 MCode standard preset：正文 14/21、小号 13/18.57、辅助 12/16、对话框标题 20/28、欢迎页标题 28/35；中文由系统栈落到 Noto Sans SC，代码改用随包分发的 JetBrains Mono（12/20，diff 12/21.6，终端 12/14.4）。侧栏标题、菜单、工具行、Markdown 标题、任务栏与设置行同步到对应角色。
- 文本大小预设改为 MCode 的 12 / 14 / 15 / 16 四档（小号 / 标准 / 大号 / 超大号），旧的 0.92 / 1.1 / 1.22 存储值会自动迁移；大/小号快捷键不再因旧值失效或反向。
- 设置里的开关统一移到行右侧：外观通知、用量自动化、插件/项目信任、项目安全与记忆页的开关现在都是「说明在左、开关在右」。
- 新增 `docs/mcode-typography-alignment.md` 记录 MCode 实测字号、行高、字重、字体文件与 Pi 的例外；`tests/font-scale.test.ts` 固定预设与迁移规则。
- 右侧工作区面板对齐 MCode：固定宽度的页面标签（悬停关闭、拖动排序、右键批量关闭）、「+」页面菜单、空面板的「从这里开始」卡片、可最大化的面板；Files 与 File changes 改为预览/差异主区加右侧文件树的分栏布局。
- 侧栏项目行去掉会话数字徽章；右侧动作槽位保留，悬停时只显示操作按钮。
- 修复 Windows 上 Segoe UI Emoji 注册路径为空导致的 emoji 方框问题：主进程读取系统 emoji 字体，渲染器通过 FontFace API 注册后统一用于项目图标与正文。
- 设置对话框移除底部保存栏；个性化指令改为自动保存，关闭对话框时也不会丢失最后输入。
- 侧栏会话行的运行/未读标记不再顶开标题：标记原本作为 flex 子项排在名字前面，没有标记的行不留槽位，于是一个会话开始运行就把它的标题往右推了 20px，跟同组的其他行错开。现在标记挂在行的缩进槽里（绝对定位，脱离文档流），所有会话标题与项目名同列（`--sidebar-session-indent: 36px`），圆点和转圈共用同一个 14px 槽并与项目图标同心。界面回归新增一条检查：逐行比对标题列，并注入标记确认列不动。
- 修复右侧面板最大化后「出不来」：最大化面板原本用 `--z-floating`(40)，压过了外壳右上角的面板开关(26)和面板自己的「+」页面菜单、标签右键菜单(30)——唯一能退出最大化的控件全被最大化状态本身盖住，点什么都没反应。现在它回到面板自身的层级 `--z-drawer`(25)，仍然盖住会话与任务栏，但开关和浮层都在它之上；另外新增 Esc 退出最大化（有对话框/菜单/灯箱打开时不抢 Esc），新增一条界面回归检查逐条命中测试这些出口。
- 面板右上角的三个控件统一成同一个按钮：`+` 与最大化原先是 8px 圆角、比外壳面板开关高出 2.3px，右上角的间距是 3px 而标签条内部是 4px。现在三者都是 30×30、`--r-sm`(6px) 圆角、同一色，并且共用一条中线（面板开启时以 `--toolpanel-head-h` 为带高，关闭时以 `--panel-head-h` 为带高，都从 `--panel-head-rule` 这条 1px 分隔线下方起算）；`--panel-toggle-reserve` 改为按 30px 控件计算，右上角间距与标签条一致。界面回归新增逐条比对（尺寸、圆角、中线）。
- 修复「回到顶部 / 回到底部」按钮跑到会话区顶部的问题：`global.css` 里删除闪烁光标 keyframes 时残留了一个孤立的 `}`，CSS 解析器把它后面整条 `.scroll-jumps` 规则一起吃掉了，容器因此退回 `position: static` 变成 flex 子项。现在两个按钮横排悬浮在输入框正上方，并与输入框共用同一条中轴（任务栏收窄右侧留白时也保持对齐）；悬浮带本身不接收点击。界面回归新增一条探针检查，直接验证该规则生效且与输入框对齐，防止再被语法错误吞掉。
- 图片页底部的「在文件管理器中定位」去掉文字，只留图标：窄面板里这段中文折成了三行，把底部的元信息撑高。现在悬停由 tooltip 说明，读屏拿到同样的 `aria-label`，与 `FileViewer` 的定位按钮统一成一个键名；界面回归补了一条检查（按钮无文字、有 tooltip、元信息保持一行）。
- 右侧面板空页面去掉「点击对话中的文件，在这里查看。」这行提示：六张卡片已经说明每个页面是干什么的，这行属于会被跳过的说明文字。起始页现在直接从「从这里开始」的标题加卡片开始，仍然居中在面板里。
- 任务栏「交付物」的行对齐修正：① 树里每一行都有同一个 20px 前置槽——文件把图标 tile 放进去，文件夹留空（右侧折叠箭头已经说明它是目录）。原先文件夹行不留槽，`docs` 的名字比旁边的文件名靠左 28px，和侧栏会话标记顶开标题是同一个坑。② **文件行不再缩进**：交付物读起来是一张文件清单，所以不管在哪个目录里，所有文件行都占同一列，目录改由行尾的辅助色标出来（`career-os-2-upgrade-status.md   docs/`、`subagent-prompt.txt   docs/agents/`），占名字没用完的宽度，名字先截断、完整路径仍在悬停 tooltip 与点击目标里；只有目录标题行按层级往里缩 14px，因为那一行的职责是结构。③ 只有一个文件的目录不再折叠：它是那个文件的路径，不是一个分组，展开成一行并带上目录提示；两个文件以上（或带子目录）的目录仍然是分组。展开在排序之前完成，展开出来的文件与其他文件按名字排，不会留在目录块里。规则在 `lib/task-panel.ts`；界面回归第七条用例逐行量列位置、子目录的 14px 步长与每行的目录提示，`output/audit/rail-check.mjs` 打印这些数字并导出任务栏截图。

## v0.7.3 · 2026-11-03

- 任务栏对齐 MCode：四段改为「环境信息 / 后台任务 / 进度 / 交付物」；分支改为标题下的副标题，增删行数回到「变更」行右侧，后台任务状态点移到行尾，完成的计划步骤改为实心圆点加删除线，交付物改为可折叠的目录树，分区折叠改为 180ms 网格动画。
- 界面改为分区级容错：单条消息、单个工具卡片或右侧工具面板出错时，只显示「渲染失败」与重试按钮，其余部分照常可用，不再整页崩掉。
- 会话树改用显式栈解析，超深的分支不再把渲染线程的调用栈撑爆。
- 后台保留的非当前会话最多 10 个，按最近使用淘汰，长时间开着多个会话时内存不再只涨不落。
- 验证：`npm run typecheck`、`npm test`、`npm run build` 和 7 组 Electron 界面回归检查通过。

## v0.7.2 · 2026-11-01

- 任务模式扩展为普通、目标、计划和子智能体四种，并新增 `/plan`、`/goal`、`/subagent` 命令；斜杠菜单在 Pi 冷启动前也能看到这些命令，模式状态随 Pi 会话保存。
- 计划模式只开放只读工具；新增 `exit_plan_mode` 计划提交工具，用户批准后自动退出计划模式并继续实现。
- 目标模式新增目标条：显示当前目标与状态，可暂停、恢复、编辑或清除；目标在模式切换后仍保留。
- 新增子智能体工具：可把单个任务或最多 8 个并行任务交给隔离上下文的独立 Pi 进程，并汇总输出、用量与失败信息。
- 右侧工具面板新增「Subagents」页，按 DeepSeek Harness 的紧凑目录样式显示子智能体：状态栏、任务名、当前活动，以及右侧的 token 用量与耗时；点击任务进入该子智能体的会话查看完整对话、工具调用和输出，切换聊天后继续更新，重开会话可恢复结果。
- 右侧工具面板改为浏览器式页面标签：顶部是已打开的页面及关闭按钮，「+」打开工具导航页，Files、File changes、Subagents 等功能作为导航入口打开为标签页。
- 输入框移除队列/引导切换图标，消息投递方式统一由设置决定，输入栏只保留发送、停止和模型控件。
- 修复终端标签切换时重复执行交接命令的问题，每个请求固定交给一个终端标签。
- 修复批量子智能体忽略顶层工作目录的问题，保留每个任务单独指定目录的能力。
- 修复编辑目标后切换会话导致草稿覆盖另一会话目标的问题。
- 修复跨项目打开会话时，旧 Git 查询结果或失败覆盖新项目状态的问题。
- 文件悬停预览恢复每页 200 行，支持前后翻页，避免大文件一次渲染全部行造成卡顿。
- 旧桌面主进程无法加载新任务模式时，明确提示完整退出并重开 Pi Desktop；界面回归增加真实 Pi RPC 的四种模式切换检查。
- 侧栏修复：去掉项目行的选中气泡，仅保留会话行自身的选中态，避免项目行与会话行叠成两块灰色气泡。
- 侧栏对齐 MCode：项目可戴表情图标与颜色（点项目图标打开选择器，支持中英文关键词搜索），会话行新增未读蓝点、失败红点与「等待输入」标签；项目行右侧改为常驻动作槽位，悬停时计数徽章让位给按钮，标题不再位移。
- 验证：`npm run typecheck`、`npm test`（310/310）、`npm run build` 和 6 组 Electron 界面回归检查通过；新增 `npm run test:ui` 复跑界面检查。

## v0.7.1 · 2026-10-31

- 视觉审查修复：修复深色项目选择弹层白底与 5 个未定义设计 token，统一浮层表面、边框、圆角与阴影。
- 设置与主题：外观页显示真实生效的 token 颜色，默认值不再误标为 ChatGPT；预设和字体名称完整国际化；提升深浅主题文字/边框对比度与浅色选中文字可见性。
- 布局修复：用量卡片不再拆词，设置导航不再换行，侧栏与设置页底部增加渐隐与分隔，分支菜单单行且不再常显滚动条。
- 对话与文件：文件变更行使用相对路径，新建文件补 `+N` 统计并压缩行高；错误回复下不再残留 Response details 图标；终端面包屑与图标对比度修复。
- 文件面板：右侧 Files 文件树补上独立滚动容器，长项目可以滚动查看全部文件；对话末尾的文件变更默认显示 3 行，剩余文件通过“展开显示”箭头查看。
- 界面动效：右侧工具面板打开/关闭增加滑入淡出过渡，浮层遮罩同步渐隐，不再瞬间弹出或消失；修复收起过渡期间标题栏与面板各显示一个面板按钮的问题。
- 终端：重做为真实 PTY 终端（node-pty + xterm.js），有提示符、工作目录、交互程序和滚动缓冲；可在设置中切换 PowerShell / CMD / Git Bash / WSL，并支持复制、清屏和重启。
- 推理强度选择器：模型不支持当前/保存的强度时自动落到最近支持档位，不再出现“最高”配空白滑条；冷启动无级别时改为文字提示。
- 稳定性：窗口尺寸按内容区保存并在启动时复正，修复 Windows 高 DPI 下窗口每次启动变大的问题。
- 设计系统：清理未定义变量与重复规则，57 处硬编码字号仅保留 4 处有意为之的字号预览，补齐焦点样式并移除全部 `transition: all`。
- 验证：`npm run typecheck`、`npm test`（229/229）、`npm run build` 与 11 个场景的亮/暗主题截图验证通过。

## v0.7.0 · 2026-10-31

- 对话流 V2：新增 `stream-events.ts` 规范化事件适配层，统一 thread/run/turn/message/tool 身份、序号与状态；实时流与会话回放走同一投影。
- 组件拆分：新增 `components/conversation/`，将 AssistantMessage、StreamingText、ToolResultPanel、CommandOutput、FileChangeRow、RunSummary、ErrorNotice、LogOutput 独立出来。
- 工具状态：一次调用一个节点，支持 proposed/running/ok/error/aborted；已完成节点不允许被迟到或重复事件回退，未执行的调用在回放和停止后仍显示“Not run”。
- 流式与滚动：文本按帧批量上屏；每个会话独立保存阅读位置（空会话切换不丢失，draft 落盘时迁移）和工具/文件/过程/历史展开状态；Composer 增高不会遮挡最后一条消息。
- 长输出与视觉：工具日志按 200 行分页，工具行 34px，消息节奏 24px；运行状态使用真实工具语义（读取/搜索/编辑/命令），thinking 原文不再渲染。
- 可靠性：文件变更只统计成功的 edit/write；错误回答的 run 显示 Failed 而不是成功摘要；重复 `message_start` 按 messageId 去重。
- 验证：`npm run typecheck` 0 error、`npm test` 223/223、`npm run build` 成功、`npm run test:e2e` 真实 CLI 通过。

## v0.6.0 · 2026-10-29

- 每个热会话使用独立 Pi 进程，跨目录并行，同目录任务排队；切换项目、聊天和搜索结果不再中断后台任务。
- 修复异步发送、停止、状态刷新和分叉时的会话归属，保持原会话与分支独立，恢复历史时沿用自己的模型和推理设置。
- Git 写操作与后台任务共用目录锁，工具审批和终端命令保持独立目标；修复队列取消、直接命令执行及项目移除后的运行状态。
- 退出时等待 Pi 正常清理，修复旧进程事件、闲置回收和启动/停止竞态；流式正文按会话逐帧合并更新。
- 保留当前工作区的提供商参数、字体与输入区域改进，内置 Pi coding agent 继续使用 1.4.0。
- 提供 Windows x64、ARM64 安装包与 x64 免安装版。
- 发布包仅包含程序构建目录，排除本地截图和测试配置。

## v0.5.0 · 2026-10-29

- 汇总此前未单独发布的提供商管理、模型参数导入、权限模式和字体优化。
- 修复主按钮内侧高光造成的双边重叠，保留键盘焦点提示；改善提供商表单、操作按钮和下拉框的窄窗口布局。
- 提供商列表提供独立的编辑与删除操作，删除前确认，保存的密钥不回传界面。
- 将连续工具操作整理为可展开的过程记录，改进思考、命令、错误详情和运行状态呈现。
- 改进项目与分支标记、项目去重和移除确认，移除的项目不再被磁盘上的历史会话自动加回。
- 修复项目切换时短暂显示断线和旧进程事件串入新会话的问题；延长可中止的限流重试预算。
- 发布 Windows x64、ARM64 安装包和 x64 免安装 ZIP，内置 Pi 1.4.0。

## v0.4.0 · 开发版本（未单独发布）

- 模型管理改为提供商卡片入口，支持 Base URL、API Key、OpenAI Chat / Responses、Anthropic Messages 和 Gemini 接口。
- 拉取上游模型时自动填入参数，标明上游、Pi 目录参考和手动修改来源；支持连通性检测、默认模型保存与空闲会话即时切换。
- 增加请求批准、帮我批准和完全访问三档权限，以及普通、Goal 和 Plan 任务模式。
- 改进无项目聊天、新建项目、项目选择、添加菜单与输入区域交互，保留现有会话和项目数据。
- 加快系统字体枚举与列表打开速度，取消逐项字体预览，支持苹方 Regular、Medium、Bold 独立选择。
- 版本名称与版本号同排显示；修复设置浮层焦点和窄窗口交互。
- 发布 Windows x64、ARM64 安装包和 x64 免安装 ZIP，继续内置 Pi 1.4.0。

## v0.3.0 · 2026-10-28

### 界面与会话

- 调整为 Codex 风格桌面工作台，统一侧栏、标题栏、输入框、浮层与深浅主题，改善窄窗口布局。
- 连续工具调用合并为轻量活动摘要，按读取、搜索、编辑与命令汇总；思考内容单独折叠，失败详情自动展开。
- 运行状态只显示一处，明确区分排队、等待回答、执行、断线、停止和未执行；结束后显示耗时分隔。
- 用户消息的时间、复制和编辑图标仅在悬停或键盘聚焦时显示，移开后隐藏，按钮不再显示文字。
- 编辑消息沿用 Pi 分支流程，从原消息之前创建新会话，并把原文放回输入框。
- 整理项目选择、分支切换、模型选择和推理强度控件，改进会话搜索、项目编辑与新聊天入口。

### 工具与设置

- 增加统一工具面板，集中查看文件、Git 更改、任务清单、网页与图片。
- 优化 Git 审查、文件差异和折叠上下文，改进终端与文件查看交互。
- 扩充常规、个性化、模型、外观、用量及插件设置；支持系统字体、主题色和差异颜色配置。
- 用量页面从本地会话记录汇总今日、本周、本月、累计和模型维度的 Token、费用与会话数据。
- 内置 Pi coding agent 升级至 **1.4.0**，补充版本信息及检查入口。

### 修复

- 修复 Windows 路径分隔符、大小写与末尾斜杠造成的项目重复。
- 修复 Git 工作区统计在暂存、未暂存、重命名、Unicode 路径及换行转换下的不一致。
- 修复部分差异上下文折叠后重复显示的问题。
- 会话搜索在当前任务运行时提示等待，避免点击结果直接中断任务。
- 窗口销毁后取消延迟状态保存，避免访问已销毁窗口。

### 下载

- Windows x64：安装包与免安装 ZIP。
- Windows ARM64：安装包。
- 每个发布包的 SHA-256 校验值见 Release 附件 `SHA256SUMS.txt`。

本版本继续使用已有的本地设置与 Pi 会话存储，无需迁移。发布包不包含个人设置、会话导出或开发缓存。
