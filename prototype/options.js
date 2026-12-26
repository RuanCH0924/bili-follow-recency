// options.js - 设置页：读写用户可调的「风控后自动恢复」开关与自动化设置
// 注意：PREFS_KEY 必须与 background.js / popup.js 保持一致

const PREFS_KEY = 'bili_prefs';

// 请求节奏拟人化、设备指纹补全、并发数（固定 3）已内化为 background.js 的内部配置，
// 不在此读取或写入。bili_prefs.antiRisk 只保留「风控后自动恢复」开关（cooldown）：
// 默认关闭；命中风控立即停发、冷却、手动重试只探测 1 次是始终生效的固定保护，不由该开关控制。
// 下次保存或恢复默认时，旧版遗留的其它字段会一并清除
const SWITCH_KEYS = ['cooldown'];
const DEFAULT_ANTI_RISK = { cooldown: false };

// 自动化设置的默认值，与 background.js 的 DEFAULT_AUTO 保持一致
const AUTO_SWITCH_KEYS = ['autoUpdate', 'autoRetry'];
const AUTO_UPDATE_MIN_MINUTES = 5;
const AUTO_UPDATE_MAX_MINUTES = 24 * 60;
const DEFAULT_AUTO = { autoUpdate: false, intervalMin: 60, autoRetry: false };

const $hint = document.getElementById('save-hint');
const $resetBtn = document.getElementById('reset-btn');
const $interval = document.getElementById('opt-interval');
const $intervalField = document.getElementById('opt-interval-field');

// 请求诊断：由 background.js 写入 chrome.storage.local 的 bili_diag_v1，设置页只读展示 / 导出 / 清空
const DIAG_KEY = 'bili_diag_v1';
const $diagSummary = document.getElementById('diag-summary');
const $diagTasks = document.getElementById('diag-tasks');
const $diagEvents = document.getElementById('diag-events');
const $diagRefresh = document.getElementById('diag-refresh');
const $diagExport = document.getElementById('diag-export');
const $diagClear = document.getElementById('diag-clear');
const $diagToggle = document.getElementById('diag-toggle');
const $diagBody = document.getElementById('diag-body');

let hintTimer = null;

function readPrefs() {
  return new Promise((resolve) => {
    chrome.storage.local.get([PREFS_KEY], (data) => resolve(data[PREFS_KEY] || {}));
  });
}

// 合并写入，避免覆盖 popup 端存在同一个键里的其它偏好
async function writePrefs(patch) {
  const prefs = await readPrefs();
  return new Promise((resolve) => {
    chrome.storage.local.set({
      [PREFS_KEY]: { ...prefs, ...patch }
    }, resolve);
  });
}

// 自动更新的间隔同样会被夹到合法区间（与 background.js 的 normalizeInterval 一致），
// 最短 5 分钟是硬下限：再密就等同于持续抓取，必然挨风控
function normalizeInterval(value) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return DEFAULT_AUTO.intervalMin;
  return Math.min(AUTO_UPDATE_MAX_MINUTES, Math.max(AUTO_UPDATE_MIN_MINUTES, n));
}

// 自动更新关闭时，频率输入没有意义，置灰以免误改
function syncIntervalEnabled() {
  const enabled = document.getElementById('opt-autoUpdate').checked;
  $interval.disabled = !enabled;
  $intervalField.classList.toggle('is-disabled', !enabled);
}

function applyToUI(antiRisk, auto) {
  for (const key of SWITCH_KEYS) {
    document.getElementById(`opt-${key}`).checked = antiRisk[key];
  }

  for (const key of AUTO_SWITCH_KEYS) {
    document.getElementById(`opt-${key}`).checked = auto[key];
  }
  $interval.value = String(normalizeInterval(auto.intervalMin));
  syncIntervalEnabled();
}

function collectFromUI() {
  const antiRisk = {};
  for (const key of SWITCH_KEYS) {
    antiRisk[key] = document.getElementById(`opt-${key}`).checked;
  }

  const auto = {};
  for (const key of AUTO_SWITCH_KEYS) {
    auto[key] = document.getElementById(`opt-${key}`).checked;
  }
  auto.intervalMin = normalizeInterval($interval.value);

  return { antiRisk, auto };
}

