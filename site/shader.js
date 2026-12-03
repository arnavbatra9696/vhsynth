// ====== PART A: shader sources (WGSL) ======
//
// The frame is drawn in several passes:
//   1. SCENE   your mainImage() -> an HDR texture (values can go above 1.0 = "brighter than white")
//   2. DOWN    bright-pass the HDR image, then shrink it 6 times (each half the size, blurring as it goes)
//   3. UP      grow back up, ADDING each level into the one above -> a wide soft glow made of 6 blur sizes
//   4. POST    finish(): hdr + bloom -> tonemap -> vignette -> dither -> screen
//
// Scene uniforms:  u.res (px), u.time (s), u.mouse (px, smoothed), u.blob (the blob-shift slider, 0..1)
//   u.trail[0..7].xy = 8 lagged mouse points (px); u.trail[0].z = cursor presence 0..1; u.trail[0].w = cursor speed
// Helpers in both passes: hash, noise, fbm, pal
const COMMON = `
fn hash(p0: vec2f) -> f32 {
  var p = fract(p0 * vec2f(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
fn noise(p: vec2f) -> f32 {
  let i = floor(p);
  var f = fract(p);
  f = f * f * (3. - 2. * f);
  return mix(mix(hash(i), hash(i + vec2f(1., 0.)), f.x),
             mix(hash(i + vec2f(0., 1.)), hash(i + vec2f(1., 1.)), f.x), f.y);
}
fn fbm(p0: vec2f) -> f32 {
  var p = p0;
  var v = 0.;
  var a = .5;
  let m = mat2x2f(1.6, 1.2, -1.2, 1.6);
  for (var i = 0; i < 5; i++) { v += a * noise(p); p = m * p; a *= .5; }
  return v;
}
// cosine palette (iq): a + b*cos(2pi(c*t+d))
fn pal(t: f32, a: vec3f, b: vec3f, c: vec3f, d: vec3f) -> vec3f {
  return a + b * cos(6.28318 * (c * t + d));
}
`;

const HEAD = `
struct U { res: vec2f, mouse: vec2f, time: f32, blob: f32, trail: array<vec4f, 8> };   // blob: the "blob shift" slider (0 = off, 0.5 = as designed, 1 = strong); it fills what was padding, so the buffer is still 160 bytes
@group(0) @binding(0) var<uniform> u: U;

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  // one oversized triangle that covers the whole screen
  var p = array<vec2f, 3>(vec2f(-1., -1.), vec2f(3., -1.), vec2f(-1., 3.));
  return vec4f(p[i], 0., 1.);
}
@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  return mainImage(vec2f(pos.x, u.res.y - pos.y));   // WebGPU's y is top-down; flip it
}
`;
const PREFIX = HEAD + COMMON + '\n';
const HEADER_LINES = PREFIX.split('\n').length - 1;   // so error line numbers match the editor

// Fixed part of the post pass: the bloom down/up chain. You only edit finish() below it.
const POST_HEAD = `
struct PU { res: vec2f, texel: vec2f, time: f32, thresh: f32, knee: f32, scatter: f32, strength: f32, hue: f32, sat: f32, pad: f32 };
@group(0) @binding(0) var<uniform> post: PU;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var srcTex: texture_2d<f32>;     // the image this pass reads
@group(0) @binding(3) var bloomTex: texture_2d<f32>;   // only used by the final composite

struct VOut { @builtin(position) pos: vec4f, @location(0) uv: vec2f };
@vertex fn pvs(@builtin(vertex_index) i: u32) -> VOut {
  var p = array<vec2f, 3>(vec2f(-1., -1.), vec2f(3., -1.), vec2f(-1., 3.));
  var o: VOut;
  o.pos = vec4f(p[i], 0., 1.);
  o.uv = vec2f(p[i].x * .5 + .5, .5 - p[i].y * .5);     // texture coords: v = 0 is the top row
  return o;
}

fn tx(t: texture_2d<f32>, uv: vec2f) -> vec3f { return textureSampleLevel(t, samp, uv, 0.).rgb; }
fn sampleHdr(uv: vec2f) -> vec3f { return tx(srcTex, uv); }
fn sampleBloom(uv: vec2f) -> vec3f { return tx(bloomTex, uv); }

// bright-pass with a soft knee: only energy above 'thresh' feeds the bloom, and it fades in smoothly
fn prefilter(c: vec3f) -> vec3f {
  let br = max(c.r, max(c.g, c.b));
  var soft = clamp(br - post.thresh + post.knee, 0., 2. * post.knee);
  soft = soft * soft / (4. * post.knee + 1e-4);
  return c * max(soft, br - post.thresh) / max(br, 1e-4);
}
fn tap(uv: vec2f, pre: bool) -> vec3f {
  let c = tx(srcTex, uv);
  if (pre) { return prefilter(c); }
  return c;
}
// 13-tap downsample (from "Next Generation Post Processing in Call of Duty"): half size, very smooth
fn down13(uv: vec2f, pre: bool) -> vec3f {
  let t = post.texel;
  let a = tap(uv + t * vec2f(-2.,  2.), pre); let b = tap(uv + t * vec2f(0.,  2.), pre); let c = tap(uv + t * vec2f(2.,  2.), pre);
  let d = tap(uv + t * vec2f(-2.,  0.), pre); let e = tap(uv,                      pre); let f = tap(uv + t * vec2f(2.,  0.), pre);
  let g = tap(uv + t * vec2f(-2., -2.), pre); let h = tap(uv + t * vec2f(0., -2.), pre); let i = tap(uv + t * vec2f(2., -2.), pre);
  let j = tap(uv + t * vec2f(-1.,  1.), pre); let k = tap(uv + t * vec2f(1.,  1.), pre);
  let l = tap(uv + t * vec2f(-1., -1.), pre); let m = tap(uv + t * vec2f(1., -1.), pre);
  return e * .125 + (a + c + g + i) * .03125 + (b + d + f + h) * .0625 + (j + k + l + m) * .125;
}
@fragment fn fs_down0(i: VOut) -> @location(0) vec4f { return vec4f(down13(i.uv, true), 1.); }
@fragment fn fs_down(i: VOut) -> @location(0) vec4f { return vec4f(down13(i.uv, false), 1.); }

// 3x3 tent upsample. The pipeline ADDS this onto the bigger level (additive blending).
@fragment fn fs_up(i: VOut) -> @location(0) vec4f {
  let t = post.texel; let uv = i.uv;
  var s = tx(srcTex, uv) * 4.;
  s += (tx(srcTex, uv + t * vec2f(1., 0.)) + tx(srcTex, uv - t * vec2f(1., 0.)) +
        tx(srcTex, uv + t * vec2f(0., 1.)) + tx(srcTex, uv - t * vec2f(0., 1.))) * 2.;
  s += tx(srcTex, uv + t) + tx(srcTex, uv - t) + tx(srcTex, uv + t * vec2f(1., -1.)) + tx(srcTex, uv + t * vec2f(-1., 1.));
  return vec4f(s / 16. * post.scatter, 1.);
}

@fragment fn fs_comp(i: VOut) -> @location(0) vec4f {
  let fc = vec2f(i.pos.x, post.res.y - i.pos.y);        // bottom-left origin, like the scene pass
  return vec4f(finish(i.uv, fc), 1.);
}
`;
const POST_PREFIX = POST_HEAD + COMMON + '\n';
const POST_HEADER_LINES = POST_PREFIX.split('\n').length - 1;

