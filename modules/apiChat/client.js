// QSW · 网络层
// 两条通道：
//   1) byok   —— 浏览器直连任意 OpenAI 兼容端点（用户自己的 Key）
//   2) member —— 请求你部署的会员网关，由网关持有上游 Key 并做权限/额度控制
// 扩展页面受 host_permissions 授权，跨域请求不受页面 CORS 限制。

export class ApiError extends Error {
  constructor(message, status, detail) {
    super(message);
    this.name = 'ApiError';
    this.status = status || 0;
    this.detail = detail || '';
  }
}

const trimSlash = (u) => String(u || '').trim().replace(/\/+$/, '');

// 允许用户填 https://api.x.com、https://api.x.com/v1、
// 或直接粘贴完整的 .../chat/completions
export function resolveEndpoint(cfg) {
  if (cfg.mode === 'member') {
    const base = trimSlash(cfg.proxyBase);
    if (!base) throw new ApiError('未填写会员网关地址', 0);
    if (/\/chat\/completions$/.test(base)) return base;
    if (/\/v\d+$/.test(base)) return base + '/chat/completions';
    return base + '/v1/chat/completions';
  }
  const base = trimSlash(cfg.baseUrl);
  if (!base) throw new ApiError('未填写 Base URL', 0);
  if (/\/chat\/completions$/.test(base)) return base;
  if (/\/v\d+$/.test(base)) return base + '/chat/completions';
  return base + '/v1/chat/completions';
}

export function authHeaders(cfg) {
  if (cfg.mode === 'member') {
    return {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + cfg.memberKey,
      'X-QSW-Client': '1.0.0'
    };
  }
  return {
    'Content-Type': 'application/json',
    Authorization: 'Bearer ' + cfg.apiKey
  };
}

function explainStatus(status, detail) {
  if (status === 401) return '认证失败（401）：Key 或会员码无效。';
  if (status === 402) return '额度不足（402）：会员额度已用尽，请续费。';
  if (status === 403) return '无权限（403）：会员未激活、已过期，或模型不在套餐内。';
  if (status === 404) return '接口不存在（404）：请检查 Base URL 是否包含 /v1。';
  if (status === 429) return '触发限流（429）：请求过于频繁。';
  if (status >= 500) return '服务端错误（' + status + '）：上游模型或网关异常。';
  return '请求失败（' + status + '）。' + (detail ? ' ' + detail : '');
}

// 读取 SSE 流：兼容 \r\n、多段 data、[DONE] 与 reasoning_content
export async function streamChat({ config, messages, signal, onDelta, onUsage }) {
  const url = resolveEndpoint(config);
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: authHeaders(config),
      body: JSON.stringify({
        model: config.model,
        messages,
        stream: true,
        temperature: 0.7
      }),
      signal
    });
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw new ApiError('网络请求未发出：' + (err.message || '未知错误'), 0);
  }

  if (!res.ok) {
    let detail = '';
    try {
      detail = (await res.text()).slice(0, 300);
    } catch (_) {}
    throw new ApiError(explainStatus(res.status, detail), res.status, detail);
  }

  const contentType = res.headers.get('content-type') || '';

  // 上游忽略 stream 参数时，退化为整体 JSON
  if (!contentType.includes('event-stream')) {
    const data = await res.json();
    const msg = data?.choices?.[0]?.message || {};
    const text = msg.content || '';
    if (text) onDelta(text, '');
    if (data?.usage) onUsage?.(data.usage);
    return { text };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let full = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).replace(/\r$/, '');
      buffer = buffer.slice(idx + 1);
      if (!line || line.startsWith(':')) continue;
      if (!line.startsWith('data:')) continue;

      const payload = line.slice(5).trim();
      if (payload === '[DONE]') continue;
      if (!payload) continue;

      let json;
      try {
        json = JSON.parse(payload);
      } catch (_) {
        continue;
      }

      if (json.error) {
        throw new ApiError(json.error.message || '上游返回错误', 0, JSON.stringify(json.error));
      }

      const delta = json.choices?.[0]?.delta || {};
      const think = delta.reasoning_content || '';
      const piece = delta.content || '';
      if (think || piece) {
        full += piece;
        onDelta(piece, think);
      }
      if (json.usage) onUsage?.(json.usage);
    }
  }

  return { text: full };
}

// 会员信息：GET {proxyBase}/v1/me
// 预期返回 { ok:true, tier:'pro', name:'', quota:{used,limit}, models:[] }
// 未实现该接口时返回 null，调用方降级处理。
export async function fetchEntitlement(config) {
  if (config.mode !== 'member' || !config.proxyBase || !config.memberKey) return null;
  const base = trimSlash(config.proxyBase);
  const url = (/\/v\d+$/.test(base) ? base : base + '/v1') + '/me';
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: authHeaders(config)
    });
    if (!res.ok) return { error: explainStatus(res.status) };
    return await res.json();
  } catch (_) {
    return null;
  }
}

// 拉取可用模型：两种模式都支持 /models
export async function fetchModels(config) {
  const base =
    config.mode === 'member' ? trimSlash(config.proxyBase) : trimSlash(config.baseUrl);
  if (!base) throw new ApiError('请先填写服务地址', 0);
  const url = (/\/v\d+$/.test(base) ? base : base + '/v1') + '/models';
  const res = await fetch(url, { method: 'GET', headers: authHeaders(config) });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new ApiError(explainStatus(res.status, detail.slice(0, 120)), res.status, detail);
  }
  const data = await res.json();
  const list = data?.data || data?.models || [];
  return list.map((m) => (typeof m === 'string' ? m : m.id)).filter(Boolean);
}
