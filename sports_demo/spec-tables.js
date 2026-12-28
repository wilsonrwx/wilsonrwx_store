/* 规范表格（V0.25）
 * 浏览器端只读展示《蛙泳 / 蝶泳 / 自由泳 / 仰泳 / 溺水》标注规范里的表格。
 * xlsx 随站点部署在 assets/spec-tables/，用 manifest.json 枚举；也支持选择本地 xlsx。
 * 解析不依赖第三方库：xlsx 本质是 ZIP（用 DecompressionStream('deflate-raw') 解压）
 * + SpreadsheetML（用 DOMParser 解析工作表、共享字符串、合并单元格）。
 * 表格数据默认只用于展示；V0.283 起阶段配置的运行时读取复用同一个解析器。
 * V0.285 起只读站点内置副本（assets/spec-tables/），不再支持外部在线目录；
 * V0.287 起站点内五张阶段配置表为真实文件（由 tmp/sync_phase_tables.py 从桌面 CR/03_PRD/表格
 * 复制并校验），不再使用符号链接；V0.289 起本地「更新表格」会先调 dev_server 的
 * POST /sync-phase-tables 同步桌面表，再重读生效。
 * V0.290 起支持浏览器本机覆写：页面选用桌面五张 xlsx 后解析并持久化到 IndexedDB，
 * 优先级高于站点副本；只影响当前浏览器，可随时清除还原。
 */
