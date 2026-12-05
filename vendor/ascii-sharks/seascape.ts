/**
 * Ambient ocean environment for top-down perspective rendering:
 *
 * 1. Perspective seabed & coral reef layer:
 *    Precomputed once per resize into sparse typed arrays (~5–8% of cells),
 *    leaving the central hero composer band clear while clustering terraced
 *    coral outcrops, swaying sea fans/kelp, and deep sand ridges around the
 *    water column. Passing wind swells project moving sunlit caustic dapples
 *    across the reef crests in O(reefCount) time.
 *
 * 2. Wind-driven ocean swells:
 *    Multi-harmonic directional traveling wave trains (primary swell + angled
 *    cross-swell + slow wave-group packet envelope) evaluated via a 1024-entry
 *    sine LUT with incremental phase stepping (zero per-cell trig calls, zero
 *    per-frame heap allocations). Produces natural broken ocean wave crests
 *    and whitecap glints even when the user is not interacting.
 */
import { clamp, hash3, smoothstep, TAU } from "./math";
import type { RenderMode } from "./poetic";

export const REEF_SAND = 1;
export const REEF_ROCK = 2;
export const REEF_CORAL = 3;
export const REEF_KELP = 4;

const LUT_BITS = 10;
const LUT_SIZE = 1 << LUT_BITS;
const LUT_MASK = LUT_SIZE - 1;
const QUARTER = LUT_SIZE >> 2;
const RAD_TO_LUT = LUT_SIZE / TAU;

const SIN_LUT = new Float32Array(LUT_SIZE);
for (let i = 0; i < LUT_SIZE; i++) {
  SIN_LUT[i] = Math.sin((i / LUT_SIZE) * TAU);
}

function valueNoise2D(x: number, y: number, seed: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const a = hash3(ix, iy, seed);
  const b = hash3(ix + 1, iy, seed);
  const c = hash3(ix, iy + 1, seed);
  const d = hash3(ix + 1, iy + 1, seed);
  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
}

function fbm2D(x: number, y: number, seed: number): number {
  return valueNoise2D(x, y, seed) * 0.65 + valueNoise2D(x * 2.07 + 13.4, y * 2.07 - 7.1, seed + 17) * 0.35;
}

export class Seascape {
  cols = 0;
  rows = 0;
  cw = 12;
  ch = 18;
  width = 0;
  height = 0;

  // Sparse precomputed seabed & coral reef cells (built once on resize).
  reefCells = new Int32Array(0);
  reefKind = new Uint8Array(0);
  reefElev = new Float32Array(0);
  reefPhase = new Float32Array(0);
  reefSeed = new Uint8Array(0);
  reefX = new Float32Array(0);
  reefY = new Float32Array(0);
  reefCount = 0;

  // Reusable sparse wind-swell crest buffers populated each frame (zero alloc).
  swellCells = new Int32Array(0);
  swellAmp = new Float32Array(0);
  /** 0 = horizontal/primary crest, 1 = slanted '/', 2 = slanted '\', 3 = foam/glint peak */
  swellKind = new Uint8Array(0);
  swellCount = 0;

  // Cached per-frame wave-train parameters for O(1) caustic queries on reef & deep whales.
  private k1x = 0;
  private k1y = 0;
  private w1t = 0;
  private k2x = 0;
  private k2y = 0;
  private w2t = 0;
  private k3x = 0;
  private k3y = 0;
  private w3t = 0;
  /** Primary wavefront tangent class: 0='-', 1='/', 2='\' */
  private crestSlope = 1;

  resize(cols: number, rows: number, cw: number, ch: number, width: number, height: number) {
    this.cols = cols;
    this.rows = rows;
    this.cw = cw;
    this.ch = ch;
    this.width = width;
    this.height = height;
    this.swellCount = 0;
    if (cols < 2 || rows < 2 || width < 1 || height < 1) {
      this.reefCount = 0;
      return;
    }

    const total = cols * rows;
    const maxSwells = Math.min(total, Math.max(256, Math.ceil(total * 0.22)));
    if (this.swellCells.length < maxSwells) {
      this.swellCells = new Int32Array(maxSwells);
      this.swellAmp = new Float32Array(maxSwells);
      this.swellKind = new Uint8Array(maxSwells);
    }

    this.buildReef();
  }

