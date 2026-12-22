// Draws the clothing. This is the "renderer": to use a realistic AI try-on
// model later, you replace this file and keep the rest of the app.
//
// Three ideas make it look worn rather than stuck on:
// 1. Shape. The garment is built from your joints: the collar sits at your
//    neck and the sleeves bend at your elbows.
// 2. Light. The light and folds of the clothes you have on are taken from the
//    camera and blended over the new colour ("soft light" blending).
// 3. Depth. It is trimmed to your outline (the person mask), your hands stay
//    in front of it, and an arm turned away from the camera goes behind it.

// ---------- small helpers ----------
const add = (a, b) => [a[0] + b[0], a[1] + b[1]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
const mul = (a, k) => [a[0] * k, a[1] * k];
const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
const size = (a) => Math.hypot(a[0], a[1]);
const unit = (a) => { const l = size(a) || 1; return [a[0] / l, a[1] / l]; };
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Lighten (amount > 0) or darken (amount < 0) a "#rrggbb" colour. */
function tint(hex, amount) {
  const n = parseInt(hex.replace("#", "").padEnd(6, "0").slice(0, 6), 16);
  const c = [n >> 16, (n >> 8) & 255, n & 255]
    .map((v) => Math.round(amount < 0 ? v * (1 + amount) : v + (255 - v) * amount));
  return `rgb(${c.join(",")})`;
}
const dark = (a) => `rgba(0,0,0,${a})`;
const light = (a) => `rgba(255,255,255,${a})`;

/** Draw a smooth curve through the points (the path must already be at points[0]). */
function spline(path, points) {
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[Math.max(i - 1, 0)], p1 = points[i], p2 = points[i + 1];
    const p3 = points[Math.min(i + 2, points.length - 1)];
    path.bezierCurveTo(p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6,
                       p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6, p2[0], p2[1]);
  }
}

/** A reusable off-screen canvas of the given size. */
const surfaces = new Map();
function surface(name, width, height, options) {
  let s = surfaces.get(name);
  if (!s) {
    const canvas = document.createElement("canvas");
    s = { canvas, ctx: canvas.getContext("2d", options) };
    surfaces.set(name, s);
  }
  if (s.canvas.width !== width || s.canvas.height !== height) {
    s.canvas.width = width; s.canvas.height = height;
  }
  s.ctx.clearRect(0, 0, width, height);
  return s;
}

// ---------- where things go on the body ----------

/**
 * A grid laid over the torso. at(x, s) gives a screen point:
 * x is across in shoulder widths from the middle (negative = screen left),
 * s is down in torso lengths (0 = shoulder line, 1 = hip line).
 */
function torsoFrame(body) {
  const { leftShoulder: ls, rightShoulder: rs, leftHip: lh, rightHip: rh } = body;
  const back = ls[0] < rs[0];  // facing away: your own left is on the screen's left
  const [sa, sb] = back ? [ls, rs] : [rs, ls];  // a = screen left, b = screen right
  const [ha, hb] = back ? [lh, rh] : [rh, lh];
  const top = mix(sa, sb, 0.5), bottom = mix(ha, hb, 0.5);
  const torso = Math.max(size(sub(bottom, top)), 1);
  const down = unit(sub(bottom, top));
  const flat = [down[1], -down[0]];  // across, used when turned side-on
  const span = size(sub(sb, sa));
  const acrossTop = span > torso * 0.12 ? unit(sub(sb, sa)) : flat;
  const acrossHip = size(sub(hb, ha)) > torso * 0.1 ? unit(sub(hb, ha)) : flat;
  // Never thinner than a body seen from the side.
  const width = Math.max(span, torso * 0.42);
  const at = (x, s) => {
    const centre = s < 0 ? add(top, mul(down, s * torso))
      : s > 1 ? add(bottom, mul(down, (s - 1) * torso)) : mix(top, bottom, s);
    return add(centre, mul(unit(mix(acrossTop, acrossHip, clamp(s, 0, 1))), x * width));
  };
  return { at, back, width, torso, down, sa, sb, acrossTop };
}

// Garment measurements in torso units (see torsoFrame).
const CUTS = {
  shirt: { shoulder: 0.56, chest: 0.53, waist: 0.51, hem: 0.53, hemSide: 1.07, hemMid: 1.17,
           neck: 0.165, sleeve: [0.2, 0.15, 0.115], long: true },
  tee: { shoulder: 0.55, chest: 0.52, waist: 0.5, hem: 0.51, hemSide: 1.05, hemMid: 1.08,
         neck: 0.175, sleeve: [0.21, 0.185], long: false },
};