function showHint(text) {
  $hint.textContent = text;
  $hint.classList.add('is-saved');
  clearTimeout(hintTimer);
  hintTimer = setTimeout(() => {
    $hint.textContent = '修改后自动保存';
    $hint.classList.remove('is-saved');
  }, 1800);
}

async function save() {
  const { antiRisk, auto } = collectFromUI();
  // 回写一次实际生效的间隔，让用户看到被夹到合法区间的结果（如输入 1 会变成 5）
  $interval.value = String(auto.intervalMin);
  await writePrefs({ antiRisk, auto });
  showHint('已保存');
}

for (const key of SWITCH_KEYS) {
  document.getElementById(`opt-${key}`).addEventListener('change', save);
}

document.getElementById('opt-autoUpdate').addEventListener('change', () => {
  syncIntervalEnabled();
  save();
});

document.getElementById('opt-autoRetry').addEventListener('change', save);

// 数字输入框用 change 而不是 input：避免每敲一位数字就写一次 storage
$interval.addEventListener('change', save);

$resetBtn.addEventListener('click', async () => {
  applyToUI(DEFAULT_ANTI_RISK, DEFAULT_AUTO);
  await writePrefs({ antiRisk: DEFAULT_ANTI_RISK, auto: DEFAULT_AUTO });
  showHint('已恢复默认');
});

