const http = require('http');
const PORT = process.env.CDP_PORT || 9333;
function targets() {
  return new Promise((res, rej) => {
    http.get('http://127.0.0.1:' + PORT + '/json', r => { let b = ''; r.on('data', d => (b += d)); r.on('end', () => res(JSON.parse(b))); }).on('error', rej);
  });
}
(async () => {
  const url = process.argv[2];
  const list = await targets();
  const page = list.find(t => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const pending = new Map(); const errors = [];
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result); return; }
    if (m.method === 'Runtime.exceptionThrown') errors.push((m.params.exceptionDetails.exception || {}).description || m.params.exceptionDetails.text);
  };
  const send = (method, params = {}) => new Promise((res, rej) => { const mid = ++id; pending.set(mid, { res, rej }); ws.send(JSON.stringify({ id: mid, method, params })); });
  const ev = async e => { const r = await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true, userGesture: true }); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 200)); return r.result.value; };
  const wait = ms => new Promise(r => setTimeout(r, ms));
  await send('Runtime.enable'); await send('Page.enable');
  await send('Page.navigate', { url: url }); await wait(2500);
  await ev("localStorage.setItem('lifeguard-tab-progress-v1','progress')");
  await send('Page.reload', { ignoreCache: true }); await wait(3000);
  const dump = async () => ({
    version: await ev('(document.querySelector(".brand-tag")||{}).textContent'),
    title: await ev('document.title'),
    planName: await ev('(document.querySelector("#pgPlanName")||{}).textContent'),
    menu: await ev('[...document.querySelectorAll("#pgPlanMenu button")].map(b=>b.textContent)'),
    red: await ev('document.querySelectorAll(".pg-dot.red").length'),
    green: await ev('document.querySelectorAll(".pg-dot.green").length'),
    stages: await ev('[...document.querySelectorAll(".pg-stage-title b")].map(x=>x.textContent)'),
    gates: await ev('[...document.querySelectorAll(".pg-gate-name")].map(x=>x.textContent)'),
    gateStates: await ev('[...document.querySelectorAll(".pg-gate-state")].map(x=>x.textContent)'),
    flag: await ev('(document.querySelector(".pg-end-label")||{}).textContent'),
    badge: await ev('(document.querySelector(".pg-sample")||{}).textContent'),
    rails: await ev('(()=>{const c=document.querySelector(".pg-canvas");const s=getComputedStyle(c);return {top:s.getPropertyValue("--pg-rail-top"),red:s.getPropertyValue("--pg-red-rail-bottom"),green:s.getPropertyValue("--pg-green-rail-bottom")}})()'),
    scrollH: await ev('document.querySelector("#pgBoard").getBoundingClientRect().height')
  });
  const out = { baseline: await dump() };
  // 交互一致性
  await ev('document.querySelector(\'[data-pg-open="lesson"][data-pg-id="1"]\').click()'); await wait(250);
  out.detail1 = await ev('({t:(document.querySelector(".pg-detail-title")||{}).textContent, sub:(document.querySelector(".pg-detail-sub")||{}).textContent})');
  await ev('document.querySelector("[data-pg-back]").click()'); await wait(150);
  out.back = await ev('!document.getElementById("pgMain").hidden');
  await ev('document.querySelector(\'[data-pg-status="graduated"]\').click()'); await wait(300);
  out.grad = { green: await ev('document.querySelectorAll(".pg-dot.green").length'), trophy: await ev('document.querySelectorAll(".pg-dot.green.is-trophy").length') };
  await ev('document.querySelector(\'[data-pg-status="active"]\').click()'); await wait(300);
  out.addBtn = await ev('!!document.querySelector("[data-pg-add]")');
  out.errors = errors.slice(0, 5);
  console.log(JSON.stringify(out, null, 1));
  ws.close(); process.exit(0);
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
