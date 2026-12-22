async function request(url, body) {
  const options = body
    ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
    : {};
  const response = await fetch(url, options);
  const data = await response.json();
  if (!response.ok) {
    throw new Error(typeof data.detail === "string" ? data.detail : "Please check what you entered.");
  }
  return data;
}

export const getProducts = () => request("/api/products");
export const recommendSize = (body) => request("/api/recommend-size", body);
export const sendChat = (body) => request("/api/chat", body);

// ---------- AI try-on ----------

/** Like request(), for any method. Errors carry the server's sentence and status. */
async function send(url, options = {}) {
  let response;
  try {
    response = await fetch(url, options);
  } catch {
    throw Object.assign(new Error("Cannot reach the server. Is it still running?"), { status: 0 });
  }
  if (response.status === 204) return null;
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = typeof data.detail === "string" ? data.detail
      : "Please check the photos and settings.";
    throw Object.assign(new Error(message), { status: response.status });
  }
  return data;
}

const job = (id, more = "") => `/api/tryon/jobs/${encodeURIComponent(id)}${more}`;

export const getTryOnCapabilities = () => send("/api/tryon/capabilities");
/** form: FormData with person, garment or product_id, category, photo_type, provider, consent. */
export const startTryOn = (form) => send("/api/tryon/generate", { method: "POST", body: form });
export const getTryOnJob = (id) => send(job(id));
export const cancelTryOn = (id) => send(job(id, "/cancel"), { method: "POST" });
export const deleteTryOn = (id) => send(job(id), { method: "DELETE" });

export async function getTryOnResult(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error("Could not download the finished photo.");
  return response.blob();
}
