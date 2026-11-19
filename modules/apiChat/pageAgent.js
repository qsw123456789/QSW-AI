// QSW · 页面操作执行层
// 通过 chrome.scripting.executeScript 在「当前标签页的主文档」里执行动作。
// 约束（浏览器本身决定，无法绕过）：
//   1. 只能操作主文档 DOM，跨域 iframe 读不到也点不了
//   2. chrome:// / 扩展页 / 应用商店页面不可注入
//   3. 元素 id 每次扫描重新分配，页面重渲染后旧 id 立即失效

const MAX_ELEMENTS = 60;

// 侧边栏里 lastFocusedWindow 有时拿不到活动标签（Chrome 各版本行为不一致），
// 依次退化为 currentWindow、全量 active，最后返回 null。
export async function getActiveTab() {
  const queries = [
    { active: true, currentWindow: true },
    { active: true, lastFocusedWindow: true },
    { active: true }
  ];

  for (const q of queries) {
    try {
      const tabs = await chrome.tabs.query(q);
      const tab = (tabs || []).find((t) => t && typeof t.id === 'number');
      if (!tab) continue;
      const url = tab.url || tab.pendingUrl || '';
      const restricted =
        /^(chrome|edge|about|devtools|chrome-extension|chrome-untrusted|view-source|file):/i.test(url) ||
        /^https?:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/i.test(url);
      return { id: tab.id, url, title: tab.title || '', restricted };
    } catch (_) {
      // 换下一种查询方式
    }
  }
  return null;
}

export async function getActiveTabId() {
  const tab = await getActiveTab();
  return tab && !tab.restricted ? tab.id : null;
}

function scanInPage() {
  const sel = [
    'a[href]', 'button', 'input:not([type="hidden"])', 'textarea', 'select',
    '[role="button"]', '[role="link"]', '[role="tab"]', '[role="checkbox"]',
    '[contenteditable="true"]', '[onclick]', 'summary'
  ].join(',');

  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || cs.opacity === '0') return false;
    if (r.bottom < -2000 || r.top > 20000) return false;
    return true;
  };

  const label = (el) => {
    const raw = el.innerText || el.textContent || el.value
      || el.getAttribute('aria-label') || el.getAttribute('placeholder')
      || el.getAttribute('title') || el.getAttribute('name') || '';
    return String(raw).replace(/\s+/g, ' ').trim().slice(0, 48);
  };

  let seq = window.__qswSeq || 1;
  const elements = [];
  const nodes = document.querySelectorAll(sel);

  for (const el of nodes) {
    if (elements.length >= 60) break;
    if (el.disabled) continue;
    if (el.getAttribute('aria-hidden') === 'true') continue;
    if (!visible(el)) continue;
    // 复用已有 id：同一元素在页面生命周期内 id 保持稳定，
    // 避免每次扫描重排导致模型上一轮拿到的 id 失效。
    let id = el.getAttribute('data-qsw-id');
    if (!id) {
      id = String(seq++);
      el.setAttribute('data-qsw-id', id);
    }
    elements.push({
      id,
      tag: el.tagName.toLowerCase(),
      type: el.getAttribute('type') || el.getAttribute('role') || '',
      label: label(el)
    });
  }
  window.__qswSeq = seq;

  const main = document.querySelector('main') || document.querySelector('article') || document.body;
  const text = ((main && (main.innerText || main.textContent)) || '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, 2500);

  return {
    ok: true,
    url: location.href,
    title: document.title,
    elements,
    text,
    truncated: elements.length >= 60
  };
}

function clickInPage(id) {
  const el = document.querySelector('[data-qsw-id="' + id + '"]');
  if (!el) return { ok: false, message: '元素已失效，请重新扫描页面' };
  el.scrollIntoView({ block: 'center', behavior: 'instant' });
  const r = el.getBoundingClientRect();
  const opt = {
    bubbles: true, cancelable: true, view: window,
    clientX: r.left + r.width / 2, clientY: r.top + r.height / 2
  };
  try { el.dispatchEvent(new PointerEvent('pointerdown', opt)); } catch (_) {}
  el.dispatchEvent(new MouseEvent('mousedown', opt));
  el.focus?.();
  try { el.dispatchEvent(new PointerEvent('pointerup', opt)); } catch (_) {}
  el.dispatchEvent(new MouseEvent('mouseup', opt));
  if (typeof el.click === 'function') el.click();
  else el.dispatchEvent(new MouseEvent('click', opt));
  return { ok: true, message: '已点击「' + String(el.innerText || el.textContent || el.value || '').trim().slice(0, 30) + '」' };
}

