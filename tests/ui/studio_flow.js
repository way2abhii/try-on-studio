// Browser test of the AI studio, clicking like a shopper. Needs the stand-in
// server running (see README.md in this folder). Every check prints PASS or
// FAIL; any FAIL makes the exit code 1. Screenshots go to tests/ui/out/.
//   node studio_flow.js [base] [personPhoto]
const fs = require("fs");
const path = require("path");
const puppeteer = require("puppeteer-core");

const base = process.argv[2] || "http://127.0.0.1:8781";
const photo = path.resolve(process.argv[3] || path.join(__dirname, "..", "..", "docs", "evaluation", "inputs", "person3.png"));
const outDir = path.join(__dirname, "out");
const chrome = process.env.CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(name, ok, detail = "") {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

// Runs inside the page: a pretend camera that shows the test photo, or one that is refused.
function fakeCamera(src, deny) {
  if (deny) {
    navigator.mediaDevices.getUserMedia = async () => { throw new DOMException("denied", "NotAllowedError"); };
    return;
  }
  const img = new Image(); img.src = src;
  const fake = document.createElement("canvas"); fake.width = 1280; fake.height = 720;
  const g = fake.getContext("2d");
  const paint = () => {
    if (img.complete && img.naturalWidth) {
      g.fillStyle = "#cfcac2"; g.fillRect(0, 0, 1280, 720);
      const s = Math.min(1280 / img.naturalWidth, 720 / img.naturalHeight);
      g.drawImage(img, (1280 - img.naturalWidth * s) / 2, (720 - img.naturalHeight * s) / 2, img.naturalWidth * s, img.naturalHeight * s);
    }
    requestAnimationFrame(paint);
  };
  paint();
  navigator.mediaDevices.getUserMedia = async () => fake.captureStream(30);
}

(async () => {
  fs.mkdirSync(outDir, { recursive: true });
  const photoUrl = "data:image/png;base64," + fs.readFileSync(photo).toString("base64");
  const browser = await puppeteer.launch({ executablePath: chrome, headless: "new", defaultViewport: { width: 1440, height: 900 } });
  const problems = [];
  const jobIds = [];
  async function newPage(deny = false) {
    const page = await browser.newPage();
    page.on("pageerror", (e) => problems.push(e.message));
    page.on("console", (m) => { if (m.type() === "error" && !/404|409|XNNPACK/.test(m.text())) problems.push(m.text()); });
    page.on("response", async (r) => {
      if (r.url().endsWith("/api/tryon/generate") && r.status() === 202) jobIds.push((await r.json()).id);
    });
    await page.evaluateOnNewDocument(fakeCamera, photoUrl, deny);
    return page;
  }
  const page = await newPage();
  const shot = (name, p = page) => p.screenshot({ path: path.join(outDir, `${name}.png`) });
  const text = (sel, p = page) => p.$eval(sel, (e) => e.textContent.trim());
  const visible = (sel, p = page) => p.$eval(sel, (e) => !e.hidden);
  const disabled = () => page.$eval("#generate", (b) => b.disabled);
  const phase = () => page.$eval("#studio-state", (e) => e.dataset.phase);
  const until = (fn, arg, ms = 20000) => page.waitForFunction(fn, { timeout: ms }, arg);
  const paneShown = (name) => until((n) => !document.getElementById(`pane-${n}`).hidden, name);
  const serverStatus = (id) => page.evaluate((i) => fetch(`/api/tryon/jobs/${i}`).then((r) => r.status), id);

  await page.goto(`${base}/#/product/check-blue`, { waitUntil: "load" });
  await wait(800);
  check("product page offers AI try-on", await visible("#ai-box"));
  check("live button is labelled as a drawing", (await text("#detail .try")).includes("drawn preview"));
  await shot("1-product");

  await page.click("#ai-open");
  await until(() => document.querySelector("#provider option"));
  check("studio starts waiting, Generate locked", (await phase()) === "waiting" && (await disabled()));
  await (await page.$("#person-file")).uploadFile(photo);
  await paneShown("photo");
  check("after upload: ready, but locked until consent", (await phase()) === "ready" && (await disabled()),
    await text("#generate-hint"));
  await page.click("#consent");
  check("consent unlocks Generate", !(await disabled()));
  await shot("2-ready");

  await page.click("#generate");
  await paneShown("working");
  check("progress has no made-up percentage", await page.$eval("#work-bar", (b) => b.classList.contains("indeterminate")));
  await shot("3-working");
  await paneShown("result");
  check("result shown", (await phase()) === "completed");
  check("download is the copy in this tab", (await page.$eval("#result-download", (a) => a.href)).startsWith("blob:"));
  check("server copy deleted after the result arrived", (await serverStatus(jobIds.at(-1))) === 404);
  await page.$eval("#cmp-range", (r) => { r.value = 28; r.dispatchEvent(new Event("input")); });
  check("slider moves the split", (await page.$eval("#compare", (c) => c.style.getPropertyValue("--split"))) === "28%");
  await shot("4-result");
  await page.click("#result-side");
  check("side-by-side view", await page.$eval("#compare", (c) => c.classList.contains("side")));
  await page.click("#result-side");

  await page.select("#garment-product", "blue-oxford");
  check("drawn product is explained", (await text("#garment-note")).includes("drawn picture"));
  await page.click("#generate");
  await paneShown("working");
  await paneShown("result");
  check("another garment without restarting", (await page.$$eval("#recent-list button", (b) => b.length)) === 2);

  await page.select("#provider", "not-ready");
  check("missing API key is reported, not hidden", (await disabled()) && (await text("#generate-hint")).includes("FASHN_API_KEY"));
  await shot("5-not-ready");

  await page.select("#provider", "stand-in-fail");
  check("changing the model clears consent", !(await page.$eval("#consent", (c) => c.checked)));
  await page.click("#consent");
  await page.click("#generate");
  await paneShown("failed");
  check("failure is shown with its message", (await text("#fail-message")) === "Stand-in failure for the UI test.");
  check("failed job deleted from server", (await serverStatus(jobIds.at(-1))) === 404);
  await shot("6-failed");

  await page.select("#provider", "stand-in");
  await page.click("#consent");
  await page.click("#generate");
  await paneShown("working");
  await wait(600);
  const cancelled = jobIds.at(-1);
  await page.click("#work-cancel");
  await wait(600);
  check("cancel returns to ready and deletes the job", (await phase()) === "ready" && (await serverStatus(cancelled)) === 404);

  await page.click("#person-camera");
  await paneShown("camera");
  await until(() => document.querySelector("#cam-status").dataset.kind === "ok", null, 60000);
  check("camera checks the position", (await text("#cam-status")).startsWith("Good position"));
  await shot("7-camera");
  await page.click("#cam-shoot");
  await paneShown("photo");
  check("captured photo is used", (await text("#person-preview .tag")) === "From camera");
  check("camera is off after the photo", await page.$eval("#studio-video",
    (v) => !v.srcObject || v.srcObject.getTracks().every((t) => t.readyState === "ended")));

  await page.click("#studio-close");
  await page.goto(`${base}/#/product/blue-oxford`, { waitUntil: "load" });
  await wait(500);
  await page.click("#detail .try");
  await page.waitForFunction(() => document.querySelector("#status").dataset.kind === "ok", { timeout: 60000 });
  check("live room says it is a drawing", (await text(".fitting .chip.live")).includes("drawing, not AI"));
  await page.click("#fit-ai");
  await paneShown("photo");
  check("'Make an AI photo' opens the studio with that photo",
    (await page.$eval("#studio", (d) => d.open)) && !(await page.$eval("#fitting", (d) => d.open))
    && (await page.$eval("#garment-product", (s) => s.value)) === "blue-oxford");

  await page.setViewport({ width: 390, height: 844 });
  await wait(400);
  await shot("8-mobile");
  await page.setViewport({ width: 1440, height: 900 });

  const denied = await newPage(true);
  await denied.goto(`${base}/#/product/check-blue`, { waitUntil: "load" });
  await wait(600);
  await denied.click("#ai-open");
  await denied.click("#person-camera");
  await denied.waitForFunction(() => document.querySelector("#cam-message").classList.contains("failed"), { timeout: 10000 });
  check("blocked camera is explained, upload offered",
    (await text("#cam-message-text", denied)).includes("blocked") && (await visible("#cam-upload", denied)));

  check("no errors on the page", problems.length === 0, problems.join(" | "));
  await browser.close();
  console.log(failures ? `${failures} check(s) failed` : "All checks passed");
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error("FAILED:", e.message); process.exit(1); });
