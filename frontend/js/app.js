// The shop: pages, bag, live preview, AI try-on studio and assistant.
import { getProducts, recommendSize, sendChat } from "./api.js";
import { makeThumbnail } from "./garment.js";
import { createStudio } from "./studio.js";
import { createFittingRoom, preloadTracker } from "./tryon.js";

const $ = (id) => document.getElementById(id);
const state = { products: [], product: null, size: "M", suggested: null, history: [], bag: [] };
const rupees = (n) => `Rs ${n.toLocaleString("en-IN")}`;
const CATEGORIES = { shirts: "Shirts", "t-shirts": "T-shirts", jackets: "Jackets", dresses: "Dresses", shoes: "Shoes" };

const room = createFittingRoom({
  video: $("video"),
  canvas: $("canvas"),
  onStatus: showStatus,
  getGarment: () => {
    // Bigger sizes draw slightly wider. Illustrative only.
    const { color, style, sizes } = state.product;
    return { color, style, looseness: 1 + (Object.keys(sizes).indexOf(state.size) - 1) * 0.06 };
  },
});

// AI try-on: a model on a GPU elsewhere makes a new photo (see studio.js).
const studio = createStudio({ getProducts: () => state.products, toast, cameraProblem });

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

// ---------- fitting room ----------

let lastStatus = "";
/**
 * kind: "starting" (no camera yet), "loading" (camera on, tracker loading),
 * "ok" (tracking), "warn" (cannot see you) or "error".
 */
function showStatus(text, kind = "ok") {
  if (lastStatus === kind + text) return;  // called every frame: only touch the page on a change
  lastStatus = kind + text;
  const waiting = kind === "starting" || kind === "loading" || kind === "error";
  $("loading").hidden = !waiting;
  $("loading").classList.toggle("over-video", kind === "loading");
  $("loading").classList.toggle("failed", kind === "error");
  $("loading-text").textContent = text;
  $("guide").hidden = kind !== "warn";
  $("status").dataset.kind = kind;
  $("status").textContent = waiting ? "" : text;
}

function cameraProblem(error) {
  if (error.name === "NotAllowedError") return "Camera access is blocked. Allow it from the camera icon in the address bar, then try again.";
  if (error.name === "NotFoundError") return "No camera was found on this device.";
  if (error.name === "NotReadableError") return "The camera is in use by another app. Close it and try again.";
  return `Could not start the camera: ${error.message}`;
}

async function openFittingRoom(product) {
  if (state.product?.id !== product.id) setProduct(product);
  updateFittingTitle();
  $("stand-in").hidden = !product.image;
  $("fit-ai").hidden = !product.ai_category;
  closeSnapshot();
  showStatus("Starting camera...", "starting");
  if (!$("fitting").open) $("fitting").showModal();
  try {
    await room.start();
  } catch (error) {
    room.stop();
    showStatus(cameraProblem(error), "error");
  }
}

/** Mode "capture and generate": one still photo, without the drawing, goes to the AI studio. */
function makeAiPhoto() {
  const shot = room.capture();
  if (!shot) { toast("The camera is not ready yet."); return; }
  const product = state.product;
  $("fitting").close();
  studio.open({ product, shot });
}

function updateFittingTitle() {
  if (!state.product) return;
  $("fitting-title").textContent = `${state.product.name} · size ${state.size}`;
  $("fit-add").textContent = `Add size ${state.size} to bag`;
}

let snapshotUrl = null;
function closeSnapshot() {
  $("snapshot").hidden = true;
  if (snapshotUrl) URL.revokeObjectURL(snapshotUrl);
  snapshotUrl = null;
}

/** Take a photo of the fitting room. It stays on this device unless the shopper saves it. */
function takePhoto() {
  const source = $("canvas");
  if (!source.width) return;
  const shot = document.createElement("canvas");
  shot.width = source.width; shot.height = source.height;
  const g = shot.getContext("2d");
  g.translate(shot.width, 0); g.scale(-1, 1);  // mirrored, as the shopper sees it
  g.drawImage(source, 0, 0);
  shot.toBlob((blob) => {
    if (!blob) return;
    closeSnapshot();
    snapshotUrl = URL.createObjectURL(blob);
    $("snap-image").src = snapshotUrl;
    $("snap-save").href = snapshotUrl;
    $("snapshot").hidden = false;
  }, "image/png");
}

// ---------- pictures ----------

const drawn = new Map();
function productImage(product) {
  if (!product.image) {
    // Drawing a garment takes a moment, so draw each one once and copy it.
    const key = product.color + product.style;
    if (!drawn.has(key)) drawn.set(key, makeThumbnail(product.color, product.style));
    const source = drawn.get(key);
    const copy = element("canvas");
    copy.width = source.width; copy.height = source.height;
    copy.getContext("2d").drawImage(source, 0, 0);
    copy.setAttribute("role", "img");
    copy.setAttribute("aria-label", product.name);
    return copy;
  }
  const img = element("img");
  img.src = product.image;
  img.alt = product.name;
  img.loading = "lazy";
  img.onerror = () => img.replaceWith(element("div", "missing", "Photo unavailable"));
  return img;
}