function typeInPage(id, text) {
  const el = document.querySelector('[data-qsw-id="' + id + '"]');
  if (!el) return { ok: false, message: '元素已失效，请重新扫描页面' };
  el.scrollIntoView({ block: 'center', behavior: 'instant' });
  el.focus();
  let proto = null;
  if (el instanceof HTMLTextAreaElement) proto = HTMLTextAreaElement.prototype;
  else if (el instanceof HTMLInputElement) proto = HTMLInputElement.prototype;
  const setter = proto && Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter) setter.call(el, text);
  else if (el.isContentEditable) el.textContent = text;
  else el.value = text;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true, message: '已输入 ' + String(text).length + ' 个字符' };
}

function pressEnterInPage(id) {
  const el = document.querySelector('[data-qsw-id="' + id + '"]');
  if (!el) return { ok: false, message: '元素已失效，请重新扫描页面' };
  el.focus();
  const opt = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
  el.dispatchEvent(new KeyboardEvent('keydown', opt));
  el.dispatchEvent(new KeyboardEvent('keypress', opt));
  el.dispatchEvent(new KeyboardEvent('keyup', opt));
  if (typeof el.form?.requestSubmit === 'function') el.form.requestSubmit();
  return { ok: true, message: '已按下回车' };
}

function scrollInPage(direction, amount) {
  const dy = (direction === 'up' ? -1 : 1) * (Number(amount) || Math.round(window.innerHeight * 0.8));
  window.scrollBy({ top: dy, behavior: 'instant' });
  return {
    ok: true,
    message: '已向' + (direction === 'up' ? '上' : '下') + '滚动 ' + Math.abs(dy) + 'px',
    y: Math.round(window.scrollY)
  };
}

function highlightInPage(id) {
  const el = document.querySelector('[data-qsw-id="' + id + '"]');
  if (!el) return { ok: false, message: '元素已失效，请重新扫描页面' };
  el.scrollIntoView({ block: 'center', behavior: 'instant' });
  const prev = el.style.outline;
  el.style.outline = '2px solid #00ffaa';
  el.style.outlineOffset = '2px';
  setTimeout(() => { el.style.outline = prev; }, 2400);
  return { ok: true, message: '已高亮' };
}

async function inject(tabId, func, args) {
  const [res] = await chrome.scripting.executeScript({
    target: { tabId, allFrames: false },
    func,
    args: args || []
  });
  return res?.result;
}

export async function scanPage(tabId) {
  if (!tabId) return { ok: false, message: '没有可操作的活动标签页' };
  try {
    const r = await inject(tabId, scanInPage, []);
    return r || { ok: false, message: '扫描未返回结果' };
  } catch (err) {
    return { ok: false, message: '无法访问该页面：' + (err.message || '权限不足') };
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function runAction(tabId, action, opts = {}) {
  if (!action || !action.action) return { ok: false, message: '动作格式不正确' };

  // navigate 不依赖脚本注入：受限页（chrome://）也能用，此时改为新标签页打开
  const isNavigate = action.action === 'navigate';
  if (!tabId && !isNavigate) return { ok: false, message: '没有可操作的活动标签页' };

  let result;
  try {
    if (isNavigate) {
      const url = String(action.url || '');
      if (!/^https?:\/\//i.test(url)) return { ok: false, message: '只允许跳转到 http/https 地址' };

      if (opts.newTab || !tabId) {
        const created = await chrome.tabs.create({ url, active: true });
        await sleep(1400);
        result = { ok: true, message: '已在新标签页打开 ' + url, tabId: created && created.id };
      } else {
        await chrome.tabs.update(tabId, { url });
        await sleep(1400);
        result = { ok: true, message: '已跳转到 ' + url, tabId };
      }

      const scanAfter = result.tabId ? await scanPage(result.tabId) : null;
      return { ...result, scan: scanAfter };
    } else if (action.action === 'click') {
      result = await inject(tabId, clickInPage, [String(action.id)]);
    } else if (action.action === 'type') {
      result = await inject(tabId, typeInPage, [String(action.id), String(action.text ?? '')]);
    } else if (action.action === 'press_enter') {
      result = await inject(tabId, pressEnterInPage, [String(action.id)]);
    } else if (action.action === 'scroll') {
      result = await inject(tabId, scrollInPage, [action.direction || 'down', action.amount]);
    } else if (action.action === 'highlight') {
      result = await inject(tabId, highlightInPage, [String(action.id)]);
    } else {
      return { ok: false, message: '不支持的动作：' + action.action };
    }
  } catch (err) {
    result = { ok: false, message: '执行失败：' + (err.message || '未知错误') };
  }

  const scan = await scanPage(tabId);
  return { ...(result || { ok: false, message: '无返回' }), scan };
}
