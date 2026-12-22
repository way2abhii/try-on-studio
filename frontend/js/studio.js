// The AI try-on studio. An AI model running on a GPU elsewhere (see
// backend/tryon/providers.py) makes a NEW photo of the shopper wearing the
// garment. Nothing in this file draws clothes. The live preview is a drawing
// (tryon.js + garment.js) and is always labelled as one.
import {
  cancelTryOn, deleteTryOn, getTryOnCapabilities, getTryOnJob, getTryOnResult, startTryOn,
} from "./api.js";
import { makeThumbnail } from "./garment.js";
import { createFittingRoom } from "./tryon.js";

const $ = (id) => document.getElementById(id);
const PICTURE_TYPES = ["image/jpeg", "image/png", "image/webp"];
const LARGEST_FILE = 25 * 1024 * 1024;   // refused before reading; we shrink the rest
const LONG_SIDE = 2048;
const POLL_MS = 1500;
const KEEP_RESULTS = 6;                   // recent results kept in this tab only
// Measured, not promised: one real run through this app (tests/smoke_real_tryon.py).
const MEASURED = { "fashn-vton": "In our test run this model took about 1½ minutes on the free GPU." };
const PANES = ["empty", "camera", "photo", "working", "result", "failed"];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clock = (seconds) => {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

/** Re-save a picture in the browser: smaller to upload, and hidden data such
 * as GPS location is dropped before anything is sent. */
async function resave(source, type) {
  const picture = source instanceof HTMLCanvasElement ? source : await createImageBitmap(source);
  const scale = Math.min(1, LONG_SIDE / Math.max(picture.width, picture.height));
  const canvas = element("canvas");
  canvas.width = Math.round(picture.width * scale);
  canvas.height = Math.round(picture.height * scale);
  const g = canvas.getContext("2d");
  if (type === "image/jpeg") { g.fillStyle = "#fff"; g.fillRect(0, 0, canvas.width, canvas.height); }
  g.drawImage(picture, 0, 0, canvas.width, canvas.height);
  picture.close?.();
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, type, 0.92));
  if (!blob) throw new Error("Could not read that picture.");
  return blob;
}

async function readPicture(file, what, keepTransparency) {
  if (!PICTURE_TYPES.includes(file.type)) throw new Error(`The ${what} must be a JPEG, PNG or WebP picture.`);
  if (file.size > LARGEST_FILE) throw new Error(`The ${what} is over 25 MB. Please choose a smaller one.`);
  try {
    return await resave(file, keepTransparency && file.type !== "image/jpeg" ? "image/png" : "image/jpeg");
  } catch {
    throw new Error(`The ${what} could not be read. Please try another file.`);
  }
}

