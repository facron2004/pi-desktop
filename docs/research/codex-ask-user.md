# Codex 的问答（ask user）与回答收尾：一次本地会话日志调研

> 本文是一次**本地** OpenAI Codex CLI（`codex` / `codex exec`）rollout 日志的调研：只读那些 JSONL 记录，不推测日志里没有的东西。
> 为便于公开引用，例子中读者自己的提问、选项与项目名已替换为中性的等价表述；**工具 schema、客户端注入的指令与统计数字保持原样**。
> 结论里提到的两处代码行为（`(Recommended)` 标签与"插话不是另一轮"）在 `AGENTS.md` 与 `src/main/pi/task-modes.ts` 里有对应实现。

## 0. 语料与方法

| 代号 | 大小 / 行数 | 一轮（`task_started`） | 备注 |
|---|---|---|---|
| A | 58.6 MB / 21,251 行（最长行 331 KB） | 101 | 长期会话 |
| B | 80.5 MB / 973 行（最长行 6.8 MB） | 4 | 单行极大 |
| C | 7.6 MB / 2,533 行 | 6 | 真实问答集中在这里 |
| P1/P2 | 各约 0.2 MB / 15 行 | 各 1 | 探针会话，`usage_limit_exceeded`，无模型输出 |

扫描方式：一次性 Node 脚本按字节 `0x0A` 切行、逐行容错 `JSON.parse`（不用 `Get-Content`/`ConvertFrom-Json` 处理大行）。模型与工具内容在 `response_item.payload`（`message`、`function_call`、`function_call_output`、`custom_tool_call`、`additional_tools`、`reasoning`）；`event_msg`、`turn_context`、`world_state`、`compacted` 是另外几类顶层记录。

### 计数总表（本文的全部"硬数字"）

| 指标 | A | B | C |
|---|---|---|---|
| 提到 `request_user_input` 的行数 | **161** | 19 | 24 |
| 阻塞版 `request_user_input` 真实调用 | **0** | **0** | **0** |
| `request_user_input_async` 真实调用 | **0** | 1 | 1 |
| `send_message_to_user_async` 真实调用 | 0 | 0 | 0 |
| 提问条数 / 选项个数 | 0 | 1 / 1 | 2 / 4 |
| 选项标签带 `(Recommended)` | — | **0** | **0** |
| 用户答复信封 | 0 | 1 | 1 |
| 工具调用总数（`custom_tool_call` + `function_call`） | 2,869 | 119 | 325 |
| `final_answer` 阶段消息数 | 86 | 4 | 5 |
| `commentary` 阶段消息数 | 354 | 14 | 30 |

一句话结论：**这套问答链路在 3,313 次工具调用里只被真正用过 2 次**；161 次"提及"几乎全是每轮注入的指令、工具 schema 与逐轮工具台账。真实可引用的问答样本是 2 次调用、3 个问题、5 个选项、2 个答复信封。

---

## 1. 三个工具的契约（schema 逐字）

三个工具不是顶层工具，而是 `functions` 命名空间里的成员：会话开始时客户端注入一条 `response_item`（`payload.type = "additional_tools"`、`role = "developer"`），完整工具表在 `payload.tools`。P1/P2（CLI 0.174.0）声明的仍是这三个，说明契约在调研期内未变。

### 1.1 `request_user_input`（阻塞式，仅 Plan 模式）

```json
{
  "type": "function",
  "name": "request_user_input",
  "description": "Request user input for one to three short questions and wait for the response. This tool is only available in Plan mode.",
  "strict": false,
  "parameters": {
    "type": "object",
    "properties": {
      "questions": {
        "type": "array",
        "description": "Questions to show the user. Prefer 1 and do not exceed 3",
        "items": {
          "type": "object",
          "properties": {
            "header": { "type": "string", "description": "Short header label shown in the UI (12 or fewer chars)." },
            "id": { "type": "string", "description": "Stable identifier for mapping answers (snake_case)." },
            "options": {
              "type": "array",
              "description": "Provide 2-3 mutually exclusive choices. Put the recommended option first and suffix its label with \"(Recommended)\". Do not include an \"Other\" option in this list; the client will add a free-form \"Other\" option automatically.",
              "items": {
                "type": "object",
                "properties": {
                  "description": { "type": "string", "description": "One short sentence explaining impact/tradeoff if selected." },
                  "label": { "type": "string", "description": "User-facing label (1-5 words)." }
                },
                "required": ["label", "description"],
                "additionalProperties": false
              }
            },
            "question": { "type": "string", "description": "Single-sentence prompt shown to the user." }
          },
          "required": ["id", "header", "question", "options"],
          "additionalProperties": false
        }
      }
    },
    "required": ["questions"],
    "additionalProperties": false
  }
}
```