// ---- 请求诊断（只读展示 / 导出 / 清空）----
const DIAG_TASK_LABEL = { full: '全量查询', retry: '手动重试', refresh: '单项刷新', unfollow: '批量取关' };
const DIAG_STAGE_LABEL = {
  init: '初始化', device: '设备指纹', followings: '关注列表分页', query: '逐条查询',
  'auto-retry': '自动重查', refresh: '单项刷新', unfollow: '批量取关'
};
const DIAG_KIND_LABEL = { api: '业务码', http: 'HTTP 状态', html: 'HTML 拦截页', voucher: 'v_voucher 响应' };
const DIAG_ENDED_LABEL = { done: '完成', error: '出错中止', canceled: '已取消', 'risk-stopped': '命中风控已停', skipped: '冷却中已跳过' };

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatDiagTime(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function formatDiagDuration(ms) {
  const v = Number(ms) || 0;
  return v < 1000 ? `${v}ms` : `${(v / 1000).toFixed(1)}s`;
}

function diagCodeText(e) {
  if (e.code === null || e.code === undefined) return e.kind === 'html' ? 'HTML' : '—';
  return String(e.code);
}

function diagFirstRiskText(f) {
  if (!f) return '—';
  const parts = [];
  if (f.seq !== null && f.seq !== undefined) parts.push(`请求 ${f.seq}`);
  if (f.pageNo !== null && f.pageNo !== undefined) parts.push(`第 ${f.pageNo} 页`);
  if (f.itemNo !== null && f.itemNo !== undefined) {
    if (f.stage === 'unfollow') parts.push(`第 ${Number(f.itemNo)} 个取关对象${f.upName ? `（${f.upName}）` : ''}`);
    else parts.push(`第 ${f.itemNo} 条`);
  }
  parts.push(diagCodeText(f));
  return parts.join(' · ');
}

function diagPositionText(e) {
  const parts = [];
  if (e.pageNo !== null && e.pageNo !== undefined) parts.push(`关注列表第 ${e.pageNo} 页`);
  if (e.itemNo !== null && e.itemNo !== undefined) {
    if (e.task === 'unfollow' || e.stage === 'unfollow') parts.push(`第 ${Number(e.itemNo)} 个取关对象${e.upName ? ` · ${e.upName}` : ''}`);
    else parts.push(`第 ${e.itemNo} 条 UP`);
  }
  if (e.round !== null && e.round !== undefined) parts.push(`自动重查第 ${e.round} 轮`);
  if (e.attempt) parts.push(`同批第 ${Number(e.attempt) + 1} 次尝试`);
  return parts.join(' · ') || '—';
}

// 取关名单：只有批量取关的任务摘要带 targets；旧记录没有该字段时不显示名单行。
// 昵称来自 B 站 / 界面传入，只通过 textContent 写入，绝不拼 innerHTML
const DIAG_TARGET_STATES = [
  ['ok', '已取关', 'is-ok'],
  ['risk', '风控拦截', 'is-risk'],
  ['failed', '取关失败', 'is-failed'],
  ['skipped', '未执行', 'is-skipped']
];

function buildDiagTargetsDetail(t) {
  if (!t || t.kind !== 'unfollow' || !Array.isArray(t.targets) || t.targets.length === 0) return null;
  const groups = new Map();
  for (const target of t.targets) {
    const rawName = target && typeof target.name === 'string' ? target.name.trim() : '';
    const result = target && typeof target.result === 'string' ? target.result : '';
    if (!groups.has(result)) groups.set(result, []);
    groups.get(result).push(rawName || '未知 UP 主');
  }
  const box = document.createElement('div');
  box.className = 'diag-targets';
  const label = document.createElement('span');
  label.className = 'diag-targets-label';
  label.textContent = `取关名单（${t.targets.length} 人）`;
  box.appendChild(label);
  const states = DIAG_TARGET_STATES.slice();
  for (const key of groups.keys()) {
    if (!states.some(([k]) => k === key)) states.push([key, '其他', 'is-other']);
  }
  for (const [key, text, cls] of states) {
    const names = groups.get(key);
    if (!names || names.length === 0) continue;
    const group = document.createElement('span');
    group.className = `diag-target-group ${cls}`;
    const state = document.createElement('span');
    state.className = 'diag-target-state';
    state.textContent = `${text}：`;
    group.append(state, document.createTextNode(names.join('、')));
    box.appendChild(group);
  }
  return box;
}

// 任务摘要的成败统计：只列出非零项，避免一串 0 干扰判断
function formatDiagCounts(t) {
  if (t.ok === null || t.ok === undefined) return '—';
  const parts = [`${t.ok} 成功`, `${t.riskFailed || 0} 风控`];
  if (t.otherFailed) parts.push(`${t.otherFailed} 其它`);
  if (t.paused) parts.push(`${t.paused} 暂停`);
  return parts.join(' · ');
}

function diagCountsTitle(t) {
  if (t.ok === null || t.ok === undefined) return '';
  return `成功 ${t.ok} · 风控失败 ${t.riskFailed || 0} · 其它失败 ${t.otherFailed || 0} · 暂停未查询 ${t.paused || 0}`;
}

// 单元格可以带一行小字副文本、强调 / 警示样式与 title（完整文案过长时方便悬停查看）
function diagCell(text, opts = {}) {
  return { text, sub: '', classes: [], title: '', ...opts };
}

// 用 DOM API 逐格写入文本，不拼接 innerHTML：错误文案来自服务端，只当普通文本展示
function buildDiagTable(table, headers, rows, emptyText) {
  table.replaceChildren();
  if (!rows.length) {
    const caption = document.createElement('caption');
    caption.className = 'diag-empty';
    caption.textContent = emptyText;
    table.appendChild(caption);
    return;
  }
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  for (const h of headers) {
    const th = document.createElement('th');
    th.scope = 'col';
    th.textContent = h;
    headRow.appendChild(th);
  }
  thead.appendChild(headRow);
  const tbody = document.createElement('tbody');
  for (const r of rows) {
    const cells = Array.isArray(r) ? r : r.cells;
    const detail = Array.isArray(r) ? null : r.detail;
    const tr = document.createElement('tr');
    if (detail) tr.classList.add('has-detail');
    cells.forEach((raw, i) => {
      const spec = raw && typeof raw === 'object' ? raw : diagCell(raw);
      const td = document.createElement('td');
      // 窄屏堆叠卡片时用 data-label 显示列名
      td.dataset.label = headers[i] || '';
      for (const cls of spec.classes || []) td.classList.add(cls);
      if (spec.title) td.title = String(spec.title);
      const box = document.createElement('span');
      box.className = 'diag-cell';
      const main = document.createElement('span');
      main.className = 'diag-cell-main';
      main.textContent = spec.text === null || spec.text === undefined ? '—' : String(spec.text);
      box.appendChild(main);
      if (spec.sub) {
        const sub = document.createElement('span');
        sub.className = 'diag-cell-sub';
        sub.textContent = String(spec.sub);
        box.appendChild(sub);
      }
      td.appendChild(box);
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
    // 取关任务的名单作为紧跟其后的整行子行，占满整张表的宽度
    if (detail) {
      const detailRow = document.createElement('tr');
      detailRow.className = 'diag-detail-row';
      const detailCell = document.createElement('td');
      detailCell.className = 'diag-detail-cell';
      detailCell.colSpan = headers.length;
      detailCell.appendChild(detail);
      detailRow.appendChild(detailCell);
      tbody.appendChild(detailRow);
    }
  }
  table.append(thead, tbody);
}

function setDiagExpanded(expanded) {
  $diagToggle.setAttribute('aria-expanded', String(expanded));
  $diagBody.hidden = !expanded;
}

// 没有任何诊断记录时不提供导出 / 清空这类无对象的动作，只保留「刷新」
function setDiagActionsEnabled(enabled) {
  $diagExport.disabled = !enabled;
  $diagClear.disabled = !enabled;
}

function renderDiag(raw) {
  const diag = raw && typeof raw === 'object' ? raw : {};
  const events = Array.isArray(diag.events) ? diag.events : [];
  const tasks = Array.isArray(diag.tasks) ? diag.tasks : [];
  const totals = diag.totals || {};
  const byCode = totals.byCode || {};
  const codeParts = Object.keys(byCode)
    .map((k) => [k, Number(byCode[k]) || 0])
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${k === 'HTML' ? 'HTML 拦截页' : k} ×${n}`);
  const totalCount = Number(totals.riskEvents) || 0;
  const hasData = totalCount > 0 || events.length > 0 || tasks.length > 0;
  setDiagActionsEnabled(hasData);

  if (totalCount === 0 && events.length === 0) {
    $diagSummary.textContent = tasks.length
      ? `暂无风控记录；最近 ${tasks.length} 次查询摘要见下方。`
      : '暂无风控记录。';
  } else {
    const codeText = codeParts.length ? `（${codeParts.join('、')}）` : '';
    const retained = events.length < totalCount ? `；这里显示最近 ${events.length} 条` : '';
    $diagSummary.textContent = `累计被风控拦截 ${totalCount} 次${codeText}${retained}。`;
  }

  // 面板默认收起，不随数据有无或刷新自动展开；只有用户点标题才会开合

  const taskRows = tasks.slice().reverse().map((t) => {
    const taskName = `${DIAG_TASK_LABEL[t.kind] || t.kind || '未知'} #${t.id}${t.trigger === 'auto' ? ' · 自动' : ''}`;
    const ended = DIAG_ENDED_LABEL[t.ended] || t.ended || '—';
    const endedTone = (t.ended === 'risk-stopped' || t.ended === 'error') ? ['is-alert'] : [];
    const note = t.error ? diagCell(t.error, { title: t.error, classes: ['is-wrap'] })
      : (t.autoRetryStopped ? diagCell(`自动重查停止：${t.autoRetryStopped}`, { classes: ['is-wrap'] }) : '—');
    const cells = [
      formatDiagTime(t.finishedAt),
      diagCell(taskName, { sub: ended, classes: endedTone, strong: true }),
      formatDiagDuration(t.durationMs),
      diagCell(formatDiagCounts(t), { title: diagCountsTitle(t) }),
      diagCell(`${t.requests === undefined ? '—' : t.requests} 次`, { sub: t.riskEvents ? `风控 ${t.riskEvents}` : '' }),
      diagFirstRiskText(t.firstRisk),
      note
    ];
    // 批量取关任务在行下方附一份取关名单（谁已取关 / 被拦 / 未执行）；其他任务保持单行
    const detail = buildDiagTargetsDetail(t);
    return detail ? { cells, detail } : cells;
  });
  buildDiagTable(
    $diagTasks,
    ['结束时间', '任务 / 结果', '耗时', '结果统计', '请求 / 风控', '首个命中', '备注'],
    taskRows,
    '暂无任务摘要。'
  );

  const eventRows = events.slice().reverse().map((e) => {
    const taskLabel = DIAG_TASK_LABEL[e.task] || e.task || '';
    const stageLabel = DIAG_STAGE_LABEL[e.stage] || e.stage || '未知';
    const http = e.httpStatus === null || e.httpStatus === undefined ? '' : `HTTP ${e.httpStatus}`;
    const kindLabel = DIAG_KIND_LABEL[e.kind] || e.kind || '—';
    const subParts = [];
    subParts.push(kindLabel);
    if (e.hasVoucher && e.kind !== 'voucher') subParts.push('有 v_voucher');
    const taskName = taskLabel || stageLabel;
    const taskSub = taskLabel && stageLabel !== taskLabel ? stageLabel : '';
    const responseMain = http ? `${diagCodeText(e)} · ${http}` : diagCodeText(e);
    return [
      formatDiagTime(e.at),
      diagCell(responseMain, { sub: subParts.join(' · '), classes: ['is-strong'] }),
      diagCell(taskName, { sub: taskSub }),
      e.seq === null || e.seq === undefined ? '—' : String(e.seq),
      diagPositionText(e),
      diagCell(e.path || '—', { classes: ['is-mono', 'is-wrap'], title: e.path || '' }),
      diagCell(e.message || '—', { classes: ['is-wrap'], title: e.message || '' })
    ];
  });
  buildDiagTable(
    $diagEvents,
    ['时间', '风控响应', '任务 / 阶段', '请求序号', '位置', '接口路径', '消息'],
    eventRows,
    '暂无风控事件。'
  );
}

function requestDiag(type) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ type }, (resp) => {
        if (chrome.runtime.lastError) { resolve(null); return; }
        resolve(resp || null);
      });
    } catch (e) {
      resolve(null);
    }
  });
}

