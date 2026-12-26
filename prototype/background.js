// background.js - 后台服务：关注列表拉取 / 最近更新查询 / 任务状态机 / 缓存 / 批量取关 / 自动化
// 版本号以 manifest.json 为准

const BILI_API = 'https://api.bilibili.com';
const PAGE_SIZE = 50;
const REQUEST_INTERVAL = 80;
const REQUEST_TIMEOUT = 10000;
const RETRY_DELAY = 300;
const UNFOLLOW_INTERVAL = 400;
// 注意：此键必须与 popup.js 中的 CACHE_KEY 保持一致
const CACHE_KEY = 'bili_follow_cache';
// 注意：此键必须与 popup.js / options.js 中的 PREFS_KEY 保持一致
const PREFS_KEY = 'bili_prefs';
// 注意：此键必须与 popup.js 中的 UID_KEY 保持一致
const UID_KEY = 'bili_uid';
// 界面形态记忆（上次用的是弹窗还是侧边栏）；注意：此键必须与 popup.js 中的 UI_KEY 保持一致
const UI_KEY = 'bili_ui';
// 图标默认弹出 popup；切成侧边栏模式后要把它摘掉
const POPUP_PATH = 'popup.html';

// ---- 反风控（-352 风控校验失败）相关 ----
// 命中这些 code 说明整个请求链路已被限流，而不是单个 UP 主没数据
const RISK_CODES = new Set([-352, -412, -509, -799]);

// 以下三项为扩展内部固定策略，不读取 bili_prefs.antiRisk 里的旧值，也不在设置页提供开关：
// 请求节奏拟人化（始终开启）、设备指纹补全（始终开启）、并发数（固定 3 路）。
const REQUEST_CONCURRENCY = 3;

// 「风控自动恢复」是唯一保留的用户开关，默认关闭。
// 注意：命中任何风控码都「立即停止后续请求」是不受该开关控制的固定保护；
// 该开关只决定非人工验证类风控在冷却结束后，是否自动发送 1 个探测请求尝试恢复
// （带 v_voucher 的 -352 需要真人验证，任何情况下都不自动探测）
const DEFAULT_COOLDOWN = false;

// 组 1 拟人化节奏（始终生效）：牺牲速度换取更低的机器特征
const PACING = {
  intervalJitter: 80,   // 在 REQUEST_INTERVAL 基础上叠加 0~80ms 随机抖动
  pauseEvery: 30,       // 每处理满 30 个
  pauseMin: 1000,       // 插入一次 1~3 秒的随机停顿
  pauseMax: 3000
};

// 组 2 风控冷却：起点 30~60 秒，连续命中逐次翻倍，封顶 30 分钟
const COOLDOWN = {
  minMs: 30000,
  maxMs: 60000,
  maxDelayMs: 30 * 60 * 1000,
  maxHits: 3            // 单次任务内最多自动冷却探测 3 次，之后交给人工
};

// ---- 风控暂停闸门（持久化在 chrome.storage.local，跨任务、跨 Service Worker 重启生效）----
// 命中任何风控码后 held=true。冷却只是软提醒：用户主动点重试 / 单项刷新 / 再次确认取关时照常放行，
// 只先用 1 个业务请求做探测；自动更新在冷却中整轮跳过，手动全量刷新等冷却结束后再继续。
// 探测请求未被风控拦截 => 视为通过，退出 held 并按 RECOVERY_RAMP 逐步恢复并发；
// 探测再次被风控拦截 => 继续冷却（连续命中次数 +1，冷却时长翻倍）。
const RISK_GATE_KEY = 'bili_risk_gate_v1';
// 探测通过后的恢复阶梯：接下来 6 个批次依次用 1、1、1、2、2、2 路并发，之后回到正常的 3 路
const RECOVERY_RAMP = [1, 1, 1, 2, 2, 2];
// 全量查询中途因风控停发时，尚未轮到的 UP 主写入缓存时用的占位文案（算查询失败，可被手动重试）
const PAUSED_ITEM_MESSAGE = '风控暂停，尚未查询';

// ---- 自动化（设置页的「自动化」区块）相关 ----
// 自动更新：由 chrome.alarms 定时唤醒 Service Worker 跑一次全量查询
const AUTO_ALARM = 'bili_auto_update';
// 自动更新最短间隔（分钟）：过于频繁既无意义，也容易撞上 B 站风控
const AUTO_UPDATE_MIN_MINUTES = 5;
const AUTO_UPDATE_MAX_MINUTES = 24 * 60;
// 自动重查失败项的等待步长：第 n 轮等待 5×n 秒（5 / 10 / 15 / 20 …），单轮最长 30 秒
const AUTO_RETRY_STEP_MS = 5000;
const AUTO_RETRY_MAX_WAIT_MS = 30000;
// 自动重查的轮数上限：到达后停下来交给用户，避免无意义地长时间重试
const AUTO_RETRY_MAX_ROUNDS = 10;
// 连续多少轮失败数没有减少就判定「再重试也没用」并停止（通常是 B 站要求人工验证）
const AUTO_RETRY_STUCK_ROUNDS = 2;

// 各自动化开关的默认值；用户可在设置页调整
const DEFAULT_AUTO = { autoUpdate: false, intervalMin: 60, autoRetry: false };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- 诊断记录（只存本机 chrome.storage.local）----
// 只记录风控响应的排查要素：错误码、HTTP 状态、分类、是否有 v_voucher、接口路径、
// 阶段、任务内第几个 HTTP 请求、第几条 UP 主 / 第几页、重试轮次、时间。
// 批量取关是用户明确指定的写操作：额外记录被取关 UP 主的昵称（任务摘要 targets、风控事件 upName），
// 方便在日志里核对取关的是谁；其它查询 / 重试 / 刷新任务仍不记录 UP 主昵称。
// 明确不记录：Cookie 值、v_voucher 原文、请求参数里的 mid 等。
const DIAG_KEY = 'bili_diag_v1';
const DIAG_MAX_EVENTS = 200;
const DIAG_MAX_TASKS = 20;
const DIAG_MESSAGE_MAX = 80;
const DIAG_ERROR_MAX = 200;
const DIAG_NAME_MAX = 80;
// 逐条写入缓存时风控条目统一用的错误文案；诊断摘要据此把「风控失败」与其它失败分开统计
const RISK_ITEM_MESSAGE = 'B 站风控拦截，请稍后再试';

function emptyDiagState() {
  return { v: 1, events: [], tasks: [], totals: { riskEvents: 0, byCode: {} }, nextTaskId: 1 };
}

function normalizeDiagState(raw) {
  const base = emptyDiagState();
  if (!raw || typeof raw !== 'object') return base;
  const totals = raw.totals && typeof raw.totals === 'object' ? raw.totals : {};
  return {
    v: 1,
    events: Array.isArray(raw.events) ? raw.events.slice(-DIAG_MAX_EVENTS) : [],
    tasks: Array.isArray(raw.tasks) ? raw.tasks.slice(-DIAG_MAX_TASKS) : [],
    totals: {
      riskEvents: Number(totals.riskEvents) || 0,
      byCode: totals.byCode && typeof totals.byCode === 'object' ? { ...totals.byCode } : {}
    },
    nextTaskId: Math.max(1, Number(raw.nextTaskId) || 1)
  };
}

let diagState = null;
let diagLoading = null;
let diagQueue = Promise.resolve();

function loadDiagState() {
  if (diagState) return Promise.resolve(diagState);
  if (!diagLoading) {
    diagLoading = new Promise((resolve) => {
      chrome.storage.local.get([DIAG_KEY], (data) => {
        diagState = normalizeDiagState(data && data[DIAG_KEY]);
        resolve(diagState);
      });
    }).finally(() => { diagLoading = null; });
  }
  return diagLoading;
}

// 串行化「读 → 改 → 写」：同一批 3 路并发同时命中风控时不能互相覆盖
function withDiagQueue(fn) {
  const run = diagQueue.then(fn, fn);
  diagQueue = run.then(() => {}, () => {});
  return run;
}

function saveDiagState(state) {
  return new Promise((resolve) => {
    chrome.storage.local.set({ [DIAG_KEY]: state }, resolve);
  });
}

function addDiagCode(counter, code) {
  const key = code === null || code === undefined ? 'HTML' : String(code);
  counter[key] = (counter[key] || 0) + 1;
}

function clipDiagText(value, max) {
  const text = String(value === null || value === undefined ? '' : value).replace(/\s+/g, ' ').trim();
  return text.length > max ? text.slice(0, max) + '…' : text;
}

// 每个任务 / 单项刷新 / 取关各建一个上下文；counter 与 shared 由同一任务的所有子请求共享引用
function makeDiag(kind, runId = null) {
  return {
    kind,
    runId,
    stage: 'init',
    itemNo: null,
    pageNo: null,
    round: null,
    attempt: 0,
    total: null,
    counter: { requests: 0 },
    shared: { riskEvents: 0, codes: {}, firstRisk: null, queried: null }
  };
}

function childDiag(diag, patch) {
  return diag ? { ...diag, ...patch } : null;
}

// 记录一次风控响应；在 await 之后才向外抛出，保证 SW 休眠前落盘完成
function recordRiskDiag(err, diag, path, seqOverride) {
  if (!err || !err.isRiskControl) return Promise.resolve();
  const code = err.code === null || err.code === undefined ? null : err.code;
  // 只有批量取关才带 UP 主昵称；查询类任务即使上下文里误带 name 也不落盘
  const upName = diag && diag.kind === 'unfollow' && diag.upName
    ? clipDiagText(diag.upName, DIAG_NAME_MAX)
    : null;
  // seq 是「发出这个请求时」的序号：3 路并发时响应先后不一，不能在响应回来时再读计数器
  const seq = seqOverride !== undefined && seqOverride !== null
    ? seqOverride
    : (diag ? diag.counter.requests : null);
  const event = {
    at: Date.now(),
    code,
    httpStatus: err.httpStatus === null || err.httpStatus === undefined ? null : err.httpStatus,
    kind: err.kind || 'api',
    hasVoucher: Boolean(err.hasVoucher),
    path: clipDiagText(path || '/', 160),
    stage: diag ? diag.stage : 'unknown',
    task: diag ? diag.kind : 'unknown',
    runId: diag ? diag.runId : null,
    seq,
    itemNo: diag ? diag.itemNo : null,
    pageNo: diag ? diag.pageNo : null,
    attempt: diag ? diag.attempt : 0,
    round: diag ? diag.round : null,
    total: diag ? diag.total : null,
    message: clipDiagText(err.biliMessage || '', DIAG_MESSAGE_MAX)
  };
  if (upName) event.upName = upName;
  if (diag) {
    diag.shared.riskEvents++;
    addDiagCode(diag.shared.codes, code);
    if (!diag.shared.firstRisk) {
      diag.shared.firstRisk = {
        at: event.at, seq: event.seq, itemNo: event.itemNo, pageNo: event.pageNo,
        code, httpStatus: event.httpStatus, kind: event.kind, stage: event.stage, path: event.path
      };
      if (event.upName) diag.shared.firstRisk.upName = event.upName;
    }
  }
  return withDiagQueue(async () => {
    const state = await loadDiagState();
    state.events.push(event);
    if (state.events.length > DIAG_MAX_EVENTS) state.events.splice(0, state.events.length - DIAG_MAX_EVENTS);
    state.totals.riskEvents++;
    addDiagCode(state.totals.byCode, code);
    await saveDiagState(state);
  });
}