要点（全部来自上面这段文本本身）：一次 1–3 个短问题、**会等答复**、仅 Plan 模式；每问必须有 `id`、`header`（≤12 字符）、`question`（单句）、`options`（2–3 个互斥项）；每个选项**必须**同时有 `label` 与 `description`（"One short sentence explaining impact/tradeoff if selected."）；推荐项**放第一**并在 label 后缀 `(Recommended)`；**不要**自己产出 "Other"，客户端会自动加自由输入项。

### 1.2 `request_user_input_async`（日志里唯一被真正调用过的问答工具）

```json
{
  "type": "function",
  "name": "request_user_input_async",
  "description": "Ask the user one or more questions during ongoing work. Use this tool only to request missing information, preferences, constraints, clarification, or approval. The tool returns immediately without ending the turn or waiting for a reply; any reply arrives asynchronously as a new user message. Keep questions concise, self-contained, and easy to understand, using a level of detail appropriate to the user and task. The UI always allows a free-text answer, including when suggested options are provided. A preselected option is not submitted automatically.",
  "strict": false,
  "parameters": {
    "type": "object",
    "properties": {
      "questions": {
        "type": "array",
        "description": "One or more self-contained questions to present together, in display order.",
        "items": {
          "type": "object",
          "properties": {
            "options": {
              "type": "array",
              "description": "Suggested answers, in display order. Put the recommended answer first; the first option is preselected by default. The user can select one option or enter a free-text answer. Do not include an Other option or a free-text placeholder; the UI provides free-text input automatically. Omit options for a free-text-only question.",
              "items": { "type": "string" },
              "minItems": 1
            },
            "title": {
              "type": "string",
              "description": "The complete question shown to the user, including any context needed to answer it."
            }
          },
          "required": ["title"],
          "additionalProperties": false
        },
        "minItems": 1
      }
    },
    "required": ["questions"],
    "additionalProperties": false
  }
}
```

要点：**调用立即返回、不结束回合**；`options` 是**纯字符串数组**（没有 label/description），推荐项**放第一**、**第一项默认预选**；自由输入由 UI 自动提供；**预选项不会被自动提交**。

### 1.3 `send_message_to_user_async`

```json
{
  "type": "function",
  "name": "send_message_to_user_async",
  "description": "Send a concise message that needs the user's attention during ongoing work. The tool returns immediately without ending the turn or waiting for a reply; any reply arrives asynchronously as a new user message. Use this tool to report a critical blocker or a finding that may change the task's direction, or to answer a user question or status request received while work is still in progress. Use this tool when a message needs the user's immediate attention; use commentary for routine progress and intermediate context. Use clear formatting, such as bolding questions, to make requests easy to notice and answer.",
  "strict": false,
  "parameters": {
    "type": "object",
    "properties": {
      "message": { "type": "string", "description": "The concise question or update to send to the user." }
    },
    "required": ["message"],
    "additionalProperties": false
  }
}
```

### 1.4 三个契约的差异

| 维度 | `request_user_input` | `request_user_input_async` | `send_message_to_user_async` |
|---|---|---|---|
| 是否阻塞/结束回合 | "wait for the response"（Plan 模式） | "returns immediately without ending the turn" | 同左 |
| 答复通道 | 工具返回值（未观察到实例） | 新的 user 消息（有实例） | 新的 user 消息（未观察到实例） |
| 问题容量 | 1–3（"Prefer 1 and do not exceed 3"） | 1+（`minItems: 1`） | 单条 message |
| 选项结构 | `{label, description}` 必须都填 | 纯字符串 | 无选项 |
| 推荐写法 | 放第一 **且** label 后缀 `(Recommended)` | 放第一，**第一项默认预选**，**不要求后缀** | — |
| 自由输入 | 客户端自动加 "Other" | 客户端自动提供 free-text | — |
| 用途边界 | 仅 Plan 模式的短问答 | 缺失信息/偏好/约束/澄清/批准 | 阻塞点、方向性发现、答复用户提问 |

---

## 2. 真实调用长什么样

