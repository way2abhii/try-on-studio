// Camera plus body tracking (Google MediaPipe Pose Landmarker).
import { drawGarment } from "./garment.js";

const VERSION = "1.5.0";
const LIB = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VERSION}`;
const MODEL = "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task";
// MediaPipe's numbers for the joints we need.
const JOINTS = {
  nose: 0, leftShoulder: 11, rightShoulder: 12, leftElbow: 13, rightElbow: 14,
  leftWrist: 15, rightWrist: 16, leftPinky: 17, rightPinky: 18,
  leftIndex: 19, rightIndex: 20, leftHip: 23, rightHip: 24,
};
// How sure the tracker must be (0 to 1) before we use a joint. Arms get a lower
// bar: a sleeve placed from a half-hidden arm looks better than no sleeve.
const SURE = { nose: 0.5, leftShoulder: 0.5, rightShoulder: 0.5, leftHip: 0.5, rightHip: 0.5 };
const SURE_ARM = 0.3;
// Tracking runs on a smaller copy of each frame. The model shrinks its input
// to 256 pixels anyway, so this is just as accurate and much quicker.
const TRACK_WIDTH = 640;
// Keep showing the garment this long when tracking drops out for a moment.
const HOLD_MS = 400;

let trackerPromise = null;
let masksOff = false;  // set when this computer cannot hand masks back to JavaScript

async function createTracker() {
  const { PoseLandmarker, FilesetResolver } = await import(`${LIB}/vision_bundle.mjs`);
  const files = await FilesetResolver.forVisionTasks(`${LIB}/wasm`);
  const options = (delegate) => ({
    baseOptions: { modelAssetPath: MODEL, delegate },
    runningMode: "VIDEO", numPoses: 1,
    outputSegmentationMasks: true,  // which pixels are the person
  });
  let tracker;
  try {
    tracker = await PoseLandmarker.createFromOptions(files, options("GPU"));
  } catch {
    tracker = await PoseLandmarker.createFromOptions(files, options("CPU"));
  }
  // Practice run on a blank picture: the first run is slow, so do it now,
  // not on the shopper's first camera frame.
  const blank = document.createElement("canvas");
  blank.width = blank.height = 64;
  blank.getContext("2d").fillRect(0, 0, 64, 64);
  tracker.detectForVideo(blank, performance.now(), () => {});
  return tracker;
}

/** Download and start the tracker once. Safe to call many times. */
function loadTracker() {
  trackerPromise ??= createTracker().catch((error) => {
    trackerPromise = null;  // allow a fresh attempt next time
    throw error;
  });
  return trackerPromise;
}

/** Start the big download early, e.g. when a try-on product is on screen. */
export function preloadTracker() {
  loadTracker().catch(() => {});
}

/**
 * Turn raw landmarks into pixel points, or null if the shoulders are hidden.
 * Adds leftHand/rightHand (middle of the hand) when the knuckles are seen.
 */
export function toBody(landmarks, width, height) {
  const body = {};
  for (const [name, index] of Object.entries(JOINTS)) {
    const p = landmarks[index];
    // x and y in pixels; the third number is depth (bigger = farther from the camera).
    body[name] = p && (p.visibility ?? 1) > (SURE[name] ?? SURE_ARM) ? [p.x * width, p.y * height, p.z * width] : null;
  }
  const { leftShoulder: ls, rightShoulder: rs } = body;
  if (!ls || !rs) return null;
  if (!body.leftHip || !body.rightHip) {
    // Laptop cameras often cannot see hips: estimate them below the shoulders,
    // at right angles to the shoulder line so a tilted body stays tilted.
    const [a, b] = ls[0] > rs[0] ? [rs, ls] : [ls, rs];  // a is on the screen's left
    const down = [-(b[1] - a[1]) * 1.3, (b[0] - a[0]) * 1.3];
    const mid = [(ls[0] + rs[0]) / 2, (ls[1] + rs[1]) / 2];
    // Hip joints sit closer together than shoulders: 0.75 of the width.
    const below = (p) => [mid[0] + (p[0] - mid[0]) * 0.75 + down[0], mid[1] + (p[1] - mid[1]) * 0.75 + down[1]];
    body.leftHip = below(ls);
    body.rightHip = below(rs);
    body.hipsGuessed = true;
  }
  for (const side of ["left", "right"]) {
    const wrist = body[`${side}Wrist`], index = body[`${side}Index`], pinky = body[`${side}Pinky`];
    body[`${side}Hand`] = wrist && index && pinky
      ? [(wrist[0] + index[0] + pinky[0]) / 3, (wrist[1] + index[1] + pinky[1]) / 3] : null;
    delete body[`${side}Index`];
    delete body[`${side}Pinky`];
  }
  return body;
}

/**
 * One Euro filter (Casiez et al., 2012): smooths a wobbly number strongly while
 * it stays still, and lightly while it moves fast, so there is little lag.
 */
class OneEuro {
  constructor(minCutoff = 1.2, beta = 8, dCutoff = 1) {
    Object.assign(this, { minCutoff, beta, dCutoff, value: null, speed: 0, time: 0 });
  }

  static alpha(cutoff, dt) {
    const tau = 1 / (2 * Math.PI * cutoff);
    return 1 / (1 + tau / dt);
  }

  filter(value, time) {
    if (this.value === null) { Object.assign(this, { value, time }); return value; }
    const dt = Math.max((time - this.time) / 1000, 1 / 120);
    const speed = (value - this.value) / dt;
    this.speed += OneEuro.alpha(this.dCutoff, dt) * (speed - this.speed);
    const cutoff = this.minCutoff + this.beta * Math.abs(this.speed);
    this.value += OneEuro.alpha(cutoff, dt) * (value - this.value);
    this.time = time;
    return this.value;
  }
}

/** Smooths every landmark's x and y. Works on 0-to-1 positions, so camera size does not matter. */
function createSmoother() {
  let filters = new Map();
  return {
    reset() { filters = new Map(); },
    apply(landmarks, time) {
      return landmarks.map((p, i) => {
        if (!filters.has(i)) filters.set(i, [new OneEuro(), new OneEuro()]);
        const [fx, fy] = filters.get(i);
        return { ...p, x: fx.filter(p.x, time), y: fy.filter(p.y, time) };
      });
    },
  };
}

/**
 * Copies the tracker's person mask into a canvas the renderer can draw with.
 * Returns null when the mask cannot be trusted.
 */
function createMaskReader() {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  let pixels = null, failures = 0;
  const read = (mask, marks) => {
    // Some graphics chips cannot hand the mask back to JavaScript, and then it
    // reads as empty. The upper chest must be "person": if it is not, skip
    // this mask, and after many misses in a row stop asking for masks.
    if (failures > 30) { read.gaveUp = true; return null; }
    const { width, height } = mask;
    const values = mask.getAsFloat32Array();
    const at = (t) => (marks[11][t] + marks[12][t]) * 0.35 + (marks[23][t] + marks[24][t]) * 0.15;
    const x = Math.min(width - 1, Math.max(0, Math.round(at("x") * width)));
    const y = Math.min(height - 1, Math.max(0, Math.round(at("y") * height)));
    if (!(values[y * width + x] > 0.5)) { failures++; return null; }
    failures = 0;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width; canvas.height = height; pixels = null;
    }
    pixels ??= ctx.createImageData(width, height);
    const data = pixels.data;
    // Only the alpha channel matters. Scaling by 1.6 widens the edge slightly,
    // so loose clothes are not trimmed right at the skin.
    for (let i = 0, j = 3; i < values.length; i++, j += 4) data[j] = values[i] * 408;
    ctx.putImageData(pixels, 0, 0);
    return canvas;
  };
  return read;
}

/**
 * The live camera. getGarment() returns { color, looseness, style } to draw the
 * preview, or null to draw nothing and only check how the shopper stands (used
 * before taking a photo for AI try-on).
 */
export function createFittingRoom({ video, canvas, onStatus, getGarment }) {
  const ctx = canvas.getContext("2d");
  const small = document.createElement("canvas");
  const smallCtx = small.getContext("2d");
  const smoother = createSmoother();
  const readMask = createMaskReader();
  let stream = null, frame = 0, session = 0, last = null, lastSeen = 0, lastTime = -1;

  function stop() {
    session++;
    cancelAnimationFrame(frame);
    stream?.getTracks().forEach((t) => t.stop());
    stream = null; last = null; lastTime = -1;
    smoother.reset();
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  }

  /** Find the body in the current frame, or null. */
  function track(tracker, now) {
    smallCtx.drawImage(video, 0, 0, small.width, small.height);
    let body = null;
    // The mask only exists inside this callback, so copy it out here.
    tracker.detectForVideo(small, now, (result) => {
      const marks = result.landmarks[0];
      if (!marks) return;
      body = toBody(smoother.apply(marks, now), canvas.width, canvas.height);
      const mask = result.segmentationMasks?.[0];
      if (body && mask) body.mask = readMask(mask, marks);
    });
    if (readMask.gaveUp && !masksOff) {
      masksOff = true;  // making masks costs time, so stop if we cannot use them
      tracker.setOptions({ outputSegmentationMasks: false }).catch(() => {});
    }
    return body;
  }

  async function start() {
    stop();
    const mine = session;
    // Camera and tracker load side by side, so the shopper sees themselves at once.
    const tracking = loadTracker();
    tracking.catch(() => {});
    onStatus("Starting camera...", "starting");
    const media = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false,
    });
    // The user may have pressed Stop while we were waiting.
    if (mine !== session) { media.getTracks().forEach((t) => t.stop()); return; }
    stream = media;
    video.srcObject = stream;
    await video.play();
    canvas.width = video.videoWidth; canvas.height = video.videoHeight;
    small.width = Math.min(TRACK_WIDTH, canvas.width);
    small.height = Math.round(small.width * canvas.height / canvas.width);

    let tracker = null;
    onStatus("Loading body tracking (the first time takes a few seconds)...", "loading");
    tracking.then(
      (ready) => { if (mine === session) tracker = ready; },
      (error) => { if (mine === session) onStatus(`Body tracking could not load: ${error.message}`, "error"); });

    const loop = () => {
      if (mine !== session) return;
      if (video.currentTime !== lastTime && tracker) {
        lastTime = video.currentTime;
        const now = performance.now();
        const body = track(tracker, now);
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        if (body) { last = body; lastSeen = now; }
        else if (now - lastSeen > HOLD_MS) { last = null; smoother.reset(); }
        const garment = getGarment();
        if (last && garment) {
          drawGarment(ctx, last, garment.color, garment.looseness, garment.style);
          onStatus(last.hipsGuessed
            ? "Tracking. Step back a little so your hips are in view."
            : "Tracking. Move and turn slowly.", "ok");
        } else if (last) {
          onStatus(last.hipsGuessed
            ? "Step back a little so your hips are in view too."
            : "Good position. Hold still and take the photo.", last.hipsGuessed ? "warn" : "ok");
        } else {
          onStatus("Step back until your head and shoulders are in view.", "warn");
        }
      } else if (video.currentTime !== lastTime) {
        lastTime = video.currentTime;
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);  // live picture while tracking loads
      }
      frame = requestAnimationFrame(loop);
    };
    loop();
  }

  /**
   * One still picture of the camera, without any drawing on it, cropped to a
   * portrait (3:4) around the shopper because try-on models expect portrait
   * photos. Stays in the browser; nothing is uploaded here.
   */
  function capture() {
    if (!stream || !video.videoWidth) return null;
    const width = video.videoWidth, height = video.videoHeight;
    const cropWidth = Math.min(width, Math.round(height * 3 / 4));
    const centre = last ? (last.leftShoulder[0] + last.rightShoulder[0]) / 2 : width / 2;
    const left = Math.max(0, Math.min(width - cropWidth, Math.round(centre - cropWidth / 2)));
    const shot = document.createElement("canvas");
    shot.width = cropWidth; shot.height = height;
    shot.getContext("2d").drawImage(video, left, 0, cropWidth, height, 0, 0, cropWidth, height);
    return { canvas: shot, positioned: Boolean(last && !last.hipsGuessed), seen: Boolean(last) };
  }

  return { start, stop, capture };
}