// Remembers which arm is behind the body between frames, so it does not flicker.
const behind = { a: false, b: false };

/** Everything needed to draw one sleeve. side "a" is screen left, "b" screen right. */
function armInfo(f, body, side, cut, loose, remember) {
  const own = (f.back ? side === "a" : side === "b") ? "left" : "right";
  const other = own === "left" ? "right" : "left";
  const k = side === "a" ? -1 : 1;
  const shoulder = body[`${own}Shoulder`];
  const elbowSeen = body[`${own}Elbow`], wristSeen = body[`${own}Wrist`];
  // Guess hidden joints: the arm hangs down beside the body.
  const elbow = elbowSeen ?? add(add(shoulder, mul(f.down, 0.62 * f.torso)), mul(f.acrossTop, k * 0.05 * f.width));
  const wrist = wristSeen ?? (elbowSeen
    ? add(elbow, mul(sub(elbow, shoulder), 0.85))
    : add(elbow, mul(f.down, 0.55 * f.torso)));

  // Depth: z is how far a joint is from the camera (bigger = farther).
  const z = shoulder[2], zOther = body[`${other}Shoulder`][2];
  let isBehind = false;
  if (remember && z !== undefined && zOther !== undefined) {
    const gap = (z - zOther) / f.width;
    behind[side] = behind[side] ? gap > 0.25 : gap > 0.4;
    isBehind = behind[side];
  }

  // The centre line of the sleeve and its half-width along the way.
  const ws = 1 + (loose - 1) * 0.8;
  const [w0, w1, w2] = cut.sleeve.map((w) => w * f.width * ws);
  const line = cut.long
    ? [[shoulder, w0], [mix(shoulder, elbow, 0.5), (w0 + w1) / 2], [elbow, w1], [mix(elbow, wrist, 0.5), (w1 + w2) / 2], [wrist, w2]]
    : [[shoulder, w0], [mix(shoulder, elbow, 0.24), (w0 + w1) / 2], [mix(shoulder, elbow, 0.46), w1]];
  const tip = f.at(k * cut.shoulder * (1 + (loose - 1) * 0.6), -0.045);  // top of the shoulder seam
  const pit = f.at(k * cut.chest * loose * 0.9, 0.3);                     // armpit
  const normals = line.map((_, i) => {
    const d = unit(sub(line[Math.min(i + 1, line.length - 1)][0], line[Math.max(i - 1, 0)][0]));
    return [-d[1], d[0]];
  });
  // Make the normals point to the outside of the arm (from armpit towards shoulder tip).
  const flip = (normals[0][0] * (tip[0] - pit[0]) + normals[0][1] * (tip[1] - pit[1])) < 0 ? -1 : 1;
  const outer = line.map(([p, w], i) => add(p, mul(normals[i], w * flip)));
  const inner = line.map(([p, w], i) => add(p, mul(normals[i], -w * flip)));
  const path = new Path2D();
  // Start on the shoulder line so the curve rounds over the shoulder.
  const onShoulder = mix(f.at(k * cut.neck, -0.125), tip, 0.75);
  path.moveTo(...onShoulder);
  spline(path, [onShoulder, tip, ...outer.slice(1)]);
  path.lineTo(...inner[inner.length - 1]);
  spline(path, [...inner.slice(1).reverse(), pit]);
  path.closePath();
  const end = line.length - 1;
  return {
    side, k, path, tip, pit, outer, inner, behind: isBehind,
    shoulder, elbow, wrist, elbowSeen, wristSeen, hand: body[`${own}Hand`],
    cuff: [outer[end], inner[end]], endDir: unit(sub(line[end][0], line[end - 1][0])),
  };
}

// ---------- painting ----------

// How far the crew neck's curve is pulled down at the front (torso units).
const CREW_DIP = 0.08;

function torsoPath(f, cut, loose, style) {
  const ws = 1 + (loose - 1) * 0.6;
  const side = (k) => [f.at(k * cut.shoulder * ws, -0.045), f.at(k * cut.chest * loose, 0.3),
                       f.at(k * cut.waist * loose, 0.68), f.at(k * cut.hem * loose, cut.hemSide)];
  const left = side(-1), right = side(1);
  const neckL = f.at(-cut.neck, -0.125), neckR = f.at(cut.neck, -0.125);
  const p = new Path2D();
  p.moveTo(...neckL);
  p.lineTo(...left[0]);
  spline(p, left);
  // A curved hem that passes through the middle point.
  const mid = f.at(0, cut.hemMid), a = left[3], b = right[3];
  p.quadraticCurveTo(2 * mid[0] - (a[0] + b[0]) / 2, 2 * mid[1] - (a[1] + b[1]) / 2, ...b);
  spline(p, [...right].reverse());
  p.lineTo(...neckR);
  if (f.back) p.quadraticCurveTo(...f.at(0, -0.15), ...neckL);
  else if (style === "tee") p.quadraticCurveTo(...f.at(0, CREW_DIP), ...neckL);  // crew neck
  else { p.lineTo(...f.at(0, 0.11)); p.lineTo(...neckL); }                     // open collar
  p.closePath();
  return p;
}