(function () {
  'use strict';

  // 与 app.js 同口径：由脚本自身 URL 推导资源前缀，兼容本地根目录与线上静态挂载
  var SELF_BASE = (function () {
    try {
      var s = document.currentScript;
      if (s && s.src) return new URL('.', s.src).pathname;
    } catch (e) {}
    return '/';
  })();
  var BASE = SELF_BASE + 'assets/spec-tables/';
  var MANIFEST = BASE + 'manifest.json';
  var DOC_ORDER = ['蛙泳动作错误标注规范', '蝶泳动作错误标注规范', '自由泳动作错误标注规范', '仰泳动作错误标注规范', '溺水动作标注规范'];
  var MAX_ROWS = 2000;
  var MAX_COLS = 80;

  var state = {
    loaded: false,
    loading: false,
    source: '',
    items: [],
    errors: [],
    activeDoc: 'all',
    lastLoadedAt: null
  };

  function $(id) { return document.getElementById(id); }
  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function TableError(msg) { this.name = 'TableError'; this.message = msg; }
  TableError.prototype = Object.create(Error.prototype);
  function errMsg(e) {
    if (!e) return '未知错误';
    if (e.name === 'TableError') return e.message;
    if (e.name === 'NotReadableError') return '文件读取失败（浏览器无法读取该文件）';
    return (e.message || String(e));
  }

  // ---------------------------------------------------------------- ZIP
  function openZip(buf) {
    var dv = new DataView(buf);
    var len = buf.byteLength;
    var eocd = -1;
    var floor = Math.max(0, len - 65557);
    for (var i = len - 22; i >= floor; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new TableError('不是有效的 xlsx（未找到 ZIP 结构）');
    var count = dv.getUint16(eocd + 10, true);
    var cdOff = dv.getUint32(eocd + 16, true);
    if (!count || cdOff >= len) throw new TableError('不是有效的 xlsx（中央目录为空）');
    var entries = {};
    var p = cdOff;
    for (var k = 0; k < count; k++) {
      if (p + 46 > len || dv.getUint32(p, true) !== 0x02014b50) {
        throw new TableError('不是有效的 xlsx（中央目录损坏）');
      }
      var method = dv.getUint16(p + 10, true);
      var csize = dv.getUint32(p + 20, true);
      var nameLen = dv.getUint16(p + 28, true);
      var extraLen = dv.getUint16(p + 30, true);
      var commentLen = dv.getUint16(p + 32, true);
      var localOff = dv.getUint32(p + 42, true);
      var name = new TextDecoder('utf-8').decode(new Uint8Array(buf, p + 46, nameLen));
      entries[name] = { method: method, csize: csize, localOff: localOff };
      p += 46 + nameLen + extraLen + commentLen;
    }
    return { buf: buf, dv: dv, entries: entries };
  }

  function entryData(zip, name) {
    var e = zip.entries[name];
    if (!e) return null;
    var dv = zip.dv, p = e.localOff;
    var len = zip.buf.byteLength;
    if (p + 30 > len || dv.getUint32(p, true) !== 0x04034b50) {
      throw new TableError('不是有效的 xlsx（条目头损坏：' + name + '）');
    }
    var nameLen = dv.getUint16(p + 26, true);
    var extraLen = dv.getUint16(p + 28, true);
    var start = p + 30 + nameLen + extraLen;
    if (start + e.csize > len) throw new TableError('不是有效的 xlsx（条目越界：' + name + '）');
    return { data: new Uint8Array(zip.buf, start, e.csize), method: e.method };
  }

  async function extractText(zip, name) {
    var ent = entryData(zip, name);
    if (!ent) return null;
    if (ent.method === 0) return new TextDecoder('utf-8').decode(ent.data);
    if (ent.method !== 8) throw new TableError('不是有效的 xlsx（不支持的压缩方式：' + name + '）');
    if (typeof DecompressionStream === 'undefined') {
      throw new TableError('当前浏览器不支持解压 xlsx，请使用最新版 Chrome / Edge / Safari');
    }
    var ab;
    try {
      var stream = new Blob([ent.data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      ab = await new Response(stream).arrayBuffer();
    } catch (e) {
      throw new TableError('不是有效的 xlsx（解压失败：' + name + '）');
    }
    return new TextDecoder('utf-8').decode(new Uint8Array(ab));
  }

  // ---------------------------------------------------------------- XML
  function parseXml(text, label) {
    var doc = new DOMParser().parseFromString(text, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) {
      throw new TableError('表内结构不符：' + label + '不是合法 XML');
    }
    return doc;
  }

  function firstNS(el, name) {
    var list = el.getElementsByTagNameNS('*', name);
    return list.length ? list[0] : null;
  }

  function textOf(el) {
    var out = '';
    var ts = el.getElementsByTagNameNS('*', 't');
    for (var i = 0; i < ts.length; i++) out += ts[i].textContent || '';
    return out;
  }

  function colIndex(ref) {
    var m = /^([A-Za-z]+)/.exec(ref || '');
    if (!m) return -1;
    var s = m[1].toUpperCase(), n = 0;
    for (var i = 0; i < s.length; i++) n = n * 26 + (s.charCodeAt(i) - 64);
    return n - 1;
  }

  function cellValue(c, shared) {
    var t = c.getAttribute('t') || '';
    var vEl = firstNS(c, 'v');
    var v = vEl ? (vEl.textContent || '') : '';
    if (t === 's') {
      var idx = parseInt(v, 10);
      return isFinite(idx) && shared[idx] != null ? shared[idx] : '';
    }
    if (t === 'inlineStr') {
      var isEl = firstNS(c, 'is');
      return isEl ? textOf(isEl) : '';
    }
    if (t === 'b') return v === '1' ? 'TRUE' : (v === '0' ? 'FALSE' : v);
    return v;
  }

  function resolveSheetPath(zip, wbText) {
    var wb = parseXml(wbText, '工作簿');
    var sheets = wb.getElementsByTagNameNS('*', 'sheet');
    if (!sheets.length) throw new TableError('表内结构不符：工作簿里没有工作表');
    var s0 = sheets[0];
    var relNs = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    var relId = s0.getAttributeNS(relNs, 'id') || s0.getAttribute('r:id');
    if (relId && zip.entries['xl/_rels/workbook.xml.rels']) {
      var relsText = null;
      // rels 解析是同步路径，这里返回 Promise 由调用方串行处理
      return { relId: relId, fallback: 'xl/worksheets/sheet1.xml' };
    }
    return { relId: null, fallback: 'xl/worksheets/sheet1.xml' };
  }

  async function resolveSheet(zip, wbText) {
    var info = resolveSheetPath(zip, wbText);
    var path = info.fallback;
    if (info.relId && zip.entries['xl/_rels/workbook.xml.rels']) {
      var relsText = await extractText(zip, 'xl/_rels/workbook.xml.rels');
      if (relsText) {
        var rels = parseXml(relsText, '工作簿关系');
        var list = rels.getElementsByTagNameNS('*', 'Relationship');
        for (var i = 0; i < list.length; i++) {
          if (list[i].getAttribute('Id') === info.relId) {
            var target = list[i].getAttribute('Target') || '';
            if (target) {
              path = target.charAt(0) === '/' ? target.slice(1) : 'xl/' + target.replace(/^\.\//, '');
            }
            break;
          }
        }
      }
    }
    return path;
  }

  async function parseXlsx(buf) {
    if (!buf || !buf.byteLength) throw new TableError('文件为空');
    var zip = openZip(buf);

    var wbText = await extractText(zip, 'xl/workbook.xml');
    if (!wbText) throw new TableError('表内结构不符：缺少 xl/workbook.xml');
    var sheetPath = await resolveSheet(zip, wbText);
    var sheetText = await extractText(zip, sheetPath);
    if (!sheetText) throw new TableError('表内结构不符：未找到工作表（' + sheetPath + '）');

    var shared = [];
    if (zip.entries['xl/sharedStrings.xml']) {
      var ssText = await extractText(zip, 'xl/sharedStrings.xml');
      if (ssText) {
        var ssDoc = parseXml(ssText, '共享字符串');
        var sis = ssDoc.getElementsByTagNameNS('*', 'si');
        for (var i = 0; i < sis.length; i++) shared.push(textOf(sis[i]));
      }
    }

    var doc = parseXml(sheetText, '工作表');
    var rowEls = doc.getElementsByTagNameNS('*', 'row');
    if (!rowEls.length) throw new TableError('表内结构不符：工作表为空');

    var rows = [];
    var maxCol = 0;
    for (var r = 0; r < rowEls.length && r < MAX_ROWS; r++) {
      var rowEl = rowEls[r];
      var rAttr = parseInt(rowEl.getAttribute('r'), 10);
      var rIdx = isFinite(rAttr) ? rAttr - 1 : r;
      if (rIdx < 0) rIdx = r;
      var cells = [];
      var cellEls = rowEl.getElementsByTagNameNS('*', 'c');
      for (var ci = 0; ci < cellEls.length; ci++) {
        var c = cellEls[ci];
        var ref = c.getAttribute('r');
        var col = ref ? colIndex(ref) : ci;
        if (col < 0 || col >= MAX_COLS) continue;
        cells[col] = cellValue(c, shared);
        if (col + 1 > maxCol) maxCol = col + 1;
      }
      rows[rIdx] = cells;
    }
    if (!maxCol) throw new TableError('表内结构不符：工作表没有可显示的单元格');

    // 补齐稀疏行与列，避免渲染时出现空洞
    var out = [];
    for (var ri = 0; ri < rows.length; ri++) {
      var src = rows[ri] || [];
      var line = new Array(maxCol);
      for (var q = 0; q < maxCol; q++) line[q] = src[q] == null ? '' : src[q];
      out.push(line);
    }

    var merges = [];
    var mergeEls = doc.getElementsByTagNameNS('*', 'mergeCell');
    for (var mi = 0; mi < mergeEls.length; mi++) {
      var ref2 = mergeEls[mi].getAttribute('ref') || '';
      var mm = /^([A-Za-z]+)(\d+):([A-Za-z]+)(\d+)$/.exec(ref2);
      if (!mm) continue;
      var c1 = colIndex(mm[1]), r1 = parseInt(mm[2], 10) - 1;
      var c2 = colIndex(mm[3]), r2 = parseInt(mm[4], 10) - 1;
      if (r1 < 0 || c1 < 0 || r2 < r1 || c2 < c1) continue;
      merges.push({ r1: r1, c1: c1, r2: r2, c2: c2 });
    }

    return { rows: out, merges: merges };
  }

  // ---------------------------------------------------------------- 命名
  // 阶段配置表单独成组：doc 固定为「阶段配置表」，no 为组内固定顺序（1 蛙泳 … 5 溺水）
  var CFG_ORDER = ['蛙泳', '蝶泳', '自由泳', '仰泳', '溺水'];
  function parseName(name) {
    var m = /^(.+?)_表(\d+)_(.+)\.xlsx$/i.exec(name || '');
    if (m) return { ok: true, doc: m[1], no: parseInt(m[2], 10), title: m[3] };
    var pc = /^(.+?)阶段配置表\.xlsx$/i.exec(name || '');
    if (pc) {
      var i = CFG_ORDER.indexOf(pc[1]);
      return { ok: true, doc: '阶段配置表', no: i < 0 ? 99 : i + 1, title: pc[1] + '阶段配置表' };
    }
    return { ok: false, doc: '未识别文档', no: 9999, title: name };
  }

  function docRank(doc) {
    if (doc === '阶段配置表') return -1;
    var i = DOC_ORDER.indexOf(doc);
    return i < 0 ? 99 : i;
  }

  // ---------------------------------------------------------------- 取数
  async function loadBundled() {
    if (state.loading) return;
    state.loading = true;
    renderStatus();
    setBusy(true);
    var errors = [];
    var items = [];
    try {
      var res = await fetch(MANIFEST + '?v=' + Date.now(), { cache: 'no-store' });
      if (!res.ok) throw new TableError('读取内置表格清单失败（HTTP ' + res.status + '）');
      var man = null;
      try { man = await res.json(); } catch (e) { throw new TableError('内置表格清单不是合法 JSON'); }
      var files = (man && man.files) || [];
      if (!files.length) throw new TableError('内置表格清单为空');
      // 90 个文件（85 张规范表 + 5 张阶段配置表）分批并发，避免瞬时请求过多；单个文件失败重试一次
      var pending = files.slice();
      var results = [];
      var workers = [];
      var limit = Math.min(4, pending.length);
      for (var w = 0; w < limit; w++) {
        workers.push((async function () {
          while (pending.length) {
            var f = pending.shift();
            results.push(await loadOne(f.name));
          }
        })());
      }
      await Promise.all(workers);
      results.forEach(function (r) {
        if (r.ok) items.push(r);
        else errors.push({ name: r.name, message: r.message });
      });
    } catch (e) {
      errors.push({ name: '', message: errMsg(e) });
    }
    finishLoad(items, errors, 'bundled');
  }

  async function loadOne(name) {
    var last = null;
    for (var attempt = 0; attempt < 3; attempt++) {
      try {
        var res = await fetch(BASE + encodeURIComponent(name) + '?v=' + Date.now(), { cache: 'no-store' });
        if (!res.ok) throw new TableError('读取失败（HTTP ' + res.status + '）');
        var buf = await res.arrayBuffer();
        var parsed = await parseXlsx(buf);
        return { ok: true, name: name, rows: parsed.rows, merges: parsed.merges };
      } catch (e) {
        last = e;
        // 429 / 5xx 等瞬时失败：退避后重试
        if (attempt < 2) await new Promise(function (r) { setTimeout(r, 400 * (attempt + 1) * (attempt + 1)); });
      }
    }
    return { ok: false, name: name, message: errMsg(last) };
  }

  async function loadLocalFiles(fileList) {
    var files = Array.prototype.slice.call(fileList || []);
    if (!files.length) return;
    if (state.loading) return;
    state.loading = true;
    renderStatus();
    setBusy(true);
    var results = await Promise.all(files.map(async function (f) {
      try {
        if (!/\.xlsx$/i.test(f.name)) throw new TableError('不是 xlsx 文件（仅支持 .xlsx）');
        var buf = await f.arrayBuffer();
        var parsed = await parseXlsx(buf);
        return { ok: true, name: f.name, rows: parsed.rows, merges: parsed.merges };
      } catch (e) {
        return { ok: false, name: f.name, message: errMsg(e) };
      }
    }));
    var items = [], errors = [];
    results.forEach(function (r) {
      if (r.ok) items.push(r);
      else errors.push({ name: r.name, message: r.message });
    });
    finishLoad(items, errors, 'local');
  }

  function finishLoad(items, errors, source) {
    state.loading = false;
    if (items.length) {
      state.items = items.map(function (r) {
        var meta = parseName(r.name);
        return {
          name: r.name,
          doc: meta.doc,
          no: meta.no,
          title: meta.title,
          nameOk: meta.ok,
          rows: r.rows,
          merges: r.merges
        };
      }).sort(function (a, b) {
        var d = docRank(a.doc) - docRank(b.doc);
        if (d) return d;
        if (a.doc !== b.doc) return a.doc < b.doc ? -1 : 1;
        return a.no - b.no;
      });
      state.loaded = true;
      state.source = source;
      state.activeDoc = 'all';
      state.lastLoadedAt = new Date();
    }
    state.errors = errors;
    setBusy(false);
    renderAll();
  }

  // ---------------------------------------------------------------- 渲染
  function setBusy(on) {
    var reload = $('specReload'), pick = $('specPick');
    if (reload) { reload.disabled = on; reload.textContent = on ? '读取中…' : '更新表格'; }
    if (pick) pick.disabled = on;
  }

  function renderStatus() {
    var el = $('specStatus');
    if (!el) return;
    var html = '';
    if (state.loading) {
      html = '<div class="spec-note is-loading"><span class="spec-spin"></span>正在读取并解析 xlsx…</div>';
    } else {
      if (state.loaded) {
        var t = state.lastLoadedAt ? state.lastLoadedAt.toLocaleTimeString('zh-CN', { hour12: false }) : '--';
        html += '<div class="spec-note">共 <b>' + state.items.length + '</b> 张表 · ' +
          countDocs() + ' 份文档 · 来源：' + (state.source === 'local' ? '本地文件' : '站点内置') +
          ' · 更新于 ' + t + '</div>';
      }
      if (state.errors.length) {
        html += '<div class="spec-alert"><div class="spec-alert-title">有 ' + state.errors.length + ' 项未能读取</div><ul>';
        state.errors.forEach(function (e) {
          html += '<li>' + (e.name ? '<span class="spec-err-file">' + escapeHtml(e.name) + '</span>：' : '') +
            escapeHtml(e.message) + '</li>';
        });
        html += '</ul></div>';
      }
    }
    el.innerHTML = html;
  }

  function countDocs() {
    var set = {};
    state.items.forEach(function (it) { set[it.doc] = 1; });
    return Object.keys(set).length;
  }

  function renderChips() {
    var el = $('specChips');
    if (!el) return;
    if (!state.items.length) { el.innerHTML = ''; return; }
    var counts = {};
    state.items.forEach(function (it) { counts[it.doc] = (counts[it.doc] || 0) + 1; });
    var docs = Object.keys(counts).sort(function (a, b) {
      var d = docRank(a) - docRank(b);
      return d || (a < b ? -1 : 1);
    });
    var html = '<button type="button" class="spec-chip' + (state.activeDoc === 'all' ? ' is-on' : '') +
      '" data-doc="all">全部 ' + state.items.length + '</button>';
    docs.forEach(function (d) {
      html += '<button type="button" class="spec-chip' + (state.activeDoc === d ? ' is-on' : '') +
        '" data-doc="' + escapeHtml(d) + '">' + escapeHtml(shortDoc(d)) + ' ' + counts[d] + '</button>';
    });
    el.innerHTML = html;
  }

  function shortDoc(doc) {
    if (doc === '阶段配置表') return '阶段配置';
    return doc.replace('动作错误标注规范', '').replace('动作标注规范', '') || doc;
  }

  function render() {
    var host = $('specGroups');
    if (!host) return;
    if (!state.items.length) {
      host.innerHTML = '<div class="spec-blank">' +
        (state.loading ? '正在读取表格…' : '还没有可显示的表格。请点「更新表格」重新读取站点内置 xlsx，或选择本地文件。') +
        '</div>';
      return;
    }
    var list = state.items.filter(function (it) {
      return state.activeDoc === 'all' || it.doc === state.activeDoc;
    });
    var html = '';
    var curDoc = null;
    list.forEach(function (it) {
      if (it.doc !== curDoc) {
        if (curDoc !== null) html += '</div></section>';
        curDoc = it.doc;
        var isCfg = it.doc === '阶段配置表';
        html += '<section class="spec-group' + (isCfg ? ' spec-group-cfg' : '') + '"><header class="spec-group-head">' +
          '<h3 class="spec-doc">' + escapeHtml(it.doc) + '</h3>' +
          '<span class="spec-doc-count">' + list.filter(function (x) { return x.doc === it.doc; }).length + ' 张表' +
          (isCfg ? ' · 判定用，置顶' : '') + '</span>' +
          (isCfg ? '<span class="spec-doc-note">阶段名称、分段阈值与溺水判定参数的运行时来源</span>' : '') +
          '</header><div class="spec-cards">';
      }
      html += '<article class="spec-card" data-name="' + escapeHtml(it.name) + '">' +
        '<header class="spec-card-head">' +
        '<span class="spec-tno">' + (it.doc === '阶段配置表' ? '配置' + it.no : '表' + it.no) + '</span>' +
        '<span class="spec-tname">' + escapeHtml(it.title) + '</span>' +
        '<span class="spec-grow"></span>' +
        '<span class="spec-file" title="' + escapeHtml(it.name) + '">' + escapeHtml(it.name) + '</span>' +
        '</header>' +
        (it.nameOk ? '' : '<p class="spec-warn">文件名不符合「文档名_表N_表名.xlsx」，已按原样展示。</p>') +
        '<div class="spec-scroll">' + tableHtml(it) + '</div>' +
        '</article>';
    });
    if (curDoc !== null) html += '</div></section>';
    host.innerHTML = html;
  }

  function tableHtml(it) {
    var rows = it.rows, merges = it.merges || [];
    var anchor = {}, covered = {};
    merges.forEach(function (m) {
      if (m.r1 >= rows.length) return;
      var r2 = Math.min(m.r2, rows.length - 1);
      var c2 = Math.min(m.c2, (rows[m.r1] || []).length - 1);
      if (r2 < m.r1 || c2 < m.c1) return;
      var cell = rows[m.r1][m.c1] == null ? '' : rows[m.r1][m.c1];
      anchor[m.r1 + ':' + m.c1] = { rs: r2 - m.r1 + 1, cs: c2 - m.c1 + 1, v: cell };
      for (var r = m.r1; r <= r2; r++) {
        for (var c = m.c1; c <= c2; c++) {
          if (r === m.r1 && c === m.c1) continue;
          covered[r + ':' + c] = 1;
        }
      }
    });

    var html = '<table class="spec-table"><thead><tr>';
    var head = rows[0] || [];
    for (var c0 = 0; c0 < head.length; c0++) {
      var a0 = anchor['0:' + c0];
      if (a0) {
        html += '<th rowspan="' + a0.rs + '" colspan="' + a0.cs + '">' + cellHtml(a0.v) + '</th>';
        c0 += a0.cs - 1;
      } else if (!covered['0:' + c0]) {
        html += '<th>' + cellHtml(head[c0]) + '</th>';
      }
    }
    html += '</tr></thead><tbody>';
    for (var r = 1; r < rows.length; r++) {
      html += '<tr>';
      var row = rows[r] || [];
      for (var c = 0; c < row.length; c++) {
        var a = anchor[r + ':' + c];
        if (a) {
          html += '<td rowspan="' + a.rs + '" colspan="' + a.cs + '">' + cellHtml(a.v) + '</td>';
          c += a.cs - 1;
        } else if (!covered[r + ':' + c]) {
          html += '<td>' + cellHtml(row[c]) + '</td>';
        }
      }
      html += '</tr>';
    }
    html += '</tbody></table>';
    return html;
  }

  function cellHtml(v) {
    var s = v == null ? '' : String(v);
    if (!s) return '';
    return escapeHtml(s);
  }

  function renderAll() {
    renderStatus();
    renderChips();
    render();
  }

  // ---------------------------------------------------------------- 事件
  var bound = false;
  function bind() {
    if (bound) return;
    bound = true;
    var reload = $('specReload');
    var pick = $('specPick');
    var input = $('specFile');
    var chips = $('specChips');
    if (reload) reload.addEventListener('click', function () {
      loadBundled();
      // 同一批 xlsx 也是阶段配置的来源：一并重读并应用到 Demo
      if (window.PhaseConfig && window.PhaseConfig.refresh) window.PhaseConfig.refresh();
    });
    if (pick && input) pick.addEventListener('click', function () { input.value = ''; input.click(); });
    if (input) input.addEventListener('change', function () {
      loadLocalFiles(input.files);
    });
    if (chips) chips.addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('.spec-chip') : null;
      if (!b) return;
      state.activeDoc = b.getAttribute('data-doc') || 'all';
      renderChips();
      render();
    });
    renderStatus();
  }

  // ---------------------------------------------------------------- 对外
  window.SpecTables = {
    setActive: function (on) {
      bind();
      if (on) {
        if (!state.loaded && !state.loading) loadBundled();
        else renderAll();
      }
    },
    reload: function () { bind(); return loadBundled(); },
    loadLocalFiles: function (files) { bind(); return loadLocalFiles(files); },
    /** 解析一个 xlsx 的 ArrayBuffer，返回原始行（供本机覆写选用本地文件） */
    parseBuffer: async function (buf) {
      var out = await parseXlsx(buf);
      return out.rows;
    },
    /**
     * 读取单张表的原始行（供阶段配置等运行时配置使用），失败时抛错。
     * 固定读站点内置副本 assets/spec-tables/。
     * opts.cacheBust 追加时间戳并禁用缓存，用于「更新表格」手动强制刷新
     * opts.timeoutMs 单次请求超时，默认 6 秒
     */
    readRows: async function (name, opts) {
      if (!name) throw new TableError('未指定表格文件名');
      opts = opts || {};
      var url = BASE + encodeURIComponent(name) + (opts.cacheBust ? '?v=' + Date.now() : '');
      var ms = opts.timeoutMs || 6000;
      var ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
      var timer = null;
      var res;
      try {
        if (ctrl) timer = setTimeout(function () { ctrl.abort(); }, ms);
        res = await fetch(url, {
          cache: opts.cacheBust ? 'no-store' : 'no-cache',
          signal: ctrl ? ctrl.signal : undefined
        });
      } catch (e) {
        if (e && e.name === 'AbortError') throw new TableError('请求超时（' + Math.round(ms / 1000) + ' 秒）');
        throw new TableError('读取表格文件失败（网络错误）');
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (!res.ok) throw new TableError('读取表格失败：HTTP ' + res.status);
      var buf = await res.arrayBuffer();
      var out = await parseXlsx(buf);
      return out.rows;
    },
    state: state
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bind);
  } else {
    bind();
  }
})();
