/**
 * Lightweight 2D shallow-water wave heightfield for top-down ocean ripples.
 *
 * Design goals:
 * - Decoupled physical resolution (fixed ~16px cells, capped at 128x84) so wave
 *   speed and wavelength stay consistent across gridScale, DPR, and glyph modes
 *   while keeping simulation cost under ~0.1 ms/frame.
 * - 9-point isotropic Laplacian stencil (Mehrstellen) for round wavefronts
 *   without 45-degree diamond artifacts.
 * - Active bounding-box tracking + automatic zero-cost sleep when calm.
 * - Zero per-frame heap allocations (preallocated Float32Array / Int32Array).
 */
import { clamp } from "./math";

const BASE_CELL_PX = 16;
const MAX_GW = 128;
const MAX_GH = 84;
const SUBSTEP = 1 / 36;
const MAX_SUBSTEPS = 3;
/** Wave speed squared (strictly below the 9-point CFL limit 0.375). */
const C2 = 0.20;
/** Per-substep energy damping (~2.5s graceful decay at 36 Hz). */
const DAMPING = 0.962;
/** Extra damping inside the 2-cell absorbing sponge border. */
const SPONGE = 0.90;
const SLEEP_EPS = 0.005;
const MAX_AMP = 1.6;

export class RippleField {
  gw = 0;
  gh = 0;
  cellPx = BASE_CELL_PX;
  invCellPx = 1 / BASE_CELL_PX;
  width = 0;
  height = 0;

  /** True whenever non-negligible wave energy exists. */
  active = false;

  /** Current heightfield buffer (readable directly for O(1) queries). */
  curr = new Float32Array(0);
  private prev = new Float32Array(0);
  private next = new Float32Array(0);

  /** Sparse list of physical cells with |h| >= visibleThreshold after last step. */
  visibleCells = new Int32Array(0);
  visibleCount = 0;

  /** Active simulation rectangle in physical grid coordinates (inclusive). */
  minX = 0;
  maxX = -1;
  minY = 0;
  maxY = -1;

  private acc = 0;

  // Scratch outputs of sample() to avoid allocations.
  sH = 0;
  sGx = 0;
  sGy = 0;

  resize(width: number, height: number) {
    this.width = width;
    this.height = height;
    if (width < 1 || height < 1) {
      this.gw = 0;
      this.gh = 0;
      this.active = false;
      this.visibleCount = 0;
      return;
    }
    const cellPx = Math.max(BASE_CELL_PX, width / MAX_GW, height / MAX_GH);
    const gw = Math.max(4, Math.ceil(width / cellPx) + 1);
    const gh = Math.max(4, Math.ceil(height / cellPx) + 1);
    this.cellPx = cellPx;
    this.invCellPx = 1 / cellPx;

    if (gw !== this.gw || gh !== this.gh) {
      this.gw = gw;
      this.gh = gh;
      const n = gw * gh;
      this.curr = new Float32Array(n);
      this.prev = new Float32Array(n);
      this.next = new Float32Array(n);
      this.visibleCells = new Int32Array(n);
    } else {
      this.curr.fill(0);
      this.prev.fill(0);
      this.next.fill(0);
    }
    this.active = false;
    this.visibleCount = 0;
    this.acc = 0;
    this.minX = gw;
    this.maxX = -1;
    this.minY = gh;
    this.maxY = -1;
  }

  clear() {
    if (!this.active && this.visibleCount === 0) return;
    this.curr.fill(0);
    this.prev.fill(0);
    this.next.fill(0);
    this.active = false;
    this.visibleCount = 0;
    this.acc = 0;
    this.minX = this.gw;
    this.maxX = -1;
    this.minY = this.gh;
    this.maxY = -1;
  }

  /**
   * Inject a smooth cosine-bell displacement into the heightfield.
   * Positive strength pushes a depression that rebounds into an outward ring.
   */
  impulse(px: number, py: number, radiusPx: number, strength: number) {
    const { gw, gh, invCellPx, curr } = this;
    if (gw < 4 || gh < 4 || Math.abs(strength) < 1e-4) return;
    const gx = px * invCellPx;
    const gy = py * invCellPx;
    const r = Math.max(1.1, radiusPx * invCellPx);
    const rCeil = Math.ceil(r);
    const x0 = Math.max(1, Math.floor(gx) - rCeil);
    const x1 = Math.min(gw - 2, Math.floor(gx) + rCeil);
    const y0 = Math.max(1, Math.floor(gy) - rCeil);
    const y1 = Math.min(gh - 2, Math.floor(gy) + rCeil);
    if (x0 > x1 || y0 > y1) return;

    const invR = Math.PI / r;
    const r2 = r * r;
    for (let y = y0; y <= y1; y++) {
      const dy = y - gy;
      const dy2 = dy * dy;
      const rowOff = y * gw;
      for (let x = x0; x <= x1; x++) {
        const dx = x - gx;
        const d2 = dx * dx + dy2;
        if (d2 >= r2) continue;
        const k = 0.5 * (1 + Math.cos(Math.sqrt(d2) * invR));
        const idx = rowOff + x;
        curr[idx] = clamp(curr[idx] + strength * k, -MAX_AMP, MAX_AMP);
      }
    }

    if (!this.active) {
      this.minX = x0;
      this.maxX = x1;
      this.minY = y0;
      this.maxY = y1;
      this.active = true;
    } else {
      if (x0 < this.minX) this.minX = x0;
      if (x1 > this.maxX) this.maxX = x1;
      if (y0 < this.minY) this.minY = y0;
      if (y1 > this.maxY) this.maxY = y1;
    }
  }