function line(g, points, width, color, dash) {
  g.beginPath();
  g.moveTo(...points[0]);
  spline(g, points);
  g.lineWidth = width; g.strokeStyle = color;
  g.setLineDash(dash || []);
  g.stroke();
  g.setLineDash([]);
}

/** Soft dark edges and a gentle highlight, so the cloth looks round. */
function roundness(g, from, to, strength = 1) {
  const grad = g.createLinearGradient(...from, ...to);
  grad.addColorStop(0, dark(0.3 * strength));
  grad.addColorStop(0.16, dark(0.06 * strength));
  grad.addColorStop(0.42, light(0.06 * strength));
  grad.addColorStop(0.62, dark(0));
  grad.addColorStop(0.86, dark(0.08 * strength));
  grad.addColorStop(1, dark(0.32 * strength));
  return grad;
}

/**
 * A cheap soft shadow: the shape drawn faintly a few times with wider and
 * wider edges. Much faster than a blur filter, and looks almost the same.
 */
function softShadow(g, path, dx, dy, spread, alpha, onlyOnTop = false) {
  g.save();
  if (onlyOnTop) g.globalCompositeOperation = "source-atop";  // only on what is already drawn
  g.translate(dx, dy);
  g.fillStyle = g.strokeStyle = dark(alpha / 3);
  g.lineJoin = "round";
  for (const w of [spread, spread * 0.55, spread * 0.2]) { g.lineWidth = w; g.stroke(path); }
  g.fill(path);
  g.restore();
}

function paintSleeve(g, f, arm, color, cut, lw) {
  // Shadow the sleeve casts on the body.
  if (!arm.behind) softShadow(g, arm.path, -arm.k * f.width * 0.015, f.width * 0.01, f.width * 0.06, 0.3, true);
  g.fillStyle = color;
  g.fill(arm.path);
  const mid = Math.floor(arm.outer.length / 2);
  g.fillStyle = roundness(g, arm.outer[mid], arm.inner[mid], 0.9);
  g.fill(arm.path);
  if (arm.behind) { g.fillStyle = dark(0.22); g.fill(arm.path); }
  // Seam where the sleeve joins the body.
  if (!arm.behind) line(g, [arm.tip, mix(mix(arm.tip, arm.pit, 0.5), arm.shoulder, -0.15), arm.pit], lw, dark(0.16));
  // Cuff or hem seam near the end.
  const back = mul(arm.endDir, -f.width * (cut.long ? 0.1 : 0.035));
  const seam = arm.cuff.map((p) => add(p, back));
  line(g, seam, lw * 1.2, dark(0.22));
  line(g, seam.map((p) => add(p, mul(arm.endDir, lw * 1.5))), lw, light(0.12));
}

function paintCollar(g, f, cut, color, lw) {
  for (const k of [-1, 1]) {
    const leaf = [f.at(k * (cut.neck + 0.005), -0.2), f.at(k * (cut.neck + 0.075), -0.085),
                  f.at(k * 0.115, 0.1), f.at(k * 0.025, 0.095), f.at(k * (cut.neck - 0.025), -0.13)];
    const p = new Path2D();
    p.moveTo(...leaf[0]);
    for (const q of leaf.slice(1)) p.lineTo(...q);
    p.closePath();
    softShadow(g, p, 0, f.width * 0.012, f.width * 0.035, 0.36);  // shadow under the collar point
    g.fillStyle = tint(color, 0.05);
    g.fill(p);
    const shade = g.createLinearGradient(...leaf[0], ...leaf[2]);
    shade.addColorStop(0, dark(0.18)); shade.addColorStop(0.5, light(0.05)); shade.addColorStop(1, dark(0.08));
    g.fillStyle = shade;
    g.fill(p);
    line(g, [leaf[1], leaf[2], leaf[3]], lw, dark(0.25));
  }
}

