/* 大模型调用层（可替换接口）· coach-ai 0.1
 *
 * 设计目标：
 *   1) 业务侧只调用 COACH_AI.generate(payload)，不关心具体厂商；
 *   2) 默认关闭；未配置、调用失败、返回不可解析时，业务侧继续用 coach-lib.js 模板兜底；
 *   3) 切换模型只改配置，不改调用代码。
 *
 * 配置优先级：localStorage 覆写 > window.COACH_AI_CONFIG（coach-ai.config.js）> 内置默认值。
 * 页面右上角「大模型设置」可直接切换厂商、填写并保存 Key；控制台同样可用：
 *   COACH_AI.setConfig({ enabled: true, provider: 'deepseek', apiKey: 'sk-...' })
 *   location.reload()
 *
 * 新增厂商：
 *   COACH_AI.registerProvider('my-llm', { label: '我的模型', endpoint: 'https://...', model: '...' })
 * 定义会写入 localStorage，刷新后仍在；也可写在 coach-ai.config.js 的 providers 字段里。
 *
 * 安全：direct 模式由浏览器直连厂商，API Key 会出现在前端请求里，只适合本地演示；
 *       线上请用 proxy 模式，把 Key 放在自己的后端。Key 保存在本机 localStorage，不上传。
 */
(function () {
  'use strict';

  var VERSION = 'coach-ai-0.2';
  var STORAGE_KEY = 'lifeguard-coach-ai-v1';
  var CUSTOM_PROVIDERS_KEY = 'lifeguard-coach-ai-providers-v1';

  // 可接入的 OpenAI 兼容厂商。新增厂商只要在这里加一项，不需要改调用代码。
  var PRESETS = {
    openai: {
      label: 'OpenAI', endpoint: 'https://api.openai.com/v1/chat/completions',
      model: 'gpt-4o-mini', note: 'OpenAI 官方 Chat Completions'
    },
    deepseek: {
      label: 'DeepSeek', endpoint: 'https://api.deepseek.com/v1/chat/completions',
      model: 'deepseek-chat', note: 'DeepSeek 官方 OpenAI 兼容接口'
    },
    qwen: {
      label: '通义千问', endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
      model: 'qwen-plus', note: '阿里云百炼 OpenAI 兼容模式'
    },
    zhipu: {
      label: '智谱 GLM', endpoint: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
      model: 'glm-4-flash', note: '智谱开放平台 OpenAI 兼容接口'
    },
    moonshot: {
      label: 'Moonshot Kimi', endpoint: 'https://api.moonshot.cn/v1/chat/completions',
      model: 'moonshot-v1-8k', note: 'Moonshot 官方 OpenAI 兼容接口'
    },
    custom: {
      label: '自定义（OpenAI 兼容）', endpoint: '', model: '', note: '自填 endpoint / model'
    }
  };

  function readCustomProviders() {
    try {
      var raw = localStorage.getItem(CUSTOM_PROVIDERS_KEY);
      var o = raw ? JSON.parse(raw) : null;
      return o && typeof o === 'object' ? o : {};
    } catch (e) { return {}; }
  }

  function writeCustomProviders(o) {
    try { localStorage.setItem(CUSTOM_PROVIDERS_KEY, JSON.stringify(o)); } catch (e) { /* 隐私模式忽略 */ }
  }

  function addProvider(name, def) {
    if (!name || typeof name !== 'string') throw new Error('provider name 不能为空');
    if (!def || typeof def !== 'object' || !def.label) throw new Error('provider 定义缺少 label');
    PRESETS[name] = {
      label: String(def.label),
      endpoint: String(def.endpoint || ''),
      model: String(def.model || ''),
      note: String(def.note || '')
    };
    return PRESETS[name];
  }

  // 先加载本机新增的厂商，再合并配置文件里的 providers；内置 6 家始终保留。
  (function loadProviderDefs() {
    var saved = readCustomProviders();
    Object.keys(saved).forEach(function (k) { try { addProvider(k, saved[k]); } catch (e) {} });
    var extra = window.COACH_AI_CONFIG && window.COACH_AI_CONFIG.providers;
    if (extra && typeof extra === 'object') {
      Object.keys(extra).forEach(function (k) { try { addProvider(k, extra[k]); } catch (e) {} });
    }
  })();

  var DEFAULTS = {
    enabled: false,
    mode: 'direct',        // direct：浏览器直连；proxy：走自己的后端
    provider: '',          // 空 = 未选择
    endpoint: '',
    model: '',             // 默认留空
    apiKey: '',            // 不要提交真实 Key
    proxyUrl: '',
    timeoutMs: 20000,
    temperature: 0.2,
    maxTokens: 1200
  };

  function clone(o) { return JSON.parse(JSON.stringify(o)); }

  function merge(base, patch) {
    var out = clone(base);
    if (patch && typeof patch === 'object') {
      Object.keys(patch).forEach(function (k) {
        if (patch[k] !== undefined && patch[k] !== null) out[k] = patch[k];
      });
    }
    return out;
  }

  function readOverride() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      var o = JSON.parse(raw);
      return o && typeof o === 'object' ? o : null;
    } catch (e) { return null; }
  }

  function writeOverride(o) {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(o)); } catch (e) { /* 隐私模式忽略 */ }
  }

  function presetOf(name) { return PRESETS[name] || null; }

  function getConfig() {
    var cfg = merge(DEFAULTS, window.COACH_AI_CONFIG);
    cfg = merge(cfg, readOverride());
    var p = presetOf(cfg.provider);
    if (p) {
      if (!cfg.endpoint) cfg.endpoint = p.endpoint;
      if (!cfg.model) cfg.model = p.model;
    }
    cfg.ready = isReady(cfg);
    cfg.providerLabel = p ? p.label : (cfg.provider || '自定义');
    return cfg;
  }

  function isReady(cfg) {
    if (!cfg || !cfg.enabled) return false;
    if (cfg.mode === 'proxy') return !!cfg.proxyUrl;
    return !!cfg.endpoint && !!cfg.model && !!cfg.apiKey;
  }

  function keyFingerprint(k) {
    var s = String(k || ''), h = 0;
    for (var i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
    return s.length + '.' + (h >>> 0).toString(36);
  }

  function configKey(cfg) {
    cfg = cfg || getConfig();
    return [cfg.enabled ? 1 : 0, cfg.mode, cfg.provider, cfg.endpoint, cfg.model, cfg.proxyUrl,
      cfg.mode === 'direct' ? keyFingerprint(cfg.apiKey) : ''].join('|');
  }

  function setConfig(patch) {
    var next = merge(readOverride() || {}, patch || {});
    // 只换 provider 且没有显式给 endpoint/model 时，清空旧值，让新厂商预设生效。
    if (patch && patch.provider && !('endpoint' in patch) && !('model' in patch)) {
      next.endpoint = '';
      next.model = '';
    }
    writeOverride(next);
    return getConfig();
  }

  function resetConfig() {
    try { localStorage.removeItem(STORAGE_KEY); } catch (e) { /* noop */ }
    return getConfig();
  }

  function err(code, message) {
    var e = new Error(message);
    e.code = code;
    return e;
  }

  var SYSTEM_PROMPT = [
    '你是一名教小学员游泳的教练，正在课后跟学员本人当面复盘。',
    '说话对象是小学 1-6 年级学员：用“你”，句子短、口语化、具体，不用术语堆砌，不训斥，也不空泛夸奖。',
    '必须遵守：',
    '1. 只能使用用户消息 payload 里给出的错误代号、实测值、阈值和标准统计；不得编造新的数值、阈值或结论。',
    '2. 每个 errorId 必须原样出现在输出里，不得新增、删除或改写。',
    '3. why 控制在 45 字以内：先说看到的现象，再说它带来什么影响；数字要融进句子里，不要罗列指标名和参数。',
    '4. drill.name 不超过 10 字；drill.steps 给 1-2 条，每条不超过 28 字，要带可执行的量（几组×多少米，或每天几分钟）；drill.cue 不超过 15 字，像教练顺口提醒的一句话。',
    '5. 不用“加油”“真棒”这类空话；不写英文、不写括号参数、不写 Markdown。',
    '6. 可以改写 payload.template 的模板文案，但技术含义不能变；整条建议要读起来像一段连贯的话，不像参数清单。',
    '7. 只输出 JSON，不要解释。格式：',
    '{"items":[{"errorId":"FR-XXXX-XXX","why":"...","drill":{"name":"...","steps":["..."],"cue":"..."}}]}'
  ].join('\n');

  function buildMessages(payload) {
    return [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: JSON.stringify(payload) }
    ];
  }

  function fetchWithTimeout(url, options, timeoutMs) {
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, timeoutMs || DEFAULTS.timeoutMs);
    if (ctrl) options.signal = ctrl.signal;
    return fetch(url, options).then(function (res) {
      clearTimeout(timer);
      if (!res.ok) {
        return res.text().then(function (t) {
          throw err('HTTP_' + res.status, 'HTTP ' + res.status + (t ? '：' + t.slice(0, 200) : ''));
        });
      }
      return res.text();
    }).catch(function (e) {
      clearTimeout(timer);
      if (e && e.name === 'AbortError') throw err('TIMEOUT', '调用超时（' + (timeoutMs || DEFAULTS.timeoutMs) + 'ms）');
      if (e && e.code) throw e;
      throw err('NETWORK', '网络请求失败（可能是 CORS、地址或网络不通）：' + (e && e.message ? e.message : e));
    });
  }

  function callDirect(cfg, messages) {
    return fetchWithTimeout(cfg.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + cfg.apiKey
      },
      body: JSON.stringify({
        model: cfg.model,
        messages: messages,
        temperature: cfg.temperature,
        max_tokens: cfg.maxTokens,
        stream: false
      })
    }, cfg.timeoutMs);
  }

  function callProxy(cfg, messages) {
    return fetchWithTimeout(cfg.proxyUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: cfg.provider,
        model: cfg.model,
        messages: messages,
        temperature: cfg.temperature,
        max_tokens: cfg.maxTokens
      })
    }, cfg.timeoutMs);
  }

  function extractText(raw) {
    if (!raw) return '';
    var json;
    try { json = JSON.parse(raw); } catch (e) { return raw; }
    if (typeof json === 'string') return json;
    if (json.content && typeof json.content === 'string') return json.content;
    if (json.text && typeof json.text === 'string') return json.text;
    var c = json.choices && json.choices[0];
    if (c) {
      if (c.message && typeof c.message.content === 'string') return c.message.content;
      if (typeof c.text === 'string') return c.text;
    }
    if (json.data) return extractText(JSON.stringify(json.data));
    return '';
  }

  function parseJsonText(text) {
    var t = String(text || '').trim();
    t = t.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    var i = t.indexOf('{'), j = t.lastIndexOf('}');
    if (i >= 0 && j > i) t = t.slice(i, j + 1);
    return JSON.parse(t);
  }

  function cleanText(v, max) {
    var s = v == null ? '' : String(v).replace(/\s+/g, ' ').trim();
    if (s.length <= max) return s;
    var head = s.slice(0, max);
    var cut = Math.max(head.lastIndexOf('。'), head.lastIndexOf('；'), head.lastIndexOf('，'));
    if (cut >= Math.floor(max * 0.5)) head = head.slice(0, cut);
    head = head.replace(/[，；、\s]+$/, '');
    return /[。！？]$/.test(head) ? head : head + '。';
  }

  function normalizeItems(obj, payload) {
    var arr = Array.isArray(obj) ? obj : (obj && (obj.items || obj.suggestions)) || [];
    var allowed = {};
    (payload.items || []).forEach(function (it) { if (it && it.errorId) allowed[it.errorId] = 1; });
    var out = {};
    arr.forEach(function (it) {
      if (!it || !allowed[it.errorId]) return;
      var d = it.drill || {};
      var why = cleanText(it.why || '', 70);
      var name = cleanText(d.name || '', 30);
      var steps = (Array.isArray(d.steps) ? d.steps : []).map(function (s) {
        return cleanText(s, 60);
      }).filter(Boolean).slice(0, 2);
      var cue = cleanText(d.cue || '', 30);
      if (!why || !name || !steps.length) return;
      out[it.errorId] = { why: why, drill: { name: name, steps: steps, cue: cue } };
    });
    if (!Object.keys(out).length) throw err('INVALID_RESPONSE', '模型返回中没有可用的 errorId / why / drill');
    return out;
  }

  function generate(payload) {
    var cfg = getConfig();
    if (!cfg.enabled) return Promise.reject(err('DISABLED', '大模型未启用'));
    if (cfg.mode === 'direct' && !cfg.apiKey) {
      return Promise.reject(err('MISSING_API_KEY', '未填写 API Key，未发起请求，继续使用模板'));
    }
    if (!isReady(cfg)) {
      return Promise.reject(err('NOT_CONFIGURED',
        cfg.mode === 'proxy' ? '缺少 proxyUrl' : '缺少 endpoint / model / apiKey'));
    }
    if (!payload || !payload.items || !payload.items.length) {
      return Promise.reject(err('EMPTY_PAYLOAD', '没有可生成的命中项'));
    }
    var started = Date.now();
    var call = cfg.mode === 'proxy' ? callProxy : callDirect;
    return call(cfg, buildMessages(payload)).then(function (raw) {
      var text = extractText(raw);
      if (!text) throw err('EMPTY_RESPONSE', '模型返回为空');
      var obj;
      try { obj = parseJsonText(text); }
      catch (e) { throw err('INVALID_JSON', '模型返回不是合法 JSON'); }
      return {
        ok: true, source: 'llm', items: normalizeItems(obj, payload),
        provider: cfg.provider || 'custom', providerLabel: cfg.providerLabel,
        model: cfg.model, latencyMs: Date.now() - started
      };
    });
  }

  /** 真实连通性测试：用当前（或传入的）配置发一次最小请求。
   *  没有 Key / 地址不完整时直接拒绝，不发起网络请求，不会伪造成成功。 */
  function test(patch) {
    var cfg = merge(getConfig(), patch || {});
    var p = presetOf(cfg.provider);
    if (p) {
      if (!cfg.endpoint) cfg.endpoint = p.endpoint;
      if (!cfg.model) cfg.model = p.model;
    }
    if (!cfg.enabled) return Promise.reject(err('DISABLED', '请先勾选「启用大模型」'));
    if (cfg.mode === 'direct' && !cfg.apiKey) {
      return Promise.reject(err('MISSING_API_KEY', '未填写 API Key，未发起请求'));
    }
    if (!isReady(cfg)) {
      return Promise.reject(err('NOT_CONFIGURED',
        cfg.mode === 'proxy' ? '缺少代理地址' : '缺少接口地址或模型'));
    }
    var started = Date.now();
    var messages = [
      { role: 'system', content: '你是连通性测试助手，只输出 JSON。' },
      { role: 'user', content: '只回复 {"ok":true}，不要解释。' }
    ];
    var call = cfg.mode === 'proxy' ? callProxy : callDirect;
    return call(cfg, messages).then(function (raw) {
      var text = extractText(raw);
      if (!text) throw err('EMPTY_RESPONSE', '模型返回为空');
      return {
        ok: true, latencyMs: Date.now() - started,
        provider: cfg.provider || 'custom', providerLabel: cfg.providerLabel,
        model: cfg.model, preview: text.slice(0, 160)
      };
    });
  }

  function listProviders() {
    return Object.keys(PRESETS).map(function (k) {
      return {
        id: k, label: PRESETS[k].label, endpoint: PRESETS[k].endpoint,
        model: PRESETS[k].model, note: PRESETS[k].note
      };
    });
  }

  function registerProvider(name, def) {
    var normalized = String(name || '').trim();
    if (['openai', 'deepseek', 'qwen', 'zhipu', 'moonshot', 'custom'].indexOf(normalized) >= 0) {
      throw new Error('内置厂商不能重复注册，请用新的 provider 名');
    }
    addProvider(normalized, def);
    var saved = readCustomProviders();
    saved[normalized] = PRESETS[normalized];
    writeCustomProviders(saved);
    if (window.COACH_AI) window.COACH_AI.presets = clone(PRESETS);
    return listProviders();
  }

  window.COACH_AI = {
    version: VERSION,
    presets: clone(PRESETS),
    defaults: clone(DEFAULTS),
    getConfig: getConfig,
    setConfig: setConfig,
    resetConfig: resetConfig,
    isReady: function () { return isReady(getConfig()); },
    configKey: configKey,
    generate: generate,
    test: test,
    listProviders: listProviders,
    registerProvider: registerProvider,
    buildMessages: buildMessages
  };
})();