const DEFAULTS = { strength: 1.0, thresh: 0.55, scatter: 1.5, hue: 0, sat: 1, blob: 0.5 };   // scatter 1.5 shows as 1.00 on the spread slider; hue is in radians

// ---- the POST pass you can edit: bloom is added here, then the "camera" finishes the image ----
const POST_SRC = `
// ============================================================
//  POST: runs once per frame on the finished HDR image.
//  sampleHdr(uv) = the scene.  sampleBloom(uv) = the glow built by the blur chain.
//  post.strength / post.thresh / post.scatter / post.hue / post.sat come from the sliders.
// ============================================================
const EXPOSURE: f32 = 0.95;    // brightness going into the tonemap
const LEVELS: f32   = 24.0;    // dither: colour steps per channel (lower = crunchier, try 6)
const FRINGE: f32   = 0.010;   // red/blue bloom pushed apart toward the edges (chromatic glow). 0 = off
const VIGNETTE: f32 = 0.40;
// ---- 80s film / VHS ----
const GRAIN: f32    = 0.075;   // film grain amount (0 = off, 0.15 = very gritty)
const FADE: f32     = 0.035;   // lifted, slightly purple blacks (0 = true black)
const WARM: f32     = 0.5;     // split-tone: warm highlights, magenta shadows (0 = neutral)
const HALATION: f32 = 0.6;     // tints the bloom red-orange like light bleeding through film (0 = white glow)
const BLEED: f32    = 1.6;     // VHS colour bleed in px: red and blue slide apart horizontally (0 = off)
const SCAN: f32     = 0.07;    // scanline darkness (0 = off)
const WOBBLE: f32   = 0.0007;  // tiny horizontal tracking wobble (0 = off)

fn tone(c: vec3f) -> vec3f { return 1. - exp(-c); }      // soft shoulder: hot cores roll off instead of clipping

// 4x4 Bayer matrix: a fixed pattern of 16 thresholds used to decide round-up vs round-down
fn bayer(fc: vec2f) -> f32 {
  var m = array<f32, 16>(0., 8., 2., 10., 12., 4., 14., 6., 3., 11., 1., 9., 15., 7., 13., 5.);
  let x = u32(fc.x) % 4u;
  let y = u32(fc.y) % 4u;
  return (m[y * 4u + x] + .5) / 16.;                      // 0..1
}

// spin a colour around the grey axis (1,1,1) by angle a: this is what a "hue" slider does
fn hueRotate(c: vec3f, a: f32) -> vec3f {
  let k = vec3f(.57735);                                   // unit vector along the grey axis
  let ca = cos(a);
  return c * ca + cross(k, c) * sin(a) + k * dot(k, c) * (1. - ca);
}

fn finish(uv0: vec2f, fc: vec2f) -> vec3f {
  // VHS tracking wobble: bands of rows slide sideways by a tiny, slowly changing amount
  let wob = (noise(vec2f(fc.y * .06, post.time * 2.5)) - .5) * WOBBLE * 2.;
  let uv = uv0 + vec2f(wob, 0.);

  // VHS colour bleed: red and blue are read a little right/left of green, like a tired tape head
  let bl = vec2f(BLEED / post.res.x, 0.);
  let hdr = vec3f(sampleHdr(uv + bl).r, sampleHdr(uv).g, sampleHdr(uv - bl).b);

  // the glow, sampled 3 times with R and B shifted apart radially = rainbow edge on the bloom,
  // then tinted red-orange = film halation (light scattering back through the film base)
  let o = (uv - .5) * FRINGE;
  var bloom = vec3f(sampleBloom(uv + o).r, sampleBloom(uv).g, sampleBloom(uv - o).b);
  bloom *= mix(vec3f(1.), vec3f(1.2, .62, .42), HALATION);

  var c = hdr + bloom * post.strength;                    // <- this one line IS bloom: add the blur back on top
  c = tone(c * EXPOSURE);

  // ---- hue + saturation (the two sliders): turn the palette round the colour wheel, then push or pull the colour ----
  c = hueRotate(c, post.hue);
  c = max(mix(vec3f(dot(c, vec3f(.299, .587, .114))), c, post.sat), vec3f(0.));   // sat 0 = black and white, 1 = as designed, 2 = vivid

  // ---- 80s grade: softer contrast curve, less saturation, split-tone, lifted purple blacks ----
  let lum = dot(c, vec3f(.299, .587, .114));
  c = mix(vec3f(lum), c, .9);
  c = mix(c, c * c * (3. - 2. * c), .3);
  c *= mix(vec3f(1.), mix(vec3f(1., .9, 1.12), vec3f(1.07, 1., .88), smoothstep(0., .6, lum)), WARM);
  c = c * (1. - FADE) + vec3f(.55, .35, .75) * FADE;

  // ---- film grain: new random pattern 24 times a second, strongest in the mid-tones ----
  let gs = floor(post.time * 24.) % 64.;
  let coarse = hash(floor(fc * .5) + gs * 31.7 + 5.);       // clumps 2px wide, like real silver grains
  let fineg = hash(fc + gs * 17.3);
  let gl = dot(c, vec3f(.299, .587, .114));
  c += (coarse + fineg - 1.) * GRAIN * (.6 + 1.6 * gl * (1. - gl));
  c += (vec3f(hash(fc + gs * 3.1), hash(fc + gs * 5.3), hash(fc + gs * 7.7)) - .5) * GRAIN * .3;   // a touch of colour noise

  // ---- scanlines ----
  c *= 1. - SCAN * (.5 + .5 * cos(fc.y * 2.0944));

  let q = (uv - .5) * vec2f(post.res.x / post.res.y, 1.);
  c *= 1. - VIGNETTE * dot(q * .9, q * .9);

  // dither: snap to LEVELS steps; Bayer decides which way each pixel rounds
  let fine = (hash(fc + fract(post.time) * 100.) - .5) * .012;   // tiny noise so it never looks frozen
  c = floor((c + fine) * (LEVELS - 1.) + bayer(fc)) / (LEVELS - 1.);
  return clamp(c, vec3f(0.), vec3f(1.));
}`;

