// Běží na gemini.google.com – vloží text/obrázek do políčka a případně odešle.
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitFor(fn, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const el = fn();
    if (el) return el;
    await sleep(250);
  }
  return null;
}

const findInput = () =>
  document.querySelector('rich-textarea .ql-editor[contenteditable="true"]') ||
  document.querySelector('div[contenteditable="true"][role="textbox"]') ||
  document.querySelector('div[contenteditable="true"]');

const findSend = () =>
  document.querySelector('button.send-button:not([disabled])') ||
  document.querySelector('button[aria-label*="Odeslat"]:not([disabled])') ||
  document.querySelector('button[aria-label*="Send"]:not([disabled])');

// Spočítá aktuálně zobrazené náhledy příloh v Gemini.
const countPreviews = () =>
  document.querySelectorAll(
    'uploader-file-preview, [class*="file-preview"], [data-test-id*="file-preview"], .attachment-preview, img[src^="blob:"]'
  ).length;

async function waitForPreviewIncrease(before, timeout = 2000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (countPreviews() > before) return true;
    await sleep(150);
  }
  return false;
}

// Vloží soubor do Gemini (vyzkouší postupně paste -> drop -> input[type="file"], ale zastaví hned, jakmile se příloha objeví).
async function pasteFile(file) {
  const input = await waitFor(findInput);
  if (!input) return false;
  const before = countPreviews();
  input.focus();

  const makeDt = () => {
    const dt = new DataTransfer();
    dt.items.add(file);
    return dt;
  };

  // 1) Simulace Ctrl+V (paste) – počkej až 2 s, jestli se náhled objeví
  input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: makeDt(), bubbles: true, cancelable: true, composed: true }));
  if (await waitForPreviewIncrease(before, 2000)) return true;

  // 2) Simulace přetažení souboru (drag & drop) na vstupní pole – počkej až 2 s
  const dropZone = input.closest("input-area-v2, .input-area, .text-input-field, rich-textarea") || input;
  for (const type of ["dragenter", "dragover", "drop"]) {
    dropZone.dispatchEvent(new DragEvent(type, { dataTransfer: makeDt(), bubbles: true, cancelable: true, composed: true }));
  }
  if (await waitForPreviewIncrease(before, 2000)) return true;

  // 3) Přímé vložení do <input type="file">
  let fileInput = [...document.querySelectorAll('input[type="file"]')]
    .find(i => !i.accept || i.accept.includes("image") || i.accept.includes("*"));
  if (!fileInput) {
    const uploadBtn = document.querySelector(
      'button[aria-label*="Nahrávání"], button[aria-label*="Upload"], button[aria-label*="Přidat"], button.upload-card-button'
    );
    if (uploadBtn) {
      uploadBtn.click();
      await sleep(300);
      fileInput = [...document.querySelectorAll('input[type="file"]')]
        .find(i => !i.accept || i.accept.includes("image") || i.accept.includes("*"));
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    }
  }
  if (fileInput) {
    fileInput.addEventListener("click", e => e.preventDefault(), { once: true });
    fileInput.files = makeDt().files;
    fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    fileInput.dispatchEvent(new Event("input", { bubbles: true }));
    await waitForPreviewIncrease(before, 2000);
    return true;
  }
  return false;
}

const hasUploadingAttachment = () =>
  !!document.querySelector(
    'uploader-file-preview [aria-busy="true"], uploader-file-preview mat-progress-spinner, uploader-file-preview [role="progressbar"], .file-preview-container mat-progress-spinner'
  );

async function waitForUpload(timeout = 20000) {
  await sleep(800);
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (!hasUploadingAttachment() && findSend()) return;
    await sleep(300);
  }
}

let lastJobId = null;
let fillChain = Promise.resolve();

function fill(job) {
  if (!job) return Promise.resolve();
  if (job.id && job.id === lastJobId) return Promise.resolve();
  if (job.id) lastJobId = job.id;
  fillChain = fillChain.then(() => doFill(job)).catch(e => console.error("fill", e));
  return fillChain;
}

async function doFill(job) {
  const images = job.images || (job.image ? [job.image] : []);
  for (let i = 0; i < images.length; i++) {
    const img = images[i];
    const blob = await (await fetch(img.dataUrl)).blob();
    const ext = (img.type.split("/")[1] || "png").split("+")[0];
    await pasteFile(new File([blob], `obrazek${i + 1}.${ext}`, { type: img.type }));
    await sleep(800); // nech Gemini obrázek nahrát, než vložíš další
  }
  if (job.text) {
    const input = await waitFor(findInput);
    if (!input) return;
    input.focus();
    // Vymaž předchozí rozepsaný text v políčku, aby se tam nezdvojoval
    document.execCommand("selectAll", false);
    document.execCommand("insertText", false, job.text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }
  if (job.submit) {
    if (images.length) await waitForUpload();
    const btn = await waitFor(findSend, images.length ? 30000 : 5000);
    if (btn) btn.click();
  }
}

chrome.runtime.onMessage.addListener(msg => {
  if (msg.type === "fill") fill(msg.job);
});
chrome.runtime.sendMessage({ type: "ready" }, job => {
  if (chrome.runtime.lastError) return;
  fill(job);
});