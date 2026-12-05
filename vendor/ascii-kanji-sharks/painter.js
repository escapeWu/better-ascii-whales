/**
 * Draws the Ocean onto a square grid, one kanji per cell.
 *
 * Whale cells are classified against the body (rounded snout, tapering
 * flank, fins, tail) with five samples per cell. Covered cells take a skin
 * glyph chosen by tone from the ink-measured ramp, or the kanji that names
 * the part they sit on (目 eye, 鰭 fins, 尾 tail). Partly covered
 * cells become a single brush stroke following the outline (一 丨 ノ 丶).
 */
import { cellSize } from "../ascii-sharks/cells.ts";
import { PoeticField } from "../ascii-sharks/poetic.ts";
import { RippleField } from "../ascii-sharks/ripples.ts";
import { REEF_CORAL, REEF_KELP, REEF_ROCK, REEF_SAND, Seascape } from "../ascii-sharks/seascape.ts";
import { EAT, GlyphAtlas, InkRamp, PART, SFX, SPARK, STROKE, WAKE } from "./glyphs.js";
import { depthScale, SHARK_NODES as SPINE } from "../ascii-sharks/world.ts";
import { humpback, orca, orcaPatch, orcaFlipper, humpbackFlipper, whaleFlukes, whaleSubsampleMayHit } from "../ascii-sharks/whales.ts";
const FISH_GLYPHS = ["鰯", "鰊", "鯵", "鯖", "鰯"];
const KANJI_RIPPLES = ["丶", "氵", "紋", "波", "漣", "漪"];
const POETIC_KANJI_ACCENTS = ["汐", "氵", "氷", "永", "浪", "潮"];
const REEF_SAND_KANJI = ["沙", "丶", "、", "深"];
const REEF_ROCK_KANJI = ["深", "沙", "二", "小"];
const REEF_CORAL_KANJI = ["小", "汐", "氷", "永"];
const REEF_KELP_KANJI = ["ノ", "丨", "川", "丿"];
const TAU = Math.PI * 2;
import { clamp, hash } from "./util.js";

function palette(from, to, steps) {
  const out = [];
  for (let i = 0; i < steps; i++) {
    const t = i / (steps - 1);
    const c = from.map((v, k) => Math.round(v + (to[k] - v) * t));
    out.push(`rgb(${c[0]},${c[1]},${c[2]})`);
  }
  return out;
}

export const THEMES = {
  night: {
    bg: "#03070d",
    vignette: "rgba(0,0,0,0.6)",
    grid: "rgba(120,160,220,0.05)",
    skin: palette([34, 48, 70], [230, 240, 252], 16),
    fill: palette([12, 20, 33], [40, 56, 80], 8),
    fish: palette([48, 64, 88], [176, 196, 222], 8),
    wake: palette([16, 52, 78], [110, 216, 250], 8),
    red: "#ff5b3a",
    eye: "#ffc861",
    glint: "#ffffff",
  },
  paper: {
    bg: "#f1e9d6",
    vignette: "rgba(110,80,40,0.2)",
    grid: "rgba(196,72,52,0.14)",
    skin: palette([196, 188, 172], [16, 15, 14], 16),
    fill: palette([228, 219, 200], [200, 189, 169], 8),
    fish: palette([176, 168, 152], [48, 45, 42], 8),
    wake: palette([206, 206, 196], [64, 100, 140], 8),
    red: "#c4302a",
    eye: "#c4302a",
    glint: "#2f4a8a",
  },
};

const NONE = 0, BODY = 1, DORSAL = 4, PECTORAL = 5, TAIL = 7;
const LAYER_REEF = 0, LAYER_WAKE = 1, LAYER_FISH = 2, LAYER_SHARK = 3;
const SUBSAMPLES = [-0.28, -0.28, 0.28, -0.28, -0.28, 0.28, 0.28, 0.28];
const LIGHT_X = -0.6, LIGHT_Y = -0.8; // from the top-left

const at = (list, tone) => list[Math.round(clamp(tone, 0, 1) * (list.length - 1))];

export class Painter {
  constructor(canvas, gridScale = 1) {
    this.shape = humpback;
    this.gridScale = gridScale;
    this.bodySwing = 1;
    // shortcut: keep cells at least 4 px for legibility and raster cost; revisit for finer grids.
    this.cell = cellSize(gridScale, true)[0];
    this.wake = 1;
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d", { alpha: true });
    this.bg = document.createElement("canvas");
    this.useCssGrid = typeof canvas.style === "object" && canvas.style !== null;
    this.gridOpacity = 0.05;
    this.setFontFamily(getComputedStyle(canvas).fontFamily);
    this.theme = THEMES.paper;
    this.cols = 0;
    this.rows = 0;
    this.frame = 0;
    this.touched = [];
    this.fx = [];
    this.hasEnergy = false;
    this.wakeCells = [];
    this.wakeCacheFrame = -1;
    this.ripples = new RippleField();
    this.poetic = new PoeticField();
    this.seascape = new Seascape();
    this.seascapeEnabled = false;
    this.renderMode = "physics";
    this.rippleStamp = new Uint32Array(0);
    this.rippleFrame = 0;
    this.rippleOverlay = [];
    this.shadowCells = [];
    this.shadowStamp = new Uint32Array(0);
    this.shadowFrame = 0;
    this.shadowStyle = "rgba(2,6,18,0.24)";
    this.reefSandPalette = [];
    this.reefRockPalette = [];
    this.reefCoralPalette = [];
    this.reefKelpPalette = [];
    this.swellPalette = [];
    this.spine = new Float32Array(SPINE * 2);
    this.nodeDepthBuf = new Float32Array(SPINE).fill(1);
    this.nodeScaleBuf = new Float32Array(SPINE).fill(1);
    this.hitDepth = 1;
    this.arc = new Float32Array(SPINE);
    this.arcTotal = 1;
    this.segAx = new Float32Array(SPINE - 1);
    this.segAy = new Float32Array(SPINE - 1);
    this.segSx = new Float32Array(SPINE - 1);
    this.segSy = new Float32Array(SPINE - 1);
    this.segInvLen2 = new Float32Array(SPINE - 1);
    this.segLen = new Float32Array(SPINE - 1);
    this.segInvLen = new Float32Array(SPINE - 1);
    this.segMinX = new Float32Array(SPINE - 1);
    this.segMaxX = new Float32Array(SPINE - 1);
    this.segMinY = new Float32Array(SPINE - 1);
    this.segMaxY = new Float32Array(SPINE - 1);
    this.rowMinC = new Int32Array(0);
    this.rowMaxC = new Int32Array(0);
    this.hitBestK = 0;
    this.finLeft = 0;
    this.finRight = 0;
    // Scratch results of classify(), so the hot loop allocates nothing.
    this.hitS = 0;
    this.hitD = 0;
    this.hitW = 0;
    this.hitSide = 1;
    this.hitTx = 1;
    this.hitTy = 0;
  }