function paintFrontDetails(g, f, cut, color, style, lw) {
  if (style === "tee") {
    // Ribbed band along the same curve as the neckline, then a seam under it.
    const rib = (drop, width, colour) => {
      const shift = mul(f.down, drop);
      g.beginPath();
      g.moveTo(...add(f.at(-cut.neck, -0.125), shift));
      g.quadraticCurveTo(...add(f.at(0, CREW_DIP), shift), ...add(f.at(cut.neck, -0.125), shift));
      g.lineWidth = width; g.strokeStyle = colour; g.stroke();
    };
    rib(0, f.width * 0.045, tint(color, -0.12));
    rib(f.width * 0.024, lw, dark(0.25));
    return;
  }
  // Placket: the strip down the front that holds the buttons.
  for (const x of [-0.036, 0.036]) {
    line(g, [f.at(x, 0.12), f.at(x, 0.6), f.at(x, cut.hemMid - 0.005)], lw, dark(0.2));
    line(g, [f.at(x + 0.006, 0.12), f.at(x + 0.006, cut.hemMid - 0.01)], lw * 0.8, light(0.1));
  }
  const r = f.width * 0.0165;
  for (let s = 0.17; s < cut.hemMid - 0.06; s += 0.15) {
    const [x, y] = f.at(0, s);
    g.beginPath(); g.arc(x, y + r * 0.35, r, 0, 2 * Math.PI); g.fillStyle = dark(0.3); g.fill();
    const button = g.createRadialGradient(x - r * 0.3, y - r * 0.3, r * 0.1, x, y, r);
    button.addColorStop(0, "#fbf9f4"); button.addColorStop(1, "#d9d4c8");
    g.beginPath(); g.arc(x, y, r, 0, 2 * Math.PI); g.fillStyle = button; g.fill();
  }
  // Chest pocket on your left side.
  const pocket = [f.at(0.13, 0.19), f.at(0.33, 0.19), f.at(0.33, 0.4), f.at(0.23, 0.44), f.at(0.13, 0.4)];
  g.beginPath();
  pocket.forEach((p, i) => (i ? g.lineTo(...p) : g.moveTo(...p)));
  g.closePath();
  g.fillStyle = dark(0.035); g.fill();
  g.lineWidth = lw; g.strokeStyle = dark(0.2); g.stroke();
  line(g, [f.at(0.135, 0.205), f.at(0.325, 0.205)], lw, light(0.12));
  paintCollar(g, f, cut, color, lw);
}

function paintBackDetails(g, f, cut, color, style, lw) {
  if (style === "tee") {
    line(g, [f.at(-cut.neck, -0.125), f.at(0, -0.15), f.at(cut.neck, -0.125)], f.width * 0.04, tint(color, -0.12));
    return;
  }
  const band = new Path2D();
  band.moveTo(...f.at(-cut.neck - 0.01, -0.17));
  band.quadraticCurveTo(...f.at(0, -0.2), ...f.at(cut.neck + 0.01, -0.17));
  band.lineTo(...f.at(cut.neck, -0.12));
  band.quadraticCurveTo(...f.at(0, -0.135), ...f.at(-cut.neck, -0.12));
  band.closePath();
  g.fillStyle = tint(color, -0.06); g.fill(band);
  line(g, [f.at(-0.5, 0.16), f.at(0, 0.185), f.at(0.5, 0.16)], lw, dark(0.2));  // yoke seam
  line(g, [f.at(0, 0.185), f.at(0, 0.27)], lw, dark(0.14));                      // box pleat
}

/** Paint the flat garment (no camera light yet) into g. */
function paintGarment(g, f, arms, color, looseness, style) {
  const cut = CUTS[style] ?? CUTS.shirt;
  const lw = Math.max(1, f.width * 0.0045);
  for (const arm of arms) if (arm.behind) paintSleeve(g, f, arm, color, cut, lw);
  const torso = torsoPath(f, cut, looseness, style);
  g.fillStyle = color;
  g.fill(torso);
  g.save();
  g.globalCompositeOperation = "source-atop";
  g.fillStyle = roundness(g, f.at(-cut.chest * looseness, 0.5), f.at(cut.chest * looseness, 0.5));
  g.fill(torso);
  // Slightly darker towards the hem and under the arms.
  const fall = g.createLinearGradient(...f.at(0, 0), ...f.at(0, cut.hemMid));
  fall.addColorStop(0, light(0.04)); fall.addColorStop(0.7, dark(0)); fall.addColorStop(1, dark(0.12));
  g.fillStyle = fall;
  g.fill(torso);
  g.restore();
  // Hem seam.
  const hem = [f.at(-cut.hem * looseness * 0.98, cut.hemSide - 0.035), f.at(0, cut.hemMid - 0.035),
               f.at(cut.hem * looseness * 0.98, cut.hemSide - 0.035)];
  line(g, hem, lw, dark(0.16));
  if (f.back) paintBackDetails(g, f, cut, color, style, lw);
  else paintFrontDetails(g, f, cut, color, style, lw);
  for (const arm of arms) if (!arm.behind) paintSleeve(g, f, arm, color, cut, lw);
}

