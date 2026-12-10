# v9 可配置提示词引擎与公共 API 契约

本文件定义 `dsh-paper-workbench` v9 引入的可配置提示词系统（`lib/prompts.js`）、6 个公开 RPC/HTTP 端点、`stats.usage` 用量统计接口、多语言与自适应分批配置，以及面向第三方插件与脚本的编程接入契约。

- 源码入口：`lib/prompts.js`（npm 子路径导出 `dsh-paper-workbench/prompts`）
- 零依赖纯模块：不触碰磁盘、不依赖 DSH 宿主，可在 Node 20+ 下直接 import
- 安全边界：所有 HTTP 端点挂在 `/paper-workbench/api/*` 下，严格经过宿主认证（`connection.requestRejection`）与 loopback Host/Origin/Sec-Fetch-Site 校验

---

## 1. 核心机制

### 1.1 协议壳保护（Protocol-Envelope Lock）

批量翻译、标题翻译与译文审校依赖严格的 JSON 协议解析。`lib/prompts.js` 将以下 3 个槽位的输出结构与 ID 对齐契约锁定为**只读协议壳（`protocolLocked: true`）**：

| 槽位 | 锁定内容 | 用户可定制内容 |
| --- | --- | --- |
| `translate` | 输出必须是 JSON 数组 `[{"id":"p0042","zh":"译文"}]`；键名固定为 `id` 与 `zh`；条目数与输入 `id` 严格一一对应 | `system`（角色定位）、`rules`（翻译风格与约束）、`appendInstructions`（附加要求）、全局 `glossary` |
| `title` | 输出必须是 JSON 对象 `{"原标题":"译文"}`；待译标题前固定保留 `待翻译标题（每行一个 JSON 字符串）：` | `system`、`rules`、`appendInstructions`、全局 `glossary` |
| `review` | 输出必须是 JSON 数组 `[{"key":"...","severity":"warn\|error","issue":"...","suggest":"..."}]`；待审段落前固定保留 `待审校段落（每行一个 JSON）：` | `system`、`rules`、`appendInstructions`、全局 `glossary` |

其余槽位（`adhoc`、`chat`、`explain.*`、`quick.*`）均为 `protocolLocked: false`，支持完整模板自定义与 `{{var}}` 安全插值。

### 1.2 Prefix-Cache 优化排布

`composeTranslatePrompt` 采用面向 LLM KV Prefix-Cache 的固定前缀排布：

1. **固定可缓存前缀（同篇所有批次逐字节一致）**：
   - `system` 角色与 JSON 输出约束
   - `硬约束`（翻译规则 + `appendInstructions`）
   - 只读 JSON 输出协议壳
   - `论文标题` 与目标语言声明（非 `zh` 时）
   - 合并后的术语表与摘要背景块
2. **动态批次后缀（仅随当前节与批次变化）**：
   - `节标题`
   - 批次段落数与 `待翻译段落（每行一个 JSON）：` + JSON 行列表

`composeTranslatePrompt` 同时返回 `prefixLength`，调用方或测试可直接验证跨批次/跨节的公共前缀逐字节相等。

### 1.3 术语表合并优先级

翻译与审校会自动合并三层术语来源，冲突时按以下优先级覆盖（大小写不敏感匹配 `source`）：

1. **用户自定义术语表（`config.prompts.glossary`）** — 最高优先级；命中时同时从自动提取的英文保留词列表里剔除同名项，避免冲突指令
2. **当前激活预设内置术语表（`BUILTIN_PRESETS[preset].defaults.glossary`）**
3. **论文自动提取术语与已译章节标题锚点（`buildPaperGlossary`）**

### 1.4 输入清洗与上限

- 字段长度上限：每个提示词文本字段最大 **8,000 字符**（超出自动截断并记录 warning）
- 术语表上限：最多 **500 条**（按 `source` 小写去重，`source`/`target` ≤ 160 字符，`note` ≤ 300 字符）
- 自定义目标语言：非空单行字符串，最大 **32 字符**
- 注入防护：`sanitizePromptText` 统一剥离控制字符（保留换行）并转义伪标签（`<paper_material>`、`<paper_context>`、`<system>`、`<developer>`、`<instruction(s)>`、`<assistant_override>`），`renderTemplate` 仅替换白名单变量语法 `{{var}}`，不执行任何表达式。

---

## 2. 配置 Schema（`PROMPT_SCHEMA_VERSION = 1`）

存储在 `config.json` 的 `prompts` 键下：