// 任务收尾时写一条摘要（最近 DIAG_MAX_TASKS 条），便于把风控事件放回整轮查询的上下文里
function finalizeDiagTask(diag, info = {}) {
  if (!diag) return Promise.resolve();
  const endedAt = Date.now();
  const startedAt = info.startedAt || endedAt;
  const shared = diag.shared;
  let ok = null;
  let riskFailed = null;
  let otherFailed = null;
  const paused = Number(info.paused) || 0;
  if (typeof info.ok === 'number') {
    ok = info.ok;
    riskFailed = info.riskFailed || 0;
    otherFailed = info.otherFailed || 0;
  } else if (Array.isArray(shared.queried)) {
    const queried = shared.queried;
    ok = queried.filter((i) => i && !i.error).length;
    riskFailed = queried.filter((i) => i && i.error === RISK_ITEM_MESSAGE).length;
    otherFailed = queried.length - ok - riskFailed;
  }
  return withDiagQueue(async () => {
    const state = await loadDiagState();
    const record = {
      id: state.nextTaskId++,
      runId: diag.runId,
      kind: diag.kind,
      trigger: diag.trigger || 'manual',
      startedAt,
      finishedAt: endedAt,
      durationMs: Math.max(0, endedAt - startedAt),
      ended: info.ended || 'done',
      error: info.error ? clipDiagText(info.error, DIAG_ERROR_MAX) : null,
      total: info.total !== undefined ? info.total : (diag.total !== null && diag.total !== undefined ? diag.total : null),
      ok,
      riskFailed,
      otherFailed,
      paused,
      requests: diag.counter.requests,
      riskEvents: shared.riskEvents,
      codes: { ...shared.codes },
      firstRisk: shared.firstRisk || null,
      autoRetryStopped: diag.endedByAutoRetry || null
    };
    // 批量取关：逐个记录对象名称与结果（ok / risk / failed / skipped），便于核对谁被取关了
    if (diag.kind === 'unfollow') {
      record.targets = Array.isArray(info.targets) ? info.targets : [];
    }
    state.tasks.push(record);
    if (state.tasks.length > DIAG_MAX_TASKS) state.tasks.splice(0, state.tasks.length - DIAG_MAX_TASKS);
    await saveDiagState(state);
    return record;
  });
}

function clearDiagState() {
  return withDiagQueue(async () => {
    diagState = emptyDiagState();
    await new Promise((resolve) => chrome.storage.local.remove(DIAG_KEY, resolve));
    return diagState;
  });
}

// ---- 风控暂停闸门：状态读写（串行队列，防止并发风控同时命中时互相覆盖）----
let riskGateCache = null;
let riskGateLoading = null;
let riskGateQueue = Promise.resolve();

function emptyRiskGate() {
  return {
    held: false, since: 0, updatedAt: 0, holdUntil: 0, consecutiveHits: 0, rampRemaining: 0,
    needsHuman: false, lastCode: null, lastHttpStatus: null, lastKind: null, lastHasVoucher: false
  };
}

function normalizeRiskGate(raw) {
  const base = emptyRiskGate();
  if (!raw || typeof raw !== 'object') return base;
  const held = Boolean(raw.held);
  const codeNum = raw.lastCode === null || raw.lastCode === undefined ? null : Number(raw.lastCode);
  const httpNum = raw.lastHttpStatus === null || raw.lastHttpStatus === undefined ? null : Number(raw.lastHttpStatus);
  return {
    held,
    since: held ? Number(raw.since) || 0 : 0,
    updatedAt: Number(raw.updatedAt) || 0,
    holdUntil: held ? Number(raw.holdUntil) || 0 : 0,
    consecutiveHits: held ? Math.max(0, Number(raw.consecutiveHits) || 0) : 0,
    rampRemaining: held ? 0 : Math.max(0, Math.min(RECOVERY_RAMP.length, Number(raw.rampRemaining) || 0)),
    needsHuman: held ? Boolean(raw.needsHuman) : false,
    lastCode: Number.isFinite(codeNum) ? codeNum : null,
    lastHttpStatus: Number.isFinite(httpNum) ? httpNum : null,
    lastKind: typeof raw.lastKind === 'string' ? raw.lastKind : null,
    lastHasVoucher: Boolean(raw.lastHasVoucher)
  };
}

function loadRiskGate() {
  if (riskGateCache) return Promise.resolve({ ...riskGateCache });
  if (!riskGateLoading) {
    riskGateLoading = new Promise((resolve) => {
      chrome.storage.local.get([RISK_GATE_KEY], (data) => {
        riskGateCache = normalizeRiskGate(data && data[RISK_GATE_KEY]);
        resolve(riskGateCache);
      });
    }).finally(() => { riskGateLoading = null; });
  }
  return riskGateLoading.then((state) => ({ ...state }));
}

function withRiskGateQueue(fn) {
  const run = riskGateQueue.then(fn, fn);
  riskGateQueue = run.then(() => {}, () => {});
  return run;
}

function saveRiskGate(state) {
  riskGateCache = { ...state };
  return new Promise((resolve) => {
    chrome.storage.local.set({ [RISK_GATE_KEY]: riskGateCache }, resolve);
  });
}

// 命中风控（或探测失败）：进入 / 延续 held，连续命中次数 +1，冷却时长按 2^(命中次数-1) 翻倍
function armRiskHold(err, now = Date.now()) {
  return withRiskGateQueue(async () => {
    const cur = await loadRiskGate();
    const hits = (cur.held ? cur.consecutiveHits : 0) + 1;
    const base = COOLDOWN.minMs + Math.random() * (COOLDOWN.maxMs - COOLDOWN.minMs);
    const delayMs = Math.min(COOLDOWN.maxDelayMs, Math.round(base * Math.pow(2, hits - 1)));
    const state = normalizeRiskGate({
      held: true,
      since: cur.held && cur.since ? cur.since : now,
      updatedAt: now,
      holdUntil: now + delayMs,
      consecutiveHits: hits,
      needsHuman: (cur.held ? cur.needsHuman : false) || Boolean(err && err.hasVoucher),
      lastCode: err && err.code !== undefined ? err.code : null,
      lastHttpStatus: err && err.httpStatus !== undefined ? err.httpStatus : null,
      lastKind: err && err.kind ? err.kind : null,
      lastHasVoucher: Boolean(err && err.hasVoucher)
    });
    await saveRiskGate(state);
    return { ...state, delayMs };
  });
}

// 探测请求未被风控拦截：解除 held，并把恢复阶梯重置为从 1 路开始逐步升到 3 路
function passRiskProbe(now = Date.now()) {
  return withRiskGateQueue(async () => {
    const cur = await loadRiskGate();
    if (!cur.held) return cur;
    const state = normalizeRiskGate({
      ...cur,
      held: false,
      updatedAt: now,
      rampRemaining: RECOVERY_RAMP.length
    });
    await saveRiskGate(state);
    return { ...state };
  });
}

// 恢复阶梯中的一个批次（非探测、未被风控）完成后，消费一级
function consumeRampStep(now = Date.now()) {
  return withRiskGateQueue(async () => {
    const cur = await loadRiskGate();
    if (cur.held || cur.rampRemaining <= 0) return cur;
    const state = normalizeRiskGate({ ...cur, rampRemaining: cur.rampRemaining - 1, updatedAt: now });
    await saveRiskGate(state);
    return { ...state };
  });
}

function riskGateRemainingMs(gate, now = Date.now()) {
  return gate && gate.held ? Math.max(0, (Number(gate.holdUntil) || 0) - now) : 0;
}

// ---- 提示条文案（结构化，由 popup 分块渲染）----
// task.notice / resp.notice 可以是纯文本，也可以是下面的结构化对象：
//   title 发生了什么（醒目主句）；meta 只放一个短错误码（小字，没有就不显示）；
//   steps 用户接下来要做的事（按顺序编号）；hint 只在确有用户需要的信息时用（如失败原因）。
// 风控类提示一律走结构化：一句话说清状态，再把用户要做的事拆成步骤，避免一整段红字。
// 只写用户要做的事；程序内部怎么探测、怎么冷却、怎么翻倍一律不写进提示（用户不需要知道，也不用管）。
// action: 'verify' 时 popup 会把「去「某某UP」的动态验证 ↗」链接插为第 1 步，steps 直接从第 2 步写起。
// 顶部统计区那枚按钮的名字：它会把所有还没拿到数据的 UP 主（查询失败的 + 风控暂停尚未查询的）再查一遍，
// 所以叫「尝试继续查询」而不是「重试 N 个失败」——后者会让人以为只重查失败的几条。
const PRIMARY_RETRY_LABEL = '尝试继续查询';

// 提示条的小字行只放一个短错误码，不再叠加重试计数 / 剩余失败数 / 「明细见请求诊断」之类的附注
function riskAlertMeta(gate) {
  const g = gate || {};
  if (g.lastCode !== null && g.lastCode !== undefined) return `错误码 ${g.lastCode}`;
  return '';
}

// 冷却只是「建议等待」：用户主动点重试 / 刷新 / 再次确认取关时照常放行（先发 1 个请求试探，仍被拦会继续冷却并翻倍）。
// 自动更新 / 自动恢复继续遵守冷却，不会被用户操作以外的东西触发。
// 需要人工验证的提示统一带 action: 'verify'，由 popup 解析成可点击的 B 站动态页链接。

// 查询 / 重试 / 单项刷新命中风控、任务被迫停止时的操作指引（task.notice 或 resp.notice）
function buildRiskStopNotice(gate, { gaveUp = false } = {}) {
  const meta = riskAlertMeta(gate);
  const leftSec = Math.max(1, Math.ceil(riskGateRemainingMs(gate) / 1000));
  if (gate.lastHasVoucher) {
    return {
      title: '触发 B 站风控，已暂停查询',
      meta,
      action: 'verify',
      steps: [`建议片刻后再点击「${PRIMARY_RETRY_LABEL}」`]
    };
  }
  if (gaveUp) {
    return {
      title: '自动恢复已停止，查询已暂停',
      meta,
      action: 'verify',
      steps: [`建议片刻后再点击「${PRIMARY_RETRY_LABEL}」`]
    };
  }
  return {
    title: '触发 B 站风控，已暂停查询',
    meta,
    steps: [
      `建议先等约 ${leftSec} 秒`,
      `想现在试，点顶部「${PRIMARY_RETRY_LABEL}」`
    ]
  };
}

// 批量取关途中命中风控：取关是写操作，要先让查询恢复再继续
function buildUnfollowRiskStopNotice(gate) {
  const leftSec = Math.max(1, Math.ceil(riskGateRemainingMs(gate) / 1000));
  const needsVerify = Boolean(gate.lastHasVoucher || gate.needsHuman);
  const steps = [];
  steps.push(needsVerify
    ? '建议片刻后再点右上角「刷新」恢复查询'
    : `建议等约 ${leftSec} 秒后点右上角「刷新」恢复查询`);
  steps.push('查询恢复后再点「批量取关」');
  return {
    title: '取关被 B 站风控拦截',
    meta: riskAlertMeta(gate),
    ...(needsVerify ? { action: 'verify' } : {}),
    steps
  };
}