// ---------- fabric texture ----------
const fabrics = new Map();
function fabric(g, style) {
  if (!fabrics.has(style)) {
    const tile = document.createElement("canvas");
    tile.width = tile.height = 64;
    const t = tile.getContext("2d");
    const img = t.createImageData(64, 64);
    let seed = 7;
    const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) - 0.5;
    for (let y = 0; y < 64; y++) {
      for (let x = 0; x < 64; x++) {
        // Knit ribs for tees, a fine basket weave for shirts. Grey 128 means "no change".
        const weave = style === "tee" ? 9 * Math.sin((x * Math.PI) / 2)
          : 7 * ((Math.floor(x / 2) + Math.floor(y / 2)) % 2 ? 1 : -1);
        const v = 128 + weave + random() * 18;
        const i = (y * 64 + x) * 4;
        img.data[i] = img.data[i + 1] = img.data[i + 2] = v;
        img.data[i + 3] = 255;
      }
    }
    t.putImageData(img, 0, 0);
    fabrics.set(style, tile);
  }
  return g.createPattern(fabrics.get(style), "repeat");
}

function applyFabric(g, f, style, width, height) {
  const pattern = fabric(g, style);
  const angle = Math.atan2(f.acrossTop[1], f.acrossTop[0]);
  pattern.setTransform(new DOMMatrix().translate(...f.sa).rotate((angle * 180) / Math.PI).scale(clamp(f.width / 420, 0.5, 2)));
  g.save();
  g.globalCompositeOperation = "overlay";
  g.globalAlpha = 0.55;
  g.fillStyle = pattern;
  g.fillRect(0, 0, width, height);
  g.restore();
}

// ---------- light from the camera ----------
const LIGHT_WIDTH = 240;  // the light map is small: folds are large, and small is fast
let level = null;         // average brightness of the clothes you have on

/**
 * Grey picture of the light on your body: 50% grey means "as bright as average",
 * lighter means a highlight, darker means a fold or shadow.
 */
function cameraLight(ctx, f, arms, cut) {
  const { width, height } = ctx.canvas;
  const w = LIGHT_WIDTH, h = Math.max(1, Math.round((LIGHT_WIDTH * height) / width));
  const small = surface("light-small", w, h);
  small.ctx.drawImage(ctx.canvas, 0, 0, w, h);
  const map = surface("light-map", w, h, { willReadFrequently: true });
  map.ctx.drawImage(small.canvas, 0, 0);
  const img = map.ctx.getImageData(0, 0, w, h), d = img.data;
  const luma = (i) => 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
  let sum = 0, n = 0;
  for (let x = -0.3; x <= 0.31; x += 0.1) {
    for (let s = 0.15; s <= 0.86; s += 0.1) {
      const [px, py] = f.at(x, s);
      const cx = clamp(Math.round((px * w) / width), 0, w - 1), cy = clamp(Math.round((py * h) / height), 0, h - 1);
      sum += luma((cy * w + cx) * 4); n++;
    }
  }
  const mean = Math.max(sum / n, 14);
  level = level === null ? mean : level + (mean - level) * 0.15;
  // Gentle, and tanh caps big jumps, so the outline of what you wear
  // (a white shirt under a dark jacket) does not show through.
  for (let i = 0; i < d.length; i += 4) {
    const v = 128 + 44 * Math.tanh((luma(i) / level - 1) * 1.8);
    d[i] = d[i + 1] = d[i + 2] = v;
    d[i + 3] = 255;
  }
  // Smooth it a little (average each pixel with its neighbours): keeps folds
  // and lighting, loses sharp edges.
  for (const [step, count, stride] of [[4, w, w * 4], [w * 4, h, 4]]) {
    for (let line = 0; line < (step === 4 ? h : w); line++) {
      let i = line * stride, before = d[i];
      for (let k = 0; k < count - 1; k++, i += step) {
        const now = d[i];
        d[i] = (before + now * 2 + d[i + step]) / 4;
        before = now;
      }
    }
  }
  for (let i = 0; i < d.length; i += 4) d[i + 1] = d[i + 2] = d[i];
  map.ctx.putImageData(img, 0, 0);
  drapeFolds(map.ctx, f, arms, cut, w / width, 0.45);
  return map.canvas;
}

