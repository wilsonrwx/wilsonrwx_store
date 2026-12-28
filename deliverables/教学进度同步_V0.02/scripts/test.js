const http = require('http');

function targets() {
  return new Promise((res, rej) => {
    http.get('http://127.0.0.1:' + (process.env.CDP_PORT || 9333) + '/json', r => {
      let b = ''; r.on('data', d => (b += d)); r.on('end', () => res(JSON.parse(b)));
    }).on('error', rej);
  });
}
(async () => {
  const list = await targets();
  const page = list.find(t => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const pending = new Map(); const errors = []; const logs = [];
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result); return; }
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception ? m.params.exceptionDetails.exception.description : m.params.exceptionDetails.text);
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') logs.push(m.params.entry.text);
  };
  const send = (method, params = {}) => new Promise((res, rej) => { const mid = ++id; pending.set(mid, { res, rej }); ws.send(JSON.stringify({ id: mid, method, params })); });
  const ev = async expr => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 400));
    return r.result.value;
  };
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const E = async e => { try { return await ev(e); } catch (err) { return 'ERR ' + String(err.message).slice(0, 90); } };
  await send('Runtime.enable'); await send('Log.enable'); await send('Page.enable');
  await send('Page.reload', { ignoreCache: true }); await wait(3000);

  const out = {};
  out.version = await E('document.querySelector(".brand-tag").textContent.trim()');
  out.plan = await E('document.querySelector("#pgPlanName").textContent');
  out.red = await E('[...document.querySelectorAll(".pg-dot.red")].map(x=>x.textContent).join(",")');
  out.stageTitles = await E('[...document.querySelectorAll(".pg-stage-title b")].map(x=>x.textContent)');
  out.gates = await E('[...document.querySelectorAll(".pg-gate-name")].map(x=>x.textContent)');
  out.gateState = await E('[...document.querySelectorAll(".pg-gate-state")].map(x=>x.textContent)');
  out.flag = await E('document.querySelector(".pg-end-label").textContent');
  out.finalLine = await E('document.querySelector(".pg-gate.is-final .pg-gate-bar::before") ? 1 : document.querySelectorAll(".pg-gate.is-final").length');
  out.green = await E('[...document.querySelectorAll(".pg-dot.green")].map(x=>x.textContent.trim()).join(",")');
  out.railTop = await E('getComputedStyle(document.querySelector(".pg-canvas")).getPropertyValue("--pg-rail-top")');
  out.railRed = await E('getComputedStyle(document.querySelector(".pg-canvas")).getPropertyValue("--pg-red-rail-bottom")');
  out.railGreen = await E('getComputedStyle(document.querySelector(".pg-canvas")).getPropertyValue("--pg-green-rail-bottom")');
  out.readonlyBadge = await E('document.querySelector(".pg-sample").textContent');

  // 详情页：第 12 节
  await E('document.querySelector(\'[data-pg-open="lesson"][data-pg-id="12"]\').click()');
  await wait(300);
  out.detail12 = await E('(()=>{const secs=[...document.querySelectorAll(".pg-detail-sec")];return {title:document.querySelector(".pg-detail-title").textContent, sub:document.querySelector(".pg-detail-sub").textContent, drills:document.querySelectorAll(".pg-li").length, secs:secs.map(s=>s.querySelector("h3").textContent), gate:(secs[2]||{}).textContent||"", note:(document.querySelector(".pg-note")||{}).textContent||""}})()');
  await E('document.querySelector("[data-pg-back]").click()'); await wait(200);
  out.backOk = await E('!document.getElementById("pgMain").hidden');

  // 切到 A / B
  await E('document.getElementById("pgPlanBtn").click()'); await wait(150);
  await E('document.querySelector(\'[data-pg-set="a"]\').click()'); await wait(300);
  out.aRed = await E('document.querySelectorAll(".pg-dot.red").length');
  out.aStages = await E('document.querySelectorAll(".pg-stage").length');
  out.aGreen = await E('document.querySelectorAll(".pg-dot.green").length');
  await E('document.getElementById("pgPlanBtn").click()'); await wait(150);
  await E('document.querySelector(\'[data-pg-set="b"]\').click()'); await wait(300);
  out.bRed = await E('document.querySelectorAll(".pg-dot.red").length');
  out.bGreen = await E('document.querySelectorAll(".pg-dot.green").length');
  await E('document.getElementById("pgPlanBtn").click()'); await wait(150);
  await E('document.querySelector(\'[data-pg-set="official"]\').click()'); await wait(300);
  out.backOfficial = await E('document.querySelectorAll(".pg-dot.red").length');

  // 已结业
  await E('document.querySelector(\'[data-pg-status="graduated"]\').click()'); await wait(400);
  out.gradGreen = await E('document.querySelectorAll(".pg-dot.green").length');
  out.trophy = await E('document.querySelectorAll(".pg-dot.green.is-trophy").length');
  out.gradFinalState = await E('document.querySelector(".pg-gate.is-final .pg-gate-state").textContent');
  out.greenBottomGrad = await E('getComputedStyle(document.querySelector(".pg-canvas")).getPropertyValue("--pg-green-rail-bottom")');
  await E('document.querySelector(\'[data-pg-status="active"]\').click()'); await wait(400);

  // 添加进度
  await E('document.querySelector("[data-pg-add]").click()'); await wait(250);
  out.addTip = await E('document.getElementById("pgAddTip").textContent');
  await E('document.getElementById("pgAddText").value="自动化测试：蛙泳腿 15 米×2，节奏稳定。"; document.getElementById("pgAddSave").click()'); await wait(400);
  out.afterAdd = await E('({green:document.querySelectorAll(".pg-dot.green").length, chip:[...document.querySelectorAll(".pg-chip")].slice(-1)[0].textContent})');

  out.errors = errors.slice(0, 6); out.logErrors = logs.slice(0, 6);
  console.log(JSON.stringify(out, null, 1));
  ws.close(); process.exit(0);
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