```json
{
  "version": 1,
  "preset": "academic-default",
  "glossary": [
    { "source": "KV Cache", "target": "键值缓存", "note": "首次出现可保留英文" }
  ],
  "translate": { "system": "", "rules": "", "appendInstructions": "" },
  "title": { "system": "", "rules": "", "appendInstructions": "" },
  "review": { "system": "", "rules": "", "appendInstructions": "" },
  "adhoc": { "system": "", "userTemplate": "", "appendInstructions": "" },
  "chat": { "system": "", "appendInstructions": "" },
  "explain": {
    "general": "",
    "formula": "",
    "algorithm": "",
    "experiment": "",
    "concept": "",
    "noteTemplate": "",
    "appendInstructions": ""
  },
  "quick": {
    "guide": "",
    "summarize": "",
    "deepRead": "",
    "explainSection": "",
    "explainPage": "",
    "askSelection": "",
    "compare": "",
    "syncCard": ""
  }
}
```

**继承语义**：任何文本字段为空字符串 `""` 时，自动继承当前 `preset` 的默认值（`preset` 未覆盖时回退至 `academic-default`）；`appendInstructions` 采用「预设附加指令 + 用户附加指令」拼接生效。

---

## 3. 内置预设与目标语言

### 3.1 6 套内置预设（`BUILTIN_PRESETS`）

| Preset ID | 名称 | 适用场景 |
| --- | --- | --- |
| `academic-default` | 学术标准（默认） | 与 v1.3.2 文案逐字兼容的通用科研学术标准 |
| `cs-ai` | 计算机与人工智能（CS / AI） | 保留模型/框架/硬件专名，强调张量形状、访存瓶颈与消融对比，内置 CS/AI 术语表 |
| `biomed` | 生物医学与临床研究（BioMed） | 严守基因/蛋白/统计指标（p 值、CI、HR）与因果表述，强化临床队列与偏倚核查 |
| `math-physics` | 数学、物理与理论推导（Math / Physics） | 严守定理/引理/量词与假设条件，精讲侧重假设必要性、证明骨架与物理量纲 |
| `reviewer` | 审稿人批判视角（Peer Reviewer） | 忠实保留原文限定语，精讲与导读直击增量贡献、论证短板与缺失实验 |
| `plain-guide` | 通俗导读与跨学科入门（Plain Guide） | 拆解长难句、补充前置概念与直觉类比，降低跨领域阅读门槛 |

### 3.2 多语言支持（`ai.target`）

内置 `TARGET_LANGUAGES`：
- `zh`：简体中文（默认，兼容 `zh-CN` / `zh-Hans` 别名）
- `zh-TW`：繁體中文（兼容 `zh-HK` / `zh-Hant`）
- `en`：English（兼容 `en-US` / `en-GB`）
- `ja`：日本語（兼容 `jp`）
- 自定义字符串：任意非空字符串（≤ 32 字符，如 `"Deutsch"`、`"Français"`、`"韩语"`）

> 注意：即使 `ai.target` 设为非中文，批量翻译协议中的 JSON 键名仍固定为 `"zh"`，以保持数据库与前端缓存键零迁移兼容。

### 3.3 自适应分批与预跳过（`ai.batchMode`）

- `standard`（默认）：每批上限 `2000` 字符 / `6` 段，遇到 `max-tokens` 截断翻倍预算重发一次
- `fast`：每批上限 `4000` 字符 / `12` 段；若翻倍预算后仍遭遇 `max-tokens` 截断，自动对半拆批重试，兼顾吞吐与稳定性
- 零成本预跳过：`isTrivialUntranslatable(text)` 在派发前过滤纯编号、纯数字、纯标点与纯符号块（不含任何 Unicode 字母 `\p{L}`），不消耗 LLM token

---

## 4. 槽位与占位符清单（`PROMPT_SLOTS`）

