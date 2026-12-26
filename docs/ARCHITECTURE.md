# 工作原理与关键参数

> 本文档是 [README](../README.md) 的专项文档，面向开发者与想了解实现细节的读者，记录整体流程、关键技术点、依赖的 B 站接口与代码里的关键常量。只想了解怎么用，读 [README](../README.md) 即可。

## 整体流程

```
点击刷新 / 自动更新到点 / 批量重试
   │
   ├─ 1. 从浏览器 Cookie 容器确认 SESSDATA（鉴权）；读取 buvid3 / buvid4 / b_nut（缺 buvid4 时经 SPI 申请并写入 .bilibili.com Cookie）；从 nav 取 WBI 密钥并缓存
   │
   ├─ 2. 分页拉取关注列表 /x/relation/followings（每页 50，自动翻页至 total；GET 均带 WBI 签名与来源头）
   │
   ├─ 3. 对每个 UP 主固定 3 路并发查询最近动态（内置策略，不可调）
   │        ├─ 主路径：/x/polymer/web-dynamic/v1/feed/space
   │        │           取回动态后按 pub_ts 自行排序，规避置顶污染
   │        ├─ 兜底：  /x/space/upstat（标记 polluted，UI 打 ⚠ 提醒）
   │        └─ 两路都查不到内容 → 标记 noDynamic，归入「无公开动态」组（不算失败）
   │
   ├─ 4. 每完成一个 UP 主即时推送结果 → popup 边查边插入排序渲染
   │
   ├─ 5. 全部完成后写入 chrome.storage.local 缓存
   │
   └─ 6. 开启「自动重查失败项」时：等 5 秒 → 重查仍失败的条目 → 还有失败就等 10 秒 → 15 秒……
             （每轮等待 min(5×n, 30) 秒，最多 10 轮；失败归零或连续 2 轮无进展即停止）
```

## 关键技术点