const PRESETS = [
{ name: "VHSynth", src: `
// ============================================================
//  VHSYNTH  (scene pass: outputs HDR, no tonemap / dither here any more)
//  height field of fibres -> normals -> fake chrome reflection
//  -> + glass dispersion, blur wake, ascii lens
// ============================================================

// ---- tweakables: edit these live ----------------------------
const FREQ: f32   = 2.2;    // fibres per screen-height (lower = calmer; try 1.5 for a few huge folds, 8 for thin strands)
const SPEED: f32  = 0.08;   // animation speed (keep it low for a calm Y2K drift)
const BEND: f32   = 0.24;   // how steeply each fibre curves (more = punchier chrome; scale it inversely with FREQ)
const SPLIT: f32  = 0.38;   // chromatic dispersion (0 = off, 0.8 = very rainbow)
const SHEEN: f32  = 0.10;   // thin-film rainbow tint on the chrome (0 = pure silver)
const CELL: f32   = 10.0;   // ascii cell size in px
const LENS: f32   = 0.22;   // cursor blob radius at the head (in screen heights)
const SMOKE: f32  = 0.28;   // how much smoke eats the blob's edge (0 = clean circle)
const HALO: f32   = 0.12;   // soft smoky glow around the blob (HDR, so it blooms)
const BLUR: f32   = 0.028;  // blur-wake radius (in screen heights)
const BLOB_TINT: vec3f = vec3f(.20, .12, .62);   // the colour the blacks shift to inside the blob
const BLOB_INVERT: f32 = 0.20;                    // how much of a photo-negative the blob shows (0 = none, 1 = full)

fn rot(a: f32) -> mat2x2f {
  let c = cos(a); let s = sin(a);
  return mat2x2f(c, s, -s, c);
}

// 3-octave fbm: the height field is evaluated 3x per pixel, so keep it cheap
fn fbm3(p0: vec2f) -> f32 {
  var p = p0; var v = 0.; var a = .5;
  for (var i = 0; i < 3; i++) { v += a * noise(p); p = p * 2.03 + 11.7; a *= .5; }
  return v;
}

// ---- 1. THE SURFACE: a bundle of round fibres, warped by slow noise ----
fn height(uv: vec2f) -> f32 {
  let t = u.time * SPEED;
  // the cursor gently pulls the fibres toward it
  let m = (u.mouse - .5 * u.res) / u.res.y;
  let dm = m - uv;
  let pull = .10 * exp(-dot(dm, dm) / .06) * u.trail[0].z;
  var p = uv + dm * pull;
  // swirl: push the whole sheet around with slow noise so the folds become big S-curves
  p += (vec2f(fbm3(p * .5 + vec2f(t, t * .6)), fbm3(p * .5 + vec2f(4.1, 2.3) - t)) - .44) * .45;
  p = rot(1.0 + .12 * sin(t * 1.3)) * p;                  // flow direction slowly drifts
  let w1 = fbm3(p * vec2f(.35, .6) + vec2f(t, -t * .7));  // big slow bends
  let w2 = fbm3(p * .9 - w1 * 1.2 + vec2f(-t * .6, t * .8));
  let q = p.y * FREQ + w1 * 2.2 + w2 * .5 + t * 1.0;      // q = "which fibre am I on"
  let id = floor(q);                                      // fibre number
  let x = fract(q) * 2. - 1.;                             // -1..1 across one fibre
  let k = .55 + .45 * hash(vec2f(id, 7.31));              // every fibre has its own thickness
  let ridge = pow(max(1. - x * x, 0.), .75) * k;          // round ridge, sharp valleys
  return ridge + .015 * k * sin(q * 26.);                 // micro-grooves = thin bright lines along each fold
}

// ---- 2. THE CHROME: a fake studio. Chrome has no colour, it only reflects this ----
fn strip(y: f32, centre: f32, width: f32) -> f32 {      // soft light strip: a gaussian bump in y
  let d = (y - centre) / width;
  return exp(-d * d);
}
fn env(r: vec3f) -> vec3f {
  // look-up height: mostly r.y, tilted a little by r.x so reflections also change ALONG a fibre
  let y = r.y + .22 * r.x;
  // a nearly black room...
  var c = vec3f(.004, .005, .010) + vec3f(.02, .025, .04) * strip(y, 0., .5);
  // ...with a few NARROW lights. Narrow strips + dispersion = thin white cores with orange/blue fringes.
  c += vec3f(1.7, 1.45, 1.2) * strip(y, .10, .05);      // warm key strip
  c += vec3f(.9, 1.1, 1.6) * strip(y, .55, .035) * 1.3; // cool strip above
  c += vec3f(1.4, 1.0, .8) * strip(y, -.45, .04);       // warm strip below
  c += vec3f(1.) * strip(y, .86, .02) * .8;             // thin rim light
  // a second light that varies across x, so highlights come and go along a fold
  c += vec3f(1.3, 1.2, 1.2) * strip(r.y * .8 - r.x * .6, .35, .05) * (.4 + .6 * strip(r.x, .3, .5));
  return c;
}

// slope g (d height / d uv) -> what the surface mirrors. k scales the slope per wavelength.
fn refl(g: vec2f, k: f32) -> vec3f {
  let bend = BEND * (1. + .08 * sin(u.time * .5));        // very slow "breathing"
  let n = normalize(vec3f(-g * bend * k, 1.));
  let r = vec3f(2. * n.z * n.xy, 2. * n.z * n.z - 1.);    // reflect the view ray (0,0,-1)
  return env(r);
}

// one shaded sample of the world (HDR)
fn shade(uv: vec2f) -> vec3f {
  let e = 1.5 / u.res.y;
  let h0 = height(uv);
  let g = vec2f(height(uv + vec2f(e, 0.)) - h0, height(uv + vec2f(0., e)) - h0) / e;
  // dispersion: glass bends each wavelength a different amount, so sample the reflection at 7
  // wavelengths and weight each by a rainbow (red..blue). Sum them back up = white stays white,
  // but sharp highlights smear into orange/blue fringes.
  var col = vec3f(0.);
  var ws = vec3f(0.);
  for (var i = 0; i < 7; i++) {
    let f = f32(i) / 6. * .667;                           // 0 = red .. .667 = blue
    let w = .5 + .5 * cos(6.28318 * (f - vec3f(0., .333, .667)));
    col += refl(g, 1. + (f - .333) * SPLIT) * w;
    ws += w;
  }
  col /= ws;
  // Y2K thin-film sheen, multiplicative so the blacks stay black
  let f = g * BEND;
  let film = pal(.5 + .35 * (f.x + f.y) + u.time * .03, vec3f(.5), vec3f(.5), vec3f(1.), vec3f(0., .33, .67));
  col *= mix(vec3f(1.), .6 + .8 * film, SHEEN);
  return col;
}

fn tone(c: vec3f) -> vec3f { return 1. - exp(-c * 1.25); }   // only used to judge brightness for ascii

// ---- 3. ASCII: 5x5 bitmaps packed into ints (. : * o & 8 @ #) ----
fn glyph(n: i32, p0: vec2f) -> f32 {
  let p = floor(p0 * vec2f(-4., 4.) + 2.5);
  if (p.x >= 0. && p.x <= 4. && p.y >= 0. && p.y <= 4.) {
    let a = i32(p.x) + 5 * i32(p.y);
    if (((n >> u32(a)) & 1) == 1) { return 1.; }
  }
  return 0.;
}
fn pickGlyph(g: f32) -> i32 {
  var n = 0;
  if (g > .12) { n = 4096; }
  if (g > .22) { n = 65600; }
  if (g > .34) { n = 332772; }
  if (g > .46) { n = 15255086; }
  if (g > .58) { n = 23385164; }
  if (g > .70) { n = 15252014; }
  if (g > .82) { n = 13199452; }
  if (g > .92) { n = 11512810; }
  return n;
}

fn mainImage(fc: vec2f) -> vec4f {
  let uv = (fc - .5 * u.res) / u.res.y;
  let mu = (u.mouse - .5 * u.res) / u.res.y;
  let presence = u.trail[0].z;
  let shift = u.blob * 2.;                    // the blob-shift slider: 0 = no tint, 1 = as designed, 2 = strong
  let tint = BLOB_TINT * shift;
  let speed = u.trail[0].w;

  // ---- smoke: a slowly drifting noise vector that we use to ruffle the blob's edge ----
  let ts = u.time * .15;
  let sm = vec2f(fbm3(uv * 2.2 + vec2f(ts, -ts)), fbm3(uv * 2.2 + vec2f(7.3, 1.9) - ts)) - .44;
  let uvw = uv + sm * SMOKE;

  // ---- the 8 trail points give us (a) the blur wake and (b) the blob: a big head and a tail that shrinks ----
  var wake = 0.;
  var field = 0.;                                         // 0 = outside the blob, ->1 = deep inside
  for (var i = 0; i < 8; i++) {
    let fi = f32(i);
    // each step is a SEGMENT from trail point i to point i+1, so the tail is one continuous capsule, not beads
    let tp = (u.trail[i].xy - .5 * u.res) / u.res.y;
    let tn = (u.trail[min(i + 1, 7)].xy - .5 * u.res) / u.res.y;
    let ba = tn - tp;
    let bb = max(dot(ba, ba), 1e-6);
    let pa0 = uv - tp;
    let d = pa0 - ba * clamp(dot(pa0, ba) / bb, 0., 1.);  // vector to the nearest point on the segment
    wake = max(wake, exp(-dot(d, d) / .012) * (1. - .08 * fi));
    let pa = uvw - tp;                                    // same thing in smoke-warped space = wobbly edge
    let h = clamp(dot(pa, ba) / bb, 0., 1.);
    let dw = pa - ba * h;
    let r = LENS * (1. - .09 * (fi + h));                 // tapers smoothly toward the tail
    let g = exp(-1.2 * dot(dw, dw) / (r * r)) * (1. - .05 * (fi + h));
    field = 1. - (1. - field) * (1. - g);                 // soft union: everything merges into one smooth shape
  }
  let blurR = BLUR * wake * presence * smoothstep(.02, .6, speed);

  var col = vec3f(0.);
  if (blurR > .0015) {
    // golden-angle disc of samples, rotated per pixel (the dither/grain hides the pattern)
    let jit = hash(fc) * 6.28318;
    for (var i = 0; i < 8; i++) {
      let fi = f32(i);
      let ang = fi * 2.39996 + jit;
      let o = vec2f(cos(ang), sin(ang)) * sqrt((fi + .5) / 8.) * blurR;
      col += shade(uv + o);
    }
    col /= 8.;
  } else {
    col = shade(uv);
  }
  var outc = col;

  // ---- smoky halo just outside the blob (HDR, so the bloom picks it up) ----
  let wisp = .4 + 1.2 * fbm3(uvw * 4. - ts * 2.);
  outc += mix(vec3f(.55, .6, .9), BLOB_TINT * 2.2 + .12, clamp(shift, 0., 1.)) * smoothstep(.04, .3, field) * wisp * HALO * presence;

  // ---- ascii blob: pixel mosaic on the rim, glyphs in the core ----
  let lensA = presence * smoothstep(.22, .5, field);
  if (lensA > .004) {
    let cc = (floor(fc / CELL) + .5) * CELL;              // centre of this ascii cell, px
    let cs = shade((cc - .5 * u.res) / u.res.y);          // one sample per cell = pixelation
    let lum = dot(tone(cs), vec3f(.299, .587, .114));
    let gl = glyph(pickGlyph(lum), fract(fc / CELL) * 2. - 1.);
    let flat = 1. - smoothstep(.55, .95, field);          // 0 in the core, 1 on the rim
    let on = mix(gl, 1., flat);                           // rim shows solid cells = pixelation
    let neg = mix(cs, vec3f(1.) - min(cs, vec3f(1.)), clamp(BLOB_INVERT * shift, 0., 1.));      // partly inverted: darks climb, brights dip
    let ascii = mix(neg * .10 + tint * .26, neg * 1.15 + tint * .10 + .04 * (1. - clamp(shift, 0., 1.)), on);   // the blacks sit on a tinted ground
    outc = mix(outc, ascii, lensA);
  }
  return vec4f(outc, 1.);                                  // HDR! values > 1 are what the bloom feeds on
}`}
];