| 槽位 ID | 分组 | 协议锁定 | 可用占位符 |
| --- | --- | --- | --- |
| `translate` | `translate` | 是 | `{{targetLanguage}}`, `{{paperTitle}}`, `{{sectionTitle}}` |
| `title` | `translate` | 是 | `{{targetLanguage}}`, `{{paperTitle}}` |
| `review` | `translate` | 是 | `{{targetLanguage}}` |
| `adhoc` | `translate` | 否 | `{{targetLanguage}}`, `{{paperTitle}}`, `{{contextText}}`, `{{text}}` |
| `chat` | `translate` | 否 | `{{targetLanguage}}` |
| `explain.general` / `formula` / `algorithm` / `experiment` / `concept` | `explain` | 否 | `{{mode}}`, `{{paperId}}`, `{{title}}`, `{{sectionId}}`, `{{sectionTitle}}`, `{{page}}`, `{{sampleCite}}`, `{{focusLabel}}`, `{{profile}}` |
| `explain.noteTemplate` | `explain` | 否 | `{{noteTitle}}`, `{{mode}}`, `{{paperId}}`, `{{title}}`, `{{sectionId}}`, `{{sectionTitle}}`, `{{page}}`, `{{cite}}`, `{{focusLabel}}` |
| `quick.guide` / `summarize` / `deepRead` / `syncCard` | `quick` | 否 | `{{title}}`, `{{id}}` |
| `quick.explainSection` | `quick` | 否 | `{{title}}`, `{{id}}`, `{{sectionTitle}}`, `{{sectionId}}`, `{{page}}` |
| `quick.explainPage` | `quick` | 否 | `{{title}}`, `{{id}}`, `{{page}}` |
| `quick.askSelection` | `quick` | 否 | `{{title}}`, `{{id}}`, `{{selection}}`, `{{page}}` |
| `quick.compare` | `quick` | 否 | `{{papersList}}`, `{{count}}` |

---

## 5. 公开 RPC / HTTP API 契约

通过 HTTP 调用时，统一 `POST /paper-workbench/api/<method>`（`Content-Type: application/json`，携带 DSH 宿主会话凭据）。

### 5.1 `prompts.get`

读取当前配置、解析后的生效提示词以及所有内置元数据。

- 请求：`{}`
- 响应：
```json
{
  "schemaVersion": 1,
  "config": { "...": "已保存的用户配置（空串表示继承预设）" },
  "resolved": { "...": "合并预设与用户覆盖后的最终生效值" },
  "presets": [
    { "id": "academic-default", "name": "学术标准（默认）", "description": "...", "defaults": {} }
  ],
  "slots": [
    { "id": "translate", "group": "translate", "label": "批量正文翻译", "protocolLocked": true, "fields": [], "placeholders": [] }
  ],
  "targetLanguages": [
    { "code": "zh", "label": "简体中文", "nativeLabel": "简体中文", "englishName": "Simplified Chinese", "shortLabel": "中文" }
  ]
}
```

### 5.2 `prompts.set`

增量合并或全量保存提示词配置。

- 请求：`{ "patch": { "preset": "cs-ai", "glossary": [{ "source": "MoE", "target": "混合专家模型" }] } }`（也支持传入全量 `{ "config": { ... } }`）
- 响应：`{ "schemaVersion": 1, "config": { ... }, "resolved": { ... } }`

### 5.3 `prompts.reset`

重置单个槽位、分组、术语表或全部提示词配置。

- 请求：`{ "slot": "translate" }`（可选；省略或 `"all"` 重置全部，支持 `"glossary"`、`"translate"`、`"title"`、`"review"`、`"adhoc"`、`"chat"`、`"explain"`、`"explain.formula"`、`"quick"`、`"quick.guide"` 等）
- 响应：`{ "schemaVersion": 1, "config": { ... }, "resolved": { ... }, "resetSlot": "translate" }`

### 5.4 `prompts.preview`

使用样例数据实时渲染最终发给模型的提示词（支持传入未保存的草稿 `config` / `patch`，不落盘）。

- 请求：
```json
{
  "slot": "translate",
  "patch": { "preset": "cs-ai" },
  "target": "zh",
  "sample": { "paperTitle": "FlashAttention-2", "sectionTitle": "3 Algorithm" }
}
```
- 响应：
```json
{
  "slot": "translate",
  "protocolLocked": true,
  "system": "...",
  "user": "...",
  "text": "[SYSTEM]\n...\n\n[USER]\n...",
  "prefixLength": 642,
  "warnings": [],
  "resolvedPreset": "cs-ai"
}
```

### 5.5 `prompts.export`

导出带格式标识与版本号的可分享 JSON 配置包。

- 请求：`{}`
- 响应：
```json
{
  "bundle": {
    "format": "dsh-paper-workbench.prompts",
    "schemaVersion": 1,
    "exportedAt": "2026-12-10T10:00:00.000Z",
    "prompts": { "...": "..." }
  }
}
```

### 5.6 `prompts.import`

校验并导入提示词配置包（支持 `"merge"` 增量合并与 `"replace"` 全量替换）。

- 请求：`{ "payload": { "format": "dsh-paper-workbench.prompts", "schemaVersion": 1, "prompts": { ... } }, "mode": "merge" }`
- 响应：`{ "schemaVersion": 1, "config": { ... }, "resolved": { ... }, "warnings": [], "stats": { "updatedSlots": 2, "glossaryCount": 12 } }`
- 校验失败：返回明确中文错误信息（如格式不匹配、版本不支持、字段类型非法），不修改现有配置。

