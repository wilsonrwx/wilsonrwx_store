// 「摄像头」作为第 4 个一级 tab 的最小回归（Node 18+ 自带 fetch / WebSocket）
//
// 前置：静态服务 + 带假摄像头的 Chrome，命令同 tests/camera-smoke.mjs 顶部注释。
// 运行：node tests/camera-tab-smoke.mjs --cdp=9444 --url=http://127.0.0.1:8099/index.html
//
// 覆盖：4 个 tab 并列 / 第 4 个不默认激活 / iframe 懒加载 / 进入即取流 /
//       切走停流 / 再次进入恢复 / 现有三个 tab 切换不变 / 无未捕获异常
import process from 'node:process';

const args = Object.fromEntries(process.argv.slice(2).map(a => {
  const m = /^--([^=]+)=(.*)$/.exec(a);
  return m ? [m[1], m[2]] : [a.replace(/^--/, ''), true];
}));
const PORT = args.cdp || 9222;
const PAGE = args.url || 'http://127.0.0.1:8099/index.html';

const get = async p => (await fetch(`http://127.0.0.1:${PORT}${p}`)).json();
const sleep = ms => new Promise(r => setTimeout(r, ms));

const target = (await get('/json/list')).find(t => t.type === 'page');
if (!target) { console.error('FAIL 找不到可用的 page target'); process.exit(2); }
const ws = new WebSocket(target.webSocketDebuggerUrl);
let seq = 0;
const pending = new Map();
const exceptions = [];
ws.addEventListener('message', e => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) {
    const p = pending.get(m.id); pending.delete(m.id);
    m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result);
  } else if (m.method === 'Runtime.exceptionThrown') {
    exceptions.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  }
});
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++seq; pending.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params }));
});
const evaluate = async expr => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'eval error');
  return r.result.value;
};

const results = [];
const check = (name, ok, extra) => { results.push([name, !!ok, extra]); };

await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
await send('Page.enable');
await send('Runtime.enable');
await send('Page.navigate', { url: PAGE });
await sleep(2200);

// 1. 四个 tab 并列，第 4 个不是链接
const initial = await evaluate(`(function(){
  var tabs = document.getElementById('tabs');
  var btns = tabs.querySelectorAll('.tab');
  var cam = tabs.querySelector('[data-tab="camera"]');
  return {
    count: btns.length,
    order: Array.prototype.map.call(btns, function(b){ return b.getAttribute('data-tab'); }),
    camIsButton: cam ? cam.tagName === 'BUTTON' : false,
    camLabel: cam ? cam.textContent.trim() : '',
    linkLeft: tabs.querySelectorAll('a.tab').length,
    active: (tabs.querySelector('.tab.is-on') || {}).getAttribute ? tabs.querySelector('.tab.is-on').getAttribute('data-tab') : '',
    camViewHidden: document.getElementById('camView').hidden,
    frameSrc: document.getElementById('camFrame').getAttribute('src'),
    emptyVisible: !document.getElementById('emptyState').hidden
  };
})()`);
check('一级导航共 4 个 tab', initial.count === 4, initial.order.join(','));
check('第 4 个是 data-tab=camera 的按钮', initial.camIsButton && initial.camLabel === '摄像头');
check('导航里已无跳转链接', initial.linkLeft === 0);
check('默认激活仍是「待判视频」', initial.active === 'judge' && initial.emptyVisible);
check('摄像头 iframe 初始未加载（懒加载）', initial.camViewHidden && initial.frameSrc === null);

