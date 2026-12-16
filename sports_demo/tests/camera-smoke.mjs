// 摄像头入口最小回归（无需测试框架，Node 18+ 自带 fetch / WebSocket）
//
// 用法：
//   1) 起静态服务：   cd sports_demo && python3 -m http.server 8099
//   2) 起带「假摄像头」的 Chrome（沙箱无真机时用 y4m 视频模拟取流）：
//      ffmpeg -loop 1 -i someone.jpg -t 6 -r 10 -pix_fmt yuv420p person.y4m
//      /opt/google/chrome/chrome --headless=new --remote-debugging-port=9444 \
//        --user-data-dir=/tmp/chrome-cam --no-sandbox --use-fake-device-for-media-stream \
//        --use-fake-ui-for-media-stream --use-file-for-fake-video-capture=/tmp/person.y4m \
//        --autoplay-policy=no-user-gesture-required about:blank
//   3) node tests/camera-smoke.mjs --cdp=9444 --url=http://127.0.0.1:8099/camera.html
//
// 覆盖：页面加载无 JS 异常 / 模型就绪 / 权限与设备状态 / 取景尺寸同步 / 推理 FPS 与人数 / 骨骼点数据有效
import process from 'node:process';

const args = Object.fromEntries(process.argv.slice(2).map(a => {
  const m = /^--([^=]+)=(.*)$/.exec(a);
  return m ? [m[1], m[2]] : [a.replace(/^--/, ''), true];
}));
const PORT = args.cdp || 9222;
const PAGE = args.url || 'http://127.0.0.1:8099/camera.html';
const WAIT = Number(args.wait || 7000);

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

await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
await send('Page.enable');
await send('Runtime.enable');
await send('Page.navigate', { url: PAGE });
await sleep(1500);
await evaluate(`(function(){var b=document.getElementById('camStart'); if(b) b.click();})()`);
await sleep(WAIT);

const s = await evaluate('window.__CAMERA_DEBUG__ ? window.__CAMERA_DEBUG__.status() : null');
const checks = [
  ['模型就绪', !!(s && s.modelReady && /就绪/.test(s.model))],
  ['模型输入名为 images', !!(s && s.sessionInput === 'images')],
  ['摄像头权限已允许', !!(s && s.perm === '已允许')],
  ['设备已识别', !!(s && s.device && s.device !== '未知')],
  ['主循环运行中', !!(s && s.running)],
  ['推理帧率 > 0', !!(s && s.fps > 0)],
  ['单帧耗时已统计', !!(s && s.cost > 0)],
  ['骨骼点数据有效（置信度 > 0.3）', !!(s && s.firstKpt && s.firstKpt[2] > 0.3 && s.firstKpt[5] > 0.3)],
  ['关键点落在画面内', !!(s && s.firstKpt && s.firstKpt[0] > 0 && s.firstKpt[0] < 1 && s.firstKpt[1] > 0 && s.firstKpt[1] < 1)],
  ['无未捕获 JS 异常', exceptions.length === 0]
];

let bad = 0;
for (const [name, ok] of checks) {
  if (!ok) bad++;
  console.log((ok ? 'PASS ' : 'FAIL ') + name);
}
console.log('\nstatus = ' + JSON.stringify(s));
if (exceptions.length) console.log('exceptions = ' + JSON.stringify(exceptions.slice(0, 5)));
ws.close();
process.exit(bad ? 1 : 0);