| 技术点 | 实现方式 |
| --- | --- |
| **防置顶污染** | 不信任接口返回的第一条动态，而是取回列表后按 `module_author.pub_ts` 自行降序排序 |
| **防 Service Worker 休眠** | popup 打开时通过 `chrome.runtime.connect({ name: 'keepalive' })` 建立长连接，查询期间 SW 不被回收 |
| **防并发双跑** | background 维护递增的 `runId` 令牌，每次启动新任务都会让旧任务失效，旧任务在批次边界自行退出 |
| **防数据串台** | 所有推送携带 `mid` 与 `runId`，popup 按当前 UID 过滤，切换 UID 时旧任务结果会被丢弃 |
| **防任务卡死** | 每次请求 10s 超时（`AbortController`），非风控类失败自动重试一次；任何风控码（含 HTTP 412 / 429、HTML 拦截页、`v_voucher`）零重试，查询中可随时取消 |
| **流式渲染** | 单个 UP 主结果就绪即用 `chrome.runtime.sendMessage` 推送，popup 按停更分组插入到组内正确位置 |
| **重排复用节点** | 分组 / 过滤 / 搜索变化时只移动需要移动的节点，不重建整个列表，300 条数据重排约 6ms |
| **配色继承** | 条目的等级色由所属分组通过 CSS 变量继承，节点跨组移动后颜色自动跟随 |
| **错误码语义化** | B 站返回的 `code` 映射为可操作的中文提示，原始 code 保留在括号内便于排查 |
| **主题切换** | 全套颜色走 CSS 变量，通过 `prefers-color-scheme` 切换明暗，深色色板单独验算对比度 |
| **请求协议与来源头** | 所有 GET API 经 `biliFetch` 加 WBI `wts / w_rid`；Cookie 只由浏览器容器携带；`Referer / Origin` 由限定本扩展与 `api.bilibili.com` 的声明式规则补齐；`buvid4` 缺失时写入浏览器 B 站 Cookie 并回读 |
| **风控错误分类** | 统一由 `parseBiliResponse` 判定：先看 HTTP 状态与 Content-Type，再解析 JSON。HTTP 412/429、`text/html` 或正文以标签开头的拦截页、`x-bili-gaia-vvoucher` / `data.v_voucher`、业务码四类都抛 `RiskControlError`；`fetchUpLatest` 命中后不请求 `upstat` 兜底；取关 POST 共用同一判定并在命中时立即停止本批 |
| **限流规避** | 查询固定 3 路并发、每批间隔 80~160ms 随机抖动，每约 30 个插入 1~3 秒随机停顿，失败重试前随机退避；取关严格串行、间隔 400ms |
| **动态 ETA** | 基于已处理数量与实际耗时实时估算剩余时间，而非固定预估值 |
| **定时唤醒** | 自动更新走 `chrome.alarms`（MV3 后台脚本会被回收，`setInterval` 活不过休眠）；已存在且间隔未变时不重建定时器，避免 Service Worker 每次唤醒都把计时重置。计时锚点固定为**上一次全量查询完成的时刻**（`restartAutoUpdateCountdown()` 在写缓存后、失败项自动重查之前重排），因此长耗时的补查不会把下一次更新推后 |
| **结果分类** | 「查到了但没内容」（`NoDynamicError` → `noDynamic` 标记）与「没查到」（`error`）在数据层分开，前者不进入失败统计与重查队列 |
| **失败重查循环** | 全量查询结束后按 5×n 秒（单轮上限 30 秒）递增等待补查失败项，每轮只重查仍失败的条目；失败归零 / 命中风控 / 连续 2 轮无进展 / 满 10 轮即结束，整个循环受 `runId` 约束，点停止或重新查询即中断 |
| **风控命中即停与闸门（软提醒）** | `queryFollowings` 命中任何风控立即停发后续批次；`armRiskHold` 把暂停写入 `bili_risk_gate_v1`（连续命中 +1、冷却翻倍、`needsHuman` 记录 `v_voucher`）。只有 `allowAutoRecover`（用户开启自动恢复）且非 `v_voucher`、非自动重查阶段时才冷却后单请求探测；通过后 `passRiskProbe` 解除并设恢复阶梯 6 级，`consumeRampStep` 每完成一批消费一级。冷却只对自动更新硬性跳过（整轮不发请求）；**用户主动操作照常放行**：点「尝试继续查询」（`runTask` 不再因冷却拒绝）、单项刷新（`refreshOne`）、再次确认的取关（`unfollowBatch`，第一笔成功后 `passRiskProbe`）在闸门仍 held 时都先发 1 个试探请求，成功解除暂停、仍被拦则停发并翻倍。手动全量刷新需要多页拉取，仍等冷却到期后以单请求探测开始 |
| **需人工介入的提示** | 风控停发（含带 `v_voucher` 的 -352）或自动重查停止时，任务以 `done`/`error` + `notice` 结束。`notice` 为结构化对象 `{ title, meta, steps, action?, hint }`：标题说清发生了什么；**`meta` 只放一个错误码**（`riskAlertMeta()` → `错误码 -352`），不再拼重试 / 剩余失败计数，也不带「明细见请求诊断」附注（无错误码时不显示小字）；`steps` 列出用户要做的事（只写用户动作，**不写**程序内部如何探测 / 冷却 / 恢复，风控类通知不带 `hint`；`hint` 只留给失败原因等用户需要的信息）。`action: 'verify'` 表示需要人工验证：popup 用 `resolveVerifyLink` 取列表里第一个风控失败的 UP 主（取关场景用 `verifyMid` 指向触发风控的对象，找不到失败项回退 B 站首页），生成指向其**动态页** `https://space.bilibili.com/<mid>/dynamic` 的真实 `<a target="_blank" rel="noopener noreferrer">`，并作为 `<ol>` 的**第一个 `<li>`**（`li.alert-step-verify`）渲染；其余 `steps` 从第 2 步起。popup 用 `.alert-title / .alert-meta / .alert-steps / .alert-verify / .alert-hint` 分块用 `textContent` 写入；HTTP 状态、分类等细节只进「请求诊断」。纯文本 `notice` 仍兼容。被拦条目照常记为失败、同批已成功的结果不丢，未轮到的全量条目写成 `风控暂停，尚未查询` 占位 |
| **「尝试继续查询」按钮** | 顶部统计区与失败分组头的可点按钮统一文案为「**尝试继续查询**」（`PRIMARY_RETRY_LABEL`，popup 与 background 各有一份同名常量）。它实际会把所有还没拿到数据的 UP 主都再查一遍：查询失败的 + 全量查询因风控停发后写成 `风控暂停，尚未查询` 的占位条目（这两类都满足 `isFailedItem` / `isErrorItem`，重试队列取的是全部失败条目），所以不再叫「重试 N 个失败」。统计区按钮的 `title`：有占位条目时「点击继续查询剩余 N 个 UP 主（X 个查询失败、Y 个尚未查询；在后台运行，可关闭弹窗）」，全是真正失败时「点击重新查询这 N 个失败的 UP 主（在后台运行，可关闭弹窗）」；`aria-label` 为「尝试继续查询（N 个 UP 主）」。背景是红色描边胶囊按钮；`.summary-text` 允许换行，窄侧边栏下整枚按钮换到下一行而不被省略号裁切 |
| **界面形态记忆** | 形态写进 `bili_ui.lastMode`（由 popup 页在自己的宿主里写入）；侧边栏形态下 background 会摘掉 `action` 的 popup 并打开 `sidePanel.setPanelBehavior({ openPanelOnActionClick: true })` —— 否则有 popup 时点击图标只会弹窗，不会展开侧边栏 |