| # | 会话 | 形状 | 用户最终选择 |
|---|---|---|---|
| 1 | B | 1 问 1 选项 | 唯一项（= 首项） |
| 2 | C | 1 次调用批 **2 问 4 选项** | 问题 1 选**第 2 项**；问题 2 选第 1 项 |

两次都是 `function_call`，`status: "completed"`，`arguments` 是一个 JSON **字符串**，形如：

```json
{"questions":[{"title":"<自包含的问题：带回答所需的上下文>","options":["<推荐项：先做 X，Y 保持不变>","<另一个互斥结果>"]},{"title":"<第二个自包含问题>","options":["<推荐项>","<另一个结果>"]}]}
```

观察（这些是从真实参数归纳的写法，不是 schema 要求）：

1. **一次调用可以批多问**，顺序即展示顺序（async schema："in display order"）。
2. 每个 `title` 都是**自包含**的：把判断所需的上下文写进问题本身。这正是 "including any context needed to answer it" 的落地写法。
3. 每问的**第一个选项就是模型的推荐**（"Put the recommended answer first"，异步版还会默认预选第一项），但**没有任何 `(Recommended)` 字样**——async schema 不要求，5 个真实选项里 **0 个**带后缀。
4. 选项全部是**"取舍句"而不是名词**（"X 优先，Y 继续用 Z"），一句话就说清代价；这正是同步版 schema 里 `description` 想要的信息，只是在 async 版里被塞进了同一个字符串。
5. 两次调用**紧邻的前一条记录都是 `reasoning`**，中间没有"我要先问你一句"式的预告——模型是直接反手提问的。

客户端看到的形态：`event_msg/item_completed` 把提问登记为一条 `AgentMessage`：

```json
{"type":"item_completed","item":{
  "type":"AgentMessage","id":"<call_id>","phase":"final_answer","delivery":"async",
  "content":[{"type":"Text","text":"<问题>\n- <选项 1>\n- <选项 2>"}],
  "questions":[{"title":"<问题>","options":["<选项 1>","<选项 2>"]}]}}
```

三个必须注意的点：

1. `item.id` **等于** `call_id`（不是 `function_call.id`），这是客户端把"卡片"和"这次调用"关联起来的键。
2. `phase` 是 **`final_answer`**，`delivery` 是 **`async`**：**问答案在事件流里被当作一条 final_answer 阶段的 AgentMessage 投递，但回合并没有结束**。判断"这是不是一次真收尾"不能只看 `phase`。
3. `content[0].text` 是可直接渲染的**纯文本兜底**（问题 + `- 选项` 的 Markdown 列表），`questions` 保留结构化数据。

关于 A 里 161 次"提及"的构成，避免误读：`turn_context` 109 行（每轮注入的协作模式指令）、`event_msg/thread_settings_applied` 26 行（同一段指令的副本）、`session_meta` 1 行（base 指令）、`response_item/message` 5 行、`world_state` 10 行（逐轮工具台账）、`compacted` 8 行、`additional_tools` 2 行（真正含 schema 的声明）。A 的 101 轮里**没有一次**调用问答工具——不是工具没暴露，而是默认模式的指令要求"能假设就假设，不要停下来问"（见 §4.1）。

---

## 3. 答案如何回流，模型下一轮怎么写

答复不是工具返回值，而是一条**新的 user 消息**，正文被一个信封包住，里面是 JSON 数组：

```
<send_user_message_question_reply>
[{"questionItemId":"[\"<tool>\",\"<call_id>\",0]","question":"<问题的回显，与 arguments.questions[i].title 一致>","answer":"<用户的选择或自由回答>"}]
</send_user_message_question_reply>
```

`questionItemId` 是一个**被序列化过一次的 JSON 数组字符串**：

```
["<工具名>","<该次调用的 call_id>",<问题下标>]
```

所以客户端只要 `(tool, call_id, index)` 三元组就能把任意一条答案精确回填到某次调用里的某一问；一次答复可以同时回填同一个 `call_id` 的多问（下标 0/1）。配套的 `item_completed` 把这条消息登记为带 `client_id` 的 `UserMessage`——**由客户端构造并注入**，不是用户手打的原话。

时间线（两条实证）：