// 只读取用户可调的熔断开关；旧版本留下的 pacing / deviceId / concurrency 一律忽略
async function getCooldownEnabled() {
  return new Promise((resolve) => {
    chrome.storage.local.get([PREFS_KEY], (data) => {
      const saved = (data[PREFS_KEY] || {}).antiRisk || {};
      resolve(saved.cooldown ?? DEFAULT_COOLDOWN);
    });
  });
}

// 自动更新的间隔同样可能被手工改坏，统一夹到合法区间
function normalizeInterval(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_AUTO.intervalMin;
  return Math.min(AUTO_UPDATE_MAX_MINUTES, Math.max(AUTO_UPDATE_MIN_MINUTES, Math.round(n)));
}

async function getAutoConfig() {
  return new Promise((resolve) => {
    chrome.storage.local.get([PREFS_KEY], (data) => {
      const saved = (data[PREFS_KEY] || {}).auto || {};
      resolve({
        autoUpdate: saved.autoUpdate ?? DEFAULT_AUTO.autoUpdate,
        intervalMin: normalizeInterval(saved.intervalMin),
        autoRetry: saved.autoRetry ?? DEFAULT_AUTO.autoRetry
      });
    });
  });
}

function getStoredUid() {
  return new Promise((resolve) => {
    chrome.storage.local.get([UID_KEY], (d) => resolve(d[UID_KEY] || null));
  });
}

// 请求间隔：固定加入随机抖动，避免完全均匀的机器特征
function nextInterval() {
  return REQUEST_INTERVAL + Math.random() * PACING.intervalJitter;
}

// 风控拦截：独立错误类型，让上层能够区分"这条没数据"与"整体被限流"
class RiskControlError extends Error {
  constructor({ code = null, httpStatus = null, message = '', voucher = null, kind = 'api' } = {}) {
    const tags = [];
    if (code !== null && code !== undefined) tags.push(`code=${code}`);
    if (httpStatus !== null && httpStatus !== undefined) tags.push(`HTTP ${httpStatus}`);
    if (kind === 'html') tags.push('HTML 拦截页');
    if (voucher) tags.push('v_voucher');
    const detail = String(message || '').trim();
    const extra = detail && detail !== String(code) && detail !== '0' ? ` ${detail}` : '';
    super(`B 站风控拦截（${tags.join(' / ')}${extra}）`);
    this.name = 'RiskControlError';
    this.isRiskControl = true;
    this.code = code;
    this.httpStatus = httpStatus;
    this.voucher = voucher;
    this.hasVoucher = Boolean(voucher);
    this.kind = kind;
    this.biliMessage = detail;
  }
}

// 该 UP 主确实没有任何公开动态（账号注销 / 被封禁 / 从未投稿）
// 这是"查到了，但结果为空"，不是查询失败，也不该被当成风控或网络问题反复重查。
// 注意：这条文案同时是识别老缓存的数据标识（老版本只存了文案、没有 noDynamic 标记），
// 必须与 popup.js 的 NO_DYNAMIC_MESSAGE 保持一致
const NO_DYNAMIC_MESSAGE = '该 UP 主无公开动态';

class NoDynamicError extends Error {
  constructor() {
    super(NO_DYNAMIC_MESSAGE);
    this.name = 'NoDynamicError';
    this.isNoDynamic = true;
  }
}

// ---- B 站错误码语义化：把 code 翻译成用户能据以行动的中文 ----
const API_ERROR_HINT = {
  '-101': '登录已过期，请重新登录 B 站',
  '-111': 'csrf 校验失败，请刷新 B 站页面后重试',
  '-352': '触发风控校验，请稍后再试',
  '-400': '请求参数有误',
  '-403': '访问被拒绝，可能是账号权限或风控限制',
  '-404': '接口不存在，B 站可能已调整接口',
  '-412': '请求过于频繁，请稍后再试',
  '-509': '请求过于频繁，请稍后再试',
  '-799': '请求过于频繁，请稍后再试'
};

function describeApiError(data, scene) {
  const raw = `code=${data.code}${data.message ? ' ' + data.message : ''}`;
  const hint = API_ERROR_HINT[String(data.code)];
  return hint ? `${scene}失败：${hint}（${raw}）` : `${scene}失败：${raw}`;
}

// ---- 任务状态机 ----
const task = {
  status: 'idle',  // idle | running | done | error
  kind: 'query',   // query | retry
  mid: null,
  runId: 0,
  startedAt: 0,
  finishedAt: 0,
  error: null,
  // 任务正常结束、但需要用户手动处理时的提示（如自动重查连续无进展，需人工验证）
  notice: null
};

// 递增令牌：每次启动新任务都会让旧任务失效，避免并发双跑导致重复请求与重复项
let runSeq = 0;
let activeAbort = null;

function isStale(runId) {
  return runId !== runSeq;
}

// 让当前运行中的任务失效并中止其在途请求
function cancelActiveRun() {
  runSeq++;
  if (activeAbort) {
    activeAbort.abort();
    activeAbort = null;
  }
}

// ---- Service Worker 保活：popup 长连接 ----
let keepAlivePort = null;
function setupKeepAlive() {
  if (keepAlivePort) return;
  // 监听 popup 连接，长连接期间 SW 不会被休眠
  chrome.runtime.onConnect.addListener((port) => {
    if (port.name === 'keepalive') {
      keepAlivePort = port;
      port.onDisconnect.addListener(() => {
        keepAlivePort = null;
      });
    }
  });
}
setupKeepAlive();

function broadcastTaskState() {
  chrome.runtime.sendMessage({
    type: 'task-state',
    payload: { ...task }
  }).catch(() => {});
}

async function readCache() {
  return new Promise((resolve) => {
    chrome.storage.local.get([CACHE_KEY], (data) => resolve(data[CACHE_KEY] || null));
  });
}

// 缓存的「读 → 改 → 写」必须串行。
// patchCachedItem 中间有 await，批量重试会并发调用它：两条同时读到同一份旧快照时，
// 后写的会用旧数据覆盖先写的修改（丢更新）。实测 3 并发写 9 条只有 3 条落盘。
// 这里用一个 Promise 链把读改写排成队，保证每次修改都基于最新快照。
let cacheLock = Promise.resolve();
function withCacheLock(fn) {
  const run = cacheLock.then(fn, fn);
  cacheLock = run.then(() => {}, () => {});
  return run;
}

async function saveCache(items, mid) {
  return withCacheLock(() => new Promise((resolve) => {
    chrome.storage.local.set({
      [CACHE_KEY]: { ts: Date.now(), items, uid: mid }
    }, resolve);
  }));
}

// 与 popup.js 的 isNoDynamicItem 保持一致：老缓存里只有文案、没有 noDynamic 标记
function isNoDynamicItem(item) {
  return Boolean(item.noDynamic) || item.error === NO_DYNAMIC_MESSAGE;
}

// 与 popup.js 的 isErrorItem 保持一致：要么带 error 字段，要么压根没有可用更新时间。
// 「该 UP 主无公开动态」已单独归类，不算失败 —— 否则列表里看不出它、重试队列里却算上它，
// 「2 个成功，1 个仍然失败」这类对不上账的提示就是这么来的
function isFailedItem(item) {
  if (isNoDynamicItem(item)) return false;
  return Boolean(item.error) || !item.lastVideoAt;
}

// 单项刷新 / 批量重试 / 自动重查后，只更新缓存里的对应条目
// ts 表示"上次全量查询时间"，单项刷新不应改变它，否则时效提示会失真
// stat 是查询结果：成功时清掉失败标记；失败时保留 error，带 noDynamic 的连标记一起落盘
// （老缓存里只有文案没有标记，不补标记的话下次重试又会被当成失败项）
async function patchCachedItem(mid, stat) {
  return withCacheLock(async () => {
    const cached = await readCache();
    if (!cached || !Array.isArray(cached.items)) return;

    const target = cached.items.find(i => Number(i.mid) === Number(mid));
    if (!target) return;

    Object.assign(target, stat);
    if (stat.error) {
      if (stat.noDynamic) target.noDynamic = true;
    } else {
      delete target.error;
      delete target.noDynamic;
    }

    return new Promise((resolve) => {
      chrome.storage.local.set({
        [CACHE_KEY]: { ts: cached.ts, items: cached.items, uid: cached.uid }
      }, resolve);
    });
  });
}

async function getCookie(url, name) {
  return new Promise((resolve) => {
    chrome.cookies.get({ url, name }, (cookie) => {
      resolve(cookie ? cookie.value : null);
    });
  });
}

// Cookie 只认浏览器 Cookie 容器中「实际会发往 api.bilibili.com」的值；
// 手工拼 Cookie 请求头属于浏览器禁止修改头，fetch 会静默忽略，不能作为指纹来源
const API_COOKIE_URL = `${BILI_API}/`;

async function getApiCookie(name) {
  return getCookie(API_COOKIE_URL, name);
}

async function getSessData() {
  return getApiCookie('SESSDATA');
}

// ---- 请求头补齐：声明式规则（仅本扩展发往 api.bilibili.com 的请求）----
// Cookie / User-Agent / Origin / Referer 都是浏览器禁止 fetch 修改的头；
// 这里只补真实来源 Referer / Origin，UA 保持浏览器原样，不伪造 TLS。
// initiatorDomains 限定为扩展自身 ID，urlFilter 限定目标接口，规则不影响网页与其他扩展。
const NETWORK_RULE_ID = 1;
const BILI_WEB_ORIGIN = 'https://www.bilibili.com';
let networkRulesReady = null;

function buildNetworkRule() {
  return {
    id: NETWORK_RULE_ID,
    priority: 1,
    action: {
      type: 'modifyHeaders',
      requestHeaders: [
        { header: 'Referer', operation: 'set', value: `${BILI_WEB_ORIGIN}/` },
        { header: 'Origin', operation: 'set', value: BILI_WEB_ORIGIN }
      ]
    },
    condition: {
      urlFilter: `|${BILI_API}/`,
      resourceTypes: ['xmlhttprequest'],
      initiatorDomains: [chrome.runtime.id]
    }
  };
}

// 重复调用只安装一次；旧内核没有该接口时直接跳过，不阻断基本请求
function ensureNetworkRules() {
  if (networkRulesReady) return networkRulesReady;
  const dnr = chrome.declarativeNetRequest;
  if (!dnr || !dnr.updateDynamicRules) return Promise.resolve();
  networkRulesReady = dnr.updateDynamicRules({
    removeRuleIds: [NETWORK_RULE_ID],
    addRules: [buildNetworkRule()]
  }).catch((e) => {
    networkRulesReady = null;
    throw e;
  });
  return networkRulesReady;
}

// ---- 组 3：设备指纹补全（只使用浏览器 Cookie 容器）----
function setCookie(details) {
  return new Promise((resolve) => {
    chrome.cookies.set(details, (cookie) => {
      const failed = chrome.runtime.lastError;
      resolve(failed ? null : cookie || null);
    });
  });
}

