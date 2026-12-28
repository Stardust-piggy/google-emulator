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
const OUT_W = 640, OUT_H = 360; // Crisp 16:9 360p — 44% lighter than 480p for high FPS

// Map<userId, { page, cdp, ringBuffer, lastFrame, frameId, lastActive }>
const sessions = new Map();

async function getSession(uid) {
  let s = sessions.get(uid);
  if (s && s.page && !s.page.isClosed()) {
    s.lastActive = Date.now();
    return s;
  }

  // Keep max 3 active tabs on Render's free 512MB RAM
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
  const session = { page, cdp, ringBuffer: [], lastFrame: null, frameId: 0, lastActive: Date.now() };
  sessions.set(uid, session);

  await cdp.send("Page.startScreencast", {
    format: "jpeg",
    quality: 62,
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

      session.frameId += 1;
      const frameObj = { id: session.frameId, data: rawRgba.toString("base64") };
      session.lastFrame = frameObj;
      session.ringBuffer.push(frameObj);
      if (session.ringBuffer.length > 6) session.ringBuffer.shift(); // keep newest 6 frames
    } catch (_) {}
  });

  await page.goto("https://google.com", { waitUntil: "domcontentloaded" }).catch(() => {});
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

app.get("/", (req, res) => res.send("Roblox Cloud Browser Batch Stream Online"));

// Returns up to 6 queued frames in ONE HTTP call
app.get("/frames", async (req, res) => {
  const uid = String(req.query.uid || "default");
  const s = await getSession(uid);

  if (!s.lastFrame) {
    try {
      const jpgBuf = await s.page.screenshot({ type: "jpeg", quality: 62 });
      const rawRgba = await sharp(jpgBuf).resize(OUT_W, OUT_H, { fit: "fill" }).ensureAlpha().raw().toBuffer();
      s.frameId += 1;
      const initial = { id: s.frameId, data: rawRgba.toString("base64") };
      s.lastFrame = initial;
      return res.json({ w: OUT_W, h: OUT_H, url: s.page.url(), frames: [initial] });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  const batch = s.ringBuffer.splice(0, s.ringBuffer.length);
  res.json({ w: OUT_W, h: OUT_H, url: s.page.url(), frames: batch });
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
    else if (action === "type" && typeof text === "string") await s.page.keyboard.type(text, { delay: 10 });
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
app.listen(PORT, () => console.log(`Batch Stream Cloud Browser running on port ${PORT}`));