### 5.7 `stats.usage`

读取本地累计与分论文的 LLM Token 及耗时统计（由 `lib/ai.js` 与 `lib/review.js` 在每次模型调用后安全记录至 `usage-stats.json`）。

- 请求：`{ "paperId": "flash-attn-v2" }`（`paperId` 可选）
- 响应：
```json
{
  "version": 1,
  "totals": { "inputTokens": 48200, "outputTokens": 21500, "totalTokens": 69700, "durationMs": 18420, "calls": 14 },
  "byKind": {
    "translate": { "inputTokens": 42000, "outputTokens": 19000, "totalTokens": 61000, "durationMs": 15200, "calls": 10 },
    "review": { "inputTokens": 6200, "outputTokens": 2500, "totalTokens": 8700, "durationMs": 3220, "calls": 4 }
  },
  "byPaper": {
    "flash-attn-v2": { "inputTokens": 48200, "outputTokens": 21500, "totalTokens": 69700, "durationMs": 18420, "calls": 14, "lastModel": "openai/gpt-4.1", "updatedAt": "2026-12-10T10:00:00.000Z" }
  },
  "paper": { "inputTokens": 48200, "outputTokens": 21500, "totalTokens": 69700, "durationMs": 18420, "calls": 14, "lastModel": "openai/gpt-4.1", "updatedAt": "2026-12-10T10:00:00.000Z" },
  "updatedAt": "2026-12-10T10:00:00.000Z"
}
```

### 5.8 `settings.set` / `ai.settings.set` 扩展字段

- `ai.target`：经 `normalizeTargetLanguage` 校验，支持 `zh` / `zh-TW` / `en` / `ja` 及自定义语言（≤ 32 字符）
- `ai.batchMode`：`"standard"` | `"fast"`
- `prompts`：支持在 `settings.set` 中一并传入 `prompts` 补丁，内部经 `mergePromptsConfig` 归一化落盘

---

## 6. 第三方与自动化集成示例

### 6.1 Node.js ESM 直接引入（零依赖复用提示词引擎）

```js
import {
  composeTranslatePrompt,
  composeQuickPrompt,
  exportPromptsBundle,
  validatePromptsImport,
} from 'dsh-paper-workbench/prompts'

const customConfig = {
  preset: 'cs-ai',
  glossary: [{ source: 'FlashAttention', target: 'FlashAttention（闪存注意力）' }],
  translate: { appendInstructions: '优先使用紧凑技术表达。' },
}

const { system, user, prefixLength } = composeTranslatePrompt({
  paper: { title: 'FlashAttention-2' },
  section: { title: '3 Algorithm' },
  items: [{ id: 'p1', text: 'We fuse online softmax scaling.' }],
  target: 'zh',
  prompts: customConfig,
})

const guideText = composeQuickPrompt('guide', { id: 'fa2', title: 'FlashAttention-2' }, customConfig)
const bundle = exportPromptsBundle(customConfig)
const checked = validatePromptsImport(bundle, null, 'replace')
```

### 6.2 HTTP RPC 调用示例（在本机已认证 DSH 会话中）

```js
// 1. 预览审稿人视角下的章节精讲框架
const preview = await fetch('/paper-workbench/api/prompts.preview', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    slot: 'explain.general',
    patch: { preset: 'reviewer' },
    sample: { title: 'Attention Is All You Need', sectionTitle: '3 Model Architecture' },
  }),
}).then((r) => r.json())

// 2. 批量导入团队术语表（增量合并，不覆盖已有提示词）
const imported = await fetch('/paper-workbench/api/prompts.import', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    mode: 'merge',
    payload: {
      format: 'dsh-paper-workbench.prompts',
      schemaVersion: 1,
      prompts: {
        glossary: [
          { source: 'Speculative Decoding', target: '投机解码' },
          { source: 'PagedAttention', target: 'PagedAttention（分页注意力）' },
        ],
      },
    },
  }),
}).then((r) => r.json())
```

### 6.3 Agent 工具 `paper_explain` 临时视角覆盖

在原生 DSH 对话中，Agent 可在调用 `paper_explain` 时传入可选 `preset` 参数临时切换讲解视角（不修改用户全局设置）：

```json
{
  "id": "flash-attn-v2",
  "mode": "section",
  "sectionId": "s4",
  "preset": "reviewer"
}
```
