/**
 * 点击扩展图标打开独立窗口（复用 popup.html），再次点击聚焦已有窗口。
 */

import { captureAndStoreOpenerTab } from "./opener-tab.js";

const PANEL_PATH = "popup.html";
const PANEL_URL = chrome.runtime.getURL(PANEL_PATH);
const STORAGE_KEY = "panelWindowId";

chrome.windows.onRemoved.addListener((windowId) => {
  void chrome.storage.session.get(STORAGE_KEY).then((data) => {
    if (data[STORAGE_KEY] === windowId) {
      void chrome.storage.session.remove(STORAGE_KEY);
    }
  });
});

chrome.action.onClicked.addListener(() => {
  void (async () => {
    await captureAndStoreOpenerTab();
    await openOrFocusPanelWindow();
  })();
});

async function openOrFocusPanelWindow() {
  const data = await chrome.storage.session.get(STORAGE_KEY);
  const existingId = data[STORAGE_KEY];
  if (typeof existingId === "number") {
    try {
      await chrome.windows.get(existingId);
      await chrome.windows.update(existingId, { focused: true, drawAttention: true });
      return;
    } catch {
      await chrome.storage.session.remove(STORAGE_KEY);
    }
  }

  const created = await chrome.windows.create({
    url: PANEL_URL,
    type: "popup",
    width: 1040,
    height: 870,
    focused: true
  });
  if (created?.id != null) {
    await chrome.storage.session.set({ [STORAGE_KEY]: created.id });
  }
}