// 申请 buvid4；遇到风控码（含 HTTP 412 / HTML 拦截页）不再静默吞掉，交给上层处理
async function fetchBuvid4FromSpi(diag = null) {
  try {
    const data = await biliFetch(`${BILI_API}/x/frontend/finger/spi`, { sign: false, diag });
    const b4 = data?.data?.b_4;
    return typeof b4 === 'string' && b4 ? b4 : null;
  } catch (e) {
    if (e.isRiskControl) throw e;
    return null;
  }
}

// 只补缺失的 buvid4：先复查 Cookie 容器，已存在就不覆盖；写入后回读确认真的会随请求发出
async function writeBuvid4Cookie(value) {
  const existing = await getApiCookie('buvid4');
  if (existing) return existing;
  await setCookie({
    url: `${BILI_WEB_ORIGIN}/`,
    name: 'buvid4',
    value,
    domain: '.bilibili.com',
    path: '/',
    secure: true,
    sameSite: 'no_restriction',
    expirationDate: Math.floor(Date.now() / 1000) + 365 * 24 * 60 * 60
  });
  return getApiCookie('buvid4');
}

// 设备指纹补全始终生效，不再由设置控制
async function loadDeviceCookies(diag = null) {
  const [buvid3, buvid4, bNut] = await Promise.all([
    getApiCookie('buvid3'),
    getApiCookie('buvid4'),
    getApiCookie('b_nut')
  ]);

  let effectiveBuvid4 = buvid4;
  if (!effectiveBuvid4) {
    const fresh = await fetchBuvid4FromSpi(diag);
    if (fresh) effectiveBuvid4 = await writeBuvid4Cookie(fresh);
  }
  // 返回值为实际生效的 Cookie；请求侧不手工拼 Cookie 头，全部由 credentials:'include' 携带
  return { buvid3, buvid4: effectiveBuvid4, bNut };
}

// ---- WBI 签名：nav 取实时密钥，内存缓存；-352 / v_voucher 只标记失效，下一次（冷却后）才重取 ----
const WBI_NAV_URL = `${BILI_API}/x/web-interface/nav`;
const WBI_KEY_TTL_MS = 6 * 60 * 60 * 1000;
const WBI_MIXIN_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52
];
const MD5_SHIFTS = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21
];
const MD5_K = Array.from({ length: 64 }, (_, i) =>
  Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0);
let wbiKeyCache = null;
let wbiKeyLoading = null;

// 零依赖 MD5（Web Crypto 不提供 MD5）；输入按 UTF-8 编码，输出小写十六进制
function md5Hex(input) {
  const bytes = new TextEncoder().encode(String(input));
  const total = (((bytes.length + 8) >> 6) + 1) << 6;
  const buffer = new Uint8Array(total);
  buffer.set(bytes);
  buffer[bytes.length] = 0x80;
  const view = new DataView(buffer.buffer);
  const bitLen = bytes.length * 8;
  view.setUint32(total - 8, bitLen >>> 0, true);
  view.setUint32(total - 4, Math.floor(bitLen / 0x100000000) >>> 0, true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  for (let off = 0; off < total; off += 64) {
    const M = new Uint32Array(16);
    for (let j = 0; j < 16; j++) M[j] = view.getUint32(off + j * 4, true);
    let A = a0 | 0;
    let B = b0 | 0;
    let C = c0 | 0;
    let D = d0 | 0;
    for (let i = 0; i < 64; i++) {
      let F;
      let g;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) % 16;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) % 16;
      }
      F = (F + A + MD5_K[i] + M[g]) | 0;
      A = D;
      D = C;
      C = B;
      const s = MD5_SHIFTS[i];
      B = (B + ((F << s) | (F >>> (32 - s)))) | 0;
    }
    a0 = (a0 + A) | 0;
    b0 = (b0 + B) | 0;
    c0 = (c0 + C) | 0;
    d0 = (d0 + D) | 0;
  }

  const wordHex = (n) => {
    let out = '';
    for (let i = 0; i < 4; i++) out += ((n >>> (i * 8)) & 0xff).toString(16).padStart(2, '0');
    return out;
  };
  return wordHex(a0) + wordHex(b0) + wordHex(c0) + wordHex(d0);
}

function deriveMixinKey(imgKey, subKey) {
  const raw = `${imgKey}${subKey}`;
  if (raw.length < 64) throw new Error('WBI 签名密钥格式异常');
  return WBI_MIXIN_TAB.map((n) => raw[n]).join('').slice(0, 32);
}

