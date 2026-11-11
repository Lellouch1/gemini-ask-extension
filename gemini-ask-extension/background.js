const GEMINI_URL = "https://gemini.google.com/app";
const PANEL_WIDTH = 480;
const CTX = ["selection", "image"];
const MAX_IMAGES = 10;

// Najde obrázky, které jsou součástí označeného výběru na stránce.
async function imagesInSelection(tabId, frameId) {
  try {
    const [r] = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId || 0] },
      func: () => {
        const sel = getSelection();
        if (!sel || sel.isCollapsed) return [];
        const getSrc = img => {
          const raw = img.currentSrc || img.src || img.getAttribute("data-src") || img.getAttribute("data-lazy-src");
          if (!raw) return null;
          try { return new URL(raw, location.href).href; } catch (e) { return raw; }
        };
        const isBigEnough = el => {
          const w = el.naturalWidth || el.width || el.getBoundingClientRect().width;
          const h = el.naturalHeight || el.height || el.getBoundingClientRect().height;
          return w >= 24 && h >= 24;
        };
        const out = [];
        for (let i = 0; i < sel.rangeCount; i++) {
          const range = sel.getRangeAt(i);
          let root = range.commonAncestorContainer;
          if (root.nodeType !== 1) root = root.parentElement;
          if (!root) continue;
          const rRect = range.getBoundingClientRect();
          const imgs = root.tagName === "IMG" ? [root] : root.querySelectorAll("img");
          for (const img of imgs) {
            if (!isBigEnough(img)) continue;
            const iRect = img.getBoundingClientRect();
            const overlaps = rRect.width > 0 && rRect.height > 0 &&
              iRect.bottom >= rRect.top && iRect.top <= rRect.bottom &&
              iRect.right >= rRect.left && iRect.left <= rRect.right;
            if (range.intersectsNode(img) || sel.containsNode(img, true) || overlaps) {
              const src = getSrc(img);
              if (src) out.push(src);
            }
          }
          const canvases = root.tagName === "CANVAS" ? [root] : root.querySelectorAll("canvas");
          for (const c of canvases) {
            if (!isBigEnough(c)) continue;
            if (range.intersectsNode(c) || sel.containsNode(c, true)) {
              try { out.push(c.toDataURL("image/png")); } catch (e) {}
            }
          }
        }
        return [...new Set(out)];
      }
    });
    return (r && r.result) || [];
  } catch (e) { return []; }
}

async function downloadImage(url, tabId, frameId) {
  try {
    const blob = await (await fetch(url)).blob();
    if (blob.type.startsWith("image/")) {
      const dataUrl = await new Promise((res, rej) => {
        const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(blob);
      });
      return { dataUrl, type: blob.type };
    }
  } catch (e) { /* pokračuj na vykreslení přímo na stránce */ }
  // Záložní cesta pro blob: URL nebo obrázky vyžadující cookies/přihlášení stránky.
  if (tabId >= 0) {
    try {
      const [r] = await chrome.scripting.executeScript({
        target: { tabId, frameIds: [frameId || 0] },
        args: [url],
        func: async (src) => {
          const img = [...document.images].find(i => i.currentSrc === src || i.src === src);
          if (img && img.naturalWidth > 0) {
            try {
              const c = document.createElement("canvas");
              c.width = img.naturalWidth; c.height = img.naturalHeight;
              c.getContext("2d").drawImage(img, 0, 0);
              return { dataUrl: c.toDataURL("image/png"), type: "image/png" };
            } catch (e) { /* CORS canvas */ }
          }
          const b = await (await fetch(src, { credentials: "include" })).blob();
          const dataUrl = await new Promise((res, rej) => {
            const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = rej; fr.readAsDataURL(b);
          });
          return { dataUrl, type: b.type || "image/png" };
        }
      });
      if (r && r.result) return r.result;
    } catch (e) { console.warn("Obrázek se nepodařilo stáhnout", url, e); }
  }
  return null;
}

let pending = null; // úloha čekající na načtení stránky Gemini
let lock = Promise.resolve(); // zabrání souběžnému otevření dvou oken

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: "ask-gemini", title: "Zeptat se Gemini", contexts: CTX });
  });
});