// ---------- hands in front of the garment ----------
// Hands are found by colour: we learn your skin colour from your face, then
// near each hand we only cut out pixels of that colour.
let skin = null, skinAge = 0;

/** Colour without brightness (the Cb and Cr of YCbCr), so shadows do not matter. */
const chroma = (d, i) => [128 - 0.1687 * d[i] - 0.3313 * d[i + 1] + 0.5 * d[i + 2],
                          128 + 0.5 * d[i] - 0.4187 * d[i + 1] - 0.0813 * d[i + 2]];
const brightness = (d, i) => 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];

/** Copy part of a canvas into a small readable one, at the given scale. */
function readArea(source, box, scale, name) {
  const w = Math.max(1, Math.round(box.w * scale)), h = Math.max(1, Math.round(box.h * scale));
  const s = surface(name, w, h, { willReadFrequently: true });
  s.ctx.drawImage(source, box.x, box.y, box.w, box.h, 0, 0, w, h);
  return { ...s, img: s.ctx.getImageData(0, 0, w, h) };
}

function clampBox(x0, y0, x1, y1, width, height) {
  const x = Math.max(0, Math.floor(x0)), y = Math.max(0, Math.floor(y0));
  const w = Math.min(width, Math.ceil(x1)) - x, h = Math.min(height, Math.ceil(y1)) - y;
  return w > 2 && h > 2 ? { x, y, w, h } : null;
}

function learnSkin(ctx, body, f) {
  if (!body.nose || (skin && ++skinAge % 15)) return;
  const r = f.width * 0.07, [nx, ny] = body.nose;
  // Cheeks and upper lip: below the eyes, beside and under the nose.
  const box = clampBox(nx - r, ny - r * 0.1, nx + r, ny + r * 0.8, ctx.canvas.width, ctx.canvas.height);
  if (!box) return;
  const d = readArea(ctx.canvas, box, Math.min(1, 40 / box.w), "skin-probe").img.data;
  const cb = [], cr = [];
  for (let i = 0; i < d.length; i += 4) {
    const y = brightness(d, i);
    if (y < 40 || y > 235) continue;  // skip beard, nostrils and shine
    const [b, c] = chroma(d, i);
    cb.push(b); cr.push(c);
  }
  if (cb.length < 20) return;
  const median = (a) => a.sort((p, q) => p - q)[a.length >> 1];
  const now = [median(cb), median(cr)];
  skin = skin ? mix(skin, now, 0.3) : now;
}

/**
 * For each hand in front of the body, a small canvas whose opaque pixels are
 * skin (and, for tees, bare forearm). Read before anything is drawn.
 */
function findHands(ctx, f, arms, style) {
  if (!skin || f.back) return [];
  const long = (CUTS[style] ?? CUTS.shirt).long;
  const { width, height } = ctx.canvas;
  const found = [];
  arms.forEach((arm, n) => {
    if (arm.behind || !arm.hand || !arm.wristSeen) return;
    const reach = size(sub(arm.hand, arm.wristSeen));
    const centre = add(arm.hand, mul(sub(arm.hand, arm.wristSeen), 0.3));
    const r = clamp(reach * 2.6, f.width * 0.08, f.width * 0.3);
    const forearm = !long && arm.elbowSeen ? [mix(arm.elbowSeen, arm.wristSeen, 0.1), arm.wristSeen] : null;
    const thick = f.width * 0.13;
    const xs = [centre[0] - r, centre[0] + r], ys = [centre[1] - r, centre[1] + r];
    if (forearm) for (const p of forearm) { xs.push(p[0] - thick, p[0] + thick); ys.push(p[1] - thick, p[1] + thick); }
    const box = clampBox(Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys), width, height);
    if (!box) return;
    const scale = Math.min(1, 120 / Math.max(box.w, box.h));
    const area = readArea(ctx.canvas, box, scale, `hand-${n}`);
    const { data: d, width: w, height: h } = area.img;
    for (let y = 0, i = 0; y < h; y++) {
      for (let x = 0; x < w; x++, i += 4) {
        const px = box.x + x / scale, py = box.y + y / scale;
        let inside = clamp((r - Math.hypot(px - centre[0], py - centre[1])) / (r * 0.25), 0, 1);
        if (forearm) {
          const [a, b] = forearm, ab = sub(b, a);
          const t = clamp(((px - a[0]) * ab[0] + (py - a[1]) * ab[1]) / (ab[0] ** 2 + ab[1] ** 2 || 1), 0, 1);
          const gap = Math.hypot(px - a[0] - ab[0] * t, py - a[1] - ab[1] * t);
          inside = Math.max(inside, clamp((thick - gap) / (thick * 0.3), 0, 1));
        }
        const [cb, cr] = chroma(d, i);
        const off = Math.hypot(cb - skin[0], cr - skin[1]);
        const lit = brightness(d, i) > 30 ? 1 : 0;
        d[i + 3] = 255 * inside * lit * clamp((16 - off) / 8, 0, 1);
      }
    }
    area.ctx.putImageData(area.img, 0, 0);
    found.push({ canvas: area.canvas, box });
  });
  return found;
}