  /**
   * Procedurally place perspective coral reef outcrops, swaying kelp fringes,
   * and deep seabed sand contours around the hero frame. Keeps the central
   * composer area as open deep water for readability.
   */
  private buildReef() {
    const { cols, rows, cw, ch, width: W, height: H } = this;
    const minSide = Math.min(W, H);
    const maxReef = Math.min(cols * rows, Math.max(180, Math.ceil(cols * rows * 0.075)));
    if (this.reefCells.length < maxReef) {
      this.reefCells = new Int32Array(maxReef);
      this.reefKind = new Uint8Array(maxReef);
      this.reefElev = new Float32Array(maxReef);
      this.reefPhase = new Float32Array(maxReef);
      this.reefSeed = new Uint8Array(maxReef);
      this.reefX = new Float32Array(maxReef);
      this.reefY = new Float32Array(maxReef);
    }

    // Organic coral reef outcrops framing the periphery around the composer.
    const clusters: [number, number, number, number][] = [
      [W * 0.11, H * 0.20, minSide * 0.17, 1.04],
      [W * 0.88, H * 0.80, minSide * 0.19, 1.06],
      [W * 0.88, H * 0.18, minSide * 0.15, 0.94],
      [W * 0.14, H * 0.83, minSide * 0.16, 0.98],
      [W * 0.54, H * 0.93, minSide * 0.12, 0.82],
    ];

    const halfCw = cw * 0.5;
    const halfCh = ch * 0.5;
    const cxW = W * 0.5;
    const cyW = H * 0.52;
    const clearRx = W * 0.34;
    const clearRy = H * 0.22;
    const noiseScale = 1 / Math.max(54, minSide * 0.10);

    let count = 0;
    for (let r = 0; r < rows; r++) {
      const py = r * ch + halfCh;
      const rowOff = r * cols;
      for (let c = 0; c < cols; c++) {
        if (count >= maxReef) break;
        const px = c * cw + halfCw;

        // Soft elliptical clearing beneath the central composer card.
        const ecx = (px - cxW) / clearRx;
        const ecy = (py - cyW) / clearRy;
        const centerDist2 = ecx * ecx + ecy * ecy;
        const centerMask = smoothstep(0.75, 1.55, centerDist2);

        // Compute bathymetric elevation from sculptural coral atolls + warped fBm.
        let mound = 0;
        for (let m = 0; m < clusters.length; m++) {
          const dx = px - clusters[m][0];
          const dy = py - clusters[m][1];
          const rad = clusters[m][2];
          const d2 = (dx * dx + dy * dy) / (rad * rad);
          if (d2 < 1.25) {
            const falloff = Math.max(0, 1 - d2 * 0.80);
            const val = falloff * falloff * clusters[m][3];
            if (val > mound) mound = val;
          }
        }

        const nBase = fbm2D(px * noiseScale, py * noiseScale, 101);
        const nDetail = valueNoise2D(px * noiseScale * 2.9, py * noiseScale * 2.9, 307);
        const elev = clamp((mound * 0.92 + (nBase - 0.42) * 0.48) * (0.25 + 0.75 * centerMask), 0, 1);

        let kind = 0;
        const hCell = hash3(c, r, 509);
        if (elev >= 0.56) {
          // Dense branching coral heads perched on the reef crest.
          if (nDetail > 0.34 && hCell > 0.32) kind = REEF_CORAL;
          else if (hCell > 0.68) kind = REEF_ROCK;
        } else if (elev >= 0.36) {
          // Terraced reef rim with swaying kelp/sea-fans along the outer drop-off.
          if (elev < 0.46 && nDetail > 0.54 && hCell > 0.56) kind = REEF_KELP;
          else if (nDetail > 0.38 && hCell > 0.62) kind = REEF_ROCK;
        } else if (centerMask > 0.45) {
          // Subtle deep seabed contour sand ripples across open abyssal zones.
          const ridge = Math.sin(px * 0.025 + py * 0.018 + nBase * 5.2);
          if (ridge > 0.935 && hCell > 0.70) kind = REEF_SAND;
        }

        if (kind === 0) continue;

        this.reefCells[count] = rowOff + c;
        this.reefKind[count] = kind;
        this.reefElev[count] = elev;
        this.reefPhase[count] = hash3(c, r, 733) * TAU;
        this.reefSeed[count] = Math.floor(hash3(c, r, 911) * 255);
        this.reefX[count] = px;
        this.reefY[count] = py;
        count++;
      }
      if (count >= maxReef) break;
    }
    this.reefCount = count;
  }

