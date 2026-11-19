// QSW AI · 后台服务
// 侧边栏只有一个视图，后台只做一件事：让点击图标直接打开侧边栏。

const enableActionClick = () => {
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch((err) => console.warn('[QSW] setPanelBehavior 失败', err));
};

enableActionClick();

chrome.runtime.onInstalled.addListener(() => {
  enableActionClick();
});

chrome.runtime.onStartup.addListener(() => {
  enableActionClick();
});