// ====== PART B: the renderer (no DOM in here, so it can be tested headlessly) ======
function createRenderer(device, canvasFormat){
  const HDR = 'rgba16float', N = 6;                         // N = number of blur levels in the bloom chain
  const F = GPUShaderStage.FRAGMENT;
  const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
  const bgl = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: F, buffer: { type: 'uniform' } },
    { binding: 1, visibility: F, sampler: { type: 'filtering' } },
    { binding: 2, visibility: F, texture: { sampleType: 'float' } },
    { binding: 3, visibility: F, texture: { sampleType: 'float' } } ] });
  const layout = device.createPipelineLayout({ bindGroupLayouts: [bgl] });
  const sceneBuf = device.createBuffer({ size: 160, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const pbufs = Array.from({ length: 2 * N }, () => device.createBuffer({ size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }));
  const pdata = new Float32Array(12);

  let W = 1, H = 1, tex = [], hdrView = null, plan = [], compBG = null, compBuf = null;
  let scenePipe = null, sceneBG = null, pipes = null;

  function resize(w, h){
    tex.forEach(t => t.destroy()); tex = [];
    W = w; H = h;
    const mk = (tw, th) => {
      const t = device.createTexture({ size: [tw, th], format: HDR, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
      tex.push(t); return t.createView();
    };
    hdrView = mk(w, h);
    const sizes = [], views = [];
    for (let i = 0; i < N; i++) {                           // level i is 1/2^(i+1) of the screen size
      const s = [Math.max(1, w >> (i + 1)), Math.max(1, h >> (i + 1))];
      sizes.push(s); views.push(mk(s[0], s[1]));
    }
    const bg = (buf, a, b) => device.createBindGroup({ layout: bgl, entries: [
      { binding: 0, resource: { buffer: buf } }, { binding: 1, resource: sampler },
      { binding: 2, resource: a }, { binding: 3, resource: b } ] });
    plan = []; let k = 0;
    plan.push({ kind: 'down0', target: views[0], buf: pbufs[k], bg: bg(pbufs[k], hdrView, hdrView), texel: [1 / w, 1 / h], load: false }); k++;
    for (let i = 1; i < N; i++, k++)                        // shrink: level i reads level i-1
      plan.push({ kind: 'down', target: views[i], buf: pbufs[k], bg: bg(pbufs[k], views[i - 1], hdrView), texel: [1 / sizes[i - 1][0], 1 / sizes[i - 1][1]], load: false });
    for (let i = N - 2; i >= 0; i--, k++)                   // grow: add level i+1 (blurred) onto level i
      plan.push({ kind: 'up', target: views[i], buf: pbufs[k], bg: bg(pbufs[k], views[i + 1], hdrView), texel: [1 / sizes[i + 1][0], 1 / sizes[i + 1][1]], load: true });
    compBuf = pbufs[k]; compBG = bg(compBuf, hdrView, views[0]);
  }

  async function check(module, headerLines){
    const info = await module.getCompilationInfo();
    const errs = info.messages.filter(m => m.type === 'error');
    return errs.length ? errs.map(m => `line ${Math.max(1, m.lineNum - headerLines)}: ${m.message}`).join('\n') : '';
  }

  async function buildScene(userSrc){
    const module = device.createShaderModule({ code: PREFIX + userSrc });
    const bad = await check(module, HEADER_LINES); if (bad) return bad;
    device.pushErrorScope('validation');
    const p = device.createRenderPipeline({ layout: 'auto', vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint: 'fs', targets: [{ format: HDR }] }, primitive: { topology: 'triangle-list' } });
    const e = await device.popErrorScope(); if (e) return e.message;
    scenePipe = p;
    sceneBG = device.createBindGroup({ layout: p.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: sceneBuf } }] });
    return '';
  }

  async function buildPost(userSrc){
    const module = device.createShaderModule({ code: POST_PREFIX + userSrc });
    const bad = await check(module, POST_HEADER_LINES); if (bad) return bad;
    const add = { color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' }, alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' } };
    const mk = (entry, format, blend) => device.createRenderPipeline({ layout, vertex: { module, entryPoint: 'pvs' },
      fragment: { module, entryPoint: entry, targets: [blend ? { format, blend } : { format }] }, primitive: { topology: 'triangle-list' } });
    device.pushErrorScope('validation');
    const p = { down0: mk('fs_down0', HDR), down: mk('fs_down', HDR), up: mk('fs_up', HDR, add), comp: mk('fs_comp', canvasFormat) };
    const e = await device.popErrorScope(); if (e) return e.message;
    pipes = p;
    return '';
  }

  // sceneData: Float32Array(40) laid out as struct U. canvasView: where the final image goes.
  function draw(canvasView, sceneData, prm){
    if (!scenePipe || !pipes || !hdrView) return;
    sceneData[0] = W; sceneData[1] = H;
    device.queue.writeBuffer(sceneBuf, 0, sceneData);
    const knee = prm.thresh * .5 + .01;
    const put = (buf, texel) => { pdata.set([W, H, texel[0], texel[1], sceneData[4], prm.thresh, knee, prm.scatter, prm.strength, prm.hue, prm.sat, 0]); device.queue.writeBuffer(buf, 0, pdata); };
    plan.forEach(s => put(s.buf, s.texel)); put(compBuf, [0, 0]);

    const enc = device.createCommandEncoder();
    const run = (pipe, bg, view, load) => {
      const p = enc.beginRenderPass({ colorAttachments: [{ view, loadOp: load ? 'load' : 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } }] });
      p.setPipeline(pipe); p.setBindGroup(0, bg); p.draw(3); p.end();
    };
    run(scenePipe, sceneBG, hdrView, false);                // 1. scene -> HDR texture
    plan.forEach(s => run(pipes[s.kind], s.bg, s.target, s.load));   // 2+3. bloom chain
    run(pipes.comp, compBG, canvasView, false);             // 4. composite to the screen
    device.queue.submit([enc.finish()]);
  }

  return { resize, buildScene, buildPost, draw };
}