  /**
   * Advance the wind-driven traveling swell model and collect sparse visible
   * surface crest cells. Pure LUT phase arithmetic (~0.08–0.16 ms on 1440×900).
   */
  updateSwells(t: number, renderMode: RenderMode) {
    const { cols, rows, cw, ch, swellCells, swellAmp, swellKind } = this;
    this.swellCount = 0;
    if (cols < 2 || rows < 2) return;

    const poetic = renderMode === "poetic";
    // Slowly veering trade wind blowing gently across the ocean surface.
    const windAng = -0.40 + 0.11 * Math.sin(t * 0.045);
    const cos1 = Math.cos(windAng);
    const sin1 = Math.sin(windAng);
    const crossAng = windAng + 0.56;
    const cos2 = Math.cos(crossAng);
    const sin2 = Math.sin(crossAng);
    const grpAng = windAng - 0.32;
    const cos3 = Math.cos(grpAng);
    const sin3 = Math.sin(grpAng);

    // Wavelengths in CSS pixels, converted directly into LUT units/px.
    const freq1 = (TAU / (poetic ? 310 : 235)) * RAD_TO_LUT;
    const freq2 = (TAU / (poetic ? 195 : 138)) * RAD_TO_LUT;
    const freq3 = (TAU / 490) * RAD_TO_LUT;

    const k1x = cos1 * freq1;
    const k1y = sin1 * freq1;
    const w1t = t * (poetic ? 0.92 : 1.38) * RAD_TO_LUT;

    const k2x = cos2 * freq2;
    const k2y = sin2 * freq2;
    const w2t = t * (poetic ? 1.15 : 1.78) * RAD_TO_LUT;

    const k3x = cos3 * freq3;
    const k3y = sin3 * freq3;
    const w3t = t * 0.32 * RAD_TO_LUT;

    this.k1x = k1x;
    this.k1y = k1y;
    this.w1t = w1t;
    this.k2x = k2x;
    this.k2y = k2y;
    this.w2t = w2t;
    this.k3x = k3x;
    this.k3y = k3y;
    this.w3t = w3t;

    // Tangent direction of primary swell ridges.
    const absCos = Math.abs(cos1);
    const absSin = Math.abs(sin1);
    this.crestSlope = absSin > absCos * 1.9 ? 0 : (cos1 * sin1 > 0 ? 1 : 2);

    const dpx1 = k1x * cw;
    const dpy1 = k1y * ch;
    const dpx2 = k2x * cw;
    const dpy2 = k2y * ch;
    const dpx3 = k3x * cw;
    const dpy3 = k3y * ch;

    const base1 = k1x * (cw * 0.5) + k1y * (ch * 0.5) - w1t;
    const base2 = k2x * (cw * 0.5) + k2y * (ch * 0.5) - w2t;
    const base3 = k3x * (cw * 0.5) + k3y * (ch * 0.5) - w3t;

    // Emit coherent, unbroken ocean wave crest ribbons (thin top slice of trochoidal
    // height) so swells read as natural wind-driven waves rather than scattered dots.
    const thresh = poetic ? 0.64 : 0.56;
    const invSpan = 1 / (1 - thresh);
    const maxSwells = swellCells.length;
    const rowStride = poetic ? 2 : 1;
    let count = 0;

    for (let r = 0; r < rows; r += rowStride) {
      const rowOff = r * cols;
      let p1 = base1 + r * dpy1;
      let p2 = base2 + r * dpy2;
      let p3 = base3 + r * dpy3;

      for (let c = 0; c < cols; c++) {
        const s1 = SIN_LUT[(p1 | 0) & LUT_MASK];
        const s2 = SIN_LUT[(p2 | 0) & LUT_MASK];
        const raw = s1 * 0.64 + s2 * 0.36;
        if (raw > thresh) {
          const s3 = SIN_LUT[(p3 | 0) & LUT_MASK];
          const groupEnv = 0.48 + 0.52 * (0.5 + 0.5 * s3);
          const height = raw * groupEnv;
          if (height > thresh) {
            const amp = clamp((height - thresh) * invSpan, 0, 1);
            if (amp > 0.12) {
              swellCells[count] = rowOff + c;
              swellAmp[count] = amp;
              if (amp > 0.72 && s1 > 0.76 && s2 > 0.58) {
                swellKind[count] = 3; // sunlit crest / whitecap glint
              } else {
                const c1 = SIN_LUT[((p1 | 0) + QUARTER) & LUT_MASK];
                const c2 = SIN_LUT[((p2 | 0) + QUARTER) & LUT_MASK];
                const gx = cos1 * c1 * 0.64 + cos2 * c2 * 0.36;
                const gy = sin1 * c1 * 0.64 + sin2 * c2 * 0.36;
                const ax = gx < 0 ? -gx : gx;
                const ay = gy < 0 ? -gy : gy;
                if (ay > ax * 1.45) swellKind[count] = 0;
                else swellKind[count] = gx * gy > 0 ? 1 : 2;
              }
              count++;
              if (count >= maxSwells) {
                this.swellCount = count;
                return;
              }
            }
          }
        }
        p1 += dpx1;
        p2 += dpx2;
        p3 += dpx3;
      }
    }
    this.swellCount = count;
  }

  /**
   * Fast O(1) caustic sunlight intensity in [0, 1] at CSS pixel (px, py),
   * driven by the same overhead wind swells so light dapples travel smoothly
   * across the seabed coral reef and submerged whales.
   */
  sampleCaustic(px: number, py: number): number {
    const i1 = ((px * this.k1x + py * this.k1y - this.w1t) | 0) & LUT_MASK;
    const i2 = ((px * this.k2x + py * this.k2y - this.w2t) | 0) & LUT_MASK;
    const v = SIN_LUT[i1] * 0.6 + SIN_LUT[i2] * 0.4;
    if (v <= 0.12) return 0;
    const norm = (v - 0.12) / 0.88;
    return norm * norm;
  }
}