const subtitle = (p) => (p.fabric.startsWith("Sample") ? CATEGORIES[p.category] : p.fabric);

function card(product) {
  const item = element("article", "card");
  const frame = element("div", "card-frame");
  const media = element("a", "card-media");
  media.href = `#/product/${product.id}`;
  media.append(productImage(product));
  if (product.ai_category) {
    const chip = element("span", "chip ai", "AI try-on");
    media.append(chip);
  }
  frame.append(media);
  if (product.ai_category) {
    const button = element("button", "card-try", "Try on with AI");
    button.onclick = () => studio.open({ product });
    frame.append(button);
  } else if (product.tryon) {
    const button = element("button", "card-try", "Try on live");
    button.onclick = () => openFittingRoom(product);
    // Pointing at the button starts the download, so it is often ready by the click.
    button.onpointerenter = button.onfocus = preloadTracker;
    frame.append(button);
  }
  const body = element("div", "card-body");
  const text = element("div");
  const title = element("h3");
  const link = element("a", "", product.name);
  link.href = media.href;
  title.append(link);
  text.append(title, element("p", "muted", subtitle(product)));
  body.append(text, element("p", "price", rupees(product.price_inr)));
  item.append(frame, body);
  return item;
}

// ---------- product page ----------

function selectSize(size) {
  state.size = size;
  for (const group of [$("sizes"), $("fit-sizes")]) {
    for (const b of group.children) {
      b.classList.toggle("active", b.dataset.size === size);
      b.classList.toggle("suggested", b.dataset.size === state.suggested);
      b.setAttribute("aria-pressed", String(b.dataset.size === size));
    }
  }
  updateFittingTitle();
}

function setProduct(product) {
  state.product = product;
  state.history = [];
  state.suggested = null;
  $("log").replaceChildren();
  $("size-result").textContent = "";
  $("size-result").className = "result";
  const category = CATEGORIES[product.category] ?? "Shop";
  $("crumb-category").textContent = category;
  $("crumb-category").href = `#/${product.category}`;
  $("crumb-name").textContent = product.name;
  $("category-label").textContent = product.ai_category ? `${category} · AI try-on` : category;
  $("ai-box").hidden = !product.ai_category;
  $("name").textContent = product.name;
  $("price").textContent = rupees(product.price_inr);
  $("fabric").textContent = product.fabric;
  $("fabric-detail").textContent = product.fabric;
  $("size-list").textContent = Object.keys(product.sizes).join(", ");
  $("picture").replaceChildren(productImage(product));
  document.querySelector("#detail .try").hidden = !product.tryon;
  $("tryon-note").hidden = !product.tryon;
  if (product.tryon) preloadTracker();
  const charted = Object.values(product.sizes).every((s) => s.chest_cm);
  $("size-form").hidden = !charted;
  $("size-hint").textContent = charted ? "Not sure? Use Find my size below." : "";
  for (const group of [$("sizes"), $("fit-sizes")]) {
    group.replaceChildren(...Object.keys(product.sizes).map((size) => {
      const button = element("button", "", size);
      button.type = "button";
      button.dataset.size = size;
      button.onclick = () => selectSize(size);
      return button;
    }));
  }
  selectSize("M" in product.sizes ? "M" : Object.keys(product.sizes)[0]);
  document.title = `${product.name} · Loom & Lane (demo store)`;
}

function route() {
  const [, page = "", id] = location.hash.split("/");
  const product = page === "product" && state.products.find((p) => p.id === id);
  if ($("fitting").open) $("fitting").close();
  if ($("studio").open) $("studio").close();
  $("home").hidden = Boolean(product);
  $("detail").hidden = !product;
  $("chat-toggle").hidden = !product;
  $("chat").hidden = true;
  const current = product ? product.category : page;
  for (const a of document.querySelectorAll(".nav a, .chips a")) {
    a.classList.toggle("active", a.dataset.page === current);
  }
  if (product) setProduct(product);
  else {
    document.title = "Loom & Lane (demo store)";
    const items = state.products.filter((p) => !page || p.category === page);
    $("grid").replaceChildren(...items.map(card));
    $("collection-title").textContent = CATEGORIES[page] ?? "The collection";
    $("collection-count").textContent = `${items.length} ${items.length === 1 ? "item" : "items"}`;
    // The welcome banner only on the main page.
    $("hero").hidden = Boolean(page);
    document.querySelector(".steps").hidden = Boolean(page);
  }
  scrollTo(0, 0);
}

// ---------- bag ----------

let toastTimer = 0;
function toast(text) {
  $("toast").textContent = text;
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $("toast").hidden = true; }, 2600);
}

