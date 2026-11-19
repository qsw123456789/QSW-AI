// QSW · 配置与本地存储
// 只负责读写，不做任何网络请求。

export const CONFIG_KEY = 'qswApiConfig';
export const HISTORY_KEY = 'qswChatHistory';

export const DEFAULT_CONFIG = {
  mode: 'byok',                 // 'byok' 自带 Key | 'member' 会员接入
  baseUrl: 'https://api.deepseek.com/v1',
  apiKey: '',
  model: 'deepseek-chat',
  proxyBase: 'http://127.0.0.1:8787',                // 会员网关地址，例如 https://api.yourdomain.com
  memberKey: '',                // 会员码
  attachPage: true,             // 是否默认附带当前网页正文
  pageControl: 'off',           // 'off' 关闭 | 'confirm' 每步确认 | 'auto' 全部允许
  maxContextChars: 20000,
  models: []                    // 最近一次拉取到的模型列表
};

const hasChromeStorage = () =>
  typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local;

function readLocal(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch (_) {
    return fallback;
  }
}

function writeLocal(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (_) {}
}

export function loadConfig() {
  return new Promise((resolve) => {
    if (!hasChromeStorage()) {
      resolve({ ...DEFAULT_CONFIG, ...readLocal(CONFIG_KEY, {}) });
      return;
    }
    chrome.storage.local.get([CONFIG_KEY], (res) => {
      const saved = res && res[CONFIG_KEY];
      resolve({ ...DEFAULT_CONFIG, ...(saved || {}) });
    });
  });
}

export function saveConfig(patch) {
  return loadConfig().then((current) => {
    const next = { ...current, ...patch };
    return new Promise((resolve) => {
      if (!hasChromeStorage()) {
        writeLocal(CONFIG_KEY, next);
        resolve(next);
        return;
      }
      chrome.storage.local.set({ [CONFIG_KEY]: next }, () => resolve(next));
    });
  });
}

export function loadHistory() {
  return new Promise((resolve) => {
    if (!hasChromeStorage()) {
      resolve(readLocal(HISTORY_KEY, []));
      return;
    }
    chrome.storage.local.get([HISTORY_KEY], (res) => {
      resolve((res && res[HISTORY_KEY]) || []);
    });
  });
}

export function saveHistory(messages) {
  const trimmed = messages.slice(-60);
  return new Promise((resolve) => {
    if (!hasChromeStorage()) {
      writeLocal(HISTORY_KEY, trimmed);
      resolve();
      return;
    }
    chrome.storage.local.set({ [HISTORY_KEY]: trimmed }, () => resolve());
  });
}

export function clearHistory() {
  return new Promise((resolve) => {
    if (!hasChromeStorage()) {
      writeLocal(HISTORY_KEY, []);
      resolve();
      return;
    }
    chrome.storage.local.remove([HISTORY_KEY], () => resolve());
  });
}

// 判断当前配置是否可以直接发请求
export function isConfigured(cfg) {
  if (!cfg) return false;
  if (cfg.mode === 'member') return !!(cfg.proxyBase && cfg.memberKey);
  return !!(cfg.baseUrl && cfg.apiKey);
}