async function workAreaFor(win) {
  const displays = await chrome.system.display.getInfo();
  const cx = (win.left ?? 0) + (win.width ?? 0) / 2, cy = (win.top ?? 0) + (win.height ?? 0) / 2;
  const d = displays.find(d => cx >= d.bounds.left && cx < d.bounds.left + d.bounds.width &&
                               cy >= d.bounds.top && cy < d.bounds.top + d.bounds.height) || displays[0];
  return d.workArea;
}

function openGemini(job) {
  lock = lock.then(() => doOpen(job)).catch(e => console.error("openGemini", e));
  return lock;
}

async function doOpen(job) {
  pending = job;
  const { geminiWindowId } = await chrome.storage.session.get("geminiWindowId");
  // Existující okno Gemini? Použij ho.
  if (geminiWindowId != null) {
    try {
      const w = await chrome.windows.get(geminiWindowId, { populate: true });
      const tab = w.tabs && w.tabs[0];
      if (tab) {
        await chrome.windows.update(w.id, { focused: true });
        if (job) {
          try {
            await chrome.tabs.sendMessage(tab.id, { type: "fill", job });
            pending = null;
          } catch (e) { /* content script ještě není připraven – vezme si pending sám */ }
        }
        return;
      }
    } catch (e) { /* okno už neexistuje */ }
  }
  // Zmenši aktuální okno doleva a Gemini dej vedle něj doprava.
  const cur = await chrome.windows.getLastFocused();
  const area = await workAreaFor(cur);
  await chrome.windows.update(cur.id, {
    state: "normal", left: area.left, top: area.top, width: area.width - PANEL_WIDTH, height: area.height
  });
  const w = await chrome.windows.create({
    url: GEMINI_URL, type: "popup", width: PANEL_WIDTH, height: area.height,
    left: area.left + area.width - PANEL_WIDTH, top: area.top
  });
  // Chrome občas nové okno otevře maximalizované – vynuť úzký panel vpravo.
  if (w.state !== "normal" || w.width > PANEL_WIDTH + 50) {
    await chrome.windows.update(w.id, { state: "normal" });
    await chrome.windows.update(w.id, {
      width: PANEL_WIDTH, height: area.height, left: area.left + area.width - PANEL_WIDTH, top: area.top
    });
  }
  await chrome.storage.session.set({ geminiWindowId: w.id, origId: cur.id });
}

// Po zavření okna Gemini zvětši původní okno na celou obrazovku.
chrome.windows.onRemoved.addListener(async id => {
  const { geminiWindowId, origId } = await chrome.storage.session.get(["geminiWindowId", "origId"]);
  if (id !== geminiWindowId) return;
  await chrome.storage.session.remove(["geminiWindowId", "origId"]);
  let target = origId;
  try { await chrome.windows.get(target); }
  catch (e) {
    try { target = (await chrome.windows.getLastFocused({ windowTypes: ["normal"] })).id; } catch (e2) { return; }
  }
  try { await chrome.windows.update(target, { state: "maximized" }); } catch (e) { /* nic */ }
});

chrome.action.onClicked.addListener(() => openGemini(null));

async function handleMenuClick(info, tab) {
  if (info.menuItemId !== "ask-gemini") return;
  const sel = (info.selectionText || "").trim();

  // Posbírej obrázky: ten, na který se kliklo, + všechny uvnitř označeného výběru.
  const urls = [];
  if (info.mediaType === "image" && info.srcUrl) urls.push(info.srcUrl);
  if (tab && tab.id >= 0) urls.push(...await imagesInSelection(tab.id, info.frameId));
  const unique = [...new Set(urls)].slice(0, MAX_IMAGES);
  const images = (await Promise.all(unique.map(u => downloadImage(u, tab && tab.id, info.frameId)))).filter(Boolean);
  const seen = new Set();
  const dedupImages = images.filter(img => {
    if (seen.has(img.dataUrl)) return false;
    seen.add(img.dataUrl);
    return true;
  });

  // Když jde jen o obrázek bez textu, neodesílej ho rovnou – uživatel dopíše otázku.
  const text = sel ? `pouze odpověd: "${sel}"` : "";

  openGemini({ id: `${Date.now()}-${Math.random()}`, text, submit: !!sel, images: dedupImages });
}
chrome.contextMenus.onClicked.addListener(handleMenuClick);

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "ready") {
    sendResponse(pending);
    pending = null;
  }
});