/** Cut the garment where a hand is in front of it, so the real hand shows. */
function showHands(g, hands) {
  if (!hands.length) return;
  g.save();
  g.globalCompositeOperation = "destination-out";
  for (const { canvas, box } of hands) g.drawImage(canvas, box.x, box.y, box.w, box.h);
  g.restore();
}

/** A soft shadow the collar casts on your neck. */
function neckShadow(ctx, f, style) {
  const cut = CUTS[style] ?? CUTS.shirt;
  const p = new Path2D();
  p.moveTo(...f.at(-cut.neck, -0.14));
  if (style === "tee") p.quadraticCurveTo(...f.at(0, CREW_DIP - 0.03), ...f.at(cut.neck, -0.14));
  else { p.lineTo(...f.at(0, 0.09)); p.lineTo(...f.at(cut.neck, -0.14)); }
  ctx.save();
  ctx.lineCap = "round";
  ctx.strokeStyle = dark(0.09);
  for (const w of [0.09, 0.06, 0.035]) { ctx.lineWidth = f.width * w; ctx.stroke(p); }
  ctx.restore();
}

/**
 * body: {leftShoulder, rightShoulder, leftHip, rightHip} as [x, y] pixels, plus
 * optional leftElbow, rightElbow, leftWrist, rightWrist, leftHand, rightHand,
 * a third number (depth) on each point, and mask (a canvas whose opaque pixels
 * are the person). "left" means the person's own left.
 * looseness: 1 is a regular fit; larger draws a wider shirt.
 */
export function drawGarment(ctx, body, color, looseness = 1, style = "shirt") {
  const { width, height } = ctx.canvas;
  const cut = CUTS[style] ?? CUTS.shirt;
  const f = torsoFrame(body);
  // With a person mask we can draw a little wider, to cover the clothes you
  // have on, and let the mask trim it to your outline.
  const fit = looseness * (body.mask ? 1.14 : 1);
  const arms = ["a", "b"].map((side) => armInfo(f, body, side, cut, fit, true));
  // Read the camera picture before drawing over it.
  const lightMap = cameraLight(ctx, f, arms, cut);
  learnSkin(ctx, body, f);
  const hands = findHands(ctx, f, arms, style);

  const layer = surface("layer", width, height);
  const g = layer.ctx;
  paintGarment(g, f, arms, color, fit, style);
  // Remember the garment's outline before blending.
  const outline = surface("outline", width, height);
  outline.ctx.drawImage(layer.canvas, 0, 0);

  applyFabric(g, f, style, width, height);
  g.save();
  g.globalCompositeOperation = "soft-light";
  g.drawImage(lightMap, 0, 0, width, height);
  g.globalCompositeOperation = "destination-in";
  g.drawImage(outline.canvas, 0, 0);
  if (body.mask) g.drawImage(body.mask, 0, 0, width, height);
  g.restore();
  showHands(g, hands);
  if (!f.back) neckShadow(ctx, f, style);
  ctx.drawImage(layer.canvas, 0, 0);
}

// ---------- shop picture ----------

/**
 * Natural drape folds (under the arms, at the waist, at the elbows), drawn as
 * soft grey strokes into a light picture. scale maps body pixels to that picture.
 */
