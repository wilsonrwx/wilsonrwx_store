/* 大模型接入配置（示例，默认关闭）
 *
 * 这个文件只放“选择哪一个模型”的配置，不含调用逻辑；调用逻辑在 coach-ai.js。
 * 不填 provider / model / apiKey / proxyUrl 时，业务侧一律使用 coach-lib.js 模板版。
 *
 * 安全提示：
 *   - direct 模式由浏览器直连厂商，API Key 会出现在前端请求里，只适合本地演示；
 *   - 线上请把 mode 改为 'proxy'，由自己的后端保管 Key 并转发请求。
 */
window.COACH_AI_CONFIG = {
  enabled: false,

  // direct：浏览器直连 OpenAI 兼容接口；proxy：POST 到自己的后端
  mode: 'direct',

  // 可选：openai | deepseek | qwen | zhipu | moonshot | custom
  // 选择后，endpoint / model 留空会自动套用 coach-ai.js 里的厂商预设。
  provider: '',

  // provider 为空或 custom 时手动填写；OpenAI 兼容的 /v1/chat/completions 地址
  endpoint: '',

  // 模型名默认留空，由接入方选择
  model: '',

  // 不要在这里提交真实 Key；本地演示可临时填，或运行时用 COACH_AI.setConfig(...)
  apiKey: '',

  // proxy 模式：自己的后端地址（后端负责加 Key 并转发）
  proxyUrl: '',

  timeoutMs: 20000,
  temperature: 0.2,
  maxTokens: 1200

  // 新增厂商也可以直接写在这里，页面下拉框会自动出现（内置 6 家不用重复写）：
  // providers: {
  //   myllm: { label: '我的模型', endpoint: 'https://.../v1/chat/completions', model: 'model-name' }
  // }
};