  dispose() {
    this.atlas?.dispose();
    this.bg.width = 0;
    this.bg.height = 0;
    if (this.useCssGrid) {
      this.canvas.style.backgroundImage = "";
      this.canvas.style.backgroundSize = "";
    }
    this.canvas.width = 0;
    this.canvas.height = 0;
  }

  setFontFamily(family) {
    this.atlas?.dispose();
    this.atlas = new GlyphAtlas(family);
    this.ramp = new InkRamp(family);
    if (this.dpr) this.atlas.setCell(Math.round(this.cell * this.dpr));
  }

  get cellWidth() { return this.cell; }
  get cellHeight() { return this.cell; }

  setTheme(dark, gridOpacity = .05, wake = 1, color = '#4d6bfe', eyeColor = 'primary', renderMode = this.renderMode, seascape = this.seascapeEnabled) {
    this.wake = wake;
    this.gridOpacity = gridOpacity;
    this.seascapeEnabled = seascape;
    if (renderMode !== this.renderMode) {
      this.renderMode = renderMode;
      this.ripples.clear();
      this.poetic.clear();
      if (renderMode === "poetic" && this.energy) {
        this.energy.fill(0);
        this.hasEnergy = false;
        this.wakeCells.length = 0;
      }
    }
    const rgb = [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16));
    this.theme = { ...THEMES[dark ? 'night' : 'paper'],
      grid: `rgba(128,128,128,${gridOpacity})`,
      eye: eyeColor === 'primary' ? color : eyeColor === 'black' ? '#ffffff' : '#181818',
      eyeFill: eyeColor === 'primary' ? null : eyeColor === 'black' ? '#000000' : '#ffffff',
      skin: palette(rgb.map(v => v * .45), rgb.map(v => v + (255 - v) * .35), 16),
      fill: Array(8).fill(null),
      fish: palette(rgb.map(v => v * .6), rgb, 8),
      wake: palette(rgb.map(v => v * .6), rgb, 8),
    };
    const poeticDim = this.renderMode === "poetic" ? 0.78 : 1;
    const sandRgb = dark
      ? [Math.round(rgb[0] * 0.35 + 54), Math.round(rgb[1] * 0.42 + 68), Math.round(rgb[2] * 0.45 + 88)]
      : [Math.round(rgb[0] * 0.45 + 68), Math.round(rgb[1] * 0.48 + 76), Math.round(rgb[2] * 0.52 + 86)];
    const rockRgb = dark
      ? [Math.round(rgb[0] * 0.38 + 46), Math.round(rgb[1] * 0.46 + 76), Math.round(rgb[2] * 0.48 + 94)]
      : [Math.round(rgb[0] * 0.42 + 46), Math.round(rgb[1] * 0.48 + 64), Math.round(rgb[2] * 0.50 + 78)];
    const coralRgb = dark
      ? [Math.round(rgb[0] * 0.30 + 132), Math.round(rgb[1] * 0.34 + 92), Math.round(rgb[2] * 0.32 + 108)]
      : [Math.round(rgb[0] * 0.32 + 128), Math.round(rgb[1] * 0.34 + 72), Math.round(rgb[2] * 0.34 + 86)];
    const kelpRgb = dark
      ? [Math.round(rgb[0] * 0.22 + 44), Math.round(rgb[1] * 0.36 + 116), Math.round(rgb[2] * 0.34 + 104)]
      : [Math.round(rgb[0] * 0.24 + 34), Math.round(rgb[1] * 0.38 + 92), Math.round(rgb[2] * 0.34 + 82)];
    const swellRgb = dark
      ? [Math.round(rgb[0] * 0.35 + 150), Math.round(rgb[1] * 0.35 + 162), Math.round(Math.min(255, rgb[2] * 0.35 + 180))]
      : [Math.round(rgb[0] * 0.65 + 24), Math.round(rgb[1] * 0.68 + 28), Math.round(rgb[2] * 0.72 + 34)];
    this.reefSandPalette = [0.14, 0.21, 0.29].map(a => `rgba(${sandRgb.join(',')},${(a * poeticDim).toFixed(2)})`);
    this.reefRockPalette = [0.19, 0.28, 0.38, 0.48].map(a => `rgba(${rockRgb.join(',')},${(a * poeticDim).toFixed(2)})`);
    this.reefCoralPalette = [0.24, 0.36, 0.49, 0.62].map(a => `rgba(${coralRgb.join(',')},${(a * poeticDim).toFixed(2)})`);
    this.reefKelpPalette = [0.22, 0.34, 0.48].map(a => `rgba(${kelpRgb.join(',')},${(a * poeticDim).toFixed(2)})`);
    this.swellPalette = (this.renderMode === "poetic" ? [0.16, 0.26, 0.38, 0.52] : [0.22, 0.36, 0.52, 0.70]).map(a => `rgba(${swellRgb.join(',')},${a.toFixed(2)})`);
    this.shadowStyle = dark ? "rgba(0,2,10,0.48)" : "rgba(18,34,68,0.16)";
    if (wake <= 0) {
      this.ripples.clear();
      this.poetic.clear();
    }
    this.paintBackground();
  }

  resize(width, height, dpr) {
    const cell = cellSize(this.gridScale, true)[0];
    this.width = width;
    this.height = height;
    this.cell = cell;
    this.dpr = dpr;
    this.cols = Math.ceil(width / cell);
    this.rows = Math.ceil(height / cell);
    this.canvas.width = Math.round(width * dpr);
    this.canvas.height = Math.round(height * dpr);
    if (!this.useCssGrid && this.gridOpacity > 0) {
      this.bg.width = this.canvas.width;
      this.bg.height = this.canvas.height;
    } else {
      this.bg.width = 0;
      this.bg.height = 0;
    }
    this.atlas.setCell(Math.round(cell * dpr));

    const n = this.cols * this.rows;
    this.layer = new Uint8Array(n);
    this.depth = new Float32Array(n);
    this.stamp = new Uint32Array(n);
    this.glyph = new Array(n).fill("");
    this.color = new Array(n).fill("");
    this.fill = new Array(n).fill(null);
    this.alpha = new Float32Array(n);
    this.energy = new Float32Array(n);
    this.energyNext = new Float32Array(n);
    this.hasEnergy = false;
    this.wakeCells.length = 0;
    this.wakeCacheFrame = -1;
    this.ripples.resize(width, height);
    this.poetic.resize(width, height);
    this.seascape.resize(this.cols, this.rows, cell, cell, width, height);
    this.rippleStamp = new Uint32Array(n);
    this.rippleFrame = 0;
    this.rippleOverlay.length = 0;
    this.shadowStamp = new Uint32Array(n);
    this.shadowFrame = 0;
    this.shadowCells.length = 0;
    this.touched.length = 0;
    this.fx.length = 0;
    this.rowMinC = new Int32Array(this.rows);
    this.rowMaxC = new Int32Array(this.rows);
    this.paintBackground();
  }

  paintBackground() {
    if (this.useCssGrid) {
      this.bg.width = 0;
      this.bg.height = 0;
      if (!this.cols || this.gridOpacity === 0) {
        this.canvas.style.backgroundImage = "";
        this.canvas.style.backgroundSize = "";
      } else {
        const px = 1 / (this.dpr || 1);
        this.canvas.style.backgroundImage = `linear-gradient(to right, ${this.theme.grid} ${px}px, transparent ${px}px), linear-gradient(to bottom, ${this.theme.grid} ${px}px, transparent ${px}px)`;
        this.canvas.style.backgroundSize = `${this.cell}px ${this.cell}px`;
      }
      return;
    }
    if (!this.cols || this.gridOpacity === 0) {
      this.bg.width = 0;
      this.bg.height = 0;
      return;
    }
    this.bg.width = this.canvas.width;
    this.bg.height = this.canvas.height;
    const g = this.bg.getContext("2d");
    if (!g) return;
    const { theme, cell, dpr } = this;
    const W = this.bg.width;
    const H = this.bg.height;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, W, H);
    // A manuscript-paper grid, one square per character.
    g.strokeStyle = theme.grid;
    g.lineWidth = 1;
    g.beginPath();
    for (let c = 0; c <= this.cols; c++) {
      const x = Math.round(c * cell * dpr) + 0.5;
      g.moveTo(x, 0);
      g.lineTo(x, H);
    }
    for (let r = 0; r <= this.rows; r++) {
      const y = Math.round(r * cell * dpr) + 0.5;
      g.moveTo(0, y);
      g.lineTo(W, y);
    }
    g.stroke();
  }

  render(ocean, dt) {
    if (!this.cols) return;
    this.frame++;
    this.touched.length = 0;
    this.rippleOverlay.length = 0;
    this.shadowCells.length = 0;
    this.shadowFrame++;
    this.consumeEvents(ocean);
    if (this.seascapeEnabled) {
      this.seascape.updateSwells(ocean.time, this.renderMode);
    }
    if (this.wake > 0) {
      if (this.renderMode === "poetic") {
        this.poetic.step(dt);
      } else {
        this.depositWake(ocean, dt);
        this.ripples.step(dt, 0.06);
      }
    }
    for (const sh of ocean.sharks) this.rasterShark(sh, ocean.time);
    this.placeFish(ocean);
    if (this.seascapeEnabled) {
      this.placeSeabed(ocean.time);
      this.placeSwells();
    }
    if (this.wake > 0) {
      if (this.renderMode === "poetic") {
        this.placePoeticRipples();
      } else {
        this.placeWake();
        this.placeRipples();
      }
    }
    this.draw(ocean.time, dt);
  }

  // ── cells ───────────────────────────────────────────────────────────

  cellAt(x, y) {
    const c = Math.floor(x / this.cell);
    const r = Math.floor(y / this.cell);
    if (c < 0 || r < 0 || c >= this.cols || r >= this.rows) return -1;
    return r * this.cols + c;
  }

  /** Claim a cell; higher layers win, and within a layer the nearer thing wins. */
  put(i, layer, depth, glyph, color, fill = null) {
    if (this.stamp[i] !== this.frame) {
      this.stamp[i] = this.frame;
      this.layer[i] = 0;
      this.touched.push(i);
    } else if (layer < this.layer[i] || (layer === this.layer[i] && depth < this.depth[i])) {
      return;
    }
    this.layer[i] = layer;
    this.depth[i] = depth;
    this.glyph[i] = glyph;
    this.color[i] = color;
    this.fill[i] = fill;
  }

  // ── sharks ──────────────────────────────────────────────────────────

  prepareSpineSegments() {
    const { spine, segAx, segAy, segSx, segSy, segInvLen2, segLen, segInvLen, segMinX, segMaxX, segMinY, segMaxY } = this;
    for (let k = 0; k < SPINE - 1; k++) {
      const ax = spine[k * 2];
      const ay = spine[k * 2 + 1];
      const bx = spine[k * 2 + 2];
      const by = spine[k * 2 + 3];
      const sx = bx - ax;
      const sy = by - ay;
      const len2 = sx * sx + sy * sy || 1;
      const len = Math.sqrt(len2);
      segAx[k] = ax;
      segAy[k] = ay;
      segSx[k] = sx;
      segSy[k] = sy;
      segInvLen2[k] = 1 / len2;
      segLen[k] = len;
      segInvLen[k] = 1 / len;
      segMinX[k] = ax < bx ? ax : bx;
      segMaxX[k] = ax > bx ? ax : bx;
      segMinY[k] = ay < by ? ay : by;
      segMaxY[k] = ay > by ? ay : by;
    }
  }

  /** Which part of the current shark (if any) the point lands on. */
  classify(px, py, L) {
    this.prepareSpineSegments();
    return this.classifyFast(px, py, L, 0, SPINE - 2, -1, Infinity);
  }

  classifyFast(px, py, L, kStart, kEnd, hintK, rejectDist2) {
    const { segAx, segAy, segSx, segSy, segInvLen2, segLen, segInvLen, segMinX, segMaxX, segMinY, segMaxY, arc } = this;
    let best = Infinity;
    let bestK = kStart;
    let bestT = 0;

    if (hintK >= kStart && hintK <= kEnd) {
      const dxp = px - segAx[hintK];
      const dyp = py - segAy[hintK];
      const sx = segSx[hintK];
      const sy = segSy[hintK];
      let t = (dxp * sx + dyp * sy) * segInvLen2[hintK];
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
      const rx = dxp - sx * t;
      const ry = dyp - sy * t;
      best = rx * rx + ry * ry;
      bestK = hintK;
      bestT = t;
    }

    for (let k = kStart; k <= kEnd; k++) {
      if (k === hintK) continue;
      let ex = 0;
      if (px < segMinX[k]) ex = segMinX[k] - px;
      else if (px > segMaxX[k]) ex = px - segMaxX[k];
      const ex2 = ex * ex;
      if (ex2 >= best) continue;
      let ey = 0;
      if (py < segMinY[k]) ey = segMinY[k] - py;
      else if (py > segMaxY[k]) ey = py - segMaxY[k];
      if (ex2 + ey * ey >= best) continue;

      const dxp = px - segAx[k];
      const dyp = py - segAy[k];
      const sx = segSx[k];
      const sy = segSy[k];
      let t = (dxp * sx + dyp * sy) * segInvLen2[k];
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
      const rx = dxp - sx * t;
      const ry = dyp - sy * t;
      const d2 = rx * rx + ry * ry;
      if (d2 < best) {
        best = d2;
        bestK = k;
        bestT = t;
      }
    }

    this.hitBestK = bestK;
    if (best > rejectDist2) {
      this.hitD = Infinity;
      return NONE;
    }

    const d = Math.sqrt(best);
    const sx = segSx[bestK];
    const sy = segSy[bestK];
    const invLen = segInvLen[bestK];
    const s = (arc[bestK] + bestT * segLen[bestK]) / this.arcTotal;
    this.hitSide = sx * (py - segAy[bestK]) - sy * (px - segAx[bestK]) >= 0 ? 1 : -1;
    this.hitTx = sx * invLen;
    this.hitTy = sy * invLen;
    const zLocal = this.nodeDepthBuf[bestK] + (this.nodeDepthBuf[bestK + 1] - this.nodeDepthBuf[bestK]) * bestT;
    const scaleLocal = this.nodeScaleBuf[bestK] + (this.nodeScaleBuf[bestK + 1] - this.nodeScaleBuf[bestK]) * bestT;
    const effL = L * scaleLocal;
    this.hitDepth = zLocal;
    const w = this.shape.halfWidth(s) * effL;
    this.hitS = s;
    this.hitD = d;
    this.hitW = w;

    if (d <= w && s <= .945) {
      const across = d / (w || 1);
      if (s > this.shape.dorsal[0] && s < this.shape.dorsal[1] && across < 0.3) return DORSAL;
      return BODY;
    }
    const reach = this.hitSide > 0 ? this.finRight : this.finLeft;
    if (this.shape === orca ? orcaFlipper(s, d, reach) : humpbackFlipper(s, d, reach)) return PECTORAL;
    if (whaleFlukes(s, d / effL)) return TAIL;
    return NONE;
  }

  /** The render spine: the sim spine plus a travelling wave scaled by local 3D perspective depth. */
  buildSpine(sh) {
    this.shape = sh.kind === "orca" ? orca : humpback;
    const { spine, arc, nodeDepthBuf, nodeScaleBuf } = this;
    const n = sh.nodes;
    const L = sh.length;
    const beat = clamp(sh.speed / 60, 0.4, 1.4);
    const nDepth = sh.nodeDepth;
    let maxScale = 0;
    for (let k = 0; k < SPINE; k++) {
      const z = nDepth ? nDepth[k] : sh.depth;
      const sc = depthScale(z);
      nodeDepthBuf[k] = z;
      nodeScaleBuf[k] = sc;
      if (sc > maxScale) maxScale = sc;
    }
    this.maxScale = maxScale || 1;
    for (let k = 0; k < SPINE; k++) {
      const s = k / (SPINE - 1);
      const a = Math.max(0, k - 1);
      const b = Math.min(SPINE - 1, k + 1);
      let tx = n[a * 2] - n[b * 2];
      let ty = n[a * 2 + 1] - n[b * 2 + 1];
      const tl = Math.sqrt(tx * tx + ty * ty) || 1;
      tx /= tl;
      ty /= tl;
      const off = L * nodeScaleBuf[k] * 0.05 * (0.1 + 0.9 * Math.pow(s, 1.8)) * beat * this.bodySwing * Math.sin(sh.phase - s * 5.2);
      spine[k * 2] = n[k * 2] - ty * off;
      spine[k * 2 + 1] = n[k * 2 + 1] + tx * off;
    }
    arc[0] = 0;
    for (let k = 1; k < SPINE; k++) {
      const dx = spine[k * 2] - spine[k * 2 - 2];
      const dy = spine[k * 2 + 1] - spine[k * 2 - 1];
      arc[k] = arc[k - 1] + Math.sqrt(dx * dx + dy * dy);
    }
    this.arcTotal = arc[SPINE - 1] || 1;
    this.prepareSpineSegments();
    // Bank into turns: the inside fin tucks in, the outside one spreads.
    const bank = clamp(sh.turn * 0.45, -0.35, 0.35);
    const flex = 1 + 0.06 * Math.sin(sh.phase * 0.5);
    const shoulderScale = nodeScaleBuf[6];
    this.finRight = L * shoulderScale * this.shape.pectoral[3] * flex * (1 - bank);
    this.finLeft = L * shoulderScale * this.shape.pectoral[3] * flex * (1 + bank);
  }

  /** One eye per side, each exactly one cell, set on the head after the body is drawn. */
  placeEyes(sh) {
    const { spine, arc, nodeScaleBuf, nodeDepthBuf } = this;
    const s = 0.10;
    const target = s * this.arcTotal;
    let k = 0;
    while (k < SPINE - 2 && arc[k + 1] < target) k++;
    const seg = arc[k + 1] - arc[k] || 1;
    const t = (target - arc[k]) / seg;
    const tx = (spine[k * 2 + 2] - spine[k * 2]) / seg;
    const ty = (spine[k * 2 + 3] - spine[k * 2 + 1]) / seg;
    const x = spine[k * 2] + (spine[k * 2 + 2] - spine[k * 2]) * t;
    const y = spine[k * 2 + 1] + (spine[k * 2 + 3] - spine[k * 2 + 1]) * t;
    const headScale = nodeScaleBuf[k] + (nodeScaleBuf[k + 1] - nodeScaleBuf[k]) * t;
    const headDepth = nodeDepthBuf[k] + (nodeDepthBuf[k + 1] - nodeDepthBuf[k]) * t;
    const off = this.shape.halfWidth(s) * sh.length * headScale * 0.62;
    for (const side of [-1, 1]) {
      const i = this.cellAt(x - ty * off * side, y + tx * off * side);
      if (i >= 0 && this.stamp[i] === this.frame && this.layer[i] === LAYER_SHARK) {
        this.put(i, LAYER_SHARK, headDepth, PART.eye, this.theme.eye, this.theme.eyeFill ?? this.fill[i]);
      }
    }
  }

  rasterShark(sh, time) {
    const { cell, cols, rows, theme, ramp, arc, rowMinC, rowMaxC, segMinX, segMaxX, segMinY, segMaxY, nodeScaleBuf, shadowCells, shadowStamp } = this;
    const L = sh.length;
    this.buildSpine(sh);

    const maxL = L * (this.maxScale || 1);
    const reach = Math.max(maxL * 0.3, this.finLeft, this.finRight);
    const subRadius = Math.SQRT2 * 0.28 * cell;
    const finReach = Math.max(this.finLeft, this.finRight);
    const flukeReach = 0.24 * L * nodeScaleBuf[SPINE - 2];
    const padCell = cell + subRadius;

    rowMinC.fill(cols);
    rowMaxC.fill(-1);
    let rMin = rows;
    let rMax = -1;
    for (let k = 0; k < SPINE - 1; k++) {
      const s0 = arc[k] / this.arcTotal;
      const s1 = arc[k + 1] / this.arcTotal;
      const segScale = nodeScaleBuf[k] > nodeScaleBuf[k + 1] ? nodeScaleBuf[k] : nodeScaleBuf[k + 1];
      let rad = (this.shape === orca ? 0.165 : 0.14) * L * segScale;
      if (s1 >= 0.18 && s0 <= 0.52) rad = Math.max(rad, finReach);
      if (s1 >= 0.80) rad = Math.max(rad, flukeReach);
      rad += padCell;
      const sr0 = Math.max(0, Math.floor((segMinY[k] - rad) / cell));
      const sr1 = Math.min(rows - 1, Math.floor((segMaxY[k] + rad) / cell));
      const sc0 = Math.max(0, Math.floor((segMinX[k] - rad) / cell));
      const sc1 = Math.min(cols - 1, Math.floor((segMaxX[k] + rad) / cell));
      if (sr0 > sr1 || sc0 > sc1) continue;
      if (sr0 < rMin) rMin = sr0;
      if (sr1 > rMax) rMax = sr1;
      for (let r = sr0; r <= sr1; r++) {
        if (sc0 < rowMinC[r]) rowMinC[r] = sc0;
        if (sc1 > rowMaxC[r]) rowMaxC[r] = sc1;
      }
    }
    if (rMin > rMax) { this.placeEyes(sh); return; }

    const skip = reach + subRadius;
    const skip2 = skip * skip;
    const ds = subRadius / (maxL || 1);
    const subOff = 0.28 * cell;
    const invCell = 1 / cell;
    const glintTick = Math.floor(time * 2.5);
    const lastSeg = SPINE - 2;
    const castShadow = this.seascapeEnabled;
    const sFrame = this.shadowFrame;

    for (let r = rMin; r <= rMax; r++) {
      const c0 = rowMinC[r];
      const c1 = rowMaxC[r];
      if (c0 > c1) continue;
      const y = (r + 0.5) * cell;
      const rowOff = r * cols;
      let hintK = -1;
      for (let c = c0; c <= c1; c++) {
        const x = (c + 0.5) * cell;
        const part = this.classifyFast(x, y, L, 0, lastSeg, hintK, skip2);
        const bestK = this.hitBestK;
        hintK = bestK;
        const d = this.hitD;
        if (part === NONE) {
          if (d > skip) continue;
          if (!whaleSubsampleMayHit(this.shape === orca, this.hitS, d, this.hitW, maxL, finReach, subRadius, ds)) {
            continue;
          }
        }
        const s = this.hitS;
        const w = this.hitW;
        const side = this.hitSide;
        const tx = this.hitTx;
        const ty = this.hitTy;
        const zLocal = clamp(this.hitDepth, 0, 1);
        const dim = 0.28 + 0.72 * Math.pow(zLocal, 0.85);

        let hits = part === NONE ? 0 : 1;
        if (part !== NONE && (part === BODY || part === DORSAL) && s > 0.06 && s < 0.88 && d + 1.35 * subRadius <= w) {
          hits = 5;
        } else {
          const kLo = bestK > 2 ? bestK - 2 : 0;
          const kHi = bestK + 2 < lastSeg ? bestK + 2 : lastSeg;
          if (this.classifyFast(x - subOff, y - subOff, L, kLo, kHi, bestK, skip2) !== NONE) hits++;
          if (this.classifyFast(x + subOff, y - subOff, L, kLo, kHi, bestK, skip2) !== NONE) hits++;
          if (!(part !== NONE && hits >= 3)) {
            if (this.classifyFast(x - subOff, y + subOff, L, kLo, kHi, bestK, skip2) !== NONE) hits++;
            if (!(part !== NONE && hits >= 3)) {
              if (this.classifyFast(x + subOff, y + subOff, L, kLo, kHi, bestK, skip2) !== NONE) hits++;
            }
          }
        }
        if (hits === 0) continue;
        const coverage = hits * 0.2;
        const i = rowOff + c;
        // Anchored to the body, so a glyph rides along with its patch of skin.
        const key = Math.floor(hash(Math.round(s * L * invCell), Math.round(side * d * invCell), sh.id) * 1e9);

        if (part === NONE || coverage < 0.6) {
          this.put(i, LAYER_SHARK, zLocal, this.stroke(tx, ty), at(theme.skin, (0.2 + 0.3 * coverage) * dim));
          continue;
        }

        if (castShadow) {
          const sc = c + Math.round((zLocal * L * 0.12) / cell) + 1;
          const sr = r + Math.round((zLocal * L * 0.15) / cell) + 1;
          if (sc < cols && sr < rows) {
            const si = sr * cols + sc;
            if (shadowStamp[si] !== sFrame) {
              shadowStamp[si] = sFrame;
              shadowCells.push(si);
            }
          }
        }

        let glyph;
        let tone;
        let color = null;
        if (part === BODY) {
          const across = d / (w || 1);
          const facing = (-ty * side * LIGHT_X + tx * side * LIGHT_Y) * across;
          // Heavy kanji down the spine, light strokes toward the flanks: the
          // drop-off is what rounds the body.
          tone = 1 - 0.95 * Math.pow(across, 1.6) + 0.18 * facing + ((key % 7) - 3) * 0.02;
          glyph = ramp.pick(tone);
          if (tone > 0.55 && key % 23 === 0) glyph = PART.name;
          // Scales catch the light now and then, each on its own clock.
          if (tone > 0.45 && zLocal >= 0.54 && hash(key, glintTick, 3) < 0.025) color = theme.glint;

        } else if (part === DORSAL) {
          glyph = PART.fin;
          tone = 1;
        } else if (part === PECTORAL) {
          glyph = PART.fin;
          const finReach = side > 0 ? this.finRight : this.finLeft;
          tone = 0.42 + 0.25 * (1 - clamp(d / finReach, 0, 1));

        } else {
          glyph = PART.tail;
          tone = 0.55;
        }
        if (this.seascapeEnabled && zLocal < 0.92 && part === BODY) {
          const caust = this.seascape.sampleCaustic(x, y);
          if (caust > 0.05) tone += caust * (1 - zLocal) * 0.28;
        }
        color ??= at(theme.skin, tone * dim);
        if (this.renderMode === "physics" && this.wake > 0 && this.ripples.active && zLocal < 0.92 && part === BODY) {
          const rx = (x * this.ripples.invCellPx) | 0;
          const ry = (y * this.ripples.invCellPx) | 0;
          if (rx > 0 && ry > 0 && rx < this.ripples.gw - 1 && ry < this.ripples.gh - 1) {
            const wh = this.ripples.curr[ry * this.ripples.gw + rx];
            if (wh > 0.04) color = at(theme.skin, (tone + wh * (1.02 - zLocal) * 0.45) * dim);
          }
        }
        const patch = this.shape === orca && part === BODY && orcaPatch(s, d / (w || 1));
        this.put(i, LAYER_SHARK, zLocal, glyph, patch ? '#181818' : color, patch ? '#f5f5f0' : at(theme.fill, tone * dim));
      }
    }
    this.placeEyes(sh);
  }

  /** One brush stroke along the outline's on-screen direction. */
  stroke(tx, ty) {
    let a = Math.atan2(ty, tx);
    if (a < 0) a += Math.PI;
    const deg = (a * 180) / Math.PI;
    if (deg < 22.5 || deg >= 157.5) return STROKE.flat;
    if (deg < 67.5) return STROKE.down; // screen y points down, so this leans like "\"
    if (deg < 112.5) return STROKE.upright;
    return STROKE.up;
  }

  // ── fish & water ────────────────────────────────────────────────────

  placeFish(ocean) {
    const { theme } = this;
    for (const f of ocean.fish) {
      if (!f.alive) continue;
      const i = this.cellAt(f.x, f.y);
      if (i < 0) continue;
      const tone = 0.2 + 0.6 * ((f.depth - 0.5) / 0.5) + 0.35 * f.alarm;
      this.put(i, LAYER_FISH, f.depth, FISH_GLYPHS[f.species], at(theme.fish, tone));
    }
  }

  depositWake(ocean, dt) {
    const { energy } = this;
    const u = this.cell;
    let deposited = false;
    for (const f of ocean.fish) {
      if (!f.alive) continue;
      const i = this.cellAt(f.x, f.y);
      if (i >= 0) {
        energy[i] = Math.min(1.5, energy[i] + 0.008 + f.alarm * 0.025);
        deposited = true;
      }
    }
    for (const sh of ocean.sharks) {
      for (let k = SPINE - 5; k < SPINE; k++) {
        const i = this.cellAt(sh.nodes[k * 2], sh.nodes[k * 2 + 1]);
        if (i >= 0) {
          energy[i] = Math.min(1.5, energy[i] + 0.05 + (sh.speed / u) * 0.004);
          deposited = true;
        }
      }
    }
    if (ocean.pointer.active) {
      this.splashEnergy(ocean.pointer.x, ocean.pointer.y, 1, 0.06);
      deposited = true;
    }
    if (deposited) this.hasEnergy = true;

    this.wakeCells.length = 0;
    this.wakeCacheFrame = this.frame;
    if (!this.hasEnergy) return;

    // Blur and fade, so wakes spread like ripples and die away.
    const { cols, rows, energyNext: next, wake } = this;
    const factor = 0.125 * Math.exp(-dt * 1.4);
    const wakeThreshold = 0.3 / (wake || 1);
    let anyEnergy = false;
    for (let r = 0; r < rows; r++) {
      const rowOff = r * cols;
      const upOff = r > 0 ? rowOff - cols : rowOff;
      const dnOff = r < rows - 1 ? rowOff + cols : rowOff;
      for (let c = 0; c < cols; c++) {
        const i = rowOff + c;
        const e = energy[i];
        const l = c > 0 ? energy[i - 1] : e;
        const rt = c < cols - 1 ? energy[i + 1] : e;
        const up = energy[upOff + c];
        const dn = energy[dnOff + c];
        const v = (e * 4 + l + rt + up + dn) * factor;
        if (v > 1e-4) {
          next[i] = v;
          anyEnergy = true;
          if (v >= wakeThreshold) this.wakeCells.push(i);
        } else {
          next[i] = 0;
        }
      }
    }
    this.energyNext = energy;
    this.energy = next;
    this.hasEnergy = anyEnergy;
  }

  splashEnergy(x, y, radius, amount) {
    const c0 = Math.floor(x / this.cell);
    const r0 = Math.floor(y / this.cell);
    for (let r = r0 - radius; r <= r0 + radius; r++) {
      for (let c = c0 - radius; c <= c0 + radius; c++) {
        if (c < 0 || r < 0 || c >= this.cols || r >= this.rows) continue;
        const d = Math.hypot(c - c0, r - r0);
        if (d > radius + 0.5) continue;
        const i = r * this.cols + c;
        this.energy[i] = Math.min(1.5, this.energy[i] + amount * (1 - d / (radius + 1)));
        this.hasEnergy = true;
      }
    }
  }

  placeSeabed(time) {
    const { seascape } = this;
    const count = seascape.reefCount;
    if (count === 0) return;
    const cells = seascape.reefCells;
    const kinds = seascape.reefKind;
    const elevs = seascape.reefElev;
    const phases = seascape.reefPhase;
    const seeds = seascape.reefSeed;
    const xs = seascape.reefX;
    const ys = seascape.reefY;
    for (let k = 0; k < count; k++) {
      const i = cells[k];
      if (this.stamp[i] === this.frame) continue;
      const caust = seascape.sampleCaustic(xs[k], ys[k]);
      const elev = elevs[k];
      const lift = caust * (0.45 + 0.55 * elev);
      const kind = kinds[k];
      let glyph;
      let color;
      if (kind === REEF_CORAL) {
        glyph = REEF_CORAL_KANJI[seeds[k] % REEF_CORAL_KANJI.length];
        color = this.reefCoralPalette[clamp(Math.floor((elev - 0.50) * 5.2 + lift * 2.2), 0, this.reefCoralPalette.length - 1)];
      } else if (kind === REEF_KELP) {
        const sway = Math.sin(time * 1.15 + phases[k]);
        glyph = REEF_KELP_KANJI[clamp(Math.floor((sway * 0.5 + 0.5) * REEF_KELP_KANJI.length), 0, REEF_KELP_KANJI.length - 1)];
        color = this.reefKelpPalette[clamp(Math.floor(elev * 2.4 + lift * 1.8), 0, this.reefKelpPalette.length - 1)];
      } else if (kind === REEF_ROCK) {
        glyph = REEF_ROCK_KANJI[seeds[k] % REEF_ROCK_KANJI.length];
        color = this.reefRockPalette[clamp(Math.floor((elev - 0.25) * 4.5 + lift * 2.0), 0, this.reefRockPalette.length - 1)];
      } else {
        glyph = REEF_SAND_KANJI[seeds[k] % REEF_SAND_KANJI.length];
        color = this.reefSandPalette[clamp(Math.floor(lift * 2.4), 0, this.reefSandPalette.length - 1)];
      }
      this.put(i, LAYER_REEF, 0, glyph, color);
    }
  }

  placeSwells() {
    const { seascape, rippleOverlay, swellPalette } = this;
    const count = seascape.swellCount;
    if (count === 0 || swellPalette.length === 0) return;
    const cells = seascape.swellCells;
    const amps = seascape.swellAmp;
    const kinds = seascape.swellKind;
    const poetic = this.renderMode === "poetic";
    const maxLvl = swellPalette.length - 1;
    for (let k = 0; k < count; k++) {
      const i = cells[k];
      const amp = amps[k];
      const glyph = poetic
        ? (amp > 0.62 ? "〜" : amp > 0.30 ? "一" : "丶")
        : (kinds[k] === 3 ? "濤" : amp > 0.62 ? "浪" : amp > 0.34 ? "〜" : "一");
      const color = swellPalette[clamp(Math.floor(amp * swellPalette.length), 0, maxLvl)];
      if (this.stamp[i] !== this.frame || this.layer[i] === LAYER_REEF) {
        this.put(i, LAYER_WAKE, 0.2, glyph, color);
      } else if (this.layer[i] === LAYER_SHARK && this.depth[i] < 0.72 && amp > 0.38) {
        rippleOverlay.push(i, glyph, color);
      }
    }
  }

  placeWake() {
    if (this.wake <= 0) return;
    const { energy, theme } = this;
    if (this.wakeCacheFrame === this.frame) {
      const cells = this.wakeCells;
      for (let k = 0; k < cells.length; k++) {
        const i = cells[k];
        if (this.stamp[i] === this.frame) continue;
        const e = energy[i] * this.wake;
        if (e < 0.3) continue;
        const glyph = e > 0.95 ? WAKE[2] : e > 0.6 ? WAKE[1] : WAKE[0];
        this.put(i, LAYER_WAKE, 0, glyph, at(theme.wake, (e - 0.3) / 0.9));
      }
      return;
    }
    for (let i = 0; i < energy.length; i++) {
      const e = energy[i] * this.wake;
      if (e < 0.3) continue;
      if (this.stamp[i] === this.frame) continue; // something is already here
      const glyph = e > 0.95 ? WAKE[2] : e > 0.6 ? WAKE[1] : WAKE[0];
      this.put(i, LAYER_WAKE, 0, glyph, at(theme.wake, (e - 0.3) / 0.9));
    }
  }

  pickPoeticKanjiGlyph(amp, cosA, sinA, seedIdx) {
    if (amp < 0.17) return (seedIdx & 1) ? "丶" : "、";
    if (amp > 0.44 && (seedIdx % 9) === 0) {
      return POETIC_KANJI_ACCENTS[seedIdx % POETIC_KANJI_ACCENTS.length];
    }
    const ax = cosA < 0 ? -cosA : cosA;
    const ay = sinA < 0 ? -sinA : sinA;
    if (ay > ax * 2.05) return amp > 0.34 ? "〜" : "一";
    if (ax > ay * 2.05) return "丨";
    return cosA * sinA > 0 ? "ノ" : "丶";
  }

  placePoeticRipples() {
    if (this.wake <= 0 || !this.poetic.active) return;
    const { poetic, cell, cols, rows, theme, rippleStamp, rippleOverlay } = this;
    const rFrame = ++this.rippleFrame;
    const invCell = 1 / cell;
    const cellStep = cell * 0.95;
    const wakeScale = Math.min(2.2, Math.sqrt(this.wake));

    const rings = poetic.rings;
    for (let rIdx = 0; rIdx < rings.length; rIdx++) {
      const ring = rings[rIdx];
      if (!ring.active || ring.env < 0.05) continue;
      const radius = ring.radius;
      const steps = clamp(Math.round((TAU * radius) / cellStep), 18, 128);
      const seedBase = (ring.seed * 31) | 0;
      for (let k = 0; k < steps; k++) {
        const ang = (k / steps) * TAU;
        const breath = 0.70 + 0.30 * Math.sin(ang * 3 + ring.seed) * Math.cos(ang * 2 - ring.seed * 0.7);
        const amp = ring.env * breath * wakeScale;
        if (amp < 0.085) continue;
        const cosA = Math.cos(ang);
        const sinA = Math.sin(ang);
        const c = Math.floor((ring.x + cosA * radius) * invCell);
        const r = Math.floor((ring.y + sinA * radius) * invCell);
        if (c < 0 || r < 0 || c >= cols || r >= rows) continue;
        const i = r * cols + c;
        if (rippleStamp[i] === rFrame) continue;
        rippleStamp[i] = rFrame;

        const glyph = this.pickPoeticKanjiGlyph(amp, cosA, sinA, seedBase + k);
        const color = at(theme.wake, clamp((amp - 0.085) * 1.45, 0, 1));
        if (this.stamp[i] !== this.frame) {
          this.put(i, LAYER_WAKE, 0.5, glyph, color);
        } else if (this.layer[i] === LAYER_SHARK) {
          if (this.depth[i] < 0.92 && amp > 0.16 && this.fill[i] !== '#f5f5f0') {
            this.color[i] = at(theme.skin, clamp(0.65 + amp * 0.35, 0, 1));
          }
          if (this.depth[i] < 0.78 && amp > 0.22) {
            rippleOverlay.push(i, glyph, color);
          }
        }
      }
    }

    const motes = poetic.motes;
    for (let mIdx = 0; mIdx < motes.length; mIdx++) {
      const m = motes[mIdx];
      if (!m.active) continue;
      const u = m.age / m.life;
      const fadeIn = u < 0.2 ? u / 0.2 : 1;
      const twinkle = 0.52 + 0.48 * Math.sin(m.age * 4.4 + m.phase);
      const amp = fadeIn * Math.pow(1 - u, 1.15) * twinkle * wakeScale;
      if (amp < 0.09) continue;
      const c = Math.floor(m.x * invCell);
      const r = Math.floor(m.y * invCell);
      if (c < 0 || r < 0 || c >= cols || r >= rows) continue;
      const i = r * cols + c;
      if (rippleStamp[i] === rFrame || this.stamp[i] === this.frame) continue;
      rippleStamp[i] = rFrame;
      const glyph = m.bright && amp > 0.46 ? "氵" : amp > 0.24 ? "丶" : "、";
      const color = at(theme.wake, clamp((amp - 0.09) * 1.5, 0, 1));
      this.put(i, LAYER_WAKE, 0.5, glyph, color);
    }
  }

  placeRipples() {
    if (this.wake <= 0 || !this.ripples.active || this.ripples.visibleCount === 0) return;
    const { ripples, cell, cols, rows, theme, rippleStamp, rippleOverlay } = this;
    const rFrame = ++this.rippleFrame;
    const gw = ripples.gw;
    const cellPx = ripples.cellPx;
    const invCell = 1 / cell;
    const halfCell = cell * 0.5;
    const wakeScale = Math.min(2.2, Math.sqrt(this.wake));
    const visible = ripples.visibleCells;
    const vCount = ripples.visibleCount;

    for (let k = 0; k < vCount; k++) {
      const pi = visible[k];
      const gx = pi % gw;
      const gy = (pi / gw) | 0;
      const c0 = Math.max(0, Math.floor((gx * cellPx) * invCell));
      const c1 = Math.min(cols - 1, Math.floor(((gx + 1) * cellPx) * invCell));
      const r0 = Math.max(0, Math.floor((gy * cellPx) * invCell));
      const r1 = Math.min(rows - 1, Math.floor(((gy + 1) * cellPx) * invCell));
      for (let r = r0; r <= r1; r++) {
        const rowOff = r * cols;
        const py = r * cell + halfCell;
        for (let c = c0; c <= c1; c++) {
          const i = rowOff + c;
          if (rippleStamp[i] === rFrame) continue;
          rippleStamp[i] = rFrame;
          const h = ripples.sample(c * cell + halfCell, py);
          const amp = (h < 0 ? -h : h) * wakeScale;
          if (amp < 0.095) continue;
          const gIdx = clamp(Math.floor((amp - 0.095) * 11), 0, KANJI_RIPPLES.length - 1);
          const glyph = KANJI_RIPPLES[gIdx];
          const color = at(theme.wake, clamp((amp - 0.095) * 1.6, 0, 1));
          if (this.stamp[i] !== this.frame) {
            this.put(i, LAYER_WAKE, 0.5, glyph, color);
          } else if (this.layer[i] === LAYER_SHARK && this.depth[i] < 0.78 && h > 0.13 && amp > 0.16) {
            rippleOverlay.push(i, glyph, color);
          }
        }
      }
    }
  }

  // ── effects ─────────────────────────────────────────────────────────

  consumeEvents(ocean) {
    const { cell } = this;
    const poeticMode = this.renderMode === "poetic";
    // Text effects stay within fully visible cells (the last row/column may be cut off).
    const cols = Math.floor(this.width / cell);
    const rows = Math.floor(this.height / cell);
    for (const e of ocean.events) {
      const col = Math.floor(e.x / cell);
      const row = Math.floor(e.y / cell);
      if (e.kind === "eat") {
        this.addFx(col, row, EAT, 0, 0.9);
        for (const [dc, dr] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) this.addFx(col + dc, row + dr, SPARK, 0.04, 0.45);
        if (this.wake > 0) {
          if (poeticMode) {
            this.poetic.whisper(e.x, e.y, 0.55, true);
          } else {
            this.splashEnergy(e.x, e.y, 2, 0.8);
            this.ripples.impulse(e.x, e.y, 30, 0.85);
          }
        }
        const text = [...SFX.chomp];
        const start = clamp(col + 1, 0, cols - text.length);
        const r = clamp(row - 1, 0, rows - 1);
        text.forEach((ch, k) => this.addFx(start + k, r, ch, k * 0.06, 1.2));
      } else if (e.kind === "splash") {
        if (!poeticMode) {
          const text = [...SFX.splash];
          const start = clamp(col - 1, 0, cols - text.length);
          const r = clamp(row - 2, 0, rows - 1);
          text.forEach((ch, k) => this.addFx(start + k, r, ch, k * 0.06, 1));
          this.splashEnergy(e.x, e.y, 5, 1.4);
          if (this.wake > 0) this.ripples.impulse(e.x, e.y, e.radius ?? 42, e.strength ?? 1.35);
        } else if (this.wake > 0) {
          this.poetic.stone(e.x, e.y, clamp((e.strength ?? 1.35) / 1.45, 0.5, 1.15));
        }
      } else if (this.wake > 0) {
        if (poeticMode) {
          if (e.kind === "dive") {
            if ((e.strength ?? 1) >= 0.95) this.poetic.diveHalo(e.x, e.y, e.strength ?? 0.95);
            else this.poetic.whisper(e.x, e.y, 0.36, true);
          } else if (e.kind === "drag") {
            this.poetic.skim(e.x0 ?? e.x, e.y0 ?? e.y, e.x, e.y, e.strength ?? 0.55);
          } else if (e.kind === "ripple") {
            this.poetic.whisper(e.x, e.y, e.strength ?? 0.42, false);
          }
        } else if (e.kind === "dive") {
          this.splashEnergy(e.x, e.y, 3, 0.9);
          this.ripples.impulse(e.x, e.y, e.radius ?? 34, e.strength ?? 0.95);
        } else if (e.kind === "drag") {
          this.ripples.stroke(e.x0 ?? e.x, e.y0 ?? e.y, e.x, e.y, e.radius ?? 26, e.strength ?? 0.65);
        } else if (e.kind === "ripple") {
          this.ripples.impulse(e.x, e.y, e.radius ?? 26, e.strength ?? 0.45);
        }
      }
    }
    ocean.events.length = 0;
  }

  addFx(col, row, glyph, delay, life) {
    if (col < 0 || row < 0 || col >= this.cols || row >= this.rows) return;
    this.fx.push({ col, row, glyph, age: -delay, life });
  }

  // ── output ──────────────────────────────────────────────────────────

  draw(time, dt) {
    const { ctx, atlas, cell, dpr, cols, touched } = this;
    const px = atlas.px;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    if (!this.useCssGrid && this.gridOpacity > 0 && this.bg.width > 0) {
      ctx.drawImage(this.bg, 0, 0);
    }

    if (this.seascapeEnabled && this.shadowCells.length > 0) {
      ctx.fillStyle = this.shadowStyle;
      for (let k = 0; k < this.shadowCells.length; k++) {
        const i = this.shadowCells[k];
        if (this.stamp[i] === this.frame && this.layer[i] === LAYER_SHARK) continue;
        const x = Math.round((i % cols) * cell * dpr);
        const y = Math.round(((i / cols) | 0) * cell * dpr);
        ctx.fillRect(x + 1, y + 1, px - 1, px - 1);
      }
    }

    let lastFill = null;
    for (let k = 0; k < touched.length; k++) {
      const i = touched[k];
      const x = Math.round((i % cols) * cell * dpr);
      const y = Math.round(((i / cols) | 0) * cell * dpr);
      const fill = this.fill[i];
      if (fill) {
        if (fill !== lastFill) { ctx.fillStyle = fill; lastFill = fill; }
        ctx.fillRect(x + 1, y + 1, px - 1, px - 1);
      }
      atlas.draw(ctx, this.glyph[i], this.color[i], x, y);
    }

    if (this.rippleOverlay.length > 0) {
      ctx.globalAlpha = 0.6;
      for (let k = 0; k < this.rippleOverlay.length; k += 3) {
        const i = this.rippleOverlay[k];
        const x = Math.round((i % cols) * cell * dpr);
        const y = Math.round(((i / cols) | 0) * cell * dpr);
        atlas.draw(ctx, this.rippleOverlay[k + 1], this.rippleOverlay[k + 2], x, y);
      }
      ctx.globalAlpha = 1;
    }

    const red = this.theme.red;
    let live = 0;
    for (const f of this.fx) {
      f.age += dt;
      if (f.age >= f.life) continue;
      this.fx[live++] = f;
      if (f.age < 0) continue;
      const x = Math.round(f.col * cell * dpr);
      const y = Math.round(f.row * cell * dpr);
      ctx.globalAlpha = 1 - (f.age / f.life) ** 2;
      ctx.clearRect(x, y, px, px);
      atlas.draw(ctx, f.glyph, red, x, y);
    }
    this.fx.length = live;
    ctx.globalAlpha = 1;
  }
}
