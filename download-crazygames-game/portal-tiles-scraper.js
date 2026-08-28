/**
 * 在 CrazyGames 游戏页解析推荐区游戏瓦片（a[href^="/game/"]）。
 * 通过 chrome.scripting.executeScript({ func: scrapeCrazyGamesGameTiles }) 注入。
 * 返回结构与 Poki 版一致：{ pageUrl, currentSlug, tiles: [{ slug, title, iconUrl, portalUrl }] }。
 */
export function scrapeCrazyGamesGameTiles() {
  const tiles = [];
  const seen = new Set();

  const currentMatch = location.pathname.match(/\/game\/([^/?#]+)/i);
  const currentSlug = currentMatch ? decodeURIComponent(currentMatch[1]) : "";

  function addFromAnchor(a) {
    const href = a.getAttribute("href") || "";
    if (!/\/game\/[^/?#]+/.test(href)) return;
    const m = href.match(/\/game\/([^/?#]+)/i);
    if (!m) return;
    const slug = decodeURIComponent(m[1]);
    if (!slug || seen.has(slug)) return;

    const img = a.querySelector("img");
    let iconUrl = img?.currentSrc || img?.src || img?.getAttribute("data-src") || "";
    if (iconUrl.startsWith("//")) iconUrl = `https:${iconUrl}`;

    let title = "";
    const titleEl = a.querySelector(
      '[class*="title"], [class*="name"], .game-title'
    );
    if (titleEl) title = String(titleEl.textContent || "").trim();
    if (!title) title = String(img?.alt || slug).trim();

    let portalUrl = href;
    try {
      portalUrl = href.startsWith("http")
        ? href
        : new URL(href, location.origin).href;
    } catch {
      portalUrl = `${location.origin}/game/${slug}`;
    }

    tiles.push({ slug, title, iconUrl, portalUrl });
    seen.add(slug);
  }

  const selectors = [
    'a[href^="/game/"]',
    'a[class*="gameCard"][href*="/game/"]',
    'a[class*="tile"][href*="/game/"]'
  ];
  for (const sel of selectors) {
    document.querySelectorAll(sel).forEach(addFromAnchor);
  }

  if (tiles.length === 0) {
    document.querySelectorAll('a[href*="/game/"]').forEach((a) => {
      if (a.querySelector("img")) addFromAnchor(a);
    });
  }

  return {
    pageUrl: location.href,
    currentSlug,
    tiles
  };
}
