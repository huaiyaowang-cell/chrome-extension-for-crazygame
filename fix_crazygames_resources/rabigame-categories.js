/**
 * Rabigame 官方分类 API
 * GET https://api.rabigame.fun/api/v1/categories
 * Response: { status: { code, message }, data: { categoryList: string[] } }
 */
(function (global) {
  const RABIGAME_CATEGORIES_URL = "https://api.rabigame.fun/api/v1/categories";
  const CACHE_MS = 10 * 60 * 1000;

  /** @type {string[] | null} */
  let cachedList = null;
  /** @type {number} */
  let cachedAt = 0;

  function parseCategoryResponse(json) {
    const code = json?.status?.code;
    if (code !== 0 && code !== "0") {
      throw new Error(json?.status?.message || `分类 API 错误 code=${code}`);
    }
    const list = json?.data?.categoryList;
    if (!Array.isArray(list)) {
      throw new Error("分类 API 返回格式异常（缺少 data.categoryList）");
    }
    return [...new Set(list.map((c) => String(c).trim()).filter(Boolean))].sort(
      (a, b) => a.localeCompare(b, undefined, { sensitivity: "base" })
    );
  }

  async function fetchRabigameCategories(options = {}) {
    const force = !!options.force;
    if (
      !force &&
      cachedList &&
      cachedList.length &&
      Date.now() - cachedAt < CACHE_MS
    ) {
      return cachedList;
    }
    const res = await fetch(RABIGAME_CATEGORIES_URL);
    let json = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    if (!res.ok) {
      throw new Error(
        (json && json.status && json.status.message) ||
          `分类 API HTTP ${res.status}`
      );
    }
    cachedList = parseCategoryResponse(json);
    cachedAt = Date.now();
    return cachedList;
  }

  /**
   * @param {HTMLSelectElement | null} selectEl
   * @param {string[]} categories
   * @param {{ selected?: string, includeEmpty?: boolean, emptyLabel?: string }} [opts]
   */
  function fillCategorySelect(selectEl, categories, opts = {}) {
    if (!selectEl) return;
    const prev = selectEl.value;
    const includeEmpty = opts.includeEmpty !== false;
    const emptyLabel = opts.emptyLabel || "（清除分类）";
    let html = "";
    if (includeEmpty) {
      html += `<option value="">${escapeHtml(emptyLabel)}</option>`;
    }
    for (const c of categories || []) {
      html += `<option value="${escapeAttr(c)}">${escapeHtml(c)}</option>`;
    }
    selectEl.innerHTML = html;
    const want = opts.selected != null ? opts.selected : prev;
    if ([...selectEl.options].some((o) => o.value === want)) {
      selectEl.value = want;
    } else if (includeEmpty) {
      selectEl.value = "";
    }
  }

  /**
   * @param {HTMLSelectElement | null} filterEl
   * @param {string[]} apiCategories
   * @param {string[]} [localCategories] 本地已有游戏的分类（可不在 API 列表中）
   */
  function fillCategoryFilterSelect(filterEl, apiCategories, localCategories = []) {
    if (!filterEl) return;
    const prev = filterEl.value || "all";
    const extra = new Set(localCategories.map((c) => String(c).trim()).filter(Boolean));
    for (const c of apiCategories || []) extra.delete(c);
    const extras = [...extra].sort((a, b) =>
      a.localeCompare(b, undefined, { sensitivity: "base" })
    );

    let html =
      '<option value="all">全部</option>' +
      '<option value="uncategorized">未分类</option>';
    for (const c of apiCategories || []) {
      html += `<option value="${escapeAttr(c)}">${escapeHtml(c)}</option>`;
    }
    for (const c of extras) {
      html += `<option value="${escapeAttr(c)}">${escapeHtml(c)}（本地）</option>`;
    }
    filterEl.innerHTML = html;
    if ([...filterEl.options].some((o) => o.value === prev)) {
      filterEl.value = prev;
    } else {
      filterEl.value = "all";
    }
  }

  function escapeHtml(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function escapeAttr(s) {
    return escapeHtml(s).replace(/'/g, "&#39;");
  }

  global.RabigameCategories = {
    URL: RABIGAME_CATEGORIES_URL,
    fetch: fetchRabigameCategories,
    fillSelect: fillCategorySelect,
    fillFilter: fillCategoryFilterSelect,
    clearCache() {
      cachedList = null;
      cachedAt = 0;
    }
  };
})(typeof globalThis !== "undefined" ? globalThis : window);