function drapeFolds(g, f, arms, cut, scale, strength) {
  g.save();
  g.scale(scale, scale);
  g.lineCap = "round";
  const fold = (points, width, alpha, bright = false) => {
    // Five faint strokes, wide to narrow, make a soft-edged line.
    for (const w of [1, 0.75, 0.5, 0.3, 0.15]) {
      line(g, points, f.width * width * w, (bright ? light : dark)((alpha * strength) / 5));
    }
  };
  fold([f.at(-0.44, 0.36), f.at(-0.25, 0.48), f.at(-0.12, 0.56)], 0.09, 0.5);
  fold([f.at(0.44, 0.36), f.at(0.26, 0.47), f.at(0.14, 0.53)], 0.09, 0.45);
  fold([f.at(-0.42, 0.8), f.at(-0.2, 0.87), f.at(0.02, 0.85)], 0.14, 0.3);
  fold([f.at(-0.32, 0.7), f.at(-0.08, 0.76)], 0.12, 0.3, true);
  fold([f.at(0.1, 0.9), f.at(0.38, 0.96)], 0.13, 0.28);
  fold([f.at(-0.3, 0.14), f.at(0.05, 0.2)], 0.2, 0.25, true);  // light across the chest
  for (const arm of arms) {
    const at = (t) => mix(arm.shoulder, arm.elbow, t);
    const across = mul(unit(sub(arm.outer[1], arm.inner[1])), f.width * 0.12);
    const t = cut.long ? 1 : 0.3;
    fold([add(at(t), across), at(t + 0.06), sub(at(t), across)], 0.07, 0.5);
  }
  g.restore();
}

/** Fake "studio light" for the shop picture: light from the top left, and folds. */
function studioLight(width, height, f, arms, cut) {
  const scale = 0.25;  // small is enough: it is stretched smoothly when used
  const s = surface("studio", Math.round(width * scale), Math.round(height * scale));
  const g = s.ctx;
  g.fillStyle = "rgb(128,128,128)";
  g.fillRect(0, 0, s.canvas.width, s.canvas.height);
  const [gx, gy] = mul(f.at(-0.3, 0.05), scale);
  const glow = g.createRadialGradient(gx, gy, 0, gx, gy, f.torso * 1.3 * scale);
  glow.addColorStop(0, light(0.32)); glow.addColorStop(1, dark(0.12));
  g.fillStyle = glow;
  g.fillRect(0, 0, s.canvas.width, s.canvas.height);
  drapeFolds(g, f, arms, cut, scale, 0.6);
  return s.canvas;
}

/** Product picture for the shop: the same garment, laid out as if on an invisible model. */
export function makeThumbnail(color, style) {
  const W = 800, H = 1000;
  const cut = CUTS[style] ?? CUTS.shirt;
  const span = 360, torso = span * 1.3;
  // Centre the garment from collar (0.2 above the shoulders) to hem.
  const top = (H - (cut.hemMid + 0.2) * torso) / 2 + 0.2 * torso;
  const elbowOut = cut.long ? 0.3 : 0.55;  // tees hold their short sleeves further out
  const arm = (k) => {
    const shoulder = [400 + k * span / 2, top];
    const dir = [k * Math.sin(elbowOut), Math.cos(elbowOut)];
    const elbow = add(shoulder, mul(dir, 0.6 * torso));
    return { shoulder, elbow, wrist: add(elbow, mul([k * Math.sin(0.22), Math.cos(0.22)], 0.5 * torso)) };
  };
  const a = arm(-1), b = arm(1);
  // Facing the viewer, the model's own left is on the picture's right.
  const body = {
    leftShoulder: b.shoulder, rightShoulder: a.shoulder,
    leftElbow: b.elbow, rightElbow: a.elbow, leftWrist: b.wrist, rightWrist: a.wrist,
    leftHip: [400 + span * 0.375, top + torso], rightHip: [400 - span * 0.375, top + torso],
  };
  const f = torsoFrame(body);
  const arms = ["a", "b"].map((side) => armInfo(f, body, side, cut, 1, false));
  const layer = surface("thumb-layer", W, H);
  paintGarment(layer.ctx, f, arms, color, 1, style);
  const outline = surface("thumb-outline", W, H);
  outline.ctx.drawImage(layer.canvas, 0, 0);
  const g = layer.ctx;
  applyFabric(g, f, style, W, H);
  g.save();
  g.globalCompositeOperation = "soft-light";
  g.drawImage(studioLight(W, H, f, arms, cut), 0, 0, W, H);
  g.globalCompositeOperation = "destination-in";
  g.drawImage(outline.canvas, 0, 0);
  g.restore();

  const picture = document.createElement("canvas");
  picture.width = W; picture.height = H;
  const p = picture.getContext("2d");
  p.shadowColor = dark(0.22); p.shadowBlur = 50; p.shadowOffsetY = 24;
  p.drawImage(layer.canvas, 0, 0);
  return picture;
}