// 对全部查询参数按 key 升序、过滤值中的 !'()*、encodeURIComponent 后加 wts 求 MD5
function signWbiUrl(url, mixinKey, nowMs = Date.now()) {
  const u = new URL(url);
  const params = Object.create(null);
  for (const [k, v] of u.searchParams) params[k] = v;
  delete params.w_rid;
  params.wts = String(Math.round(nowMs / 1000));
  const chrFilter = /[!'()*]/g;
  const query = Object.keys(params).sort().map((key) => {
    const value = String(params[key]).replace(chrFilter, '');
    return `${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
  }).join('&');
  const w_rid = md5Hex(query + mixinKey);
  return `${u.origin}${u.pathname}?${query}&w_rid=${w_rid}`;
}

async function loadWbiMixinKey(diag = null) {
  // nav 自身不签名；未登录时接口可能返回 code -101，但 data.wbi_img 仍带实时密钥
  const data = await biliFetch(WBI_NAV_URL, { sign: false, diag });
  const imgUrl = data?.data?.wbi_img?.img_url;
  const subUrl = data?.data?.wbi_img?.sub_url;
  if (typeof imgUrl !== 'string' || typeof subUrl !== 'string') {
    throw new Error('获取 WBI 签名密钥失败：nav 响应缺少 wbi_img');
  }
  const keyOf = (u) => u.split('/').pop().split('?')[0].split('.')[0];
  const mixinKey = deriveMixinKey(keyOf(imgUrl), keyOf(subUrl));
  return { mixinKey, fetchedAt: Date.now() };
}

async function getWbiMixinKey(diag = null) {
  if (wbiKeyCache && Date.now() - wbiKeyCache.fetchedAt < WBI_KEY_TTL_MS) return wbiKeyCache.mixinKey;
  if (!wbiKeyLoading) {
    wbiKeyLoading = loadWbiMixinKey(diag)
      .then((entry) => {
        wbiKeyCache = entry;
        return entry.mixinKey;
      })
      .finally(() => { wbiKeyLoading = null; });
  }
  return wbiKeyLoading;
}

// 只有「不带 v_voucher 的纯业务码 -352」才被视为 WBI 密钥可能过期，让缓存失效；
// 带 v_voucher 的 -352 是人工验证类风控（非密钥问题），不能失效缓存、更不能去重新取 nav；
// 任何情况下都不在这里立即重试，下一次真实请求才会重新取密钥
function invalidateWbiKeyIfNeeded(usedKey, err) {
  if (!usedKey || !err || !err.isRiskControl) return;
  if (err.hasVoucher) return;
  if (err.code !== -352 || err.kind !== 'api') return;
  if (wbiKeyCache && wbiKeyCache.mixinKey === usedKey) wbiKeyCache = null;
}

// ---- 统一响应判定：先看 HTTP 状态与 Content-Type，再解析 JSON ----
function responseHeader(resp, name) {
  try {
    return resp.headers && typeof resp.headers.get === 'function' ? resp.headers.get(name) : null;
  } catch (e) {
    return null;
  }
}

async function parseBiliResponse(resp) {
  const status = typeof resp.status === 'number' ? resp.status : 0;
  const contentType = responseHeader(resp, 'content-type') || '';
  const voucherHeader = responseHeader(resp, 'x-bili-gaia-vvoucher');
  const text = await resp.text();

  // 1) HTTP 412 / 429 直接归为风控，即使响应体是 HTML 或无法解析
  if (status === 412 || status === 429) {
    let body = null;
    try { body = JSON.parse(text); } catch (e) { /* HTML / 空响应体 */ }
    const rawCode = body && body.code !== undefined && body.code !== null ? Number(body.code) : null;
    const code = rawCode !== null && RISK_CODES.has(rawCode) ? rawCode : (status === 412 ? -412 : -799);
    const voucher = voucherHeader || body?.data?.v_voucher || null;
    throw new RiskControlError({
      code, httpStatus: status, voucher, kind: 'http',
      message: (body && body.message) || resp.statusText || ''
    });
  }

  // 2) Content-Type 为 HTML 或正文以标签开头：拦截页，一律按风控处理
  if (/text\/html|application\/xhtml/i.test(contentType) || /^\s*</.test(text.slice(0, 512))) {
    throw new RiskControlError({
      code: null, httpStatus: status, voucher: voucherHeader, kind: 'html'
    });
  }

  // 3) 普通 JSON 响应体
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    if (status >= 400) throw new Error(`请求失败（HTTP ${status}）`);
    throw new Error('响应解析失败：不是有效的 JSON');
  }
  if (!data || typeof data !== 'object') {
    if (status >= 400) throw new Error(`请求失败（HTTP ${status}）`);
    throw new Error('响应解析失败：不是有效的 JSON');
  }
  const rawCode = data.code !== undefined && data.code !== null ? Number(data.code) : null;
  const voucher = voucherHeader || data?.data?.v_voucher || null;

  if (rawCode !== null && RISK_CODES.has(rawCode)) {
    throw new RiskControlError({ code: rawCode, httpStatus: status, voucher, message: data.message || '' });
  }
  // 有些拦截以 code 0 + data.v_voucher 返回，也必须按风控处理
  if (voucher) {
    throw new RiskControlError({
      code: rawCode !== null && rawCode !== 0 ? rawCode : -352,
      httpStatus: status, voucher, kind: 'voucher',
      message: data.message && data.message !== '0' ? data.message : '需要人工验证或重新签名'
    });
  }
  if (status < 200 || status >= 300) {
    if (rawCode === 0 || rawCode === null) throw new Error(`请求失败（HTTP ${status}）`);
  }
  return data;
}

// 所有 GET API 请求统一走这里：WBI 签名 + 10s 超时 + 可被外层 signal 取消 + 风控分类
// 不再手工设置 Cookie / Referer / Origin / User-Agent；Cookie 由 credentials:'include' 携带，
// Referer / Origin 由上面限定作用域的声明式规则补齐
async function biliFetch(url, { signal = null, sign = true, diag = null } = {}) {
  await ensureNetworkRules().catch(() => {});

  let targetUrl = url;
  let usedKey = null;
  if (sign) {
    usedKey = await getWbiMixinKey(diag);
    if (signal && signal.aborted) throw new Error('已取消');
    targetUrl = signWbiUrl(url, usedKey);
  }

  const path = (() => { try { return new URL(url).pathname; } catch (e) { return '/'; } })();
  const headers = {
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9'
  };

  const timeoutCtrl = new AbortController();
  const timer = setTimeout(() => timeoutCtrl.abort(), REQUEST_TIMEOUT);
  const onOuterAbort = () => timeoutCtrl.abort();
  if (signal) {
    if (signal.aborted) timeoutCtrl.abort();
    else signal.addEventListener('abort', onOuterAbort, { once: true });
  }

  // 序号在真正发出请求前分配（含 nav 与 SPI）；响应回来时仍用这个发出序号记录事件
  let sendSeq = null;
  try {
    // 只统计真正发出的 HTTP 请求，用于给风控事件标出「任务内第几个请求」
    if (diag) { diag.counter.requests++; sendSeq = diag.counter.requests; }
    const resp = await fetch(targetUrl, {
      credentials: 'include',
      headers,
      signal: timeoutCtrl.signal
    });
    try {
      return await parseBiliResponse(resp);
    } catch (e) {
      if (e && e.isRiskControl) await recordRiskDiag(e, diag, path, sendSeq);
      throw e;
    }
  } catch (e) {
    if (e && e.isRiskControl) {
      // 密钥可能已轮换：只让缓存失效，由下一次真实请求（若开启熔断则在冷却后）重新取 nav 密钥
      invalidateWbiKeyIfNeeded(usedKey, e);
      throw e;
    }
    let netErr = e;
    if (signal && signal.aborted) netErr = new Error('已取消');
    else if (timeoutCtrl.signal.aborted) netErr = new Error(`请求超时（${REQUEST_TIMEOUT / 1000} 秒）`);
    // 非风控错误只写进摘要的失败计数，不逐条落盘；网络错误也不附带任何请求细节
    throw netErr;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onOuterAbort);
  }
}

async function fetchFollowings(mid, signal, onProgress, diag = null) {
  const all = [];
  let pn = 1;
  let total = 0;

  while (true) {
    if (diag) diag.pageNo = pn;
    const url = `${BILI_API}/x/relation/followings?vmid=${mid}&pn=${pn}&ps=${PAGE_SIZE}&order=desc`;
    const data = await biliFetch(url, { signal, diag });

    if (data.code !== 0) {
      throw new Error(describeApiError(data, '获取关注列表'));
    }

    const list = data.data?.list || [];
    total = data.data?.total || 0;
    all.push(...list);

    if (onProgress) onProgress({ current: all.length, total });
    if (all.length >= total || list.length === 0) break;
    pn++;
    await sleep(nextInterval());
  }

  return all;
}

async function fetchUpLatest(mid, signal, diag = null) {
  // 两条路径都失败时，把最后一次的真实原因抛出去，方便用户定位问题
  let lastError = null;

  try {
    const url = `${BILI_API}/x/polymer/web-dynamic/v1/feed/space?host_mid=${mid}`;
    const data = await biliFetch(url, { signal, diag });
    if (data.code === 0 && data.data?.items?.length > 0) {
      const items = data.data.items;
      const sorted = [...items].sort((a, b) => {
        const ta = a?.modules?.module_author?.pub_ts || 0;
        const tb = b?.modules?.module_author?.pub_ts || 0;
        return tb - ta;
      });

      const first = sorted[0];
      const pubTs = first?.modules?.module_author?.pub_ts || 0;
      if (pubTs > 0) {
        const major = first?.modules?.module_dynamic?.major;
        let type = '动态';
        let title = '';
        if (major?.archive) {
          type = '视频';
          title = major.archive.title || '';
        } else if (major?.opus) {
          type = '专栏';
          title = major.opus.title || '';
        } else if (major?.live) {
          type = '直播';
          title = major.live.title || '';
        } else {
          const desc = first?.modules?.module_dynamic?.desc;
          if (desc?.text) title = desc.text;
        }
        const isTop = !!first?.modules?.module_tag?.text?.includes('置顶');
        return { lastAt: pubTs, lastName: title.slice(0, 40), type, isTop, source: 'dynamic-sorted' };
      }
    } else if (data.code !== 0) {
      lastError = new Error(describeApiError(data, '获取动态'));
    }
  } catch (e) {
    if (signal?.aborted) throw e;
    if (e.isRiskControl) throw e; // 风控不是单条数据的问题，直接上抛给熔断
    lastError = e;
  }

  try {
    const url = `${BILI_API}/x/space/upstat?mid=${mid}`;
    const data = await biliFetch(url, { signal, diag });
    if (data.code === 0 && data.data?.archive?.last_video_ts) {
      return {
        lastAt: data.data.archive.last_video_ts,
        lastName: data.data.archive.last_video_title || '',
        type: '视频',
        isTop: false,
        polluted: true,
        source: 'upstat-fallback'
      };
    }
    if (data.code !== 0) {
      lastError = new Error(describeApiError(data, '获取投稿'));
    }
  } catch (e) {
    if (signal?.aborted) throw e;
    if (e.isRiskControl) throw e;
    lastError = e;
  }

  throw lastError || new NoDynamicError();
}

// 单个 UP 主查询失败时重试一次（取消与风控场景不重试）
async function fetchUpLatestWithRetry(mid, signal, diag = null) {
  try {
    return await fetchUpLatest(mid, signal, diag);
  } catch (e) {
    if (signal?.aborted) throw e;
    // 风控靠"重试"解决不了，立即上抛交给上层熔断
    if (e.isRiskControl) throw e;
    // 有没有公开动态是确定性结果，重试也不会改变
    if (e.isNoDynamic) throw e;
    // 拟人化节奏始终生效：更长的退避 + 随机抖动，避免规律性的重试节奏
    const base = RETRY_DELAY * 3;
    await sleep(base + Math.random() * base * 0.6);
    if (signal?.aborted) throw new Error('已取消');
    return await fetchUpLatest(mid, signal, diag);
  }
}

// 推送消息给 popup：统一带上 mid / runId，popup 端据此过滤，避免切换 UID 时数据串台
function pushTaskMessage(runId, msg) {
  if (isStale(runId)) return;
  chrome.runtime.sendMessage(msg).catch(() => {});
}

// ---- 组 2：风控冷却 ----
// 命中风控后整个队列已经停止派发，这里只负责等待冷却并显示倒计时；
// 冷却结束后不会重试整批，只允许发送 1 个探测请求（由调用方把下一批设为 1 条）
async function cooldownAfterRisk({ mid, runId, state, current, total, waitMs }) {
  const endAt = Date.now() + waitMs;

  while (Date.now() < endAt) {
    if (isStale(runId)) return;
    const left = Math.max(1, Math.ceil((endAt - Date.now()) / 1000));
    pushTaskMessage(runId, {
      type: 'progress',
      payload: {
        mid, runId, stage: 'cooldown', current, total, etaMs: 0,
        label: `触发 B 站风控，已暂停查询 · ${left} 秒后自动继续`
      }
    });
    await sleep(1000);
  }
}

// 并发查询 UP 主的最近更新（正常 3 路并发，始终启用拟人化节奏；探测通过后按 RECOVERY_RAMP 逐步恢复）。
// 风控策略（2026-12-25 优化）：
//   1) 命中任何风控码都立即停止派发后续请求：同批已在途的等返回，不再发起下一批；
//   2) 带 v_voucher 的 -352 需要真人验证：绝不自动冷却重试，直接停发并交给用户；
//   3) 只有 allowAutoRecover=true（用户开启自动恢复开关）且不带 v_voucher 时，才在冷却结束后
//      只发 1 个探测请求（取队列中下一条未处理 UP 主）；探测未被风控 => 通过并按阶梯逐步恢复；
//      探测再被风控 => 连续命中次数 +1、冷却翻倍，超过 COOLDOWN.maxHits 次后停止自动恢复交给人工；
//   4) 自动重查阶段（stopOnRisk=true）命中风控一律不自动恢复。
// 结果逐条推送给 popup；onItem 让调用方在每条结果产生时就地处理（写回缓存 / 更新结果集）
// 返回 { canceled, items, riskStopped?, riskError?, riskGate?, abandoned? }，items 只含已处理的 UP 主（与 followings 前缀顺序一致）
async function queryFollowings({ followings, mid, runId, signal, cooldown, state, label, onItem, stopOnRisk = false, diag = null, allowAutoRecover = false }) {
  const total = followings.length;
  // 「UP 主在本轮 followings 里的序号」：诊断里用 itemNo 表示是第几条 UP 主时命中
  const itemNoByMid = new Map(followings.map((u, idx) => [u.mid, idx + 1]));
  const items = [];
  let processed = 0;
  let sincePause = 0;
  let index = 0;
  // 命中风控导致整轮提前停发（若之后自动冷却探测通过并恢复成功，会重置为 false）
  let riskStopped = false;
  let riskError = null;
  // 开启了自动恢复但连续命中次数已超过上限，主动放弃自动探测，交给人工
  let abandoned = false;
  let probeMode = false;
  let probeAttempt = 0; // 诊断用：冷却后的第几次探测（0 表示首次处理，不显示尝试序号）
  let recoveryBatches = 0;
  const gateAtStart = await loadRiskGate();
  if (gateAtStart.held && total > 0) probeMode = true;
  else recoveryBatches = gateAtStart.rampRemaining;
  const queryStartAt = Date.now();

  // 推送"开始查询"进度（含 ETA 估算）
  const avgMs = 200; // 假设平均 200ms/请求
  pushTaskMessage(runId, {
    type: 'progress',
    payload: {
      mid, runId, stage: 'stats', current: 0, total, startedAt: queryStartAt,
      etaMs: Math.round((total / REQUEST_CONCURRENCY) * avgMs), label
    }
  });

  while (index < total) {
    if (isStale(runId)) return { canceled: true, items };

    // 本批并发数：探测固定 1；恢复阶梯 1→1→1→2→2→2；正常 3
    let batchSize;
    if (probeMode) batchSize = 1;
    else if (recoveryBatches > 0) batchSize = RECOVERY_RAMP[RECOVERY_RAMP.length - recoveryBatches];
    else batchSize = REQUEST_CONCURRENCY;
    batchSize = Math.max(1, Math.min(batchSize, total - index));
    const batch = followings.slice(index, index + batchSize);
    const attemptForDiag = probeMode ? probeAttempt : 0;

    const settled = await Promise.all(batch.map(async (up) => {
      const base = { mid: up.mid, name: up.uname, face: up.face };
      const upDiag = childDiag(diag, { itemNo: itemNoByMid.get(up.mid) || null, attempt: attemptForDiag });
      try {
        const stat = await fetchUpLatestWithRetry(up.mid, signal, upDiag);
        return {
          item: {
            ...base,
            lastVideoAt: stat.lastAt,
            lastVideoName: stat.lastName,
            type: stat.type,
            isTop: stat.isTop,
            polluted: stat.polluted || false,
            source: stat.source
          }
        };
      } catch (e) {
        if (e.isRiskControl) return { risk: true, up, base, err: e };
        const item = { ...base, error: e.message };
        // 无公开动态是「查到了，但结果为空」，标记出来供列表单独分组
        if (e.isNoDynamic) item.noDynamic = true;
        return { item };
      }
    }));

    if (isStale(runId)) return { canceled: true, items };

    // 按原始批次顺序输出结果并即时落盘 / 推送；命中风控的条目记为风控失败（不再在同任务内重试）
    for (const s of settled) {
      const item = s.risk ? { ...s.base, error: RISK_ITEM_MESSAGE } : s.item;
      items.push(item);
      if (onItem) await onItem(item);
      pushTaskMessage(runId, { type: 'item', payload: { mid, runId, item } });
    }
    processed += settled.length;
    index += settled.length;

    const risked = settled.filter((s) => s.risk);

    if (risked.length > 0) {
      // 命中风控：先持久化暂停闸门（连续命中 +1、冷却翻倍）
      riskStopped = true;
      riskError = risked[0].err;
      const gate = await armRiskHold(riskError);
      state.cooldownHit = gate.consecutiveHits;
      const remaining = total - index;

      // 带 v_voucher 的 -352 是人工验证类风控：不论开关如何，直接停发交给用户，绝不自动重试
      const mayAuto = allowAutoRecover && !stopOnRisk && !gate.lastHasVoucher && remaining > 0;
      if (mayAuto && gate.consecutiveHits <= COOLDOWN.maxHits) {
        // 只等冷却；结束后下一轮循环用 probeMode=true 只发 1 个探测请求
        await cooldownAfterRisk({ mid, runId, state, current: processed, total, waitMs: riskGateRemainingMs(gate) });
        if (isStale(runId)) return { canceled: true, items };
        probeMode = true;
        probeAttempt++;
        continue;
      }
      // 开关关闭 / 带 v_voucher / 后面没有待处理条目：立即停发；或自动尝试次数已达上限
      abandoned = mayAuto && gate.consecutiveHits > COOLDOWN.maxHits;
      break;
    }

    // 本批没有任何风控
    if (probeMode) {
      // 单请求探测未被风控拦截：解除 held 并从恢复阶梯起点重新开始
      const after = await passRiskProbe();
      recoveryBatches = after.rampRemaining;
      probeMode = false;
      riskStopped = false;
      riskError = null;
    } else if (recoveryBatches > 0) {
      // 恢复阶梯中的正常批次完成，消费一级（每级最多 1/2 路，之后回到 3 路）
      const after = await consumeRampStep();
      recoveryBatches = after.rampRemaining;
    }

    // 推送进度 + 动态 ETA
    const elapsed = Date.now() - queryStartAt;
    const avgPerItem = processed > 0 ? elapsed / processed : 0;
    pushTaskMessage(runId, {
      type: 'progress',
      payload: {
        mid, runId, stage: 'stats', current: processed, total,
        etaMs: Math.max(0, Math.round((total - processed) * avgPerItem)), label
      }
    });

    await sleep(nextInterval());

    // 组 1：每处理满一批插入一次随机停顿，打断长时间恒定的请求节奏
    sincePause += settled.length;
    if (sincePause >= PACING.pauseEvery) {
      sincePause = 0;
      await sleep(PACING.pauseMin + Math.random() * (PACING.pauseMax - PACING.pauseMin));
    }
  }

  const riskGate = riskStopped ? await loadRiskGate() : null;
  return { canceled: false, items, riskStopped, riskError: riskStopped ? riskError : null, riskGate, abandoned };
}

// ---- 自动重查失败项 ----
// 全部查询结束后循环补查「查询失败」的条目，直到失败数归零。收敛条件有四条：
//   1. 失败数归零 → 正常结束
//   2. 本轮命中风控（熔断）→ 立即停止：这时的失败基本都是平台要求人工验证，越重试越深
//   3. 连续 AUTO_RETRY_STUCK_ROUNDS 轮失败数没有减少 → 判定重试已无效，立即停止
//   4. 达到 AUTO_RETRY_MAX_ROUNDS 轮上限 → 停止，剩余失败交给用户手动重试
// 其中 2、3 会让 popup 提示用户手动点进一个失败 UP 主的主页完成人工验证
// 第 n 轮等待 5×n 秒（5 / 10 / 15 / 20 …），单轮最长 30 秒；等待期间推送倒计时。
// 与普通查询一样受 runId 约束：点停止或重新发起查询会立即中断
async function autoRetryFailed({ mid, runId, signal, cooldown, state, items, diag = null }) {
  let round = 0;
  let stuckRounds = 0;

  while (true) {
    const failed = items.filter(isFailedItem);

    if (failed.length === 0) return { canceled: false, left: 0 };

    if (round >= AUTO_RETRY_MAX_ROUNDS) {
      return { canceled: false, left: failed.length, stopped: 'maxRounds' };
    }

    round++;
    const waitMs = Math.min(AUTO_RETRY_STEP_MS * round, AUTO_RETRY_MAX_WAIT_MS);
    const endAt = Date.now() + waitMs;

    while (Date.now() < endAt) {
      if (isStale(runId)) return { canceled: true };
      const leftSec = Math.max(1, Math.ceil((endAt - Date.now()) / 1000));
      pushTaskMessage(runId, {
        type: 'progress',
        payload: {
          mid, runId, stage: 'auto-wait', current: round, total: AUTO_RETRY_MAX_ROUNDS,
          label: `第 ${round}/${AUTO_RETRY_MAX_ROUNDS} 轮自动重查将在 ${leftSec} 秒后开始（仍有 ${failed.length} 个失败）`
        }
      });
      await sleep(1000);
    }

    if (isStale(runId)) return { canceled: true };

    const followings = failed.map((i) => ({ mid: i.mid, uname: i.name, face: i.face }));
    const { canceled, riskStopped } = await queryFollowings({
      followings, mid, runId, signal, cooldown, state,
      stopOnRisk: true,
      diag: childDiag(diag, { stage: 'auto-retry', round, attempt: 0, itemNo: null }),
      label: `第 ${round}/${AUTO_RETRY_MAX_ROUNDS} 轮自动重查失败的 UP 主`,
      onItem: async (item) => {
        const idx = items.findIndex((x) => x.mid === item.mid);
        if (idx >= 0) items[idx] = item;
        // 重查成功的条目即时写回，避免中途关闭 popup 时结果丢失
        if (!item.error) await patchCachedItem(item.mid, item);
      }
    });

    if (canceled) return { canceled: true };

    // 本轮命中风控：queryFollowings 已持久化暂停闸门并停止派发；自动重查阶段不做自动恢复
    if (riskStopped) {
      const riskGate = await loadRiskGate();
      return { canceled: false, left: items.filter(isFailedItem).length, stopped: 'risk', riskGate };
    }

    // 这一轮救回了多少？连续几轮颗粒无收就说明再重试也没用
    const left = items.filter(isFailedItem).length;
    stuckRounds = left < failed.length ? 0 : stuckRounds + 1;
    if (stuckRounds >= AUTO_RETRY_STUCK_ROUNDS) {
      return { canceled: false, left, stopped: 'stuck' };
    }
  }
}

// 自动重查提前结束时给用户的可操作提示（结构化），写入 task.notice 由 popup 展示
function buildAutoRetryNotice({ left, stopped, riskGate }) {
  if (stopped === 'risk') {
    const base = buildRiskStopNotice(riskGate || {});
    return {
      title: '自动重查已停止，查询已暂停',
      meta: riskAlertMeta(riskGate),
      ...(base.action ? { action: base.action } : {}),
      steps: base.steps
    };
  }
  if (stopped === 'stuck') {
    return {
      title: '自动重查已停止',
      meta: `还有 ${left} 个失败`,
      action: 'verify',
      steps: [`建议片刻后再点击「${PRIMARY_RETRY_LABEL}」`]
    };
  }
  return {
    title: `自动重查已达 ${AUTO_RETRY_MAX_ROUNDS} 轮上限`,
    meta: `还有 ${left} 个失败`,
    steps: [
      `点顶部「${PRIMARY_RETRY_LABEL}」`,
      '或稍后点右上角刷新'
    ]
  };
}

// 启动一次查询：每次调用都会让上一次运行失效
// mode='full'  全量查询：拉关注列表 → 逐条查更新 → 整体覆盖写缓存 →（开启时）循环重查失败项
// mode='retry' 批量重试：只挑缓存里「查询失败」的条目重查 → 逐条写回缓存
// 重试放在后台跑（而不是 popup 里循环），这样关闭 popup 后任务仍会继续，
// 重新打开时也能从 task 状态里看到它正在跑
async function runTask(mid, mode = 'full', trigger = 'manual') {
  const isRetry = mode === 'retry';
  const runId = ++runSeq;
  if (activeAbort) activeAbort.abort();
  const abort = new AbortController();
  activeAbort = abort;
  const { signal } = abort;
  // trigger：manual（手动刷新/重试）或 auto（自动更新闹钟）；只进诊断摘要，不改变任务行为
  const diag = makeDiag(isRetry ? 'retry' : 'full', runId);
  diag.startedAt = Date.now();
  diag.trigger = trigger;
  let diagFinalized = false;
  const finalize = (info) => {
    if (diagFinalized) return Promise.resolve();
    diagFinalized = true;
    return finalizeDiagTask(diag, { startedAt: diag.startedAt, ...info }).catch(() => {});
  };
  const countsOf = (list) => ({
    ok: list.filter((i) => !i.error).length,
    riskFailed: list.filter((i) => i.error === RISK_ITEM_MESSAGE).length,
    otherFailed: list.filter((i) => i.error && i.error !== RISK_ITEM_MESSAGE && i.error !== PAUSED_ITEM_MESSAGE).length,
    paused: list.filter((i) => i.error === PAUSED_ITEM_MESSAGE).length
  });

  task.status = 'running';
  task.kind = isRetry ? 'retry' : 'query';
  task.mid = mid;
  task.runId = runId;
  task.startedAt = Date.now();
  task.finishedAt = 0;
  task.error = null;
  task.notice = null;
  broadcastTaskState();

  const collectedItems = [];
  // 任务级风控连续命中计数（自动重查的每一轮都算在同一次任务里），来自持久化闸门
  const state = { cooldownHit: 0 };
  // 声明在 try 外，catch 里也要用它做诊断摘要的总数
  let followings = null;
  // 全量刷新在冷却中等待时才向 popup 推送倒计时进度（避免正常任务被覆盖）
  let waitDiag = false;

  // 仅用于「全量刷新」：全量需要先拉关注列表（可能多页），不适合在冷却中立即发，仍等冷却结束再继续
  const waitForGate = async () => {
    while (true) {
      const gate = await loadRiskGate();
      const left = riskGateRemainingMs(gate);
      if (left <= 0) return true;
      if (isStale(runId)) return false;
      if (waitDiag) {
        pushTaskMessage(runId, {
          type: 'progress',
          payload: {
            mid, runId, stage: 'cooldown', current: 0, total: 0, etaMs: 0,
            label: `风控冷却中 · 约 ${Math.ceil(left / 1000)} 秒后自动继续`
          }
        });
      }
      await sleep(Math.min(1000, left));
    }
  };

  try {
    const cooldown = await getCooldownEnabled();
    const auto = await getAutoConfig();

    // 重试模式的待办清单直接取自缓存里的失败条目，无需再拉关注列表
    if (isRetry) {
      const cached = await readCache();
      if (!cached || !Array.isArray(cached.items)) {
        throw new Error('没有可重试的数据，请先执行一次完整查询');
      }
      followings = cached.items
        .filter(isFailedItem)
        .map((i) => ({ mid: i.mid, uname: i.name, face: i.face }));

      if (followings.length === 0) {
        task.status = 'done';
        task.finishedAt = Date.now();
        broadcastTaskState();
        await finalize({ ended: 'done', total: 0, ok: 0, riskFailed: 0, otherFailed: 0 });
        return { ok: true, kind: 'retry', total: 0, okCount: 0, failCount: 0 };
      }
    }

    // ---- 风控冷却只是软提醒：用户主动点「尝试继续查询」/ 单项刷新 / 再次确认取关时照常执行 ----
    // 这些入口在闸门仍 held 时只先发 1 个试探请求：成功即解除暂停并阶梯恢复，仍被拦则继续冷却并翻倍。
    // 只有自动更新（非用户操作）在冷却中整轮跳过；全量刷新需要先拉多页关注列表，仍先等冷却结束再继续。
    const gateNow = await loadRiskGate();
    if (gateNow.held) {
      const left = riskGateRemainingMs(gateNow);
      if (!isRetry && trigger === 'auto' && left > 0) {
        // 自动更新到点但仍在冷却：本轮跳过，不探测
        const notice = {
          title: '自动更新本轮已跳过',
          meta: `风控冷却中 · 还需约 ${Math.ceil(left / 1000)} 秒`
        };
        task.status = 'done';
        task.notice = notice;
        task.finishedAt = Date.now();
        broadcastTaskState();
        await finalize({ ended: 'skipped', total: 0, ok: 0, riskFailed: 0, otherFailed: 0 });
        return { ok: true, skipped: 'risk-gate', notice };
      }
      if (!isRetry) {
        waitDiag = true;
        if (!(await waitForGate())) {
          await finalize({ ended: 'canceled', total: followings ? followings.length : null, ...countsOf([]) });
          return { ok: true, canceled: true };
        }
      }
    }

    if (!(await getSessData())) throw new Error('未找到 SESSDATA，请先在 www.bilibili.com 登录');
    diag.stage = 'device';
    await loadDeviceCookies(diag);

    if (!isRetry) {
      diag.stage = 'followings';
      followings = await fetchFollowings(mid, signal, (p) => {
        pushTaskMessage(runId, { type: 'progress', payload: { mid, runId, stage: 'followings', ...p } });
      }, diag);
    }

    diag.total = followings.length;
    diag.pageNo = null;
    if (isStale(runId)) {
      await finalize({ ended: 'canceled', total: followings.length, ...countsOf([]) });
      return { ok: true, canceled: true };
    }

    diag.stage = 'query';
    const queryResult = await queryFollowings({
      followings, mid, runId, signal, cooldown, state,
      diag,
      allowAutoRecover: cooldown, // 开启「风控自动恢复」时，纯业务码风控才允许冷却后单请求探测；v_voucher 一律不自动重试
      label: isRetry ? '正在重新查询失败的 UP 主' : '查询更新时间',
      // 边查边写回缓存：中途关闭 popup 或 Service Worker 被回收时，已完成的进度不会丢。
      // 除成功项外，「无公开动态」的标记也要补写进缓存，否则老数据下次仍会被算作失败项
      onItem: async (item) => {
        collectedItems.push(item);
        if (isRetry && (!item.error || item.noDynamic)) await patchCachedItem(item.mid, item);
      }
    });
    const { canceled, items, riskStopped } = queryResult;

    if (canceled) {
      await finalize({ ended: 'canceled', total: followings.length, ...countsOf(items) });
      return { ok: true, canceled: true };
    }

    // 重试模式的结果已在查询过程中逐条写回，这里只统计成败
    if (isRetry) {
      const okCount = items.filter((i) => !i.error).length;
      let notice = null;
      if (riskStopped) {
        notice = buildRiskStopNotice(await loadRiskGate(), { gaveUp: Boolean(queryResult.abandoned) });
        task.notice = notice;
      }
      task.status = 'done';
      task.finishedAt = Date.now();
      broadcastTaskState();
      await finalize({ ended: riskStopped ? 'risk-stopped' : 'done', total: followings.length, ...countsOf(items) });
      return {
        ok: true, kind: 'retry',
        total: followings.length, okCount, failCount: followings.length - okCount,
        riskStopped: Boolean(riskStopped), notice
      };
    }

    // 全量查询因风控停发：把尚未轮到的 UP 主写成占位失败项，列表仍能看到完整名单与真实进度，
    // 这些条目也会被「尝试继续查询」重新拾起（它们从未发出过请求，不会重复请求）
    if (riskStopped && items.length < followings.length) {
      for (const up of followings.slice(items.length)) {
        collectedItems.push({ mid: up.mid, name: up.uname, face: up.face, error: PAUSED_ITEM_MESSAGE });
      }
    }

    await saveCache(collectedItems, mid);

    // 全量查询到此结束：自动更新从这一刻重新起算一个完整周期。
    // 放在自动重查之前，是因为「后续补查失败项」不属于一次完整更新，不应把周期推后；
    // 重排失败也不该影响已经拿到的查询结果，所以吞掉异常
    await restartAutoUpdateCountdown().catch(() => {});

    if (riskStopped) {
      task.notice = buildRiskStopNotice(await loadRiskGate(), { gaveUp: Boolean(queryResult.abandoned) });
    }

    // 自动重查失败项：全量查询跑完后循环补查失败条目，直到失败数归零（受轮数与无进展上限约束）
    // 已进入风控暂停（riskStopped）时不再进入自动重查
    if (auto.autoRetry && !riskStopped) {
      const retried = await autoRetryFailed({
        mid, runId, signal, cooldown, state, items: collectedItems, diag
      });
      if (retried.canceled) {
        await finalize({ ended: 'canceled', total: collectedItems.length, ...countsOf(collectedItems) });
        return { ok: true, canceled: true };
      }
      if (retried.stopped) task.notice = buildAutoRetryNotice(retried);
      diag.endedByAutoRetry = retried.stopped || null;
    }

    task.status = 'done';
    task.finishedAt = Date.now();
    broadcastTaskState();
    await finalize({ ended: riskStopped ? 'risk-stopped' : 'done', total: collectedItems.length, ...countsOf(collectedItems) });
    return { ok: true, riskStopped: Boolean(riskStopped), notice: task.notice };
  } catch (err) {
    // 被取消或已失效的运行不再改动状态、不写缓存
    if (isStale(runId)) {
      await finalize({ ended: 'canceled', total: followings ? followings.length : (collectedItems.length || null), ...countsOf(collectedItems) });
      return { ok: true, canceled: true };
    }

    // 任何阶段命中风控（设备指纹 SPI、关注列表分页、nav 等）：持久化暂停闸门并给出人工验证指引
    let notice = null;
    if (err && err.isRiskControl) {
      const gate = await armRiskHold(err);
      notice = buildRiskStopNotice(gate);
      task.notice = notice;
    }

    if (!isRetry && collectedItems.length > 0) {
      await saveCache(collectedItems, mid);
    }
    task.status = 'error';
    task.error = err.message;
    task.finishedAt = Date.now();
    broadcastTaskState();
    // 风控错误抛到这里时没有逐条结果，仍然按缓存/已收结果统计；error 文本里带 code/HTTP 状态便于排查
    await finalize({
      ended: signal.aborted ? 'canceled' : 'error',
      error: signal.aborted ? null : err.message,
      total: followings ? followings.length : (collectedItems.length || null),
      ...countsOf(collectedItems)
    });
    return { ok: false, kind: isRetry ? 'retry' : 'query', error: err.message, notice };
  } finally {
    if (activeAbort === abort) activeAbort = null;
  }
}

// ---- 单项刷新 ----
// 只重新查询一个 UP 主，不影响其它条目的数据与缓存
async function refreshOne(mid) {
  const diag = makeDiag('refresh');
  diag.startedAt = Date.now();
  diag.stage = 'refresh';
  diag.total = 1;
  diag.itemNo = 1;
  const failDiag = (error, { risk = false } = {}) => finalizeDiagTask(diag, {
    startedAt: diag.startedAt, ended: 'error', error, total: 1,
    ok: 0, riskFailed: risk ? 1 : 0, otherFailed: risk ? 0 : 1
  }).catch(() => {});

  try {
    if (!(await getSessData())) {
      const error = '未找到 SESSDATA，请先在 www.bilibili.com 登录';
      await failDiag(error);
      return { ok: false, error };
    }
    // 风控冷却只是软提醒：单项刷新是用户主动重试，照常发出 1 个请求。
    // 若闸门仍 held，这次成功就视为探测通过（passRiskProbe）；再被拦则继续冷却并翻倍。
    const gateBefore = await loadRiskGate();
    await loadDeviceCookies(diag);
    const stat = await fetchUpLatestWithRetry(mid, null, diag);
    // 请求成功说明这一刻未被风控：若之前处于暂停（冷却已过），此次单项刷新就是一次通过的探测
    if (gateBefore.held) await passRiskProbe();
    else await consumeRampStep();
    const payload = {
      lastVideoAt: stat.lastAt,
      lastVideoName: stat.lastName,
      type: stat.type,
      isTop: stat.isTop,
      polluted: stat.polluted || false,
      source: stat.source
    };
    // 同步落盘，避免用户关闭 popup 后刷新结果丢失
    await patchCachedItem(mid, payload);
    await finalizeDiagTask(diag, { startedAt: diag.startedAt, ended: 'done', total: 1, ok: 1, riskFailed: 0, otherFailed: 0 }).catch(() => {});
    return { ok: true, stat: payload };
  } catch (e) {
    // 单项刷新里的风控（含 SPI 申请 buvid4 命中风控）同样只记进诊断，失败文案带回具体 code / HTTP 状态
    const risk = Boolean(e && e.isRiskControl);
    let notice = null;
    if (risk) {
      // 探测或普通刷新命中风控：持久化暂停闸门（连续命中 +1、冷却翻倍），后续任何入口都先受闸门约束
      const gate = await armRiskHold(e);
      notice = buildRiskStopNotice(gate);
    }
    await failDiag(e.message, { risk });
    return { ok: false, error: e.message, notice };
  }
}

// ---- 批量取关 ----
// B 站取关接口需要 bili_jct（csrf token），POST 表单提交
// Cookie（SESSDATA / bili_jct / 设备指纹）由 credentials:'include' 自动携带；
// Referer / Origin 由 ensureNetworkRules 安装的声明式规则补齐（仅本扩展的 api.bilibili.com 请求）
async function modifyRelation(mid, csrf, diag = null) {
  await ensureNetworkRules().catch(() => {});
  const timeoutCtrl = new AbortController();
  const timer = setTimeout(() => timeoutCtrl.abort(), REQUEST_TIMEOUT);
  let sendSeq = null;
  try {
    if (diag) { diag.counter.requests++; sendSeq = diag.counter.requests; }
    const resp = await fetch(`${BILI_API}/x/relation/modify`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Accept': 'application/json, text/plain, */*',
        'Accept-Language': 'zh-CN,zh;q=0.9'
      },
      body: new URLSearchParams({ fid: String(mid), act: '2', re_src: '11', csrf }).toString(),
      signal: timeoutCtrl.signal
    });
    // 与 GET 共用风控分类：HTTP 412 / 429、HTML 拦截页、v_voucher 都会抛 RiskControlError
    try {
      return await parseBiliResponse(resp);
    } catch (e) {
      if (e && e.isRiskControl) await recordRiskDiag(e, diag, '/x/relation/modify', sendSeq);
      throw e;
    }
  } catch (e) {
    if (timeoutCtrl.signal.aborted) throw new Error(`请求超时（${REQUEST_TIMEOUT / 1000} 秒）`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// 取关对象的昵称：优先用 popup 随 unfollow 消息传来的当前昵称（names: { [mid]: name }），
// 没带或缺失时回退到本机关注缓存；仍然拿不到就记 null，界面显示为未知，绝不把 mid 当昵称。
function readProvidedUnfollowNames(names) {
  const map = new Map();
  if (!names || typeof names !== 'object') return map;
  for (const [mid, value] of Object.entries(names)) {
    if (typeof value !== 'string') continue;
    const clean = clipDiagText(value, DIAG_NAME_MAX);
    if (clean) map.set(String(mid), clean);
  }
  return map;
}

async function resolveUnfollowNames(mids, names) {
  const provided = readProvidedUnfollowNames(names);
  const resolved = new Array(mids.length).fill(null);
  const missing = [];
  mids.forEach((mid, i) => {
    const hit = provided.get(String(mid));
    if (hit) resolved[i] = hit;
    else missing.push(i);
  });
  if (missing.length) {
    const cached = await readCache().catch(() => null);
    const items = cached && Array.isArray(cached.items) ? cached.items : [];
    const cachedNames = new Map();
    for (const item of items) {
      if (!item || item.mid === null || item.mid === undefined || typeof item.name !== 'string') continue;
      const clean = clipDiagText(item.name, DIAG_NAME_MAX);
      if (clean) cachedNames.set(String(item.mid), clean);
    }
    for (const i of missing) {
      const hit = cachedNames.get(String(mids[i]));
      if (hit) resolved[i] = hit;
    }
  }
  return resolved;
}

// 串行执行取关，避免触发风控；逐个推送结果供 popup 实时反馈
// names 可选：{ [mid]: 昵称 }，只用于诊断记录里的取关名单
async function unfollowBatch(mids, names = {}) {
  const csrf = await getApiCookie('bili_jct');
  if (!csrf) {
    return { ok: false, error: '未找到 bili_jct，请先在 www.bilibili.com 登录' };
  }
  // 风控冷却只是软提醒：用户明确再次确认「批量取关」时照常执行，不再整批拒绝。
  // 若此时闸门仍 held，本批第一笔成功的取关请求就视为一次通过的试探：解除暂停并进入恢复阶梯；
  // 第一笔若再被风控拦截，照常立即停发并继续冷却（命中次数 +1、冷却翻倍）。
  const gateBefore = await loadRiskGate();
  let gateCleared = !gateBefore.held;

  const diag = makeDiag('unfollow');
  diag.startedAt = Date.now();
  diag.stage = 'unfollow';
  diag.total = mids.length;
  const targetNames = await resolveUnfollowNames(mids, names);
  // 名单按请求顺序记录每个对象的昵称与最终结果：ok 已取关 / risk 被风控拦截 / failed 取关失败 / skipped 未执行
  const targets = mids.map((_, i) => ({ no: i + 1, name: targetNames[i], result: 'skipped' }));
  const succeeded = [];
  const failed = [];
  // 命中的风控返回码；一旦命中就停止本批剩余取关，继续撞只会让封禁窗口更长
  let riskHit = null;
  let riskFailed = 0;

  for (let i = 0; i < mids.length; i++) {
    const mid = mids[i];
    let error = null;
    try {
      const data = await modifyRelation(mid, csrf, childDiag(diag, { itemNo: i + 1, attempt: 0, upName: targetNames[i] }));
      if (data.code === 0) {
        succeeded.push(mid);
        targets[i].result = 'ok';
        if (!gateCleared) {
          await passRiskProbe();
          gateCleared = true;
        }
      } else {
        error = `code=${data.code} ${data.message || ''}`.trim();
        if (RISK_CODES.has(data.code)) {
          riskHit = data.code;
          targets[i].result = 'risk';
        } else {
          targets[i].result = 'failed';
        }
      }
    } catch (e) {
      error = e.message;
      // 风控以 RiskControlError 抛出（含 HTTP 412 / HTML 拦截页）：立即停止本批剩余取关
      if (e.isRiskControl) {
        riskHit = e.code !== null && e.code !== undefined ? e.code : -412;
        riskFailed++;
        // 命中风控：持久化全局暂停闸门（跨任务生效），并给 popup 返回人工验证指引
        await armRiskHold(e);
        targets[i].result = 'risk';
      } else {
        targets[i].result = 'failed';
      }
    }
    if (error) failed.push({ mid, error });

    chrome.runtime.sendMessage({
      type: 'unfollow-progress',
      payload: { current: i + 1, total: mids.length, mid, ok: !error, error }
    }).catch(() => {});

    if (riskHit !== null) break;
    if (i < mids.length - 1) await sleep(UNFOLLOW_INTERVAL);
  }

  await finalizeDiagTask(diag, {
    startedAt: diag.startedAt,
    ended: riskHit !== null ? 'risk-stopped' : 'done',
    total: mids.length,
    ok: succeeded.length,
    riskFailed,
    otherFailed: failed.length - riskFailed,
    targets
  }).catch(() => {});
  const notice = riskHit !== null
    ? buildUnfollowRiskStopNotice(await loadRiskGate(), { succeeded: succeeded.length, failed: failed.length })
    : null;
  return { ok: true, succeeded, failed, riskHit, notice };
}

// ---- 自动更新：定时唤起 Service Worker 跑一次全量查询 ----
// MV3 的 Service Worker 会被浏览器回收，setTimeout / setInterval 都活不过休眠，
// 只有 chrome.alarms 能可靠地把 SW 唤醒，所以定时轮询必须走它
async function syncAutoUpdateAlarm() {
  const { autoUpdate, intervalMin } = await getAutoConfig();
  const existing = await chrome.alarms.get(AUTO_ALARM);

  if (!autoUpdate) {
    if (existing) await chrome.alarms.clear(AUTO_ALARM);
    return;
  }

  // 已存在且间隔一致就不动它：Service Worker 每次被唤醒都会执行到这里，
  // 若无条件重建，计时会被反复重置，自动更新可能永远等不到触发
  if (existing && existing.periodInMinutes === intervalMin) return;

  await chrome.alarms.clear(AUTO_ALARM);
  chrome.alarms.create(AUTO_ALARM, { periodInMinutes: intervalMin, delayInMinutes: intervalMin });
}

// 让「自动更新」从此刻重新起算一个完整周期。
// 调用时机只有一个：一次全量查询跑完（写完缓存）之后、失败项自动重查开始之前 ——
// 即计时锚点是「上一次完整更新的完成时刻」，后续的自动重查不计入，不会把周期再次推后。
// 这里必须显式 clear + create，不能走 syncAutoUpdateAlarm 的「已存在就跳过」分支
async function restartAutoUpdateCountdown() {
  const { autoUpdate, intervalMin } = await getAutoConfig();
  if (!autoUpdate) return;
  await chrome.alarms.clear(AUTO_ALARM);
  chrome.alarms.create(AUTO_ALARM, { periodInMinutes: intervalMin, delayInMinutes: intervalMin });
}

// 定时器到点：当前已有任务在跑就跳过本轮（两次运行会互相覆盖结果），
// 未设置 UID 时也不做任何事
async function startAutoUpdate() {
  if (task.status === 'running') return;
  const mid = await getStoredUid();
  if (!mid) return;
  runTask(mid, 'full', 'auto');
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === AUTO_ALARM) startAutoUpdate();
});

// 设置变动时重排定时器；只认自动化设置本身的变化，
// 否则 popup 每次写回「隐藏异常」偏好都会把自动更新的计时重置
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes[PREFS_KEY]) return;
  const before = JSON.stringify((changes[PREFS_KEY].oldValue || {}).auto || null);
  const after = JSON.stringify((changes[PREFS_KEY].newValue || {}).auto || null);
  if (before !== after) syncAutoUpdateAlarm();
});

// 浏览器启动 / 扩展更新后，SW 里的定时器会丢失，需要重建；
// 图标的点击行为也重新同步一次（侧边栏偏好来自上一次会话）
chrome.runtime.onStartup.addListener(() => { syncAutoUpdateAlarm(); syncActionMode(); });
chrome.runtime.onInstalled.addListener(() => { syncAutoUpdateAlarm(); syncActionMode(); });
// 每次 Service Worker 启动都确保本扩展专用的来源请求头规则存在（动态规则跨重启保留）
ensureNetworkRules().catch(() => {});
syncAutoUpdateAlarm();
syncActionMode();

// ---- 界面形态记忆：上次用的是侧边栏，则下次点击工具栏图标直接进侧边栏 ----
// 列表与侧边栏共用同一个页面，由 popup.js 检测宿主后把形态写进 UI_KEY，这里负责让
// 工具栏图标的行为跟着变：有 action popup 时点击只会弹 popup，所以要先把 popup 摘掉，
// 再打开 sidePanel 的 openPanelOnActionClick，点击图标才会直接展开侧边栏
function getUiPrefs() {
  return new Promise((resolve) => {
    chrome.storage.local.get([UI_KEY], (d) => resolve(d[UI_KEY] || {}));
  });
}

// setPanelBehavior 需要 Chrome 116+；不支持时保持 popup 行为，功能降级但不会点了没反应
async function syncActionMode() {
  const { lastMode } = await getUiPrefs();
  const canPanel = Boolean(chrome.sidePanel && chrome.sidePanel.setPanelBehavior);
  const wantPanel = lastMode === 'panel' && canPanel;

  try {
    chrome.action.setPopup({ popup: wantPanel ? '' : POPUP_PATH });
    if (canPanel) await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: wantPanel });
  } catch (e) {
    // 同步失败就退回默认的 popup 行为，避免图标点击后什么都不发生
    try { chrome.action.setPopup({ popup: POPUP_PATH }); } catch (e2) { /* 忽略 */ }
  }
}

// 界面形态变化时立刻跟随（popup.js 每次打开都会写入当前形态）
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[UI_KEY]) syncActionMode();
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // start / reset 语义统一：启动新任务，旧任务自动失效
  if (msg.type === 'start' || msg.type === 'reset') {
    runTask(msg.mid).then(sendResponse);
    return true;
  }
  if (msg.type === 'cancel') {
    cancelActiveRun();
    task.status = 'idle';
    task.mid = null;
    task.error = null;
    task.notice = null;
    task.finishedAt = Date.now();
    broadcastTaskState();
    sendResponse({ ok: true });
    return false;
  }
  if (msg.type === 'query-state') {
    sendResponse({ ok: true, task: { ...task } });
    return false;
  }
  if (msg.type === 'retry-failed') {
    // 已有任务在跑时不抢占：否则两次运行会互相覆盖结果
    if (task.status === 'running') {
      sendResponse({ ok: false, error: '当前有查询正在进行，请等它结束后再重试' });
      return false;
    }
    runTask(msg.mid, 'retry').then(sendResponse);
    return true;
  }
  if (msg.type === 'refresh-one') {
    refreshOne(msg.mid).then(sendResponse);
    return true;
  }
  if (msg.type === 'unfollow') {
    unfollowBatch(msg.mids || [], msg.names || {}).then(sendResponse);
    return true;
  }
  if (msg.type === 'diag-get' || msg.type === 'diag-export') {
    withDiagQueue(async () => {
      const state = await loadDiagState();
      sendResponse({ ok: true, generatedAt: Date.now(), diag: JSON.parse(JSON.stringify(state)) });
    }).catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (msg.type === 'diag-clear') {
    clearDiagState()
      .then(() => sendResponse({ ok: true }))
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
});