  /**
   * Inject a continuous stroke along a moving segment (pointer drag or whale
   * tail sweep), naturally generating Kelvin V-wakes in the 2D wave solver.
   */
  stroke(x0: number, y0: number, x1: number, y1: number, radiusPx: number, strength: number) {
    const dist = Math.hypot(x1 - x0, y1 - y0);
    const stepPx = Math.max(this.cellPx * 0.6, radiusPx * 0.55);
    const steps = clamp(Math.ceil(dist / stepPx), 1, 8);
    const perStep = strength / Math.sqrt(steps);
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      this.impulse(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, radiusPx, perStep);
    }
  }

  /** Advance the shallow-water PDE and collect sparse visible wave cells. */
  step(dt: number, visibleThreshold = 0.045) {
    if (!this.active || this.gw < 4 || this.gh < 4) {
      this.visibleCount = 0;
      return;
    }
    this.acc += Math.min(0.1, Math.max(0, dt));
    let substeps = 0;
    while (this.acc >= SUBSTEP && substeps < MAX_SUBSTEPS) {
      this.acc -= SUBSTEP;
      substeps++;
    }
    if (substeps === MAX_SUBSTEPS && this.acc > SUBSTEP) this.acc = 0;
    if (substeps === 0) substeps = 1;

    const { gw, gh } = this;
    const xLimit = gw - 2;
    const yLimit = gh - 2;
    const spongeXHi = gw - 3;
    const spongeYHi = gh - 3;

    for (let s = 0; s < substeps; s++) {
      const isLast = s === substeps - 1;
      const curr = this.curr;
      const prev = this.prev;
      const next = this.next;

      const x0 = this.minX > 1 ? this.minX - 1 : 1;
      const x1 = this.maxX < xLimit ? this.maxX + 1 : xLimit;
      const y0 = this.minY > 1 ? this.minY - 1 : 1;
      const y1 = this.maxY < yLimit ? this.maxY + 1 : yLimit;

      let nMinX = gw;
      let nMaxX = -1;
      let nMinY = gh;
      let nMaxY = -1;
      let maxAbs = 0;
      let vCount = 0;
      const visible = this.visibleCells;

      for (let y = y0; y <= y1; y++) {
        const rowOff = y * gw;
        const upOff = rowOff - gw;
        const dnOff = rowOff + gw;
        const edgeY = y <= 2 || y >= spongeYHi;
        for (let x = x0; x <= x1; x++) {
          const i = rowOff + x;
          const c = curr[i];
          // 9-point isotropic Laplacian: (4*cardinals + diagonals - 20*center) / 6
          const lap = (
            4 * (curr[i - 1] + curr[i + 1] + curr[upOff + x] + curr[dnOff + x]) +
            (curr[upOff + x - 1] + curr[upOff + x + 1] + curr[dnOff + x - 1] + curr[dnOff + x + 1]) -
            20 * c
          ) * (1 / 6);

          let h = (2 * c - prev[i] + C2 * lap) * DAMPING;
          if (edgeY || x <= 2 || x >= spongeXHi) h *= SPONGE;

          const ah = h < 0 ? -h : h;
          if (ah > 1e-4) {
            if (h > MAX_AMP) h = MAX_AMP;
            else if (h < -MAX_AMP) h = -MAX_AMP;
            next[i] = h;
            if (ah > maxAbs) maxAbs = ah;
            if (x < nMinX) nMinX = x;
            if (x > nMaxX) nMaxX = x;
            if (y < nMinY) nMinY = y;
            if (y > nMaxY) nMaxY = y;
            if (isLast && ah >= visibleThreshold) {
              visible[vCount++] = i;
            }
          } else {
            next[i] = 0;
          }
        }
      }

      // Rotate ring buffers without allocation.
      this.prev = curr;
      this.curr = next;
      this.next = prev;

      if (maxAbs < SLEEP_EPS || nMaxX < nMinX) {
        this.clear();
        return;
      }

      this.minX = nMinX;
      this.maxX = nMaxX;
      this.minY = nMinY;
      this.maxY = nMaxY;
      if (isLast) this.visibleCount = vCount;
    }
  }

  /**
   * Bilinear height + central-difference gradient sample at CSS pixel (px, py).
   * Writes results to sH, sGx, sGy and returns sH.
   */
  sample(px: number, py: number): number {
    if (!this.active) {
      this.sH = 0;
      this.sGx = 0;
      this.sGy = 0;
      return 0;
    }
    const { gw, gh, invCellPx, curr } = this;
    const fx = px * invCellPx;
    const fy = py * invCellPx;
    const x = fx | 0;
    const y = fy | 0;
    if (x < 1 || y < 1 || x >= gw - 2 || y >= gh - 2) {
      this.sH = 0;
      this.sGx = 0;
      this.sGy = 0;
      return 0;
    }
    const tx = fx - x;
    const ty = fy - y;
    const i00 = y * gw + x;
    const i10 = i00 + 1;
    const i01 = i00 + gw;
    const i11 = i01 + 1;
    const h00 = curr[i00];
    const h10 = curr[i10];
    const h01 = curr[i01];
    const h11 = curr[i11];
    const h0 = h00 + (h10 - h00) * tx;
    const h1 = h01 + (h11 - h01) * tx;
    const h = h0 + (h1 - h0) * ty;
    this.sH = h;
    // Smooth gradient across the cell for wavefront tangent direction & caustics.
    this.sGx = ((h10 - h00) * (1 - ty) + (h11 - h01) * ty);
    this.sGy = ((h01 - h00) * (1 - tx) + (h11 - h10) * tx);
    return h;
  }
}