export function createStudio({ getProducts, toast, cameraProblem }) {
  const dialog = $("studio");
  const s = {
    caps: null,
    providerId: null,
    person: null,      // { blob, url, from: "camera" | "upload" }
    product: null,     // the chosen catalog product, or null for an uploaded garment
    upload: null,      // { blob, url } an uploaded garment photo
    phase: "waiting",  // waiting | camera | ready | preparing | processing | completed | failed
    job: null,         // id of the job on the server while it runs
    run: 0,            // goes up to stop an older wait loop
    started: 0,
    shown: null,       // the result on screen
    results: [],       // recent results: they exist only in this tab
  };
  const camera = createFittingRoom({
    video: $("studio-video"), canvas: $("studio-canvas"), onStatus: cameraStatus, getGarment: () => null,
  });

  const provider = () => s.caps?.providers.find((p) => p.id === s.providerId) ?? null;
  const busy = () => s.phase === "preparing" || s.phase === "processing";
  const garmentName = () => s.product?.name ?? "your garment";

  function showPane(name) {
    for (const pane of PANES) $(`pane-${pane}`).hidden = pane !== name;
    $("result-bar").hidden = name !== "result";
    $("studio-state").textContent = {
      waiting: "Waiting for your photos", camera: "Camera", ready: "Ready to generate",
      preparing: "Preparing", processing: "Generating", completed: "Done", failed: "Failed",
    }[s.phase];
    $("studio-state").dataset.phase = s.phase;
  }

  /** Back to waiting or ready, depending on what has been chosen. */
  function idle() {
    s.phase = s.person && (s.product || s.upload) ? "ready" : "waiting";
    $("stage-person").src = s.person?.url ?? "";
    showPane(s.person ? "photo" : "empty");
    update();
  }

  function update() {
    const p = provider();
    let hint = "";
    if (!s.person) hint = "Add a photo of yourself first.";
    else if (!s.product && !s.upload) hint = "Choose a garment.";
    else if (!s.caps) hint = "Checking which AI models are available...";
    else if (!p) hint = "No AI model is set up on the server.";
    else if (!p.ready) hint = `${p.label} is not available: ${p.reason}`;
    else if (p.remote && !$("consent").checked) hint = "Tick the box above to agree to send the two photos.";
    $("generate").disabled = Boolean(hint) || busy() || s.phase === "camera";
    $("generate-text").textContent = s.phase === "completed" || s.phase === "failed"
      ? "Generate again" : "Generate AI try-on";
    $("generate-hint").textContent = busy() ? "Working on it. You can cancel at any time."
      : hint || MEASURED[p.id] || "How long it takes depends on the model and how busy its GPU is.";
    $("result-again").disabled = Boolean(hint);
  }

  // ---------- AI models ----------

  async function loadCapabilities() {
    try {
      s.caps = await getTryOnCapabilities();
    } catch (error) {
      s.caps = null;
      $("provider-info").textContent = `Could not ask the server about AI models: ${error.message}`;
      update();
      return;
    }
    if (!s.caps.providers.some((p) => p.id === s.providerId)) s.providerId = s.caps.default_provider;
    $("provider").replaceChildren(...s.caps.providers.map((p) => {
      const option = element("option", "", `${p.label}${p.ready ? "" : " (not available)"}`);
      option.value = p.id;
      return option;
    }));
    $("provider").value = s.providerId;
    describeProvider();
  }

  function describeProvider() {
    const p = provider();
    $("consent").checked = false;   // a new destination needs a new agreement
    if (!p) { update(); return; }
    $("provider-info").replaceChildren(
      element("span", `ready-dot ${p.ready ? "ok" : "bad"}`),
      `${p.ready ? "Ready" : "Not available"}: ${p.reason} `,
      element("br"), `${p.cost} `, element("br"), p.licence);
    $("consent-row").hidden = !p.remote;
    $("consent-text").textContent = `Send my photo and the garment photo for this try-on. ${p.where}`;
    update();
  }

  // ---------- your photo ----------

  function setPerson(blob, from, note = "") {
    if (s.person) URL.revokeObjectURL(s.person.url);
    s.person = { blob, url: URL.createObjectURL(blob), from };
    const img = element("img");
    img.src = s.person.url;
    img.alt = "Your photo";
    $("person-preview").replaceChildren(img, element("span", "tag", from === "camera" ? "From camera" : "Uploaded"));
    $("person-camera").lastChild.textContent = from === "camera" ? "Retake" : "Use camera";
    $("person-upload-text").textContent = "Choose another";
    $("stage-note").textContent = note;
    idle();
  }

  function cameraStatus(text, kind) {
    const waiting = kind === "starting" || kind === "loading" || kind === "error";
    $("cam-message").hidden = !(kind === "starting" || kind === "error");
    $("cam-message").classList.toggle("failed", kind === "error");
    $("cam-message-text").textContent = text;
    $("cam-upload").hidden = kind !== "error";
    $("cam-status").dataset.kind = kind;
    $("cam-status").textContent = kind === "starting" || kind === "error" ? "" : text;
    $("cam-shoot").disabled = waiting && kind !== "loading";
  }

  async function startCamera() {
    if (busy()) return;
    s.phase = "camera";
    showPane("camera");
    update();
    cameraStatus("Starting camera...", "starting");
    try {
      await camera.start();
    } catch (error) {
      camera.stop();
      cameraStatus(`${cameraProblem(error)} You can upload a photo instead.`, "error");
    }
  }

  function stopCamera() {
    camera.stop();
    $("countdown").hidden = true;
    clearInterval(countdownTimer);
  }

  let countdownTimer = 0;
  function shoot() {
    let left = 3;
    $("countdown").textContent = left;
    $("countdown").hidden = false;
    $("cam-shoot").disabled = true;
    clearInterval(countdownTimer);
    countdownTimer = setInterval(async () => {
      left -= 1;
      if (left > 0) { $("countdown").textContent = left; return; }
      clearInterval(countdownTimer);
      $("countdown").hidden = true;
      const shot = camera.capture();
      stopCamera();
      if (!shot) { idle(); toast("The camera stopped before the photo was taken."); return; }
      await usePhoto(shot);
    }, 1000);
  }

  /** A photo from a live camera: here, or from the live preview room. */
  async function usePhoto(shot) {
    const note = shot.positioned ? ""
      : shot.seen ? "Tip: results are best when your hips are in the photo too."
      : "We could not see a person clearly in this photo. The AI may not work well with it.";
    setPerson(await resave(shot.canvas, "image/jpeg"), "camera", note);
  }

  // ---------- garment ----------

  function fillProducts(chosen) {
    const products = getProducts().filter((p) => p.ai_category);
    const options = products.map((p) => {
      const option = element("option", "", p.name);
      option.value = p.id;
      return option;
    });
    if (s.upload) {
      const own = element("option", "", "Your uploaded garment photo");
      own.value = "__upload";
      options.unshift(own);
    }
    $("garment-product").replaceChildren(...options);
    if (chosen?.ai_category) s.product = chosen;
    else if (!s.product && !s.upload) s.product = products[0] ?? null;
    $("garment-product").value = s.product ? s.product.id : "__upload";
    showGarment();
  }

  function showGarment() {
    const preview = $("garment-preview");
    let picture;
    if (!s.product && !s.upload) {
      preview.replaceChildren();
      $("garment-note").textContent = "";
      return;
    }
    if (s.product && !s.product.image) {
      picture = makeThumbnail(s.product.color, s.product.style);
    } else {
      picture = element("img");
      picture.src = s.product ? s.product.image : s.upload.url;
      picture.alt = garmentName();
    }
    preview.replaceChildren(picture);
    if (s.product) {
      $("garment-category").value = s.product.ai_category;
      $("garment-photo-type").value = "flat-lay";
    }
    $("garment-note").textContent = s.product && !s.product.image
      ? "This item has no photo, so its drawn picture is sent. The AI turns it into real-looking fabric, but the details come from the drawing."
      : "";
  }

  async function drawnGarment(product) {
    const canvas = makeThumbnail(product.color, product.style);
    return new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
  }

  // ---------- making the photo ----------

  async function generate() {
    const p = provider();
    if ($("generate").disabled && !(s.phase === "completed" || s.phase === "failed")) return;
    if (!p?.ready || !s.person || (!s.product && !s.upload)) return;
    if (p.remote && !$("consent").checked) { $("consent").focus(); return; }
    const run = ++s.run;
    s.started = performance.now();
    showWorking({ status: "preparing", stage: "Uploading your photos", model: p.label });
    const form = new FormData();
    form.append("person", s.person.blob, "person.jpg");
    if (s.product) {
      form.append("product_id", s.product.id);
      if (!s.product.image) form.append("garment", await drawnGarment(s.product), "garment.png");
    } else {
      form.append("garment", s.upload.blob, "garment.png");
    }
    form.append("category", $("garment-category").value);
    form.append("photo_type", $("garment-photo-type").value);
    form.append("provider", p.id);
    form.append("consent", String($("consent").checked));
    let job;
    try {
      job = await startTryOn(form);
    } catch (error) {
      if (run === s.run) fail(error.message);
      return;
    }
    if (run !== s.run) { deleteTryOn(job.id).catch(() => {}); return; }
    s.job = job.id;
    follow(job, run);
  }

  async function follow(job, run) {
    const tick = setInterval(() => {
      if (run === s.run) $("work-time").textContent = `${clock((performance.now() - s.started) / 1000)} so far`;
    }, 1000);
    try {
      while (run === s.run) {
        showWorking(job);
        if (job.status === "completed") { await finish(job, run); return; }
        if (job.status === "failed") {
          deleteTryOn(job.id).catch(() => {});
          s.job = null;
          fail(job.error?.message ?? "The AI model could not make the photo.");
          return;
        }
        if (job.status === "cancelled") return;
        await sleep(POLL_MS);
        if (run !== s.run) return;
        job = await getTryOnJob(job.id);
      }
    } catch (error) {
      if (run === s.run) fail(error.message);
    } finally {
      clearInterval(tick);
    }
  }

  function showWorking(job) {
    s.phase = job.status === "processing" ? "processing" : "preparing";
    $("working-person").src = s.person.url;
    $("work-stage").textContent = job.stage;
    $("work-model").textContent = `${job.model} · ${garmentName()}`;
    const details = [];
    if (job.jobs_ahead) details.push(`${job.jobs_ahead} ahead of you on this shop's server`);
    if (job.queue_position != null) details.push(`Place in the GPU queue: ${job.queue_position + 1}`);
    if (job.eta_seconds != null) details.push(`about ${Math.round(job.eta_seconds)} s more (the GPU service's estimate)`);
    $("work-detail").textContent = details.join(" · ");
    const bar = $("work-bar");
    // A filled bar only when the model reports real progress; otherwise a moving stripe.
    const real = typeof job.progress === "number";
    bar.classList.toggle("indeterminate", !real);
    bar.firstElementChild.style.width = real ? `${Math.round(job.progress * 100)}%` : "";
    bar.setAttribute("aria-valuenow", real ? String(Math.round(job.progress * 100)) : "");
    if (!real) bar.removeAttribute("aria-valuenow");
    showPane("working");
    update();
  }

  async function finish(job, run) {
    let blob;
    try {
      blob = await getTryOnResult(job.result_url);
    } finally {
      // The only copy now lives in this tab; the server's copy goes at once.
      deleteTryOn(job.id).catch(() => {});
    }
    if (run !== s.run) return;
    s.job = null;
    const result = {
      before: URL.createObjectURL(s.person.blob), after: URL.createObjectURL(blob),
      label: garmentName(), model: job.model, seconds: Math.round(job.elapsed_seconds),
    };
    s.results.unshift(result);
    while (s.results.length > KEEP_RESULTS) {
      const old = s.results.pop();
      URL.revokeObjectURL(old.before);
      URL.revokeObjectURL(old.after);
    }
    showResult(result);
  }

  function showResult(result) {
    s.phase = "completed";
    s.shown = result;
    const after = $("cmp-after-img");
    after.onload = () => { $("compare").style.aspectRatio = `${after.naturalWidth} / ${after.naturalHeight}`; };
    after.src = result.after;
    after.alt = `AI-generated photo of you wearing ${result.label}`;
    $("cmp-before").src = result.before;
    $("cmp-range").value = 50;
    $("compare").style.setProperty("--split", "50%");
    $("result-download").href = result.after;
    $("result-download").download = `ai-try-on-${result.label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.png`;
    $("stage-note").textContent = `Made by the AI model ${result.model} in ${result.seconds} s. `
      + "It is already deleted from the shop's server and now exists only in this tab: download it to keep it. "
      + "AI pictures can get details wrong and do not prove fit.";
    showRecent();
    showPane("result");
    update();
  }

  function showRecent() {
    $("recent").hidden = s.results.length < 2;
    $("recent-list").replaceChildren(...s.results.map((result) => {
      const button = element("button", result === s.shown ? "active" : "");
      button.type = "button";
      button.title = result.label;
      const img = element("img");
      img.src = result.after;
      img.alt = `Result: ${result.label}`;
      button.append(img);
      button.onclick = () => { if (!busy()) showResult(result); };
      return button;
    }));
  }

  function fail(message) {
    s.phase = "failed";
    $("fail-message").textContent = message;
    $("fail-change").hidden = (s.caps?.providers.length ?? 0) < 2;
    showPane("failed");
    update();
  }

  function cancel() {
    const id = s.job;
    s.run += 1;
    s.job = null;
    if (id) cancelTryOn(id).catch(() => {}).finally(() => deleteTryOn(id).catch(() => {}));
    idle();
    toast("Cancelled. If the AI model had already started, its result is thrown away.");
  }

  function clearPhotos() {
    if (busy()) cancel();
    stopCamera();
    for (const result of s.results) { URL.revokeObjectURL(result.before); URL.revokeObjectURL(result.after); }
    s.results = [];
    s.shown = null;
    if (s.person) URL.revokeObjectURL(s.person.url);
    if (s.upload) URL.revokeObjectURL(s.upload.url);
    s.person = s.upload = null;
    $("person-preview").replaceChildren(element("p", "muted small", "Face the camera with your arms a little away from your body, in good light."));
    $("person-camera").lastChild.textContent = "Use camera";
    $("person-upload-text").textContent = "Upload photo";
    $("stage-note").textContent = "";
    fillProducts(null);
    showRecent();
    idle();
    toast("Your photos and results are cleared from this tab.");
  }

  // ---------- buttons ----------

  $("person-camera").onclick = startCamera;
  $("cam-shoot").onclick = shoot;
  $("cam-cancel").onclick = () => { stopCamera(); idle(); };
  $("cam-upload").onclick = () => $("person-file").click();
  $("person-file").onchange = async () => {
    const file = $("person-file").files[0];
    $("person-file").value = "";
    if (!file) return;
    stopCamera();
    try {
      setPerson(await readPicture(file, "photo of you", false), "upload");
    } catch (error) {
      toast(error.message);
      if (s.phase === "camera") idle();
    }
  };
  $("garment-file").onchange = async () => {
    const file = $("garment-file").files[0];
    $("garment-file").value = "";
    if (!file) return;
    try {
      const blob = await readPicture(file, "garment photo", true);
      if (s.upload) URL.revokeObjectURL(s.upload.url);
      s.upload = { blob, url: URL.createObjectURL(blob) };
      s.product = null;
      fillProducts(null);
      if (!busy() && s.phase !== "completed") idle(); else update();
    } catch (error) {
      toast(error.message);
    }
  };
  $("garment-product").onchange = () => {
    const id = $("garment-product").value;
    s.product = id === "__upload" ? null : getProducts().find((p) => p.id === id);
    showGarment();
    if (!busy() && s.phase !== "completed" && s.phase !== "camera") idle(); else update();
  };
  $("provider").onchange = () => { s.providerId = $("provider").value; describeProvider(); };
  $("consent").onchange = update;
  $("generate").onclick = generate;
  $("work-cancel").onclick = cancel;
  $("fail-retry").onclick = generate;
  $("fail-change").onclick = () => $("provider").focus();
  $("result-again").onclick = generate;
  $("result-other").onclick = () => { $("garment-product").focus(); };
  $("result-side").onclick = () => {
    const side = $("compare").classList.toggle("side");
    $("result-side").setAttribute("aria-pressed", String(side));
    $("result-side").textContent = side ? "Slider" : "Side by side";
  };
  $("cmp-range").oninput = () => $("compare").style.setProperty("--split", `${$("cmp-range").value}%`);
  $("studio-clear").onclick = clearPhotos;
  $("studio-close").onclick = () => dialog.close();
  dialog.addEventListener("close", () => {   // also the Esc key
    if (busy()) cancel();
    stopCamera();
    if (s.phase === "camera") idle();
  });

  async function open({ product = null, shot = null } = {}) {
    if (!dialog.open) dialog.showModal();
    fillProducts(product);
    if (shot) await usePhoto(shot);
    else if (!busy() && s.phase !== "completed") idle();
    await loadCapabilities();
  }

  return { open };
}