// ====== PART C: UI + loop ======
const $ = id => document.getElementById(id);
const canvas = $('c'), code = $('code'), err = $('err');
let device, ctx, R;

async function initGPU(){
  if (!navigator.gpu) throw new Error('navigator.gpu is missing in this browser.');
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('No GPU adapter found.');
  device = await adapter.requestDevice();
  device.lost.then(i => { $('nogpuMsg').textContent = 'The GPU connection was lost (' + (i.message || i.reason) + '). Reload the page to try again.'; $('nogpu').style.display = 'grid'; document.body.classList.add('no-gpu'); });
  ctx = canvas.getContext('webgpu');
  const format = navigator.gpu.getPreferredCanvasFormat();
  ctx.configure({ device, format, alphaMode: 'opaque' });
  R = createRenderer(device, format);
  R.resize(canvas.width, canvas.height);
}

// ---- editor with two tabs ----
const srcs = { scene: PRESETS[0].src.trim(), post: POST_SRC.trim() };
const errs = { scene: '', post: '' }, tickets = { scene: 0, post: 0 };
let cur = 'scene';
function setError(msg){ err.style.display = msg ? 'block' : 'none'; err.textContent = msg; }
function showTab(t){
  cur = t; code.value = srcs[t]; setError(errs[t]);
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === t));
}
async function tryBuild(which){
  const mine = ++tickets[which];                            // ignore stale results if the user keeps typing
  const msg = await (which === 'scene' ? R.buildScene(srcs.scene) : R.buildPost(srcs.post));
  if (mine !== tickets[which]) return;
  errs[which] = msg; if (cur === which) setError(msg);
}
document.querySelectorAll('#tabs button').forEach(b => b.onclick = () => showTab(b.dataset.tab));
let deb; code.addEventListener('input', () => { srcs[cur] = code.value; const w = cur; clearTimeout(deb); deb = setTimeout(() => tryBuild(w), 250); });
code.addEventListener('keydown', e => { if (e.key === 'Tab'){ e.preventDefault(); document.execCommand('insertText', false, '  '); } e.stopPropagation(); });
$('toggleEditor').onclick = () => $('editorWrap').classList.toggle('open');
// ---- export: PNG, SVG and GIF of the shader (the grab happens inside the draw, so it is the frame on screen) ----
let shotQueue = [];                  // 'png' | 'svg' requests, saved on the next drawn frame
let gif = null;                      // { frames, w, h, last, t0 } while a GIF is being recorded
const GIF = { frames: 48, every: 80, width: 400 };    // 48 frames, at most one every 80 ms (about 12 fps): a few seconds, a few MB
$('shot').onclick = () => { shotQueue.push('png'); };
$('shotSvg').onclick = () => { shotQueue.push('svg'); };
$('shotGif').onclick = () => { if (!gif) gif = { frames: [], w: 0, h: 0, last: -1e9 }; $('shotGif').textContent = 'GIF 0/' + GIF.frames; };
// (the H shortcut, which hides all the UI, lives in index.html because it also has to hide the header and buttons)