- 一次会话里，提问后到答复到达之间模型继续跑了 8 次工具调用（约 181 秒）；另一处模型明确 `sleep` 等 26 秒，被到达的答复打断（`Sleep interrupted by new input.`），3 秒内就执行了用户选的那项。**"returns immediately without ending the turn" 是真的**；答复到达必须能打断"等待"，且不得新建 run。
- 答复到达后，模型**不会**重问、也不会只回一句"收到"就停：要么"复述决定 → 给下一步"，要么"直接执行 → 用一句状态话把决定带出来"。复述的是**用户实际选中的那一项**，不是自己的推荐（C 里问题 1 用户选了第 2 项，下一轮复述的正是第 2 项）。

---

## 4. 给模型的问答与收尾指令（原文摘录）

### 4.1 每轮注入的协作模式指令

来源：`turn_context.payload.collaboration_mode.settings.developer_instructions`。A 的 109 条、B 的 4 条、C 的 7 条完全相同（1,307 字符，同一 SHA1 前缀），说明这是每轮下发的稳定指令块。全文逐字：

```
# Collaboration Mode: Default

You are now in Default mode. Any previous instructions for other modes (e.g. Plan mode) are no longer active.

Your active mode changes only when new developer instructions with a different `<collaboration_mode>...</collaboration_mode>` change it; user requests or tool descriptions do not change mode by themselves. Known mode names are Default and Plan.

## request_user_input availability

Use the `request_user_input` tool only when it is listed in the available tools for this turn.

In Default mode, strongly prefer making reasonable assumptions and executing the user's request rather than stopping to ask questions.

Use the `request_user_input` tool only for optional questions where the answer would materially improve the quality of the work.

If `request_user_input` returns no answers, continue with best judgment instead of asking again or treating the turn as blocked.

Never use the `request_user_input` tool for permission requests or permission-related escalations.

If explicit user input is required for another reason before progress can safely continue, do not use the `request_user_input` tool. Ask the user directly with one concise plain-text question instead. Never write a multiple choice question as a textual assistant message.
```

关于最后一条的执行情况（逐条核对过）：全部 493 条 assistant 消息里只有 1 条含 `?`，而且那是 URL 的 query string，不是提问。也就是说：**模型在正文里一次都没有问过用户问题**——提问只走工具。

### 4.2 base 指令里的问答与收尾段落

`session_meta.payload.base_instructions.text` 中 `# Working with the user` 一节（摘录）：

> You have two channels for staying in conversation with the user:
> - You share updates in the `commentary` channel.
> - You yield back to the user and end your turn by sending a final message to the `final` channel.
>
> For user-facing questions, you can use the `functions.send_message_to_user_async` or `functions.request_user_input_async` tool, depending on which is available. When using request_user_input_async, you can ask multiple questions in a single tool call. Be mindful of the user's cognitive load and prefer multiple-choice questions. … For multiple-choice questions, make sure each option is succinct and easy to read. Continue useful work that does not depend on the answer while waiting. For optional clarification, give the user a reasonable opportunity to reply … before proceeding with a stated assumption. If an answer or approval is required, keep the question pending and do not proceed with dependent work until it arrives. Elapsed time is not an answer or approval.

同文件 `## Intermediate commentary` / `## Final answer` / `## Writing style` / `### Formatting rules`（摘录）：

> **Do NOT send user-facing questions in intermediate commentary messages.**

> In your final answer back to the user, mention any relevant flaws in your work or any decisions you made without explicit guidance from the user, so that the user can verify your approach and work. Disclosure in commentary alone is not enough. You MUST repeat any such disclosures in the final answer.

> Treat your final answer as the user's first look at your work, not as a continuation of intermediate commentary. The final answer must always be fully self-contained: users should never need to read earlier commentary updates for context, **since they are collapsed when the final answer is shown to the user.**

> Skip routine process and conclusions that are already clear from available evidence.

> **Cover the key points up front** … **Place source links at the end of each bullet or paragraph** …

> - When referencing a real local file, prefer a clickable Markdown link. … plain label, absolute target, with optional line number inside the target.

### 4.3 phase 标签

`response_item.payload.phase` 只有两个值：`commentary` / `final_answer`（A 354/86、B 14/4、C 30/5）。含义：**`commentary` 是过程闲聊，`final_answer` 是本轮答复**；客户端折叠 commentary、只展示 final_answer，模型则被要求 final_answer 必须自包含。而 §2 证明 **`phase` 不等于"回合结束"**——async 提问卡片用的也是 `final_answer`，真正的区分字段是 `delivery`（全语料 6,686 条 `item_completed.item` 里只有 2 条带它）。

---

## 5. 收尾输出的形状

