# 贡献指南

感谢你有兴趣为 **B站关注摸鱼博主** 做贡献！本文档说明参与本项目的流程与规范。

---

## 目录

- [行为准则](#行为准则)
- [如何贡献](#如何贡献)
- [开发环境](#开发环境)
- [代码规范](#代码规范)
- [提交规范](#提交规范)
- [Pull Request 流程](#pull-request-流程)

---

## 行为准则

- 尊重所有贡献者，禁止任何形式的人身攻击与歧视性言论
- 讨论聚焦于技术问题本身
- 本项目是非官方第三方工具，请勿在 Issue 中提交任何破解、爬取、账号交易相关内容

---

## 如何贡献

### 报告 Bug

提交 Issue 前请先搜索是否已有相同问题。报告时请尽量附上：

1. **浏览器与版本**：如 Chrome 120.0.6099.109
2. **插件版本**：见 `prototype/manifest.json` 中的 `version` 字段
3. **复现步骤**：从打开 popup 开始，逐步描述
4. **预期行为 vs 实际行为**
5. **日志信息**：
   - Service Worker 报错 → `chrome://extensions/` → 插件卡片 → 「Service Worker」控制台
   - popup 报错 → 右键插件图标 → 「审查弹出内容」控制台
6. **截图**：UI 类问题请附截图

> ⚠️ 提交日志前请**务必删除**其中可能包含的 `SESSDATA`、`buvid3` 等 Cookie 信息，以及你的 UID（如有隐私顾虑）。

### 功能建议

请重点说明**使用场景**而非功能名称。例如：

- ✅「我关注了 300 个 UP 主，想一次性取关所有超过 90 天没更新的账号，现在只能一个个点很麻烦」
- ❌「加一个批量取关功能」

### 提交代码

详见下方 [Pull Request 流程](#pull-request-流程)。

---

## 开发环境

### 环境要求

- Chrome / Edge 等 Chromium 内核浏览器（≥ 88）
- 一个已登录的 B 站账号（调试需要真实 Cookie）

### 本地开发

本项目**零依赖、无构建步骤**，克隆后即可直接开发：

```bash
git clone https://github.com/RuanCH0924/bili-follow-recency.git
cd bili-follow-recency
```

1. 打开 `chrome://extensions/`，开启「开发者模式」
2. 点击「加载已解压的扩展程序」，选择 `prototype/` 目录
3. 修改代码后：
   - 改动 `popup.html` / `popup.js` / `popup.css` → 重新打开 popup 即可生效
   - 改动 `background.js` / `manifest.json` → 必须在扩展管理页点击 ↻ 重新加载

> **重要**：请勿在提交的代码中引入构建工具、包管理器或任何第三方运行时依赖，本项目坚持零依赖原则。

---

## 代码规范

### 通用

- 使用原生 ES2020+ 语法，不引入框架
- 使用 2 空格缩进，语句结尾加分号
- 字符串统一使用单引号（模板字符串除外）
- 命名：变量/函数用 `camelCase`，常量用 `UPPER_SNAKE_CASE`，CSS 类用 `kebab-case`

### 架构约束

请严格遵守现有的职责划分：

| 文件 | 职责 | 约束 |
| --- | --- | --- |
| `background.js` | Service Worker | 所有网络请求、Cookie 读取、任务状态机、缓存读写、批量取关、自动化定时 |
| `popup.js` | 弹出层逻辑 | 仅负责 DOM 渲染、排序、过滤、多选、UI 状态 |
| `popup.css` | 弹出层样式 | 使用 CSS 变量（定义于 `:root`）取色，不写死色值 |
| `options.html/js/css` | 设置页 | 读写 `bili_prefs` 偏好；通过运行时消息读取 / 清空本机诊断记录 `bili_diag_v1`（导出为本地 Blob 下载）；不直接发起任何 B 站请求 |
| `manifest.json` | 扩展配置 | 新增权限需在 PR 中说明必要性 |

> 偏好键 `bili_prefs` 由 popup（异常过滤）与设置页（风控自动恢复 / 自动化）**合并写入**，任一处写入前都必须先读出已有内容，否则会覆盖另一处保存的字段。请求节奏拟人化、设备指纹补全与并发数（固定 3）是 `background.js` 的内部固定策略，不属于用户偏好，不得放回设置页。风控冷却闸门单独存在 `bili_risk_gate_v1`，不属于偏好、不受「恢复默认」影响。

### 通信约定

popup 与 background **只能**通过 `chrome.runtime.sendMessage` 通信，消息类型为固定枚举：

| 方向 | type | 说明 |
| --- | --- | --- |
| popup → background | `start` / `reset` | 启动新任务（两者语义一致，旧任务会因 `runId` 失效而自动退出） |
| popup → background | `cancel` | 取消当前任务并中止在途请求 |
| popup → background | `query-state` | 查询当前任务状态 |
| popup → background | `retry-failed` | 批量重试缓存中所有「查询失败」的条目（有任务在跑时拒绝） |
| popup → background | `refresh-one` | 单项刷新，只重查一个 UP 主（`mid`） |
| popup → background | `unfollow` | 批量取关，`mids` 为 UID 数组；`names` 可选，为 `{ [mid]: 昵称 }` 映射，只用于诊断记录里的取关名单（缺失时后台回退到本机关注缓存） |
| options → background | `diag-get` / `diag-export` | 读取本机诊断记录（事件 + 任务摘要 + 累计计数）；`diag-export` 返回同一份数据供设置页本地导出 JSON |
| options → background | `diag-clear` | 清空本机诊断记录（移除 `bili_diag_v1`，累计计数与任务编号归零） |
| background → popup | `item` | 单个 UP 主的查询结果，payload 为 `{ mid, runId, item }` |
| background → popup | `progress` | 查询进度，payload 含 `mid` / `runId` / `stage` / `current` / `total` / `etaMs` / `label`；`stage` 取值 `followings` / `stats` / `cooldown`（风控冷却或等待全局闸门，`total` 为 0 时 popup 不显示 `current/total`）/ `auto-wait`（自动重查倒计时） |
| background → popup | `task-state` | 任务状态变更，payload 为 `{ status, kind, mid, runId, error, notice }`（`notice` 用于「任务成功结束但需用户手动处理」或风控停发的提示，可以是纯文本，也可以是结构化对象 `{ title, meta?, steps?, action?, hint? }`；`action: 'verify'` 时 popup 用 `resolveVerifyLink()` 生成指向该 UP 主**动态页**的验证链接并渲染为第 1 步，取关场景可带 `verifyMid` 指定触发风控的对象；风控类通知不带 `hint`） |
| background → popup | `unfollow-progress` | 批量取关进度，payload 为 `{ current, total, mid, ok, error }` |

**重要**：所有 background → popup 的推送都必须携带 `mid`（和 `runId`），popup 端据此过滤，否则切换 UID 时会出现数据串台。

新增消息类型时请同步更新本表与 README。

### 数据字段约定

- 「查询失败」= `error` 非空，或压根没有 `lastVideoAt`
- 「无公开动态」= `noDynamic: true` + `error` 文案，属于「查到了但没内容」，**不得**计入失败统计与重查队列
- 判定统一走 `background.js` 的 `isFailedItem()` 与 `popup.js` 的 `isErrorItem()` / `isNoDynamicItem()`，不要在别处另行判断。两边的口径必须一致 —— 否则出现「列表里看不出它、重试队列里却算上它」这类对不上账的计数

### 界面形态（弹窗 / 侧边栏）

形态记在 `bili_ui`（`{ lastMode: 'popup' | 'panel' }`），由 popup 页在检测到自己运行在哪种宿主后写入；`background.js` 的 `syncActionMode()` 据此决定工具栏图标的点击行为 —— 侧边栏形态下要摘掉 `action` 的 popup 并打开 `sidePanel.setPanelBehavior({ openPanelOnActionClick: true })`，否则有 popup 时点击只会弹窗、不会展开侧边栏。改形态检测（`popup.js` 的 `IS_PANEL`）时请一并确认这条链路。

### 请求频率

请勿降低 `REQUEST_INTERVAL`（80ms），也不要绕过或调高内置的 `REQUEST_CONCURRENCY`（固定 3）。固定 3 路并发、0~80ms 随机间隔抖动、每约 30 个 1~3 秒停顿、失败重试前的随机退避与设备指纹补全均为内化策略，不提供用户开关，也不得擅自放宽——这些值是在可用性与风控风险之间权衡后的结果，提高请求密度可能导致使用者的账号被限流。

所有 GET API 必须经 `biliFetch` 统一发起（WBI 签名、浏览器 Cookie、风控分类都在这一层）；不要恢复手工 `Cookie / Referer / Origin / User-Agent` 请求头。来源头由 `ensureNetworkRules()` 的声明式动态规则补齐，规则必须保持 `initiatorDomains` 只含本扩展、目标只限 `api.bilibili.com`。取关 POST 走 `modifyRelation()` 并共用 `parseBiliResponse()`；新增接口或错误处理时不要绕过 `RiskControlError`，也不要让风控失败落入自动重试或 `upstat` 兜底。

诊断记录（`bili_diag_v1`）只允许写入排查风控所需的非敏感字段：错误码、HTTP 状态、分类、是否带 `v_voucher`、接口路径（不含查询参数）、阶段、任务内请求序号、条目序号 / 页码 / 重查轮次、时间与任务摘要计数。**唯一允许写入的 UP 主标识是批量取关对象的昵称**：`kind=unfollow` 的任务摘要可带 `targets: [{ no, name, result }]`，取关风控事件与 `firstRisk` 可带 `upName`（仅此范围，用 `recordRiskDiag` 的 `diag.kind === 'unfollow'` 门禁收紧）；其它任务禁止写入 UP 主昵称。任何任务都**禁止**写入 Cookie 值、`v_voucher` 原文、UID / mid、CSRF token、请求或响应头原文、响应体；新增事件字段时同步更新 README「请求诊断」与 PRIVACY。请求序号的分配与事件写入必须经 `diag` 上下文传递（并发请求各自携带发出时的序号），不要从全局计数器在响应回来时再读取。取关昵称优先取 `unfollow` 消息的 `names`，缺失回退缓存，纯展示只走 `textContent`。

自动化的默认等待（自动更新最短 5 分钟、自动重查每轮 5×n 秒且单轮封顶 30 秒）同样不得缩短——它们直接决定单位时间的请求密度。自动重查的收敛条件（命中风控即停、最多 10 轮、连续 2 轮无进展即停）也不要放宽：失败原因往往是平台要求人工验证，继续重试既无效又只会加深风控。

风控保护（2026-12-25 优化）不得回退为「冷却后整批重放」：

- 命中任何风控码都立即停发后续批次（`queryFollowings` 里 `risked.length > 0` 即停），同批已在途的可等返回；自动重查阶段（`stopOnRisk: true`）无论如何都不自动探测。
- 带 `v_voucher` 的 `-352` 是人工验证类风控：**任何情况下都不自动重试**；`invalidateWbiKeyIfNeeded` 只对「不带 voucher 的纯业务码 `-352`」失效 WBI 缓存，其他风控不得重取 `nav`。
- 暂停状态持久化在 `bili_risk_gate_v1`（`armRiskHold` / `passRiskProbe` / `consumeRampStep`），所有入口（全量、重试、单项刷新、取关、自动更新）先查闸门。**冷却只是软提醒，不得回退成拒绝用户**：用户主动点「尝试继续查询」、单项刷新或再次确认批量取关时照常放行，闸门仍 held 时只允许发 **1 个**试探请求；成功才解除暂停并按 `RECOVERY_RAMP = [1,1,1,2,2,2]` 逐步回到 3 路并发，再命中则立即停发、连续次数 +1、冷却翻倍（`COOLDOWN.maxHits = 3` 次自动探测后停止交给人工）。只有自动更新（非用户操作）在冷却中整轮跳过；手动全量刷新仍等冷却到期后以 1 个探测请求开始。
- 取关是写操作，但仍受「用户主动确认即可重试」约束：冷却中用户再次确认「批量取关」时照常从第一个对象开始，第一笔成功即 `passRiskProbe()` 解除暂停；第一笔被风控拦截则立即停发剩余对象并继续冷却翻倍。不得在无用户确认时自动重发取关。全量因风控停发时，未轮到的 UP 主写成 `PAUSED_ITEM_MESSAGE` 占位并可在之后被重试拾起——它们从未发出过请求，不得为它们补发。
- 风控报警（`action: 'verify'`）必须带可点击的验证链接，不能再只写「点任一失败的 UP 主」让用户自己找；链接必须是该 UP 主的**动态页** `https://space.bilibili.com/<mid>/dynamic`（个人空间首页不会触发验证），并渲染为有序列表的**第 1 步**（`steps` 不再重复写「点链接验证」）；取关用 `verifyMid` 指向触发风控的对象，无失败项时回退 `https://www.bilibili.com/`，统一 `target="_blank" rel="noopener noreferrer"`，用 `textContent` / `setAttribute` 写入。
- 风控报警的小字行（`meta`）只放**一个**错误码（`riskAlertMeta()` → `错误码 -352`）。不得再拼「已重试 X 个 · 还有 Y 个失败」、成功/失败计数或「明细见『请求诊断』」附注；无错误码时不显示小字。前端 `retryFailed()` 复用后台 `resp.notice.meta`，不得自行加计数前缀。
- 顶部统计区与失败分组头的按钮文案统一为「**尝试继续查询**」（`PRIMARY_RETRY_LABEL`，background 与 popup 各一份）。它实际重查的是缓存里所有失败条目——查询失败的加上「风控暂停，尚未查询」的占位；不得改名回「重试 N 个失败」「全部重试」「N 个失败」，也不得改回下划线文字链接。统计区按钮的 `title` 必须如实说明剩余条目构成（有占位时写「X 个查询失败、Y 个尚未查询」）；`aria-label` 为「尝试继续查询（N 个 UP 主）」。样式保持红色描边胶囊按钮，窄侧边栏允许整枚换行。
- 提示条只写用户要做的事。**禁止**在 `notice.hint`、`steps`、任务进度文案里写程序内部怎么处理（先试 1 个请求、探测、阶梯恢复、冷却翻倍、第几次命中、「验证需要你手动完成」之类）；这些只留在代码注释、开发者文档与设置页开关说明里。`hint` 仅用于失败原因等用户确实需要的信息。

自动更新的计时锚点固定为「**上一次全量查询完成**」的时刻（由 `restartAutoUpdateCountdown()` 在写缓存后、失败项自动重查之前重排）：不要改成以任务开始时刻起算，也不要把补查失败项的耗时计入周期。

取关请求必须保持**串行**且不缩短 `UNFOLLOW_INTERVAL`（400ms）——写操作比读操作更容易触发风控。

### 隐私红线

- 禁止将用户的 Cookie、UID、关注列表等任何数据发送到 B 站官方接口之外的任何服务器
- 禁止在代码中硬编码任何真实的 `SESSDATA` / `buvid3` 值
- 调试用日志在提交前必须移除

---

## 提交规范

提交信息遵循 [Conventional Commits](https://www.conventionalcommits.org/zh-hans/)：

```
<type>(<scope>): <subject>
```

**type 取值**

| type | 含义 |
| --- | --- |
| `feat` | 新功能 |
| `fix` | Bug 修复 |
| `docs` | 文档变更 |
| `style` | 样式调整（不影响逻辑） |
| `refactor` | 重构（既非新功能也非修复） |
| `perf` | 性能优化 |
| `chore` | 构建 / 工具 / 杂项 |

**scope 取值**：`popup` / `background` / `ui` / `docs` / `manifest`

**示例**

```
feat(popup): 支持按停更时长分组展示
fix(background): 修正缓存键与 popup 不一致的问题
docs(readme): 补充 SESSDATA 鉴权说明
```

---

## Pull Request 流程

1. **Fork 本仓库**，并从 `main` 分支创建你的特性分支

   ```bash
   git checkout -b feat/group-by-staleness
   ```

2. **完成开发**，自测通过。提交前请确认：
   - [ ] 已在本地加载扩展并实际跑通一次完整查询
   - [ ] 未引入任何第三方依赖
   - [ ] 未提交任何 Cookie、UID 等敏感信息
   - [ ] 已同步更新 `CHANGELOG.md` 的 `Unreleased` 段落
   - [ ] 若修改了用户可见行为，已同步更新 `README.md`

3. **提交并推送**

   ```bash
   git commit -m "feat(popup): 支持按停更时长分组展示"
   git push origin feat/group-by-staleness
   ```

4. **发起 Pull Request**，在描述中说明：
   - 这个 PR 解决什么问题
   - 具体改了哪些文件、为什么这样改
   - 如何验证（复现步骤 / 测试方式）
   - 关联的 Issue 编号（如有）

5. **等待 Review**。维护者可能会提出修改意见，请在同一分支继续提交，PR 会自动更新。

### Review 关注点

- 是否遵守零依赖原则
- 是否遵守 background / popup 的职责划分
- 是否影响请求频率与风控安全
- 是否有隐私泄露风险
- UI 变更是否与现有设计语言一致

---

## 许可证

提交贡献即表示你同意你的代码以本项目的 [MIT License](LICENSE) 协议发布。