// ---- bloom + colour sliders ----
const prm = { ...DEFAULTS };
// [slider id, parameter, offset, scale, digits]. The shader gets (offset + slider) * scale.
// Spread has offset 0.5, so the slider's 0 means 0.5 and its 1 means 1.5. Hue shows degrees; the shader gets radians.
const SLIDERS = [['sStrength', 'strength', 0, 1, 2], ['sThresh', 'thresh', 0, 1, 2], ['sScatter', 'scatter', 0.5, 1, 2],
                 ['sHue', 'hue', 0, Math.PI / 180, 0], ['sSat', 'sat', 0, 1, 2], ['sBlob', 'blob', 0, 1, 2]].map(([id, key, off, scale, digits]) => {
  const el = $(id), out = el.parentElement.querySelector('output');
  const sync = () => { el.value = prm[key] / scale - off; out.textContent = (+el.value).toFixed(digits); };
  el.oninput = () => { remember(); prm[key] = (off + +el.value) * scale; out.textContent = (+el.value).toFixed(digits); };
  sync(); return { key, sync };
});
// ---- looks, undo and shareable links ----
const LOOKS = {                                    // hue is in radians, like the shader
  chrome: { ...DEFAULTS },
  ember:  { ...DEFAULTS, hue: 0.44, sat: 1.3, strength: 1.2 },
  ice:    { ...DEFAULTS, hue: -0.61, sat: 0.8, strength: 1.1 },
  mono:   { ...DEFAULTS, sat: 0, strength: 0.9 },
};
const LOOK_KEYS = ['hue', 'sat', 'strength', 'thresh', 'scatter', 'blob'];
const RANGES = { hue: [-Math.PI, Math.PI], sat: [0, 2], strength: [0, 2], thresh: [0, 2], scatter: [0.5, 1.5], blob: [0, 1] };
const undoStack = [];
let lastPush = 0;
const undoBtn = $('undoFx');
let needsDraw = false;                              // a change made while paused: draw one frame so it shows (the clock stays put)
function remember(){                               // one undo step per drag or click, not per pointer move
  needsDraw = true;
  const now = performance.now();
  if (now - lastPush > 500) { undoStack.push({ ...prm }); if (undoStack.length > 50) undoStack.shift(); }
  lastPush = now; undoBtn.disabled = false;
}
function markLook(){
  const cur = Object.keys(LOOKS).find(k => LOOK_KEYS.every(key => Math.abs(LOOKS[k][key] - prm[key]) < 1e-3)) || '';
  document.querySelectorAll('#looks button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.look === cur)));
}
function applyValues(v){ Object.assign(prm, v); SLIDERS.forEach(s => s.sync()); markLook(); needsDraw = true; }
function undo(){ const prev = undoStack.pop(); if (prev) applyValues(prev); undoBtn.disabled = undoStack.length === 0; }
undoBtn.onclick = undo;
addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z' && !e.target.closest?.('textarea, input')) { e.preventDefault(); undo(); }
});
document.querySelectorAll('#looks button').forEach(b => b.onclick = () => { remember(); applyValues(LOOKS[b.dataset.look]); });
$('resetFx').onclick = () => { remember(); applyValues(DEFAULTS); };
$('copyLook').onclick = async () => {
  const u = new URL(location.href); u.hash = '';
  u.search = '?look=' + LOOK_KEYS.map(k => +prm[k].toFixed(3)).join(',');
  const btn = $('copyLook');
  try { await navigator.clipboard.writeText(u.toString()); btn.textContent = 'Copied'; }
  catch { btn.textContent = 'Copy failed'; }
  setTimeout(() => { btn.textContent = 'Copy link'; }, 1600);
};
// opening a shared link: ?look=hue,sat,strength,thresh,scatter,blob (each one clamped to its slider's range)
(() => {
  const q = new URLSearchParams(location.search).get('look');
  if (!q) return;
  const v = q.split(',').map(Number);
  if (v.length !== LOOK_KEYS.length || v.some(x => !Number.isFinite(x))) return;
  const vals = {};
  LOOK_KEYS.forEach((k, i) => { vals[k] = Math.min(RANGES[k][1], Math.max(RANGES[k][0], v[i])); });
  applyValues(vals);
})();
markLook();