## 依赖的 B 站接口

| 接口 | 用途 | 鉴权 |
| --- | --- | --- |
| `/x/relation/followings` | 分页拉取关注列表 | `SESSDATA` + `buvid3` |
| `/x/polymer/web-dynamic/v1/feed/space` | 获取 UP 主最近动态（主路径） | 同上 |
| `/x/space/upstat` | 获取最新投稿时间（兜底，可能被置顶污染） | 同上 |
| `/x/web-interface/nav` | 获取 WBI 实时密钥 `data.wbi_img.img_url / sub_url`（进程内缓存 6 小时） | 浏览器携带 Cookie；未登录也可能返回密钥 |
| `/x/frontend/finger/spi` | 浏览器缺少 `buvid4` 时申请一次并写入 `.bilibili.com` Cookie（内置固定启用） | 同上 |
| `/x/relation/modify` | 取消关注（`POST`，`act=2`） | 同上 + `bili_jct`（csrf token） |

鉴权与设备 Cookie 全部由浏览器 Cookie 容器随 `credentials: 'include'` 自动携带（代码不再手工拼 `Cookie` 请求头）：

```http
Accept: application/json, text/plain, */*
Accept-Language: zh-CN,zh;q=0.9
Cookie: SESSDATA=xxx; buvid3=xxx; buvid4=xxx; b_nut=xxx
```

> `User-Agent` / `Referer` / `Origin` 属于浏览器的**禁止修改头**（forbidden header），JS 设置会被静默忽略，因此代码中不再尝试伪造，实际发出的是扩展自身的来源特征。
>
> 其中 `Referer / Origin` 由本扩展的声明式规则补齐（目标 `api.bilibili.com`、发起方限定本扩展 ID）；`User-Agent` 保持浏览器真实值，不改 UA、不伪造 TLS。业务 GET 请求自动追加 `wts` 与 `w_rid`。

## 关键参数