async function loadDiag() {
  const resp = await requestDiag('diag-get');
  if (!resp || !resp.ok) {
    renderDiag(null);
    $diagSummary.textContent = '读取失败：后台未响应。请确认扩展已重新加载后再试。';
    return;
  }
  renderDiag(resp.diag);
}

async function exportDiag() {
  const resp = await requestDiag('diag-export');
  if (!resp || !resp.ok) {
    $diagSummary.textContent = '导出失败：后台未响应。请确认扩展已重新加载后再试。';
    return;
  }
  const manifest = (chrome.runtime && chrome.runtime.getManifest) ? chrome.runtime.getManifest() : {};
  const payload = {
    exportedAt: new Date().toISOString(),
    extensionVersion: manifest.version || null,
    page: 'options',
    diag: resp.diag
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const now = new Date();
  const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
  const a = document.createElement('a');
  a.href = url;
  a.download = `bili-diag-${stamp}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

$diagRefresh.addEventListener('click', loadDiag);
$diagExport.addEventListener('click', exportDiag);
$diagToggle.addEventListener('click', () => {
  setDiagExpanded($diagToggle.getAttribute('aria-expanded') !== 'true');
});
$diagClear.addEventListener('click', async () => {
  const resp = await requestDiag('diag-clear');
  if (!resp || !resp.ok) {
    $diagSummary.textContent = '清空失败：后台未响应。请确认扩展已重新加载后再试。';
    return;
  }
  setDiagExpanded(false);
  renderDiag({ events: [], tasks: [], totals: { riskEvents: 0, byCode: {} } });
});

// 设置页打开期间后台仍在写记录：storage 变化时自动重绘
if (chrome.storage && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[DIAG_KEY]) renderDiag(changes[DIAG_KEY].newValue);
  });
}

async function init() {
  renderAbout();
  loadDiag();
  const prefs = await readPrefs();
  applyToUI(
    { ...DEFAULT_ANTI_RISK, ...(prefs.antiRisk || {}) },
    { ...DEFAULT_AUTO, ...(prefs.auto || {}) }
  );
}

// 版本号直接读 manifest，避免手工维护两份
function renderAbout() {
  const manifest = (chrome.runtime && chrome.runtime.getManifest) ? chrome.runtime.getManifest() : null;
  document.getElementById('about-version').textContent = manifest ? `v${manifest.version}` : '—';
}

init();