// ---- mouse ----
const mouse = { x: 0, y: 0, tx: 0, ty: 0 };
let inside = false, presence = 0, speed = 0;
// 8 points chained behind the mouse; each follows the one before it, with slower and slower rates -> a trail
const RATES = [.2, .16, .13, .1, .08, .065, .05, .04];
const trail = RATES.map(() => ({ x: 0, y: 0 }));
addEventListener('pointermove', e => {
  const d = canvas.width / innerWidth;
  mouse.tx = e.clientX * d; mouse.ty = (innerHeight - e.clientY) * d; inside = true;
});
document.documentElement.addEventListener('pointerleave', () => { inside = false; });
addEventListener('blur', () => { inside = false; });

let dprCap = 1.5;           // resolution cap: fragment shaders are fill-rate bound. Lowered automatically on slow GPUs (see frame()).
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
// ---- performance and play/pause (the panel's "performance" section) ----
let quality = 'auto', adapt = true, fpsCap = 0, paused = false;     // adapt: lower the resolution on slow GPUs (only in auto)
const QUALITY = { auto: 1.5, fastest: .75, balanced: 1, quality: 1.5, ultra: 2 };
function updatePerfOut(){
  const out = document.getElementById('perfOut');
  if (out) out.textContent = canvas.width + '×' + canvas.height + ' · ' + (canvas.width / innerWidth).toFixed(2) + 'x' + (fpsCap ? ' · ' + fpsCap + ' fps' : '');
}
function markPerf(){
  document.querySelectorAll('#perf button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.q === quality)));
  document.querySelectorAll('#perfRate button').forEach(b => b.setAttribute('aria-pressed', String(+b.dataset.fps === fpsCap)));
  const p = document.getElementById('playBtn'), label = document.getElementById('playLabel');
  if (p) { p.setAttribute('aria-pressed', String(paused)); }
  if (label) { label.textContent = paused ? 'Play' : 'Pause'; }
  updatePerfOut();
}
function setQuality(q){ quality = q; adapt = q === 'auto'; dprCap = QUALITY[q]; resize(true); markPerf(); }
function setFps(n){ fpsCap = n; markPerf(); }
function setPaused(p){ paused = p; markPerf(); }
function resize(keep){
  const old = canvas.width, dpr = Math.min(devicePixelRatio || 1, dprCap);
  canvas.width = Math.max(1, Math.round(innerWidth * dpr));
  canvas.height = Math.max(1, Math.round(innerHeight * dpr));
  if (keep && old > 1) {      // resizing the window or lowering quality: keep the cursor where it was
    const r = canvas.width / old;
    mouse.x *= r; mouse.y *= r; mouse.tx *= r; mouse.ty *= r; trail.forEach(t => { t.x *= r; t.y *= r; });
  } else {
    mouse.x = mouse.tx = canvas.width / 2; mouse.y = mouse.ty = canvas.height / 2;
    trail.forEach(t => { t.x = mouse.x; t.y = mouse.y; });
  }
  if (R) R.resize(canvas.width, canvas.height);
  updatePerfOut();
  needsDraw = true;                 // resizing clears the canvas, so a paused shader must draw again
}
addEventListener('resize', () => resize(true)); resize();

let t0 = performance.now(), last = t0, slowMs = 16, frameCount = 0;
let simT = 0, lastDraw = -1e9;     // simT is the shader's clock: it only runs while the shader is drawing, so pausing holds the frame
const udata = new Float32Array(40);  // struct U = res(2) mouse(2) time(1) +pad to 8 floats, then 8 x vec4 trail = 160 bytes
function frame(now){
  requestAnimationFrame(frame);
  if (window.shaderPaused || paused) {   // no GPU work: the How tab, or the play/pause button. Paused, a change still draws one frame so it shows
    last = now;
    if (window.shaderPaused || !needsDraw) { if (shotQueue.length) saveShot(); if (gif) gifTick(now); return; }
    needsDraw = false;
  }
  if (fpsCap && now - lastDraw < 1000 / fpsCap - 3) return;   // frame-rate cap (3 ms of slack for display timing)
  lastDraw = now;
  const dt = Math.max(.001, (now - last) / 1000); last = now;
  simT += dt * (reduceMotion ? .25 : 1);
  // quality guard: if frames keep taking over ~30ms (a weak or busy GPU), render fewer pixels. Never goes below 0.7x.
  slowMs += (Math.min(dt * 1000, 100) - slowMs) * .05;
  if (adapt && ++frameCount > 150 && frameCount % 60 === 0 && slowMs > 30 && dprCap > .7) { dprCap = Math.max(.7, dprCap * .8); resize(true); }
  const px0 = mouse.x, py0 = mouse.y;
  mouse.x += (mouse.tx - mouse.x) * .06; mouse.y += (mouse.ty - mouse.y) * .06;   // smooth follow
  presence += ((inside ? 1 : 0) - presence) * .08;
  speed += (Math.hypot(mouse.x - px0, mouse.y - py0) / canvas.height / dt - speed) * .12;   // screen-heights / second

  let px = mouse.x, py = mouse.y;   // chain: each trail point chases the previous one
  trail.forEach((t, i) => {
    t.x += (px - t.x) * RATES[i]; t.y += (py - t.y) * RATES[i]; px = t.x; py = t.y;
    udata.set([t.x, t.y, i === 0 ? presence : 0, i === 0 ? speed : 0], 8 + i * 4);
  });
  udata.set([canvas.width, canvas.height, mouse.x, mouse.y, simT, prm.blob]);
  R.draw(ctx.getCurrentTexture().createView(), udata, prm);

  if (gif) gifTick(now);
  if (shotQueue.length) saveShot();
}
function saveFile(blob, name){
  const a = document.createElement('a'), url = URL.createObjectURL(blob);
  a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
function saveShot(){   // grab the canvas (same task as the draw while running; the last frame while paused)
  const modes = shotQueue; shotQueue = [];
  if (modes.includes('svg')) {          // an SVG that wraps the frame as a picture: the shader is a bitmap, so this is not vector art
    const w = canvas.width, h = canvas.height, png = canvas.toDataURL('image/png');
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><image width="${w}" height="${h}" href="${png}"/></svg>`;
    saveFile(new Blob([svg], { type: 'image/svg+xml' }), 'vhsynth.svg');
  }
  if (modes.includes('png')) canvas.toBlob(b => saveFile(b, 'vhsynth.png'), 'image/png');
}
// GIF: copy each frame into a small canvas and quantize it to a fixed 256-colour palette (3 bits red, 3 green, 2 blue)
let gifCv = null;
function gifTick(now){
  if (now - gif.last < GIF.every) return;
  gif.last = now;
  const w = GIF.width, h = Math.round(w * canvas.height / canvas.width);
  if (!gifCv) gifCv = document.createElement('canvas');
  gifCv.width = w; gifCv.height = h;
  const g = gifCv.getContext('2d', { willReadFrequently: true });
  g.drawImage(canvas, 0, 0, w, h);
  const d = g.getImageData(0, 0, w, h).data, idx = new Uint8Array(w * h);
  for (let i = 0, j = 0; i < idx.length; i++, j += 4) idx[i] = ((d[j] >> 5) << 5) | ((d[j + 1] >> 5) << 2) | (d[j + 2] >> 6);
  gif.w = w; gif.h = h; gif.frames.push(idx);
  if (gif.t0 === undefined) gif.t0 = now;
  if (gif.frames.length < GIF.frames) { $('shotGif').textContent = 'GIF ' + gif.frames.length + '/' + GIF.frames; return; }
  // play back at the speed it was recorded, whatever the GPU managed (GIF delays are in hundredths of a second)
  const delay = Math.max(2, Math.round((now - gif.t0) / (GIF.frames - 1) / 10));
  const bytes = gifEncode(w, h, gif.frames, delay);
  gif = null; $('shotGif').textContent = 'GIF';
  saveFile(new Blob([bytes], { type: 'image/gif' }), 'vhsynth.gif');
}
// a minimal GIF89a writer: a global 256-colour table, one image per frame, LZW with a fixed 9-bit code width
function gifEncode(w, h, frames, delay){
  const out = [], str = s => { for (const c of s) out.push(c.charCodeAt(0)); }, u16 = v => out.push(v & 255, (v >> 8) & 255);
  str('GIF89a'); u16(w); u16(h); out.push(0xF7, 0, 0);
  for (let i = 0; i < 256; i++) out.push((i >> 5) * 36, ((i >> 2) & 7) * 36, (i & 3) * 85);
  out.push(0x21, 0xFF, 11); str('NETSCAPE2.0'); out.push(3, 1, 0, 0, 0);          // loop forever
  for (const px of frames) {
    out.push(0x21, 0xF9, 4, 0, delay & 255, delay >> 8, 0, 0);                    // frame delay
    out.push(0x2C); u16(0); u16(0); u16(w); u16(h); out.push(0);
    out.push(8);                                                                  // minimum code size
    const data = lzw(px, 8);
    for (let i = 0; i < data.length; i += 255) { const n = Math.min(255, data.length - i); out.push(n); for (let j = 0; j < n; j++) out.push(data[i + j]); }
    out.push(0);
  }
  out.push(0x3B);
  return new Uint8Array(out);
}
function lzw(pixels, minCode){
  const clear = 1 << minCode, eoi = clear + 1, WIDTH = minCode + 1, LIMIT = 500;   // reset before the table reaches the 9-bit limit
  const out = []; let acc = 0, bits = 0;
  const emit = code => { acc |= code << bits; bits += WIDTH; while (bits >= 8) { out.push(acc & 255); acc >>= 8; bits -= 8; } };
  const dict = new Map(); let next = eoi + 1;
  emit(clear);
  let prefix = pixels[0];
  for (let i = 1; i < pixels.length; i++) {
    const k = pixels[i], key = prefix * 256 + k, found = dict.get(key);
    if (found !== undefined) { prefix = found; continue; }
    emit(prefix);
    if (next < LIMIT) { dict.set(key, next); next++; }
    else { emit(clear); dict.clear(); next = eoi + 1; }
    prefix = k;
  }
  emit(prefix); emit(eoi);
  if (bits > 0) out.push(acc & 255);
  return out;
}

// performance section and play/pause
document.querySelectorAll('#perf button').forEach(b => b.onclick = () => setQuality(b.dataset.q));
document.querySelectorAll('#perfRate button').forEach(b => b.onclick = () => setFps(+b.dataset.fps));
$('playBtn').onclick = () => setPaused(!paused);
addEventListener('keydown', e => {   // Space or P plays and pauses, unless the key is for a control or the editor
  if (!(e.key === ' ' || e.key.toLowerCase() === 'p') || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.target.closest?.('button, input, textarea, select, [contenteditable]')) return;
  e.preventDefault(); setPaused(!paused);
});
markLook();
markPerf();

initGPU().then(() => { showTab('scene'); tryBuild('scene'); tryBuild('post'); requestAnimationFrame(frame); })
  .catch(e => { $('nogpuMsg').textContent = e.message + ' Use a recent Chrome/Edge (113+), Safari 18+, or Firefox with WebGPU enabled.'; $('nogpu').style.display = 'grid'; document.body.classList.add('no-gpu'); });
