/**
 * 记录用户点击扩展图标时所在的浏览器标签，供独立控制窗口后续操作使用。
 */

export const OPENER_TAB_STORAGE_KEY = "fixGameResources_openerTabId";

function isHttpTab(tab) {
  const url = (tab?.url || "").trim();
  return url.startsWith("http://") || url.startsWith("https://");
}

/** 在打开/聚焦控制面板之前调用（此时焦点仍在浏览器窗口） */
export async function captureAndStoreOpenerTab() {
  let tab = null;

  try {
    const [lastFocused] = await chrome.tabs.query({
      active: true,
      lastFocusedWindow: true
    });
    if (isHttpTab(lastFocused)) tab = lastFocused;
  } catch {
    /* ignore */
  }

  if (!tab) {
    try {
      const win = await chrome.windows.getLastFocused({ populate: true });
      if (win.type === "normal" && Array.isArray(win.tabs)) {
        tab = win.tabs.find((t) => t.active && isHttpTab(t)) || null;
      }
    } catch {
      /* ignore */
    }
  }

  if (tab?.id != null) {
    await chrome.storage.session.set({
      [OPENER_TAB_STORAGE_KEY]: tab.id,
      [`${OPENER_TAB_STORAGE_KEY}_url`]: tab.url || ""
    });
    return tab;
  }

  await chrome.storage.session.remove([
    OPENER_TAB_STORAGE_KEY,
    `${OPENER_TAB_STORAGE_KEY}_url`
  ]);
  return null;
}

/** 读取已登记标签；不存在或已关闭则返回 null */
export async function getStoredOpenerTab() {
  const data = await chrome.storage.session.get(OPENER_TAB_STORAGE_KEY);
  const tabId = data[OPENER_TAB_STORAGE_KEY];
  if (typeof tabId !== "number") return null;

  try {
    const tab = await chrome.tabs.get(tabId);
    if (isHttpTab(tab)) return tab;
  } catch {
    /* tab 已关闭 */
  }

  await chrome.storage.session.remove([
    OPENER_TAB_STORAGE_KEY,
    `${OPENER_TAB_STORAGE_KEY}_url`
  ]);
  return null;
}