function showBag() {
  const count = $("bag-count");
  count.textContent = state.bag.length;
  count.hidden = !state.bag.length;
  if (!state.bag.length) {
    $("bag-items").replaceChildren(element("li", "empty", "Your bag is empty."));
  } else {
    $("bag-items").replaceChildren(...state.bag.map((line, i) => {
      const li = element("li");
      const thumb = element("div", "thumb");
      thumb.append(productImage(line.product));
      const text = element("div");
      text.append(element("strong", "", line.product.name), element("p", "", `Size ${line.size}`));
      const side = element("div");
      const remove = element("button", "remove", "Remove");
      remove.onclick = () => { state.bag.splice(i, 1); showBag(); };
      side.append(element("strong", "", rupees(line.product.price_inr)), remove);
      li.append(thumb, text, side);
      return li;
    }));
  }
  $("bag-total").textContent = rupees(state.bag.reduce((sum, l) => sum + l.product.price_inr, 0));
}

function addToBag() {
  state.bag.push({ product: state.product, size: state.size });
  showBag();
  $("bag-count").classList.remove("bump");
  void $("bag-count").offsetWidth;  // restart the little bounce
  $("bag-count").classList.add("bump");
}

// ---------- assistant ----------

function addMessage(role, text) {
  $("log").append(element("p", role, text));
  $("log").scrollTop = $("log").scrollHeight;
}

$("chat-form").onsubmit = async (event) => {
  event.preventDefault();
  const message = $("message").value.trim();
  if (!message) return;
  $("message").value = "";
  addMessage("user", message);
  const product = state.product;
  try {
    const answer = await sendChat({ product_id: product.id, message, history: state.history.slice(-10) });
    if (product !== state.product) return;
    addMessage("assistant", answer.reply);
    state.history.push({ role: "user", content: message },
                       { role: "assistant", content: answer.reply.slice(0, 2000) });
    for (const action of answer.actions) {
      if (action.type === "select_size") { state.suggested = action.size; selectSize(action.size); }
      if (action.type === "start_try_on") openFittingRoom(product);
    }
  } catch (error) {
    addMessage("assistant", error.message);
  }
};

for (const button of $("suggestions").children) {
  button.onclick = () => { $("message").value = button.textContent; $("chat-form").requestSubmit(); };
}

// ---------- buttons ----------

document.querySelector("#detail .try").onclick = () => openFittingRoom(state.product);
$("ai-open").onclick = () => studio.open({ product: state.product });
$("fit-ai").onclick = makeAiPhoto;
$("close").onclick = () => $("fitting").close();
$("fitting").addEventListener("close", () => { room.stop(); closeSnapshot(); });  // also covers the Esc key
$("snap").onclick = takePhoto;
$("snap-close").onclick = closeSnapshot;
$("add").onclick = () => { addToBag(); toast(`Added ${state.product.name}, size ${state.size}`); };
$("fit-add").onclick = () => {
  addToBag();
  $("fit-add").textContent = "Added to bag";
  setTimeout(updateFittingTitle, 1500);
};
$("bag-button").onclick = () => { showBag(); $("bag").showModal(); };
$("bag-close").onclick = () => $("bag").close();
$("bag").addEventListener("click", (event) => { if (event.target === $("bag")) $("bag").close(); });
$("chat-toggle").onclick = () => { $("chat").hidden = !$("chat").hidden; if (!$("chat").hidden) $("message").focus(); };
$("chat-close").onclick = () => { $("chat").hidden = true; };
$("hero-browse").onclick = () => $("collection").scrollIntoView();

$("size-form").onsubmit = async (event) => {
  event.preventDefault();
  const out = $("size-result");
  try {
    const result = await recommendSize({
      product_id: state.product.id,
      chest_cm: Number($("chest").value),
      shoulder_cm: $("shoulder").value ? Number($("shoulder").value) : null,
      fit: $("fit").value,
    });
    out.textContent = result.message;
    out.className = `result ${result.size ? "ok" : "bad"}`;
    if (result.size) { state.suggested = result.size; selectSize(result.size); }
  } catch (error) {
    out.textContent = error.message;
    out.className = "result bad";
  }
};

// ---------- start ----------

let loaded = false;
try {
  state.products = await getProducts();
  loaded = true;
} catch {
  $("error").textContent = "Cannot reach the server. Start it with run.bat.";
}
if (loaded) {
  const featured = state.products.find((p) => p.tryon && !p.image) ?? state.products.find((p) => p.tryon);
  if (featured) {
    $("hero-picture").replaceChildren(productImage(featured));
    $("hero-try").onclick = () => openFittingRoom(featured);
    $("hero-try").onpointerenter = $("hero-try").onfocus = preloadTracker;
  } else {
    $("hero-try").hidden = true;
  }
  // A real product photo gives the AI the most to work with.
  const aiFeatured = state.products.find((p) => p.ai_category && p.image) ?? state.products.find((p) => p.ai_category);
  $("hero-ai").onclick = () => studio.open({ product: aiFeatured });
  $("hero-ai").hidden = !aiFeatured;
  showBag();
  addEventListener("hashchange", route);
  route();
}
