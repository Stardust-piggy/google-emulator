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

const VIEW_W = 1024, VIEW_H = 576;
const HD_W = 640, HD_H = 360;
const FAST_W = 384, FAST_H = 216;

// Map<userId, { page, cdp, ringBuffer, lastFrame, frameId, lastActive, settleTimer }>
const sessions = new Map();

async function captureSharpFrame(session) {
  try {
    if (!session.page || session.page.isClosed()) return;
    const jpgBuf = await session.page.screenshot({ type: "jpeg", quality: 72 });
    const rawRgba = await sharp(jpgBuf).resize(HD_W, HD_H, { fit: "fill" }).ensureAlpha().raw().toBuffer();
    session.frameId += 1;
    const frameObj = { id: session.frameId, w: HD_W, h: HD_H, data: rawRgba.toString("base64") };
    session.lastFrame = frameObj;
    session.ringBuffer.push(frameObj);
    if (session.ringBuffer.length > 6) session.ringBuffer.shift();
  } catch (_) {}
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
  const session = { page, cdp, ringBuffer: [], lastFrame: null, frameId: 0, lastActive: Date.now(), settleTimer: null };
  sessions.set(uid, session);

  await cdp.send("Page.startScreencast", {
    format: "jpeg",
    quality: 45,
    maxWidth: FAST_W,
    maxHeight: FAST_H,
    everyNthFrame: 1,
  });

  cdp.on("Page.screencastFrame", async (event) => {
    try {
      await cdp.send("Page.screencastFrameAck", { sessionId: event.sessionId });
      const rawRgba = await sharp(Buffer.from(event.data, "base64"))
        .resize(FAST_W, FAST_H, { fit: "fill" })
        .ensureAlpha()
        .raw()
        .toBuffer();

      session.frameId += 1;
      const frameObj = { id: session.frameId, w: FAST_W, h: FAST_H, data: rawRgba.toString("base64") };
      session.lastFrame = frameObj;
      session.ringBuffer.push(frameObj);
      if (session.ringBuffer.length > 6) session.ringBuffer.shift();

      // Snap back to crisp 640x360 HD 350ms after motion/typing stops
      if (session.settleTimer) clearTimeout(session.settleTimer);
      session.settleTimer = setTimeout(() => captureSharpFrame(session), 350);
    } catch (_) {}
  });

  await page.goto("https://google.com", { waitUntil: "domcontentloaded" }).catch(() => {});
  await captureSharpFrame(session);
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

app.get("/", (req, res) => res.send("Roblox 6-Frame Batch Browser Online"));

// Bundles up to 6 queued frames into ONE HTTP response
app.get("/frames", async (req, res) => {
  const uid = String(req.query.uid || "default");
  const s = await getSession(uid);

  if (!s.lastFrame) await captureSharpFrame(s);
  const batch = s.ringBuffer.splice(0, s.ringBuffer.length);
  res.json({ url: s.page.url(), frames: batch });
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
app.listen(PORT, () => console.log(`6-Frame Batch Browser running on port ${PORT}`));
