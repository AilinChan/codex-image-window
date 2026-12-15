// The dashboard is served locally and needs no external assets or libraries.
export function renderDashboardPage({ nonce = '', embedded = false } = {}) {
  const nonceAttribute = typeof nonce === 'string' && /^[A-Za-z0-9+/_-]{1,256}={0,2}$/.test(nonce) ? ` nonce="${nonce}"` : '';
  return String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>连接中 · Codex Image Window</title>
<link id="favicon" rel="icon" href="data:,">
<style${nonceAttribute}>
:root{color-scheme:light;--ink:#193245;--muted:#607483;--line:#dde7ed;--blue:#2468c3;--green:#158478;--red:#b73737;--bg:#f3f7fa}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif}button,input{font:inherit}button{cursor:pointer}button:disabled{opacity:.5;cursor:default}button,input{outline-offset:3px}button:focus-visible,input:focus-visible{outline:2px solid var(--blue)}button{border:1px solid var(--line);border-radius:8px;background:white;color:var(--ink);padding:7px 13px;font-weight:550;white-space:nowrap}button:hover:not(:disabled){border-color:#8cabc2;background:#f7fafc}.primary{background:var(--blue);border-color:var(--blue);color:white}.primary:hover:not(:disabled){background:#1855a5;color:white}.wrap{max-width:1220px;margin:auto;padding:28px 30px 34px}.top{display:flex;align-items:center;gap:14px;flex-wrap:wrap}.logo{width:42px;height:42px;border-radius:12px;background:#e2f1f3;color:var(--green);display:grid;place-items:center}.logo svg{width:25px;height:25px}.heading{flex:1;min-width:210px}h1{font-size:23px;line-height:1.2;letter-spacing:-.6px;margin:0 0 4px}h2{font-size:16px;margin:0}p{margin:0}.muted{color:var(--muted)}.small{font-size:12px}.actions{display:flex;align-items:center;gap:8px}.badge{font-size:12px;font-weight:650;background:#e6edf2;color:#586d7a;border-radius:100px;padding:5px 10px;white-space:nowrap}.badge:before{content:"";display:inline-block;width:7px;height:7px;background:currentColor;border-radius:50%;margin-right:6px}.badge[data-state="online"]{background:#e2f3ed;color:#11775a}.badge[data-state="error"],.badge[data-state="offline"]{background:#ffeded;color:var(--red)}.badge[data-state="paused"]{background:#fff3da;color:#986516}.notice{padding:12px 16px;border:1px solid #efc4bf;background:#fff3f0;border-radius:10px;margin-top:22px;display:flex;align-items:center;gap:12px}.notice p{flex:1}.notice[hidden],[hidden]{display:none!important}.info{border-color:#bfd8ed;background:#edf6ff}.connection{background:white;border:1px solid var(--line);border-radius:12px;margin-top:24px;padding:22px}.connection h2{margin-bottom:5px}.tokenrow{display:flex;gap:10px;margin:15px 0 10px;max-width:750px}.tokenrow input{flex:1;min-width:0}input[type=password],input[type=number]{border:1px solid #cbd9e2;background:white;border-radius:7px;padding:8px 10px;color:var(--ink)}code{font:12px/1.5 ui-monospace,Consolas,monospace;background:#eef3f7;border:1px solid #e3eaf0;border-radius:4px;padding:2px 5px;overflow-wrap:anywhere}.summary{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:15px;margin-top:24px}.card{background:white;border:1px solid var(--line);border-radius:12px;box-shadow:0 2px 5px #173d5a03}.metric{padding:19px 21px;min-height:135px}.metric-label{font-size:12px;color:var(--muted);font-weight:600}.value{font-size:32px;line-height:1.3;font-variant-numeric:tabular-nums;font-weight:670;letter-spacing:-1px;margin:7px 0 3px}.value.green{color:var(--green)}.value.blue{color:var(--blue)}.metric-note{font-size:12px;color:var(--muted)}.grid{display:grid;grid-template-columns:315px minmax(0,1fr);gap:18px;margin-top:20px}.section-head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:17px 20px;border-bottom:1px solid var(--line)}.settings{padding:18px 20px 20px}.switchline{display:flex;align-items:center;justify-content:space-between;gap:12px}.switch{position:relative;display:inline-flex;align-items:center}.switch input{position:absolute;opacity:0;width:100%;height:100%;margin:0}.switch span{width:40px;height:23px;border-radius:20px;background:#bbcbd7;transition:background .15s;pointer-events:none}.switch span:after{content:"";display:block;margin:3px;width:17px;height:17px;border-radius:50%;background:white;box-shadow:0 1px 3px #0002;transition:transform .15s}.switch input:checked+span{background:var(--green)}.switch input:checked+span:after{transform:translateX(17px)}.switch input:focus-visible+span{outline:2px solid var(--blue);outline-offset:3px}.field{display:block;margin-top:18px}.field label{display:block;font-size:13px;margin-bottom:5px;font-weight:550}.input-unit{display:flex;align-items:center;gap:9px}.input-unit input{width:106px}.field .small{margin-top:4px}.settings .primary{width:100%;margin-top:21px}.form-message{font-size:12px;margin-top:9px;min-height:20px;color:var(--green);overflow-wrap:anywhere}.form-message.error{color:var(--red)}.table-wrap{overflow:auto;max-height:355px}table{width:100%;border-collapse:collapse;text-align:right;white-space:nowrap;font-size:12px}th{position:sticky;top:0;background:#f8fafc;color:var(--muted);font-weight:550}th,td{padding:10px 12px;border-bottom:1px solid #edf2f5;font-variant-numeric:tabular-nums}th:first-child,td:first-child{text-align:left;padding-left:20px}th:last-child,td:last-child{text-align:left;padding-right:20px}tbody tr:last-child td{border-bottom:0}.empty{text-align:center!important;padding:48px 20px!important;color:var(--muted);white-space:normal}.request-status{color:var(--green)}.request-status.bad{color:var(--red)}.request-status.waiting{color:var(--muted)}.table-caption{padding:12px 20px;border-top:1px solid var(--line);color:var(--muted);font-size:12px}.errors{margin-top:18px}.error-list{list-style:none;margin:0;padding:0}.error-list li{display:flex;gap:18px;padding:10px 20px;border-bottom:1px solid #edf2f5;font-size:12px}.error-list li:last-child{border:0}.error-list time{color:var(--muted);flex:0 0 145px;font-variant-numeric:tabular-nums}.error-list .error-code{color:var(--muted);margin-left:8px;font-family:ui-monospace,Consolas,monospace;overflow-wrap:anywhere}.foot{margin-top:19px;color:var(--muted);font-size:12px;display:flex;gap:24px;justify-content:space-between}.foot p{max-width:860px}.status-meta{white-space:nowrap}.section-subtitle{color:var(--muted);font-size:12px;font-weight:400}.compact-button{font-size:12px;padding:4px 9px}.divider{height:1px;background:var(--line);margin:18px 0}.settings-help{font-size:12px;color:var(--muted)}
.switch-help{margin-top:7px}
:root[data-theme="dark"]{color-scheme:dark;--ink:#dce8f1;--muted:#9eafbd;--line:#344452;--blue:#75adf5;--green:#63c5b6;--red:#ff9696;--bg:#171e25}:root[data-theme="dark"] .card,:root[data-theme="dark"] .connection,:root[data-theme="dark"] button,:root[data-theme="dark"] input{background:#202a33}:root[data-theme="dark"] .primary{background:#2867b5;border-color:#2867b5;color:#fff}:root[data-theme="dark"] th{background:#25313c}:root[data-theme="dark"] td,:root[data-theme="dark"] .error-list li{border-color:var(--line)}:root[data-theme="dark"] .notice{background:#362729;border-color:#704345}:root[data-theme="dark"] .info{background:#20354b;border-color:#3e6184}:root[data-theme="dark"] .logo{background:#23443f}:root[data-theme="dark"] button:hover:not(:disabled){background:#2b3a47}:root[data-theme="dark"] .primary:hover:not(:disabled){background:#3579c8}
@media(max-width:950px){.summary{grid-template-columns:repeat(2,minmax(0,1fr))}.grid{grid-template-columns:280px minmax(0,1fr)}.wrap{padding:22px 18px}.actions{flex-wrap:wrap}.value{font-size:29px}.status-meta{white-space:normal}}
@media(max-width:760px){.grid{grid-template-columns:1fr}.wrap{padding:20px 14px}.top{gap:10px}h1{font-size:21px}.actions{width:100%;margin-top:5px}.summary{gap:10px;margin-top:18px}.metric{padding:15px;min-height:121px}.value{font-size:26px}.foot{display:block}.status-meta{margin-top:10px}.error-list li{display:block}.error-list time{display:block}.tokenrow{flex-wrap:wrap}.tokenrow input{flex-basis:100%}.notice{align-items:flex-start;flex-wrap:wrap}.section-head{padding:15px}.settings{padding:18px}.table-caption{padding:12px 15px}}
</style>
</head>
<body>
<main class="wrap">
<header class="top">
 <div class="logo" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="3" y="3" width="18" height="18" rx="4"/><path d="M3 15h18M9 15v6M7 11l3-4 4 5 3-3 4 5"/></svg></div>
 <div class="heading"><h1>Codex Image Window</h1><p class="muted small">实时图片窗口 · ${embedded ? 'Codex 原生面板' : '本机运行'}</p></div>
 <div class="actions"><span id="health" class="badge">连接中</span><button id="pause" type="button">暂停刷新</button>${embedded ? '' : '<button id="close" type="button">关闭面板</button>'}</div>
</header>
<section id="alert" class="notice" hidden aria-live="polite"><p id="alert-text"></p><button id="ack" type="button" class="compact-button">已知晓</button></section>
<p id="idle" class="notice info small" hidden>尚未收到代理请求。这里只统计经过图片窗口的流量。若已在聊天中读图，请检查当前服务是否接入了本地代理。</p>
${embedded ? '' : '<section id="close-hint" class="notice info" hidden><p>可关闭此标签页；插件继续运行。需要时重新打开本机仪表盘。</p></section>'}
<section id="connect" class="connection" hidden>
${embedded ? String.raw` <h2>连接 Codex 仪表盘</h2><p class="muted">从 Codex 中的插件仪表盘入口打开此面板。连接恢复后可重新读取运行状态。</p><button id="reconnect" type="button" class="primary">重新连接</button>` : String.raw` <h2>连接本机仪表盘</h2><p class="muted">输入本机仪表盘访问密钥以读取运行状态及修改配置。</p>
 <form id="connect-form"><div class="tokenrow"><input id="token" type="password" autocomplete="off" spellcheck="false" aria-label="本机仪表盘访问密钥" placeholder="本机仪表盘访问密钥" required><button class="primary" type="submit">连接</button></div></form>
 <p class="small muted">该密钥保存在本机数据目录的 <code>dashboard-token</code> 文件中，仅用于此仪表盘。</p>`}
</section>
<section class="summary" aria-label="运行收益">
 <article class="card metric"><p class="metric-label">累计省略图片</p><p id="omitted" class="value green">—</p><p class="metric-note">重复图片发送次数</p></article>
 <article class="card metric"><p class="metric-label">累计请求体缩减</p><p id="saved" class="value blue">—</p><p id="saved-percent" class="metric-note">等待可分析的请求</p></article>
 <article class="card metric"><p class="metric-label">代理请求</p><p id="requests" class="value">—</p><p id="inflight" class="metric-note">等待请求</p></article>
 <article class="card metric"><p class="metric-label">完整响应确认 / 失败</p><p id="results" class="value">—</p><p id="first-exposure" class="metric-note">首次保留原图</p></article>
</section>
<section class="grid">
 <article class="card"><div class="section-head"><h2>插件配置</h2><span class="section-subtitle">保存后生效</span></div>
  <form id="settings-form" class="settings" novalidate>
   <div class="switchline"><label for="enabled">启用图片窗口</label><label class="switch"><input id="enabled" type="checkbox" checked><span></span></label></div>
   <p class="small muted switch-help">关闭后请求完整转发，代理继续运行。</p>
   <div class="field"><label for="keep">保留最近图片</label><div class="input-unit"><input id="keep" type="number" min="1" max="100" step="1" value="5" required><span class="muted">张</span></div><p class="small muted">1–100 张；新图首次完整发送。</p></div>
   <div class="field"><label for="timeout">上游空闲超时</label><div class="input-unit"><input id="timeout" type="number" min="1" max="1800" step="1" value="300" required><span class="muted">秒</span></div><p class="small muted">修改时输入 1–1800 的整数秒；未修改时保留原值。</p></div>
   <button id="save" class="primary" type="button" disabled>保存配置</button><p id="form-message" class="form-message" role="status"></p>
   <div class="divider"></div><p class="settings-help">配置保存在本机，下次启动继续使用。新配置作用于后续请求，正在进行的请求使用原设置。</p>
  </form>
 </article>
 <article class="card"><div class="section-head"><div><h2>最近请求</h2><p id="period" class="section-subtitle">本次代理运行的统计</p></div><button id="reset" class="compact-button" type="button" disabled>重置统计</button></div>
  <div class="table-wrap"><table><thead><tr><th>时间</th><th>改写前</th><th>改写后</th><th>省略</th><th>结果</th></tr></thead><tbody id="request-rows"><tr><td class="empty" colspan="5">等待经过代理的请求</td></tr></tbody></table></div>
  <p class="table-caption">显示最近 50 条。字节数比较代理处理前后的请求体，包含后续失败的请求；“已确认”表示完整成功响应与下游发送均完成。</p>
 </article>
</section>
<section class="card errors"><div class="section-head"><h2>运行错误</h2><span class="section-subtitle">最近 20 条 · 已知晓后保留记录</span></div><ul id="errors" class="error-list"><li class="muted">暂无错误记录</li></ul></section>
<footer class="foot"><p>统计覆盖当前代理进程及上次重置后的请求，包含失败请求。图片按张次累计；请求体差值不是已送达字节，不等于 token、费用或时间节省，也不包含原图回看的额外流量。</p><p id="meta" class="status-meta">每 2 秒刷新</p></footer>
</main>
<script${nonceAttribute}>
'use strict';
const embedded = ${embedded ? 'true' : 'false'};
const $ = id => document.getElementById(id);
const number = value => Number.isFinite(Number(value)) ? Number(value) : 0;
const integer = value => number(value).toLocaleString('zh-CN');
let connected = false;
let stopped = false;
let pollTimer = null;
let paused = false;
let fetching = false;
let busy = false;
let dirty = false;
let formBaseline = null;
let revision = 0;
let snapshot = null;
let lastFetch = null;
const messages = {
 'provider-sync-failed':'服务地址同步失败，继续使用现有路由。',
 'config-invalid':'已保存的仪表盘配置无效，当前使用默认设置。',
 'config-save-failed':'配置未能保存，请检查本机数据目录。',
 'upstream-timeout':'上游长时间未返回数据，请求已超时。',
 'upstream-request-failed':'无法完成上游请求。',
 'upstream-response-failed':'上游响应传输中断。',
 'upstream-error':'上游请求发生错误。',
 'downstream-disconnected':'客户端连接已中断。',
 'response-failed-or-incomplete':'上游报告响应失败或未完成。',
 'response-stream-error':'响应流传输发生错误。',
 'response-stream-aborted':'响应流被中止。',
 'response-stream-closed':'响应流在结束前关闭。',
 'no-response-completed':'未收到完整响应确认，相关新图继续受保护。',
 'incomplete-http-message':'HTTP 响应未完整接收。',
 'invalid-sse-event':'上游响应事件格式无效。',
 'invalid-sse-stream':'上游响应流格式无效。',
 'truncated-sse-event':'上游响应事件被截断。',
 'sse-event-too-large':'上游单条响应事件超过解析上限。',
 'invalid-response-completed':'响应完成事件不符合确认条件。',
 'event-after-response-completed':'完成事件之后仍收到额外响应事件。',
 'response-id-mismatch':'响应中的标识不一致。',
 'unsupported-content-type':'响应格式不能用于确认图片送达。',
 'unsupported-content-encoding':'响应编码不能用于确认图片送达。',
 'store-or-policy-error':'原图缓存或图片处理失败，已保留原图。',
 'delivery-commit-failed':'图片送达状态未能写入，原图继续受保护。',
 'request-too-large':'请求体超过允许大小。',
 'request-body-error':'读取请求体失败。',
 'invalid-request-body':'请求体格式无法分析，按原内容处理。',
 'invalid-request-path':'请求路径无效。',
 'route-not-found':'没有匹配此请求的服务路由。',
 'self-route':'服务路由指回本地代理，已阻止循环转发。',
 'internal-error':'代理发生内部错误。',
};
function message(code) {
  const key = typeof code === 'string' ? code : '';
  const http = /^upstream-http-(\d{3})$/.exec(key);
  return http ? '上游返回 HTTP ' + http[1] + '。' : messages[key] || '发生运行错误，请检查插件配置及服务连接。';
}
function bytes(value) {
  const amount = number(value);
  const abs = Math.abs(amount);
  if (abs < 1024) return amount.toLocaleString('zh-CN') + ' B';
  const exponent = Math.min(3, Math.floor(Math.log(abs) / Math.log(1024)));
  return (amount / Math.pow(1024, exponent)).toLocaleString('zh-CN', { maximumFractionDigits:2 }) + ' ' + ['B','KiB','MiB','GiB'][exponent];
}
function date(value, full) {
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return '—';
  return full ? parsed.toLocaleString('zh-CN', {hour12:false}) : parsed.toLocaleTimeString('zh-CN', {hour12:false});
}
function health(state, text) {
  $('health').dataset.state = state;
  $('health').textContent = text;
  document.title = text + ' · Codex Image Window';
  const color = state === 'online' ? '#158478' : state === 'paused' ? '#ad7c22' : state === 'error' || state === 'offline' ? '#bc3e3e' : '#65798b';
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="'+color+'"/><path d="M7 23V9h18v14zM8 21l6-7 4 5 3-4 4 6" stroke="white" fill="none" stroke-width="2"/></svg>';
  $('favicon').href = 'data:image/svg+xml,' + encodeURIComponent(svg);
}
function notice(text, acknowledge) {
  $('alert').hidden = !text; $('alert-text').textContent = text || ''; $('ack').hidden = !acknowledge;
}
function controls() {
  for (const id of ['save','enabled','keep','timeout']) $(id).disabled = !connected || !snapshot || busy || stopped;
  $('reset').disabled = !connected || !snapshot || busy || stopped;
  $('ack').disabled = !connected || busy || stopped;
}
function authRequired(text) {
  $('connect').hidden = false;
  health('offline', '未连接');
  if (text) notice(text, false);
  controls();
}
${embedded ? embeddedTransport : webTransport}
function cell(row, text, className) { const element = document.createElement('td'); element.textContent = text; if (className) element.className = className; row.append(element); return element; }
function readSettingsForm() { return { enabled:$('enabled').checked, keep:$('keep').value, timeout:$('timeout').value }; }
function render(data) {
  snapshot = data;
  const metrics = data.metrics || {};
  const status = data.status || {};
  const settings = data.settings || {};
  $('connect').hidden = true;
  $('idle').hidden = metrics.totalRequests !== 0 || metrics.inFlight !== 0 || Boolean(data.lastError);
  $('omitted').textContent = integer(metrics.omittedImages);
  const before = number(metrics.beforeBytes), after = number(metrics.afterBytes), saved = before - after;
  $('saved').textContent = bytes(saved);
  $('saved-percent').textContent = before > 0 ? '缩减 ' + (saved / before * 100).toLocaleString('zh-CN', {maximumFractionDigits:2}) + '% · 已分析 ' + integer(metrics.analyzedRequests) + ' 次' : '等待可分析的请求';
  $('requests').textContent = integer(metrics.totalRequests);
  $('inflight').textContent = '进行中 ' + integer(metrics.inFlight) + ' 次';
  $('results').textContent = integer(metrics.completedRequests) + ' / ' + integer(metrics.failedRequests);
  $('first-exposure').textContent = '首次保留原图 ' + integer(metrics.firstExposure) + ' 张次';
  $('period').textContent = '统计起点 ' + date(data.metricsSince || data.startedAt, true);
  if (!dirty) {
    $('enabled').checked = settings.enabled !== false; $('keep').value = number(settings.keepLatest) || 5; $('timeout').value = number(settings.upstreamTimeoutMs) / 1000 || 300;
    formBaseline = readSettingsForm();
  }
  const rows = $('request-rows'); rows.replaceChildren();
  const recent = Array.isArray(data.recentRequests) ? data.recentRequests.slice(0,50) : [];
  if (!recent.length) { const row = document.createElement('tr'); const empty = cell(row, '等待经过代理的请求', 'empty'); empty.colSpan = 5; rows.append(row); }
  for (const item of recent) {
    const row = document.createElement('tr');
    cell(row,date(item.startedAt));
    const known = Number.isFinite(item.beforeBytes) && Number.isFinite(item.afterBytes);
    const beforeCell = cell(row,known ? bytes(item.beforeBytes) : '—');
    const afterCell = cell(row,known ? bytes(item.afterBytes) : '—');
    if (known) {beforeCell.title = integer(item.beforeBytes) + ' 字节';afterCell.title = integer(item.afterBytes) + ' 字节';}
    cell(row,integer(item.omitted));
    const pending = item.status === null || item.status === undefined;
    const result = cell(row,item.error ? '错误' : item.completed ? '已确认' : pending ? '进行中' : 'HTTP ' + String(item.status), 'request-status' + (item.error ? ' bad' : pending ? ' waiting' : ''));
    result.title = item.error ? message(item.error) : item.completed ? '完整成功响应与下游传输均完成' : pending ? '请求尚未结束' : '已收到 HTTP 响应；不表示已确认图片送达';
    rows.append(row);
  }
  const errors = $('errors'); errors.replaceChildren();
  const entries = Array.isArray(data.errors) ? data.errors.slice(0,20) : [];
  if (!entries.length) { const li=document.createElement('li'); li.className='muted';li.textContent='暂无错误记录';errors.append(li); }
  for (const entry of entries) {
    const li=document.createElement('li');const time=document.createElement('time');time.textContent=date(entry.at,true);li.append(time);
    const detail=document.createElement('span'); detail.textContent=message(entry.code);
    const code=document.createElement('span');code.className='error-code';code.textContent=typeof entry.code === 'string' ? entry.code : '';detail.append(code);li.append(detail);errors.append(li);
  }
  if (data.lastError) {health('error','运行异常');notice(message(typeof data.lastError === 'string' ? data.lastError : data.lastError.code), true);}
  else {health(paused ? 'paused' : 'online', paused ? '刷新已暂停' : settings.enabled === false ? '在线 · 窗口关闭' : '在线');notice('',false);}
  $('meta').textContent = 'v' + (status.version || '—') + ' · ' + integer(status.routeCount) + ' 条路由 · ' + (paused ? '刷新已暂停' : '更新于 ' + date(lastFetch));
  controls();
}
async function refresh() {
  if (!connected || fetching || busy || stopped) return;
  fetching = true;
  const requestRevision = revision;
  try { const data=await api('api'); if(stopped || requestRevision !== revision || busy)return; lastFetch=new Date().toISOString();render(data); }
  catch(error) {
    if(stopped || requestRevision !== revision || busy)return;
    if (connectionError(error)) return;
    else {health('offline','连接中断');notice('无法连接本机代理。请检查插件进程是否正在运行；当前显示保留最后一次读数。',false);}
  } finally {fetching=false;controls();}
}
async function action(path,payload,onSuccess) {
  if (busy || !connected || stopped) return;busy=true;revision++;controls();
  try {const data=await api(path,payload);if(stopped)return;if(onSuccess)onSuccess();if(data?.metrics && data?.settings){lastFetch=new Date().toISOString();render(data);}busy=false;await refresh();}
  catch(error) {
    if(stopped || connectionError(error))return;
    if(path === 'config'){$('form-message').className='form-message error';$('form-message').textContent=error.status === 400 ? '请检查填写的范围和格式，配置未更改。' : '保存未获确认，请检查插件连接后重试。';}
    else notice('操作未完成，请检查本机代理连接后重试。',false);
  } finally {busy=false;controls();}
}
$('settings-form').addEventListener('input',()=>{
 if(!formBaseline)return;const current=readSettingsForm();dirty=Object.keys(formBaseline).some(key=>current[key]!==formBaseline[key]);
 $('form-message').className='form-message';$('form-message').textContent=dirty?'有未保存的修改':'';
});
function saveSettings(event){
 event.preventDefault();if(!formBaseline||busy)return;const current=readSettingsForm(),update={};
 if(current.enabled!==formBaseline.enabled)update.enabled=current.enabled;
 if(current.keep!==formBaseline.keep){
   const keep=Number(current.keep);
   if(!Number.isInteger(keep)||keep<1||keep>100){$('form-message').className='form-message error';$('form-message').textContent='保留图片数量请输入 1–100 的整数。';return;}
   update.keepLatest=keep;
 }
 if(current.timeout!==formBaseline.timeout){
   const seconds=Number(current.timeout);
   if(!Number.isInteger(seconds)||seconds<1||seconds>1800){$('form-message').className='form-message error';$('form-message').textContent='修改超时时请输入 1–1800 的整数秒。';return;}
   update.upstreamTimeoutMs=seconds*1000;
 }
 if(!Object.keys(update).length){$('form-message').className='form-message';$('form-message').textContent='配置未更改。';return;}
 action('config',update,()=>{dirty=false;$('form-message').className='form-message';$('form-message').textContent='已保存，后续请求使用新配置。';});
}
$('save').addEventListener('click',saveSettings);
$('settings-form').addEventListener('submit',saveSettings);
$('settings-form').addEventListener('keydown',event=>{if(event.key==='Enter'&&event.target.tagName==='INPUT'&&!event.isComposing)saveSettings(event);});
$('reset').addEventListener('click',()=>action('reset',{}));
$('ack').addEventListener('click',()=>action('ack',{}));
$('pause').addEventListener('click',()=>{paused=!paused;$('pause').textContent=paused?'恢复刷新':'暂停刷新';if(paused){if(snapshot)render(snapshot);}else refresh();});
${embedded ? '' : String.raw`$('close').addEventListener('click',()=>{window.close();$('close-hint').hidden=false;});`}
function teardown(){
 if(stopped)return;stopped=true;connected=false;revision++;clearInterval(pollTimer);stopTransport();
 document.removeEventListener('visibilitychange',visibleAgain);controls();
}
function visibleAgain(){if(!document.hidden&&!paused&&!stopped)refresh();}
controls();startTransport();
pollTimer=setInterval(()=>{if(!paused&&!document.hidden&&!stopped)refresh();},2000);
document.addEventListener('visibilitychange',visibleAgain);
window.addEventListener('pagehide',teardown,{once:true});
</script>
</body>
</html>`;
}

const webTransport = String.raw`
const storageKey = 'iwu-dashboard-token';
let token = '';
async function api(path,payload){
 const response=await fetch('/__iwu/dashboard/'+path,{
  method:payload===undefined?'GET':'POST',
  headers:{'x-iwu-dashboard-token':token,...(payload===undefined?{}:{'content-type':'application/json'})},
  ...(payload===undefined?{}:{body:JSON.stringify(payload)}),
  cache:'no-store',credentials:'omit',redirect:'error',signal:AbortSignal.timeout(6000),
 });
 if(response.status===401||response.status===403){const error=new Error('auth');error.auth=true;throw error;}
 if(!response.ok){const error=new Error('http');error.status=response.status;throw error;}
 return response.status===204?null:response.json();
}
function connectionError(error){
 if(!error.auth)return false;token='';connected=false;snapshot=null;
 try{sessionStorage.removeItem(storageKey);}catch{}
 authRequired('访问密钥无效或连接被拒绝，请重新连接本机仪表盘。');return true;
}
function startTransport(){
 try{token=sessionStorage.getItem(storageKey)||'';}catch{}
 if(location.hash){
  const candidate=new URLSearchParams(location.hash.slice(1)).get('token');
  if(candidate){token=candidate;try{sessionStorage.setItem(storageKey,token);}catch{}}
  history.replaceState(null,'',location.pathname+location.search);
 }
 connected=Boolean(token);if(connected)refresh();else authRequired();
}
function stopTransport(){}
$('connect-form').addEventListener('submit',event=>{
 event.preventDefault();token=$('token').value.trim();if(!token)return;
 try{sessionStorage.setItem(storageKey,token);}catch{}
 $('token').value='';connected=true;refresh();
});
`;

const embeddedTransport = String.raw`
const pendingHostRequests=new Map();
const appTools={api:'iwu_dashboard_read',config:'iwu_dashboard_configure',reset:'iwu_dashboard_reset',ack:'iwu_dashboard_ack'};
let hostRequestId=0;
let initializing=null;
let sizeObserver=null;
let sizeFrame=0;
let lastSize='';
function postHost(value){window.parent.postMessage(value,'*');}
function hostRequest(method,params){
 if(stopped||window.parent===window)return Promise.reject(new Error('host-unavailable'));
 const id='iwu-ui-'+(++hostRequestId);
 return new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>{pendingHostRequests.delete(id);reject(new Error('host-timeout'));},12000);
  pendingHostRequests.set(id,{resolve,reject,timer});
  try{postHost({jsonrpc:'2.0',id,method,params});}
  catch(error){clearTimeout(timer);pendingHostRequests.delete(id);reject(error);}
 });
}
function toolSnapshot(result){
 if(result?.isError){
  const error=new Error('tool-error');
  if(result.structuredContent?.error==='invalid-settings')error.status=400;
  throw error;
 }
 const data=result?.structuredContent;
 if(!data||typeof data!=='object'||!data.metrics||typeof data.metrics!=='object'||!data.settings||typeof data.settings!=='object')throw new Error('invalid-dashboard-result');
 return data;
}
async function api(path,payload){
 const name=appTools[path];if(!name||!connected)throw new Error('host-unavailable');
 return toolSnapshot(await hostRequest('tools/call',{name,arguments:payload||{}}));
}
function connectionError(){return false;}
function hostContext(context){
 if(context?.theme==='light'||context?.theme==='dark')document.documentElement.dataset.theme=context.theme;
}
function reportSize(){
 if(stopped||!connected||sizeFrame)return;
 sizeFrame=requestAnimationFrame(()=>{
  sizeFrame=0;if(stopped||!connected)return;
  const bounds=document.querySelector('main').getBoundingClientRect();
  const width=Math.ceil(bounds.width),height=Math.ceil(bounds.height);
  const key=width+'x'+height;if(key===lastSize)return;lastSize=key;
  postHost({jsonrpc:'2.0',method:'ui/notifications/size-changed',params:{width,height}});
 });
}
function onHostMessage(event){
 if(stopped||event.source!==window.parent||window.parent===window)return;
 const data=event.data;if(!data||typeof data!=='object'||Array.isArray(data)||data.jsonrpc!=='2.0')return;
 const hasId=typeof data.id==='string'||typeof data.id==='number';
 if(typeof data.method==='string'){
  if(data.method==='ui/resource-teardown'){
   if(hasId)postHost({jsonrpc:'2.0',id:data.id,result:{}});teardown();return;
  }
  if(data.method==='ping'){if(hasId)postHost({jsonrpc:'2.0',id:data.id,result:{}});return;}
  if(hasId){postHost({jsonrpc:'2.0',id:data.id,error:{code:-32601,message:'Method not found'}});return;}
  if(!connected)return;
  if(data.method==='ui/notifications/host-context-changed'){hostContext(data.params);reportSize();}
  else if(data.method==='ui/notifications/tool-result'&&!busy&&!paused){
   try{const value=toolSnapshot(data.params);revision++;lastFetch=new Date().toISOString();render(value);}
   catch{health('offline','连接中断');notice('暂时无法读取插件状态，请检查插件连接；当前保留最后一次读数。',false);}
  }
  return;
 }
 if(!hasId)return;const pending=pendingHostRequests.get(data.id);if(!pending)return;
 pendingHostRequests.delete(data.id);clearTimeout(pending.timer);
 if(Object.hasOwn(data,'error')){const error=new Error('host-request-failed');if(data.error?.code===-32602)error.status=400;pending.reject(error);}
 else if(Object.hasOwn(data,'result'))pending.resolve(data.result);
 else pending.reject(new Error('invalid-host-response'));
}
function startTransport(){
 if(stopped)return;if(connected)return refresh();if(initializing)return initializing;
 $('connect').hidden=true;health('connecting','连接中');
 initializing=(async()=>{
  try{
   const result=await hostRequest('ui/initialize',{
    protocolVersion:'2026-01-26',
    appInfo:{name:'codex-image-window-dashboard',version:'0.3.0'},
    appCapabilities:{availableDisplayModes:['inline','fullscreen']},
   });
   if(stopped)return;if(result?.protocolVersion!=='2026-01-26')throw new Error('unsupported-ui-protocol');
   connected=true;hostContext(result.hostContext);
   postHost({jsonrpc:'2.0',method:'ui/notifications/initialized',params:{}});
   if(typeof ResizeObserver==='function'){sizeObserver=new ResizeObserver(reportSize);sizeObserver.observe(document.querySelector('main'));}
   reportSize();await refresh();
  }catch{if(!stopped){connected=false;authRequired('无法连接 Codex 面板通道，请从插件仪表盘入口重新打开，或点击重新连接。');}}
  finally{initializing=null;controls();}
 })();
 return initializing;
}
function stopTransport(){
 window.removeEventListener('message',onHostMessage);sizeObserver?.disconnect();cancelAnimationFrame(sizeFrame);
 for(const pending of pendingHostRequests.values()){clearTimeout(pending.timer);pending.reject(new Error('view-closed'));}
 pendingHostRequests.clear();
}
window.addEventListener('message',onHostMessage);
$('reconnect').addEventListener('click',startTransport);
`;