// 2. 首次点开：iframe 载入 + 取流 + 模型
await evaluate(`document.querySelector('#tabs [data-tab="camera"]').click()`);
await sleep(1200);
const afterClick = await evaluate(`(function(){
  var c = document.getElementById('camFrame');
  return {
    camVisible: !document.getElementById('camView').hidden,
    judgeHidden: document.getElementById('emptyState').hidden && document.getElementById('workspace').hidden,
    navTreeHidden: document.getElementById('navTree').hidden,
    active: document.querySelector('#tabs .tab.is-on').getAttribute('data-tab'),
    src: c.getAttribute('src'),
    bodyEmbed: !!(c.contentDocument && c.contentDocument.body.classList.contains('is-embed')),
    iframeToolbarHidden: !!(c.contentDocument && c.contentWindow.getComputedStyle(c.contentDocument.getElementById('toolbar')).display === 'none')
  };
})()`);
check('点开后切换为摄像头视图', afterClick.camVisible && afterClick.judgeHidden);
check('左侧泳姿树收起', afterClick.navTreeHidden);
check('页签高亮切到 camera', afterClick.active === 'camera');
check('iframe 已按 data-src 载入', /camera\.html\?embed=1/.test(afterClick.src || ''));
check('内嵌模式隐藏了本页工具条', afterClick.bodyEmbed && afterClick.iframeToolbarHidden);

await sleep(7000);
const camState = await evaluate(`(function(){
  var w = document.getElementById('camFrame').contentWindow;
  return w.__CAMERA_DEBUG__ ? w.__CAMERA_DEBUG__.status() : null;
})()`);
check('已请求摄像头权限（假设备）', camState && camState.perm === '已允许', camState && camState.perm);
check('模型已加载', camState && camState.modelReady, camState && camState.model);
check('进入 tab 即自动取流', camState && camState.running);
check('实时出帧并检出人体', camState && camState.fps > 0 && camState.persons >= 1,
  camState && ('fps=' + (camState.fps || 0).toFixed(1) + ' persons=' + camState.persons));

// 3. 切回待判：停流、iframe 保留
await evaluate(`document.querySelector('#tabs [data-tab="judge"]').click()`);
await sleep(1200);
const back = await evaluate(`(function(){
  var w = document.getElementById('camFrame').contentWindow;
  return {
    camHidden: document.getElementById('camView').hidden,
    judgeVisible: !document.getElementById('emptyState').hidden,
    navTreeShown: !document.getElementById('navTree').hidden,
    status: w.__CAMERA_DEBUG__ ? w.__CAMERA_DEBUG__.status() : null
  };
})()`);
check('切回待判视频视图正常', back.camHidden && back.judgeVisible && back.navTreeShown);
check('离开摄像头 tab 后停止取流', back.status && back.status.running === false);

// 4. 再次进入：自动恢复取流
await evaluate(`document.querySelector('#tabs [data-tab="camera"]').click()`);
await sleep(5000);
const again = await evaluate(`(function(){
  var w = document.getElementById('camFrame').contentWindow;
  return w.__CAMERA_DEBUG__ ? w.__CAMERA_DEBUG__.status() : null;
})()`);
check('再次进入 tab 自动恢复取流', again && again.running && again.fps > 0);

// 5. 现有两个 tab 行为不变
await evaluate(`document.querySelector('#tabs [data-tab="std"]').click()`);
await sleep(700);
const std = await evaluate(`(function(){
  return { stdVisible: !document.getElementById('stdView').hidden,
           camHidden: document.getElementById('camView').hidden,
           active: document.querySelector('#tabs .tab.is-on').getAttribute('data-tab'),
           navTreeShown: !document.getElementById('navTree').hidden };
})()`);
check('标准动作库 tab 行为不变', std.stdVisible && std.active === 'std' && std.camHidden && std.navTreeShown);

await evaluate(`document.querySelector('#tabs [data-tab="spec"]').click()`);
await sleep(1200);
const spec = await evaluate(`(function(){
  return { specVisible: !document.getElementById('specView').hidden,
           camHidden: document.getElementById('camView').hidden,
           navTreeHidden: document.getElementById('navTree').hidden,
           active: document.querySelector('#tabs .tab.is-on').getAttribute('data-tab') };
})()`);
check('规范表格 tab 行为不变', spec.specVisible && spec.active === 'spec' && spec.navTreeHidden && spec.camHidden);
check('全程无未捕获 JS 异常', exceptions.length === 0);

let bad = 0;
for (const [name, ok, extra] of results) {
  if (!ok) bad++;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra !== undefined ? '  [' + extra + ']' : ''));
}
if (exceptions.length) console.log('exceptions = ' + JSON.stringify(exceptions.slice(0, 5)));
ws.close();
process.exit(bad ? 1 : 0);