### 5.1 统计

| 指标 | A（86 条 final_answer） | B（4 条） | C（5 条） |
|---|---|---|---|
| 字符数（最小/均值/最大） | 43 / 370 / 711 | 201 / 612 / 1115 | 167 / 447 / 730 |
| 行数（最小/均值/最大） | 1 / 7 / 12 | 3 / 6 / 8 | 3 / 9 / 12 |
| 含粗体 `**` | 60 | 3 | 5 |
| 含 `###` 小节标题 | **0** | **0** | 3 |
| 含 bullet 列表 | 3 | 2 | 2 |
| 含 Markdown 链接（证据） | **82 / 86** | 4 / 4 | 4 / 5 |
| 首段是一句话结论 | 79 / 86 | 4 / 4 | 4 / 5 |
| 对照：`commentary` | 354 条，42 / 91 / 173 字符，**全部单行**，0 粗体 0 标题 0 列表 | 14 条，全部单行 | 30 条，全部单行 |

开头的分布（95 条 final_answer 的第一行）：以「本轮…」开头 37 条、以「对象 + 现在/已…」开头 43 条、以文件链接打头 8 条、以「已…」5 条、整句加粗 1 条、项目符号 1 条。也就是说 **95/95 的第一句都是"对象 + 已完成的变化"**，没有一条是寒暄或"我打算做什么"；`好的` / `我将` / `总结` 这三个串在 95 条正文里一次都没出现。

### 5.2 可照抄的模板

```
<一句话结论：做了什么 / 现在是什么状态，带最关键的数字或限定>…[证据链接](绝对路径:行号)

### <小节名，名词短语>

<一到两句事实，数字带单位>…[证据链接](…)

- <事实 + 数字 + 单位>…[证据链接](…)
- <事实 + 数字 + 单位>…[证据链接](…)

<最后一两句：未验证 / 未切换 / 假设了什么 / 已知失败>
```

### 5.3 禁忌（在 95 条里实测 0 次）

开场"好的 / 我将 / 总结一下"式寒暄；把过程步骤逐条播报；把 commentary 原句搬进 final_answer。**开头就报"做完了什么"**才是这 95 条的常态。

---

## 6. 对 Pi Desktop 的可执行结论

1. **契约可以拆成两个工具、两种投递**：阻塞（回合挂起等答复）与异步（立即返回，答复以新的 user 消息回流）。依据 §1.1/§1.2 的 description 原文与 §3 的时间线。
2. **一次调用应支持批量提问，并按 `(tool, call_id, index)` 三元组回填**（§2、§3）。
3. **推荐项永远排第一，但"推荐"要由客户端自己记录**：真实选项里 `(Recommended)` 出现 0/5，该后缀只存在于从未被调用的阻塞版 schema；异步版只要求"第一项默认预选"。所以卡片上应画"推荐"徽标、落库时存结构化字段，并在记录里标注"用户是否选了推荐项"。
4. **每个选项应带一句代价/影响**：阻塞版 schema 把 `description` 设为 required；异步版把这句话塞进了选项字符串本身（取舍句）。对 Pi 的建议：对外 schema 用 `{label, description}`，模型只给纯字符串时降级为单行。
5. **自由输入由客户端提供，绝不让模型产出 "Other"/占位项**（§1.1/§1.2 原文，以及两次真实问答里"答案必须能靠自由输入补全"的场景）。
6. **第一项预选，但绝不自动提交**；答复只能是用户显式动作的结果（§1.2 的 "A preselected option is not submitted automatically"，以及两次答复分别晚了 26.5 s / 181.5 s）。
7. **答复回流用客户端构造的 user 消息（带信封），界面渲染成一张卡而不是一段 XML**；模型侧只应看到 `answer` 与 `question` 回显，界面侧应显示"问题 + 你选了 X + 是否推荐项"。
8. **答案到达必须能打断"等待"，并立即开启模型的下一步**，且不得新建 run（§3）。
9. **答案之后的第一句必须复述"用户实际选的那项"**，而不是自己的建议（§3）。
10. **收尾输出与过程输出是两种被区别渲染的东西**：`commentary`（≤173 字符、单行、可折叠）与 `final_answer`（结论先行、证据链接、数字带单位、末段交代未验证项）；且"问答卡片"这类 `delivery: "async"` 的 AgentMessage 虽然在 `final_answer` 相位，却**不结束回合**（§4.3、§5）。