| 常量 | 值 | 位置 | 说明 |
| --- | --- | --- | --- |
| `PAGE_SIZE` | 50 | `background.js` | 关注列表分页大小 |
| `REQUEST_INTERVAL` | 80 | `background.js` | 每批请求间隔基数（毫秒） |
| `PACING.intervalJitter` | 80 | `background.js` | 间隔随机抖动上限（毫秒），实际间隔为 80 ~ 160ms |
| `PACING.pauseEvery` / `pauseMin` / `pauseMax` | 30 / 1000 / 3000 | `background.js` | 每处理 30 个插入一次 1~3 秒随机停顿 |
| `COOLDOWN.minMs` / `maxMs` / `maxDelayMs` / `maxHits` | 30000 / 60000 / 1800000 / 3 | `background.js` | 冷却起点区间（30~60 秒）；连续命中第 n 次冷却 = 起点 × 2^(n-1)，封顶 30 分钟；`maxHits = 3` 为单任务自动探测次数上限（第 4 次连续命中即放弃自动恢复） |
| `RISK_GATE_KEY` | `bili_risk_gate_v1` | `background.js` | 跨任务 / 跨 Service Worker 重启的风控暂停闸门持久化键（`held / holdUntil / consecutiveHits / needsHuman / rampRemaining` 等） |
| `RECOVERY_RAMP` | `[1, 1, 1, 2, 2, 2]` | `background.js` | 探测通过后接下来 6 个批次的并发数，之后回到 3 路 |
| `PAUSED_ITEM_MESSAGE` | `风控暂停，尚未查询` | `background.js` | 全量查询因风控停发时，尚未轮到的 UP 主的占位失败文案（可被重试拾起） |
| `RISK_CODES` | `-352 / -412 / -509 / -799` | `background.js` | 会被判定为风控拦截的返回码 |
| `DIAG_KEY` | `bili_diag_v1` | `background.js` / `options.js` | 本机请求诊断记录的存储键（不参与 `chrome.storage.sync`，不上传） |
| `DIAG_MAX_EVENTS` / `DIAG_MAX_TASKS` | 200 / 20 | `background.js` | 风控事件与任务摘要的保留上限（滚动裁剪） |
| `DIAG_MESSAGE_MAX` / `DIAG_ERROR_MAX` | 80 / 200 | `background.js` | 诊断文案截断上限（字符） |
| `WBI_NAV_URL` | `https://api.bilibili.com/x/web-interface/nav` | `background.js` | 获取 WBI 实时密钥的接口 |
| `WBI_KEY_TTL_MS` | 21600000（6 小时） | `background.js` | WBI 密钥在 Service Worker 内存中的缓存时长 |
| `BILI_WEB_ORIGIN` | `https://www.bilibili.com` | `background.js` | 声明式规则补齐的 `Referer` / `Origin` 来源 |
| `REQUEST_CONCURRENCY` | 3 | `background.js` | 内置并发数，全量查询、重试与自动重查共用；固定值，不读取用户设置 |
| `DEFAULT_COOLDOWN` | `false` | `background.js` / `options.js` | 唯一可调的反风控开关「风控后自动恢复」的默认值，两处必须保持一致 |
| `AUTO_ALARM` | `bili_auto_update` | `background.js` | 自动更新定时器的名称 |
| `AUTO_UPDATE_MIN_MINUTES` / `AUTO_UPDATE_MAX_MINUTES` | 5 / 1440 | `background.js` / `options.js` | 自动更新间隔的上下限（分钟） |
| `AUTO_RETRY_STEP_MS` | 5000 | `background.js` | 自动重查的等待步长，第 n 轮等待 5×n 秒 |
| `AUTO_RETRY_MAX_WAIT_MS` | 30000 | `background.js` | 自动重查单轮等待上限（毫秒） |
| `AUTO_RETRY_MAX_ROUNDS` | 10 | `background.js` | 自动重查的轮数上限 |
| `AUTO_RETRY_STUCK_ROUNDS` | 2 | `background.js` | 连续多少轮失败数没有减少即判定重试无效并停止 |
| `DEFAULT_AUTO` | `{autoUpdate:false, intervalMin:60, autoRetry:false}` | `background.js` / `options.js` | 自动化设置的默认值，两处必须保持一致 |
| `REQUEST_TIMEOUT` | 10000 | `background.js` | 单请求超时（毫秒） |
| `UNFOLLOW_INTERVAL` | 400 | `background.js` | 批量取关的串行间隔（毫秒） |
| `DEFAULT_UID` | `''`（空） | `popup.js` | 默认查询的 UID，留空由用户自行填写 |
| `CACHE_KEY` | `bili_follow_cache` | `background.js` / `popup.js` | 缓存键，两处必须保持一致 |
| `UID_KEY` | `bili_uid` | `background.js` / `popup.js` | 当前 UID 的存储键（自动更新据此决定查谁），两处必须保持一致 |
| `UI_KEY` | `bili_ui` | `background.js` / `popup.js` | 界面形态记忆（`{ lastMode: 'popup' \| 'panel' }`），background 据此决定工具栏图标是弹 popup 还是直接开侧边栏 |
| `PREFS_KEY` | `bili_prefs` | `background.js` / `popup.js` / `options.js` | 用户偏好的存储键（异常过滤 + 风控自动恢复开关 + 自动化开关），三处必须保持一致 |
| `SEARCH_DEBOUNCE` | 120 | `popup.js` | 搜索输入防抖（毫秒） |
| `FINISH_HOLD_MS` / `FINISH_FADE_MS` | 420 / 220 | `popup.js` | 完成态进度条停留与淡出时长（毫秒） |

---

← 返回 [README](../README.md) ｜ 文档导航见 README 的「专项文档」一节。
