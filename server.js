const express = require("express");
const sharp = require("sharp");
const puppeteer = require("puppeteer");
const app = express();
app.use(express.json());

let browserPromise = puppeteer.launch({
  executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
  args: [
    "--no-sandbox",
    "--disable-setuid-sandbox",
    "--disable-dev-shm-usage",
    "--disable-gpu",
    "--no-first-run",
    "--disable-blink-features=AutomationControlled",
  ],
});

const VIEW_W = 1280, VIEW_H = 720;
const OUT_W = 768, OUT_H = 432;

// Map<userId, { page, cdp, prevRaw, ringBuffer, hasFull, lastActive }>
const sessions = new Map();

// Finds the tightest rectangle of pixels that changed since prevRaw
function computeDirtyPatch(prevBuf, currBuf, w, h) {
  if (!prevBuf || prevBuf.length !== currBuf.length) {
    return { x: 0, y: 0, w, h, data: currBuf.toString("base64") };
  }

  let minX = w, minY = h, maxX = -1, maxY = -1;
  // Scan in 4px strides for ultra-fast diffing on 0.1 CPU
  for (let y = 0; y < h; y += 2) {
    const rowOff = y * w * 4;
    for (let x = 0; x < w; x += 4) {
      const i = rowOff + x * 4;
      if (
        Math.abs(currBuf[i] - prevBuf[i]) > 6 ||
        Math.abs(currBuf[i + 1] - prevBuf[i + 1]) > 6 ||
        Math.abs(currBuf[i + 2] - prevBuf[i + 2]) > 6
      ) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX < 0) return null; // Identical frame — 0 bytes sent!

  // Pad bounding box by 6px to cover stride edges cleanly
  minX = Math.max(0, minX - 6);
  minY = Math.max(0, minY - 6);
  maxX = Math.min(w - 1, maxX + 6);
  maxY = Math.min(h - 1, maxY + 6);

  const pw = maxX - minX + 1;
  const ph = maxY - minY + 1;
  const patch = Buffer.allocUnsafe(pw * ph * 4);

  for (let row = 0; row < ph; row++) {
    const srcStart = ((minY + row) * w + minX) * 4;
    currBuf.copy(patch, row * pw * 4, srcStart, srcStart + pw * 4);
  }

  return { x: minX, y: minY, w: pw, h: ph, data: patch.toString("base64") };
}

async function pushFrame(session, rawRgba, forceFull = false) {
  const patch = forceFull
    ? { x: 0, y: 0, w: OUT_W, h: OUT_H, data: rawRgba.toString("base64") }
    : computeDirtyPatch(session.prevRaw, rawRgba, OUT_W, OUT_H);

  session.prevRaw = rawRgba;
  if (!patch) return;

  session.hasFull = true;
  session.ringBuffer.push(patch);
  if (session.ringBuffer.length > 8) session.ringBuffer.shift();
}

async function getSession(uid) {
  let s = sessions.get(uid);
  if (s && s.page && !s.page.isClosed()) {
    s.lastActive = Date.now();
    return s;
  }

  if (sessions.size >= 3) {
    let oldestUid = null, oldestTime = Infinity;
    for (const [k, v] of sessions.entries()) {
      if (v.lastActive < oldestTime) { oldestTime = v.lastActive; oldestUid = k; }
    }
    if (oldestUid) {
      const old = sessions.get(oldestUid);
      if (old && old.page && !old.page.isClosed()) await old.page.close().catch(() => {});
      sessions.delete(oldestUid);
    }
  }

  const browser = await browserPromise;
  const page = await browser.newPage();
  await page.setUserAgent(
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
  );
  await page.setViewport({ width: VIEW_W, height: VIEW_H });

  const cdp = await page.target().createCDPSession();
  const session = { page, cdp, prevRaw: null, ringBuffer: [], hasFull: false, lastActive: Date.now() };
  sessions.set(uid, session);

  await cdp.send("Page.startScreencast", {
    format: "jpeg",
    quality: 68,
    maxWidth: OUT_W,
    maxHeight: OUT_H,
    everyNthFrame: 1,
  });

  cdp.on("Page.screencastFrame", async (event) => {
    try {
      await cdp.send("Page.screencastFrameAck", { sessionId: event.sessionId });
      const rawRgba = await sharp(Buffer.from(event.data, "base64"))
        .resize(OUT_W, OUT_H, { fit: "fill" })
        .ensureAlpha()
        .raw()
        .toBuffer();

      await pushFrame(session, rawRgba, !session.hasFull);
    } catch (_) {}
  });

  await page.goto("https://google.com", { waitUntil: "domcontentloaded" }).catch(() => {});
  const jpgBuf = await page.screenshot({ type: "jpeg", quality: 68 });
  const rawRgba = await sharp(jpgBuf).resize(OUT_W, OUT_H, { fit: "fill" }).ensureAlpha().raw().toBuffer();
  await pushFrame(session, rawRgba, true);
  return session;
}

setInterval(async () => {
  const now = Date.now();
  for (const [uid, s] of sessions.entries()) {
    if (now - s.lastActive > 3 * 60 * 1000) {
      if (s.page && !s.page.isClosed()) await s.page.close().catch(() => {});
      sessions.delete(uid);
    }
  }
}, 30 * 1000);

app.get("/", (req, res) => res.send("Roblox Dirty-Rect Delta Stream Online"));

app.get("/frames", async (req, res) => {
  const uid = String(req.query.uid || "default");
  const full = req.query.full === "1";
  const s = await getSession(uid);

  if (full && s.prevRaw) {
    return res.json({
      w: OUT_W,
      h: OUT_H,
      url: s.page.url(),
      patches: [{ x: 0, y: 0, w: OUT_W, h: OUT_H, data: s.prevRaw.toString("base64") }],
    });
  }

  const batch = s.ringBuffer.splice(0, s.ringBuffer.length);
  res.json({ w: OUT_W, h: OUT_H, url: s.page.url(), patches: batch });
});

app.post("/input", async (req, res) => {
  try {
    const { uid = "default", action, url, x, y, deltaY, text, key } = req.body;
    const s = await getSession(String(uid));

    if (action === "goto" && url) await s.page.goto(url, { waitUntil: "domcontentloaded", timeout: 10000 }).catch(() => {});
    else if (action === "back") await s.page.goBack({ waitUntil: "domcontentloaded", timeout: 6000 }).catch(() => {});
    else if (action === "click" && typeof x === "number" && typeof y === "number") {
      const px = Math.round(x * VIEW_W), py = Math.round(y * VIEW_H);
      await s.page.mouse.move(px, py);
      await s.page.mouse.click(px, py);
    } else if (action === "scroll" && typeof deltaY === "number") await s.page.mouse.wheel({ deltaY });
    else if (action === "type" && typeof text === "string") await s.page.keyboard.type(text, { delay: 0 });
    else if (action === "key" && typeof key === "string") await s.page.keyboard.press(key);
    else if (action === "close") {
      if (s.page && !s.page.isClosed()) await s.page.close().catch(() => {});
      sessions.delete(String(uid));
    }

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 10000;
app.listen(PORT, () => console.log(`Dirty-Rect HD Stream running on port ${PORT}`));

});

const PORT = process.env.PORT || 10000;
app.listen(PORT, () => console.log(`HD Cloud Browser running on port ${PORT}`));
