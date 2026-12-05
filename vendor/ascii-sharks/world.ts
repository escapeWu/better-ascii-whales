/**
 * Artificial-life sim for the hero: tiny fish schools and the sharks that hunt them.
 *
 * Fish: Reynolds boids (separation / alignment / cohesion) in Couzin-style
 * zones, with a blind spot behind each fish. Alarm spreads from fish to fish
 * through the school (a "wave of agitation"), so a whole school bolts even
 * when only its edge can see the shark. Fleeing fish break sideways around the
 * shark's path, which gives the fountain effect seen in real bait balls.
 *
 * Sharks: Reynolds steering (wander + pursuit + separation) on a
 * follow-the-leader spine. Hunger builds over time and drops when they eat.
 * They prefer fish in sparse spots, since dense schools confuse predators,
 * so stragglers get picked off. Eaten fish come back later as new schools
 * swimming in from the edges, which keeps the population steady.
 */
import { angleDiff, clamp, current, rand, randInt, TAU } from "./math";
import type { RenderMode } from "./poetic";
import { pickSpecies, SPECIES } from "./species";

export const SHARK_NODES = 20;

/**
 * Top-down perspective scale from normalized depth z ∈ [0, 1].
 * z = 1.0 (surface) -> 1.00x; z = 0.6 (mid-water) -> 0.71x; z = 0.2 (deep/reef) -> 0.55x.
 */
export function depthScale(z: number): number {
  const d = 1 - clamp(z, 0, 1);
  return 1.15 / (1.15 + d * 1.18);
}

export type SharkKind = "whale" | "orca" | "classic" | "hammerhead" | "zebra" | "tiger" | "greathammer" | "mako" | "thresher" | "nurse";

/** Which sharks to put in the water; size is relative to the biggest. */
export type SharkSpec = { kind: SharkKind; size: number };

// The landing hero: four of the same shark at different depths.
const DEFAULT_SHARKS: SharkSpec[] = [
  { kind: "classic", size: 1 },
  { kind: "classic", size: 0.7 },
  { kind: "classic", size: 0.84 },
  { kind: "classic", size: 0.77 },
];

export interface Fish {
  x: number;
  y: number;
  vx: number;
  vy: number;
  species: number;
  /** 0 calm → 1 panicking. Spreads to neighbours. */
  alarm: number;
  alive: boolean;
  respawnAt: number;
  /** Tail-beat phase. */
  phase: number;
  /** Smoothed angular velocity (rad/s); hard turns flash silver. */
  turn: number;
  /** 0.55 far → 1 near. */
  depth: number;
  /** Rotation sense shared by a school when it mills into a bait ball. */
  millDir: 1 | -1;
}

export interface Shark {
  id: number;
  kind: SharkKind;
  length: number;
  /** Spine positions, snout first: [x0, y0, x1, y1, ...]. */
  nodes: Float32Array;
  heading: number;
  speed: number;
  /** Tail-beat phase; drives the body wave in the renderer. */
  phase: number;
  /** Smoothed angular velocity (rad/s); the shark banks its fins into turns. */
  turn: number;
  hunger: number;
  wander: number;
  orbitDir: 1 | -1;
  orbitRadius: number;
  target: Fish | null;
  retargetAt: number;
  /** 0 far / deep seabed → 1 near / sunlit surface (dynamically shifts when diving/surfacing). */
  depth: number;
  /** Resting depth derived from initial size. */
  baseDepth: number;
  /** Vertical velocity in normalized depth units per second (+ ascending, - diving). */
  vz: number;
  /** 3D pitch angle in radians (- nose diving deep, + nose rising to surface). */
  pitch: number;
  /** Per-spine-node normalized depth ∈ [0.15, 1] so diving propagates head-to-tail in 3D. */
  nodeDepth: Float32Array;
  /** Autonomous 3D diving/surfacing cycle phase (radians). */
  divePhase: number;
  /** Autonomous diving cycle period (seconds). */
  divePeriod: number;
  /** Remaining seconds of dive response after being tapped on the back. */
  diveTimer: number;
  /** 0 calm → 1 startled by fast swipe or tap; decays smoothly. */
  startle: number;
  /** 0 indifferent → 1 curious about a gently hovering pointer. */
  curiosity: number;
  /** Cooldown (s) between subtle tail-beat surface ripples. */
  tailRippleCd: number;
}

export interface WaterLure {
  x: number;
  y: number;
  ttl: number;
  strength: number;
}

export interface PointerState {
  x: number;
  y: number;
  active: boolean;
  vx?: number;
  vy?: number;
  speed?: number;
  down?: boolean;
}

export interface WorldEvent {
  kind: "eat" | "splash" | "ripple" | "drag" | "dive";
  x: number;
  y: number;
  x0?: number;
  y0?: number;
  radius?: number;
  strength?: number;
}

const FISH_SEPARATION_K = 420;
const FISH_ALIGN_K = 1.4;
const FISH_COHESION_K = 1;
const FISH_FLEE_K = 1100;
const BLIND_COS = -0.6; // ~127° either side of the heading is visible

export class World {
  turnAgility = 1;
  tailFrequency = 1;
  interactive = true;
  renderMode: RenderMode = "physics";
  width = 0;
  height = 0;
  time = 0;
  fish: Fish[] = [];
  sharks: Shark[] = [];
  events: WorldEvent[] = [];
  lures: WaterLure[] = [];
  pointer: PointerState = { x: 0, y: 0, active: false, vx: 0, vy: 0, speed: 0, down: false };

  /** Fish neighbourhood radius; the spatial hash bucket size matches it. */
  private perception = 60;
  /** Per-species personal space in px (x, y). */
  private sepX: number[] = [];
  private sepY: number[] = [];
  private foreignSep = 40;
  private bucketCols = 0;
  private bucketRows = 0;
  private bucketHead = new Int32Array(0);
  private bucketCount = new Uint16Array(0);
  private bucketNext = new Int32Array(0);
  private lastSpawn = 0;
  private tmp = { x: 0, y: 0 };

  /** fishCount overrides the area-based population (the sidebar wants a single small school). */
  constructor(
    private sharkSpecs: SharkSpec[] = DEFAULT_SHARKS,
    private fishCount?: number,
  ) {}

  resize(width: number, height: number, cellW: number, cellH: number) {
    const first = this.width === 0;
    this.width = width;
    this.height = height;
    // Spacing is set in grid cells so every fish lands in its own cell.
    this.sepX = SPECIES.map((sp) => sp.spacing[0] * cellW);
    this.sepY = SPECIES.map((sp) => sp.spacing[1] * cellH);
    this.perception = Math.max(cellH * 3, cellW * 5.5);
    this.foreignSep = cellW * 3;

    if (first || this.fish.length === 0) {
      this.seed();
      return;
    }
    for (const f of this.fish) {
      f.x = clamp(f.x, 0, width);
      f.y = clamp(f.y, 0, height);
    }
  }

  seed() {
    const { width: W, height: H } = this;
    const minSide = Math.min(W, H);
    const baseLength = clamp(minSide * 0.44, 170, 430);
    const sharkCount = this.sharkSpecs.length;

    this.sharks = [];
    for (let i = 0; i < sharkCount; i++) {
      const { kind, size } = this.sharkSpecs[i];
      const length = baseLength * size;
      const orbitRadius = minSide * rand(0.28, 0.4);
      const a = (i / sharkCount) * TAU + rand(-0.4, 0.4);
      const orbitDir: 1 | -1 = i % 2 === 0 ? 1 : -1;
      const x = W / 2 + Math.cos(a) * orbitRadius * (W / minSide) * 0.9;
      const y = H / 2 + Math.sin(a) * orbitRadius;
      const heading = a + (orbitDir * Math.PI) / 2;
      const nodes = new Float32Array(SHARK_NODES * 2);
      const initDepth = clamp(size, 0.45, 1);
      const nodeDepth = new Float32Array(SHARK_NODES);
      nodeDepth.fill(initDepth);
      const seg = (length / (SHARK_NODES - 1)) * depthScale(initDepth);
      for (let n = 0; n < SHARK_NODES; n++) {
        nodes[n * 2] = x - Math.cos(heading) * seg * n;
        nodes[n * 2 + 1] = y - Math.sin(heading) * seg * n;
      }
      this.sharks.push({
        id: i + 1,
        kind,
        length,
        nodes,
        heading,
        speed: 30,
        phase: rand(0, TAU),
        turn: 0,
        hunger: rand(0.25, 0.75),
        wander: 0,
        orbitDir,
        orbitRadius,
        target: null,
        retargetAt: 0,
        depth: initDepth,
        baseDepth: initDepth,
        vz: 0,
        pitch: 0,
        nodeDepth,
        divePhase: (i / Math.max(1, sharkCount)) * TAU + rand(-0.35, 0.35),
        divePeriod: rand(18, 28),
        diveTimer: 0,
        startle: 0,
        curiosity: 0,
        tailRippleCd: rand(0.2, 0.9),
      });
    }
    // Smaller (farther) sharks draw first so the big one swims over them.
    this.sharks.sort((a, b) => a.length - b.length);

    const total = this.fishCount ?? clamp(Math.round((W * H) / 4400), 85, 340);
    this.fish = [];
    while (this.fish.length < total) {
      const species = pickSpecies();
      const sp = SPECIES[species];
      const size = Math.min(randInt(sp.schoolSize[0], sp.schoolSize[1]), total - this.fish.length);
      const millDir: 1 | -1 = Math.random() < 0.5 ? 1 : -1;
      const cx = rand(W * 0.06, W * 0.94);
      const cy = rand(H * 0.08, H * 0.92);
      // Mostly level headings: fish cruise sideways far more than up or down.
      const dir = (Math.random() < 0.5 ? 0 : Math.PI) + rand(-0.5, 0.5);
      for (let k = 0; k < size; k++) {
        this.fish.push({
          x: cx + rand(-1, 1) * this.sepX[species] * Math.sqrt(size),
          y: cy + rand(-1, 1) * this.sepY[species] * Math.sqrt(size) * 0.6,
          vx: Math.cos(dir) * sp.cruise,
          vy: Math.sin(dir) * sp.cruise,
          species,
          alarm: 0,
          alive: true,
          respawnAt: 0,
          phase: rand(0, TAU),
          turn: 0,
          depth: rand(0.55, 1),
          millDir,
        });
      }
    }
    this.bucketNext = new Int32Array(this.fish.length);
  }

  /** Return the shallowest whale whose body/flippers contain CSS point (x, y). */
  hitTestShark(x: number, y: number): Shark | null {
    let hit: Shark | null = null;
    let bestDepth = -Infinity;
    for (const sh of this.sharks) {
      if (sh.depth < bestDepth) continue;
      const nodes = sh.nodes;
      const L = sh.length;
      const bodyR = Math.max(24, L * 0.14);
      const finR = Math.max(bodyR, L * 0.25);
      let matched = false;
      for (let k = 0; k < SHARK_NODES; k += 2) {
        const dx = x - nodes[k * 2];
        const dy = y - nodes[k * 2 + 1];
        const sc = depthScale(sh.nodeDepth[k]);
        const r = (k >= 4 && k <= 9 ? finR : bodyR) * sc;
        if (dx * dx + dy * dy <= r * r) {
          matched = true;
          break;
        }
      }
      if (matched) {
        hit = sh;
        bestDepth = sh.depth;
      }
    }
    return hit;
  }

  /** Surface click: tap a whale's back to make it dive gently, or drop a stone/lure into open water. */
  splash(x: number, y: number) {
    const tapped = this.interactive ? this.hitTestShark(x, y) : null;
    if (tapped) {
      tapped.diveTimer = 4.2;
      tapped.vz = Math.min(tapped.vz, -0.34);
      tapped.startle = Math.max(tapped.startle, 0.55);
      tapped.curiosity = 0;
      const nodes = tapped.nodes;
      // Radiate ripples along the whale's silhouette as it slips deeper.
      for (const k of [2, 8, 16]) {
        this.events.push({
          kind: "dive",
          x: nodes[k * 2],
          y: nodes[k * 2 + 1],
          radius: 34,
          strength: k === 8 ? 1.05 : 0.75,
        });
      }
      // Subtle scatter for nearby fish.
      const r = 170;
      for (const f of this.fish) {
        if (!f.alive) continue;
        const dx = f.x - x;
        const dy = f.y - y;
        const d = Math.hypot(dx, dy);
        if (d > r || d < 1e-3) continue;
        const k = (1 - d / r) * 160;
        f.vx += (dx / d) * k;
        f.vy += (dy / d) * k;
        f.alarm = Math.max(f.alarm, 0.75);
      }
      return;
    }

    this.events.push({ kind: "splash", x, y, radius: 44, strength: 1.55 });
    const poetic = this.renderMode === "poetic";
    if (this.interactive) {
      this.lures.push({ x, y, ttl: poetic ? 5.5 : 4.5, strength: 1 });
      if (this.lures.length > 3) this.lures.shift();
    }
    const r = poetic ? 210 : 240;
    const impulseK = poetic ? 190 : 260;
    for (const f of this.fish) {
      if (!f.alive) continue;
      const dx = f.x - x;
      const dy = f.y - y;
      const d = Math.hypot(dx, dy);
      if (d > r || d < 1e-3) continue;
      // Flash expansion: everybody nearby bolts straight out.
      const k = (1 - d / r) * impulseK;
      f.vx += (dx / d) * k;
      f.vy += (dy / d) * k;
      f.alarm = poetic ? Math.max(f.alarm, 0.78) : 1;
    }
  }

  /** Gentle finger-skim ripple when moving cursor across open water. */
  skim(x0: number, y0: number, x1: number, y1: number, speed: number) {
    if (!this.interactive) return;
    const strength = clamp(speed / 850, 0.22, 0.72);
    this.events.push({ kind: "drag", x: x1, y: y1, x0, y0, radius: 24, strength });
  }

  /** Continuous water drag (Kelvin V-wake + mild flow entrainment) while pointer is held down. */
  drag(x0: number, y0: number, x1: number, y1: number, speed: number) {
    if (!this.interactive) return;
    const strength = clamp(0.55 + speed / 600, 0.55, 1.25);
    this.events.push({ kind: "drag", x: x1, y: y1, x0, y0, radius: 30, strength });
    const dvx = x1 - x0;
    const dvy = y1 - y0;
    const r = 140;
    const r2 = r * r;
    for (const f of this.fish) {
      if (!f.alive) continue;
      const dx = f.x - x1;
      const dy = f.y - y1;
      const d2 = dx * dx + dy * dy;
      if (d2 > r2) continue;
      const w = 1 - Math.sqrt(d2) / r;
      f.vx += dvx * w * 2.4;
      f.vy += dvy * w * 2.4;
      f.alarm = Math.max(f.alarm, w * 0.6);
    }
  }

  step(dt: number, beatDt = dt) {
    this.time += dt;
    // Decay transient pointer velocity when the mouse stops moving.
    const p = this.pointer;
    if (p.speed && p.speed > 0) {
      const decay = Math.exp(-dt * 9);
      p.vx = (p.vx ?? 0) * decay;
      p.vy = (p.vy ?? 0) * decay;
      p.speed *= decay;
      if (p.speed < 2) {
        p.vx = 0;
        p.vy = 0;
        p.speed = 0;
      }
    }
    if (this.lures.length > 0) {
      let live = 0;
      for (let i = 0; i < this.lures.length; i++) {
        const lure = this.lures[i];
        lure.ttl -= dt;
        if (lure.ttl > 0) {
          lure.strength = clamp(lure.ttl / 4.5, 0, 1);
          this.lures[live++] = lure;
        }
      }
      this.lures.length = live;
    }
    this.rebuildHash();
    this.stepFish(dt);
    this.stepSharks(dt, beatDt);
    this.respawn();
  }

  private rebuildHash() {
    const size = this.perception;
    const pad = 2;
    this.bucketCols = Math.ceil(this.width / size) + pad * 2;
    this.bucketRows = Math.ceil(this.height / size) + pad * 2;
    const n = this.bucketCols * this.bucketRows;
    if (this.bucketHead.length !== n) {
      this.bucketHead = new Int32Array(n);
      this.bucketCount = new Uint16Array(n);
    }
    this.bucketHead.fill(-1);
    this.bucketCount.fill(0);
    if (this.bucketNext.length !== this.fish.length) {
      this.bucketNext = new Int32Array(this.fish.length);
    }
    for (let i = 0; i < this.fish.length; i++) {
      const f = this.fish[i];
      if (!f.alive) continue;
      const b = this.bucketOf(f.x, f.y);
      this.bucketNext[i] = this.bucketHead[b];
      this.bucketHead[b] = i;
      this.bucketCount[b]++;
    }
  }

  private bucketOf(x: number, y: number) {
    const size = this.perception;
    const c = clamp(Math.floor(x / size) + 2, 0, this.bucketCols - 1);
    const r = clamp(Math.floor(y / size) + 2, 0, this.bucketRows - 1);
    return r * this.bucketCols + c;
  }

  private stepFish(dt: number) {
    const { fish, sharks, pointer, width: W, height: H, time } = this;
    const R = this.perception;
    const R2 = R * R;
    const foreignSep = this.foreignSep;
    const size = this.perception;
    const invSize = 1 / size;
    const cols = this.bucketCols;
    const rows = this.bucketRows;
    const head = this.bucketHead;
    const next = this.bucketNext;
    const cur = this.tmp;
    const calmDecay = Math.exp(-dt * 0.7);
    const contagion = Math.min(1, dt * 6);
    const blindCos2 = BLIND_COS * BLIND_COS;
    const pr = 130;
    const pr2 = pr * pr;
    const pointerActive = this.interactive && pointer.active;
    const px = pointer.x;
    const py = pointer.y;

    // Precompute per-shark heading trig and front-half fear AABB once per step.
    const sharkCount = sharks.length;
    const shCos = new Float32Array(sharkCount);
    const shSin = new Float32Array(sharkCount);
    const shFearR = new Float32Array(sharkCount);
    const shFearR2 = new Float32Array(sharkCount);
    const shMinX = new Float32Array(sharkCount);
    const shMaxX = new Float32Array(sharkCount);
    const shMinY = new Float32Array(sharkCount);
    const shMaxY = new Float32Array(sharkCount);
    for (let s = 0; s < sharkCount; s++) {
      const sh = sharks[s];
      const fearR = sh.length * 0.6 + 60;
      shCos[s] = Math.cos(sh.heading);
      shSin[s] = Math.sin(sh.heading);
      shFearR[s] = fearR;
      shFearR2[s] = fearR * fearR;
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      const nodes = sh.nodes;
      for (let k = 0; k <= 12; k += 3) {
        const nx = nodes[k * 2];
        const ny = nodes[k * 2 + 1];
        if (nx < minX) minX = nx;
        if (nx > maxX) maxX = nx;
        if (ny < minY) minY = ny;
        if (ny > maxY) maxY = ny;
      }
      shMinX[s] = minX - fearR;
      shMaxX[s] = maxX + fearR;
      shMinY[s] = minY - fearR;
      shMaxY[s] = maxY + fearR;
    }

    for (let i = 0; i < fish.length; i++) {
      const f = fish[i];
      if (!f.alive) continue;
      const sp = SPECIES[f.species];
      // Alarmed fish want more room: the school flashes apart around a
      // shark and closes back up once the threat fades.
      const spread = 1 + 1.8 * f.alarm;
      const invSepX = 1 / (this.sepX[f.species] * spread);
      const invSepY = 1 / (this.sepY[f.species] * spread);

      const speed = Math.sqrt(f.vx * f.vx + f.vy * f.vy) || 1;
      const hx = f.vx / speed;
      const hy = f.vy / speed;

      let ax = 0;
      let ay = 0;
      let sx = 0;
      let sy = 0;
      let avx = 0;
      let avy = 0;
      let cx = 0;
      let cy = 0;
      let n = 0;
      let neighbourAlarm = 0;

      const bc = clamp(Math.floor(f.x * invSize) + 2, 0, cols - 1);
      const br = clamp(Math.floor(f.y * invSize) + 2, 0, rows - 1);
      const rMin = br > 0 ? br - 1 : 0;
      const rMax = br < rows - 1 ? br + 1 : rows - 1;
      const cMin = bc > 0 ? bc - 1 : 0;
      const cMax = bc < cols - 1 ? bc + 1 : cols - 1;
      for (let r = rMin; r <= rMax; r++) {
        const rowOff = r * cols;
        for (let c = cMin; c <= cMax; c++) {
          let j = head[rowOff + c];
          while (j !== -1) {
            if (j !== i) {
              const o = fish[j];
              const dx = o.x - f.x;
              const dy = o.y - f.y;
              const d2 = dx * dx + dy * dy;
              if (d2 < R2 && d2 > 1e-6) {
                // Blind zone directly behind the fish (BLIND_COS < 0): skip sqrt when behind.
                const dot = dx * hx + dy * hy;
                if (dot >= 0 || dot * dot < blindCos2 * d2) {
                  // Elliptical personal space: wide along x, tight along y.
                  const qx = dx * invSepX;
                  const qy = dy * invSepY;
                  const q2 = qx * qx + qy * qy;
                  if (q2 < 1) {
                    const q = Math.sqrt(q2) || 1e-3;
                    const k = (1 - q) / q;
                    sx -= qx * k;
                    sy -= qy * k;
                  }
                  if (o.species === f.species) {
                    avx += o.vx;
                    avy += o.vy;
                    cx += dx;
                    cy += dy;
                    n++;
                  } else if (d2 < foreignSep * foreignSep) {
                    // Different species keep their own schools.
                    const d = Math.sqrt(d2);
                    const k = ((1 - d / foreignSep) / d) * 0.6;
                    sx -= dx * k;
                    sy -= dy * k;
                  }
                  if (o.alarm > neighbourAlarm) neighbourAlarm = o.alarm;
                }
              }
            }
            j = next[j];
          }
        }
      }

      ax += sx * FISH_SEPARATION_K;
      ay += sy * FISH_SEPARATION_K;
      if (n > 0) {
        const invN = 1 / n;
        const alignK = FISH_ALIGN_K * sp.align;
        const cohesionK = FISH_COHESION_K * sp.cohesion * (1 - 0.8 * f.alarm);
        ax += (avx * invN - f.vx) * alignK + cx * invN * cohesionK;
        ay += (avy * invN - f.vy) * alignK + cy * invN * cohesionK;
        if (sp.mill > 0) {
          // Circle the local centre: the school spins into a bait ball.
          const cl = Math.sqrt(cx * cx + cy * cy) || 1;
          const mk = (f.millDir * sp.mill * (1 - f.alarm)) / cl;
          ax += -cy * mk;
          ay += cx * mk;
        }
      }

      // Predators. Distance is measured to the nearest point along the front
      // half of the shark, so fish also give the flanks a wide berth.
      let fear = 0;
      for (let s = 0; s < sharkCount; s++) {
        if (f.x < shMinX[s] || f.x > shMaxX[s] || f.y < shMinY[s] || f.y > shMaxY[s]) continue;
        const sh = sharks[s];
        const nodes = sh.nodes;
        let best = shFearR2[s];
        let bx = 0;
        let by = 0;
        for (let k = 0; k <= 12; k += 3) {
          const nx = nodes[k * 2];
          const ny = nodes[k * 2 + 1];
          const dx = f.x - nx;
          const dy = f.y - ny;
          const d2 = dx * dx + dy * dy;
          if (d2 < best) {
            best = d2;
            bx = nx;
            by = ny;
          }
        }
        if (best >= shFearR2[s] || best < 1e-6) continue;
        const d = Math.sqrt(best);
        const wSqrt = 1 - d / shFearR[s];
        const w = wSqrt * wSqrt;
        const awayX = (f.x - bx) / d;
        const awayY = (f.y - by) / d;
        // Fountain effect: break to whichever side of the shark's path you're on.
        const shx = shCos[s];
        const shy = shSin[s];
        const side = shx * (f.y - nodes[1]) - shy * (f.x - nodes[0]) >= 0 ? 1 : -1;
        const fK = FISH_FLEE_K * w;
        ax += (awayX * 0.7 - shy * side * 0.9) * fK;
        ay += (awayY * 0.7 + shx * side * 0.9) * fK;
        if (wSqrt > fear) fear = wSqrt;
      }

      if (pointerActive) {
        const dx = f.x - px;
        const dy = f.y - py;
        const d2 = dx * dx + dy * dy;
        if (d2 < pr2 && d2 > 1e-6) {
          const d = Math.sqrt(d2);
          const wSqrt = 1 - d / pr;
          const w = wSqrt * wSqrt;
          const fK = (FISH_FLEE_K * w) / d;
          ax += dx * fK;
          ay += dy * fK;
          const pf = wSqrt * 0.8;
          if (pf > fear) fear = pf;
        }
      }

      // Alarm: direct threat sets it, neighbours pass it along (slightly
      // weaker each hop), and it fades on its own.
      let alarm = Math.max(f.alarm * calmDecay, fear);
      const relayed = neighbourAlarm * 0.86;
      if (relayed > alarm) alarm += (relayed - alarm) * contagion;
      f.alarm = alarm;

      // Soft walls.
      const m = 36;
      if (f.x < m) ax += (m - f.x) * 7;
      else if (f.x > W - m) ax -= (f.x - (W - m)) * 7;
      if (f.y < m) ay += (m - f.y) * 7;
      else if (f.y > H - m) ay -= (f.y - (H - m)) * 7;

      // Ambient current and a little individual restlessness.
      current(f.x, f.y, time, cur);
      ax += cur.x * 0.5 + (Math.random() - 0.5) * sp.jitter;
      ay += cur.y * 0.5 + (Math.random() - 0.5) * sp.jitter;
      // Swim level, except when bolting from danger.
      ay -= f.vy * sp.verticalDrag * (1 - 0.7 * f.alarm);

      // Relax toward a preferred speed that rises with panic.
      const preferred = sp.cruise * (1 + 1.3 * f.alarm);
      ax += (preferred - speed) * hx * 1.6;
      ay += (preferred - speed) * hy * 1.6;

      const before = Math.atan2(f.vy, f.vx);
      f.vx += ax * dt;
      f.vy += ay * dt;
      const maxSpeed = sp.maxSpeed * (1 + 1.8 * f.alarm);
      let s = Math.sqrt(f.vx * f.vx + f.vy * f.vy);
      if (s > maxSpeed) {
        const scale = maxSpeed / s;
        f.vx *= scale;
        f.vy *= scale;
        s = maxSpeed;
      } else if (s < sp.minSpeed && s > 1e-3) {
        const scale = sp.minSpeed / s;
        f.vx *= scale;
        f.vy *= scale;
        s = sp.minSpeed;
      }
      f.turn += (angleDiff(before, Math.atan2(f.vy, f.vx)) / dt - f.turn) * Math.min(1, dt * 8);
      f.phase += dt * (7 + s * 0.12);
      f.x = clamp(f.x + f.vx * dt, -60, W + 60);
      f.y = clamp(f.y + f.vy * dt, -60, H + 60);
    }
  }

  private stepSharks(dt: number, beatDt: number) {
    const { sharks, pointer, lures, width: W, height: H, time } = this;
    const minSide = Math.min(W, H);
    const cxW = W / 2;
    const cyW = H / 2;
    const pointerActive = this.interactive && pointer.active;
    const px = pointer.x;
    const py = pointer.y;
    const pvx = pointer.vx ?? 0;
    const pvy = pointer.vy ?? 0;
    const pSpeed = pointer.speed ?? 0;
    const pDown = Boolean(pointer.down);

    for (const sh of sharks) {
      const L = sh.length;
      const nodes = sh.nodes;
      const hx = nodes[0];
      const hy = nodes[1];

      sh.hunger = Math.min(1, sh.hunger + dt * 0.03);
      if (sh.diveTimer > 0) sh.diveTimer = Math.max(0, sh.diveTimer - dt);
      if (sh.startle > 0) {
        sh.startle *= Math.exp(-dt * 1.45);
        if (sh.startle < 0.01) sh.startle = 0;
      }

      // Momentum.
      let dx = Math.cos(sh.heading);
      let dy = Math.sin(sh.heading);

      // Wander: a slowly drifting offset on a circle ahead of the snout.
      sh.wander = clamp(sh.wander + (Math.random() - 0.5) * dt * 3.2, -1.1, 1.1);
      dx += Math.cos(sh.heading + sh.wander) * 0.45;
      dy += Math.sin(sh.heading + sh.wander) * 0.45;

      // Hunt.
      if (time >= sh.retargetAt) {
        sh.target = this.findPrey(sh);
        sh.retargetAt = time + 0.45;
      }
      const t = sh.target;
      let hunting = false;
      let closing = 0;
      if (t && t.alive && sh.hunger > 0.3 && sh.startle < 0.3) {
        // Pursuit: aim at where the fish is about to be.
        const tx = t.x + t.vx * 0.35 - hx;
        const ty = t.y + t.vy * 0.35 - hy;
        const d = Math.hypot(tx, ty) || 1;
        const w = 1.4 + 2.6 * sh.hunger;
        dx += (tx / d) * w;
        dy += (ty / d) * w;
        hunting = true;
        closing = clamp(1 - d / (L * 0.9), 0, 1);
      } else {
        // Patrol: a lazy circuit around the headline.
        const rx = (hx - cxW) / (W / minSide);
        const ry = hy - cyW;
        const r = Math.hypot(rx, ry) || 1;
        const radius = sh.orbitRadius * (1 + 0.15 * Math.sin(time * 0.05 + sh.id));
        const radial = clamp((radius - r) / radius, -1, 1);
        dx += ((-ry / r) * sh.orbitDir + (rx / r) * radial * 0.9) * 0.55;
        dy += ((rx / r) * sh.orbitDir + (ry / r) * radial * 0.9) * 0.55;
      }

      // Mouse-whale top-down interaction:
      // - Fast swipe nearby -> startle + lateral dart + tail splash.
      // - Gentle hover / drag -> curious tangential orbit + slight surfacing.
      // - Open-water click lures -> calm approach and circle.
      const poetic = this.renderMode === "poetic";
      let curiousNow = false;
      if (pointerActive) {
        const toPx = px - hx;
        const toPy = py - hy;
        const distP = Math.hypot(toPx, toPy) || 1;
        const startleR = L * 0.72 + 70;
        const curiousR = L * (poetic ? 1.85 : 1.75) + 140;
        const startleThreshold = poetic ? 560 : 480;

        if (pSpeed >= startleThreshold && distP < startleR) {
          // Fast swipe across the water surface startles the whale into a smooth lateral turn.
          const intensity = clamp((1 - distP / startleR) * clamp(pSpeed / 950, 0.6, 1.25), 0, 1);
          const prevStartle = sh.startle;
          sh.startle = Math.max(sh.startle, intensity * (poetic ? 0.82 : 1));
          const awayX = -toPx / distP;
          const awayY = -toPy / distP;
          // Break sideways relative to pointer motion so the turn looks organic.
          const ps = Math.hypot(pvx, pvy) || 1;
          const side = (pvx * (-toPy) - pvy * (-toPx)) >= 0 ? 1 : -1;
          const latX = (-pvy / ps) * side;
          const latY = (pvx / ps) * side;
          const w = (poetic ? 1.85 : 2.4) + (poetic ? 2.0 : 2.8) * intensity;
          dx += (awayX * 0.75 + latX * 0.85) * w;
          dy += (awayY * 0.75 + latY * 0.85) * w;
          if (prevStartle < 0.35 && sh.startle >= 0.35 && sh.tailRippleCd <= 0) {
            const tailIdx = (SHARK_NODES - 2) * 2;
            this.events.push({ kind: "ripple", x: nodes[tailIdx], y: nodes[tailIdx + 1], radius: 36, strength: poetic ? 0.75 : 1.05 });
            sh.tailRippleCd = poetic ? 0.85 : 0.45;
          }
        } else if (distP < curiousR && sh.diveTimer <= 0 && sh.startle < 0.35) {
          // Gentle hover or drag: glide along a comfortable orbit around the cursor without colliding.
          curiousNow = true;
          const comfortR = L * (pDown ? (poetic ? 0.52 : 0.46) : (poetic ? 0.72 : 0.62)) + (poetic ? 36 : 32);
          const radial = clamp((distP - comfortR) / (comfortR * 0.9), -1.1, 1);
          const ux = toPx / distP;
          const uy = toPy / distP;
          const tx = -uy * sh.orbitDir;
          const ty = ux * sh.orbitDir;
          const falloff = 1 - distP / curiousR;
          const w = (pDown ? (poetic ? 1.95 : 2.4) : (poetic ? 1.3 : 1.55)) * (0.35 + 0.65 * falloff);
          dx += (ux * radial * 0.85 + tx * 0.8) * w;
          dy += (uy * radial * 0.85 + ty * 0.8) * w;
          if (pDown && pSpeed > 25 && pSpeed < startleThreshold) {
            // Subtle entrainment along the dragged water current.
            const ps = Math.hypot(pvx, pvy) || 1;
            dx += (pvx / ps) * (poetic ? 0.5 : 0.7) * falloff;
            dy += (pvy / ps) * (poetic ? 0.5 : 0.7) * falloff;
          }
        }
      }

      if (this.interactive && lures.length > 0 && sh.diveTimer <= 0 && sh.startle < 0.35) {
        // Respond to the newest nearby water splash lure by curving in to investigate.
        let bestLure: WaterLure | null = null;
        let bestDist = L * 2.1 + 220;
        for (let i = 0; i < lures.length; i++) {
          const lure = lures[i];
          const d = Math.hypot(lure.x - hx, lure.y - hy);
          if (d < bestDist) {
            bestDist = d;
            bestLure = lure;
          }
        }
        if (bestLure && bestDist > 1) {
          curiousNow = true;
          const comfortR = L * 0.48 + 24;
          const radial = clamp((bestDist - comfortR) / (comfortR * 0.85), -1, 1);
          const ux = (bestLure.x - hx) / bestDist;
          const uy = (bestLure.y - hy) / bestDist;
          const tx = -uy * sh.orbitDir;
          const ty = ux * sh.orbitDir;
          const w = 1.9 * bestLure.strength * clamp(1 - bestDist / (L * 2.2 + 240), 0.2, 1);
          dx += (ux * radial * 0.9 + tx * 0.65) * w;
          dy += (uy * radial * 0.9 + ty * 0.65) * w;
        }
      }

      sh.curiosity += ((curiousNow ? 1 : 0) - sh.curiosity) * Math.min(1, dt * (curiousNow ? 2.2 : 1.4));

      // 3D vertical depth kinematics:
      // - Tapped on the back -> steep dive deep toward the coral reef.
      // - Curious near hover/lure -> rise smoothly toward the surface.
      // - Cruising freely -> autonomous sounding/surfacing cycle with realistic whale inertia.
      sh.divePhase = (sh.divePhase + (TAU / sh.divePeriod) * dt) % TAU;
      const baseDepth = sh.baseDepth;
      const prevDepth = sh.depth;
      let targetDepth: number;
      if (sh.diveTimer > 0) {
        targetDepth = Math.max(0.18, Math.min(0.32, baseDepth - 0.48));
      } else if (curiousNow || sh.curiosity > 0.25) {
        targetDepth = clamp(Math.max(baseDepth + 0.24, 0.88), 0.55, 0.99);
      } else {
        // Asymmetric breath/dive curve: graceful surface glide, deliberate deep dive above the reef, then rise.
        const wave = Math.sin(sh.divePhase) + 0.26 * Math.sin(sh.divePhase * 2 - 0.55);
        const minDive = clamp(baseDepth * 0.30, 0.20, 0.34);
        const maxSurf = clamp(baseDepth + 0.14, 0.78, 0.98);
        const u = clamp(0.52 + 0.42 * wave, 0, 1);
        targetDepth = minDive + (maxSurf - minDive) * u;
        if (sh.startle > 0.25) {
          targetDepth = Math.max(0.26, targetDepth - sh.startle * 0.22);
        }
      }
      const stiff = sh.diveTimer > 0 ? 5.2 : (curiousNow ? 3.8 : 1.45);
      const damp = sh.diveTimer > 0 ? 2.9 : (curiousNow ? 2.5 : 2.15);
      const az = (targetDepth - sh.depth) * stiff - sh.vz * damp;
      sh.vz = clamp(sh.vz + az * dt, -0.58, 0.48);
      sh.depth = clamp(sh.depth + sh.vz * dt, 0.18, 1.0);
      const targetPitch = clamp(Math.atan2(sh.vz * L * 0.74, Math.max(24, sh.speed)), -0.78, 0.68);
      sh.pitch += (targetPitch - sh.pitch) * Math.min(1, dt * 4.5);

      // Give other sharks room.
      for (const other of sharks) {
        if (other === sh) continue;
        for (let k = 0; k < SHARK_NODES; k += 4) {
          const ox = hx - other.nodes[k * 2];
          const oy = hy - other.nodes[k * 2 + 1];
          const d = Math.hypot(ox, oy);
          const range = (L + other.length) * 0.45;
          if (d < range && d > 1e-3) {
            const w = (1 - d / range) * 3;
            dx += (ox / d) * w;
            dy += (oy / d) * w;
          }
        }
      }

      // Keep the headline mostly clear: a soft elliptical no-swim zone.
      const ex = (hx - cxW) / (W * 0.3);
      const ey = (hy - cyW) / (H * 0.16);
      const e2 = ex * ex + ey * ey;
      if (e2 < 1) {
        const e = Math.sqrt(e2) || 1e-3;
        const w = (1 - e) * (hunting ? 1 : 2.5);
        dx += (ex / e) * w;
        dy += (ey / e) * w;
      }

      // Turn back once the snout leaves the frame, so bodies dip off-screen
      // now and then but the sharks never wander away for good.
      const over = Math.max(-hx, hx - W, -hy, hy - H);
      if (over > -L * 0.05) {
        const w = clamp((over + L * 0.05) / (L * 0.35), 0, 1) * 3.5;
        const toX = cxW - hx;
        const toY = cyW - hy;
        const d = Math.hypot(toX, toY) || 1;
        dx += (toX / d) * w;
        dy += (toY / d) * w;
      }

      const desired = Math.atan2(dy, dx);
      // Sharks can't pivot on the spot: the turning circle grows with speed.
      const agilityBase = hunting ? 1.7 + closing : 0.8 + sh.startle * 1.1 + sh.curiosity * 0.35;
      const agility = Math.min(agilityBase, sh.speed / (L * 0.22));
      const maxTurn = agility * this.turnAgility * dt;
      const turned = clamp(angleDiff(sh.heading, desired), -maxTurn, maxTurn);
      sh.heading += turned;
      sh.turn += (turned / dt - sh.turn) * Math.min(1, dt * 3);

      const cruise = 30 + L * 0.04;
      const startleBoost = 1 + sh.startle * (poetic ? 0.55 : 0.85);
      const targetSpeed = (hunting ? cruise * (1.45 + closing * 1.5) : cruise * (1 + sh.curiosity * 0.2)) * startleBoost;
      sh.speed += (targetSpeed - sh.speed) * Math.min(1, dt * (sh.startle > 0.2 ? (poetic ? 2.3 : 3.2) : 1.1));
      sh.phase += beatDt * this.tailFrequency * (2 + (30 + L * 0.04) / 24) * (1 + sh.startle * (poetic ? 0.45 : 0.7));

      // Surface-breaking bow ripple when ascending near the surface, plus periodic fluke ripples.
      const tailDepth = sh.nodeDepth[SHARK_NODES - 1];
      if (prevDepth < 0.85 && sh.depth >= 0.85 && sh.vz > 0.05 && sh.tailRippleCd <= 0.15) {
        this.events.push({
          kind: "ripple",
          x: nodes[0],
          y: nodes[1],
          radius: 30,
          strength: poetic ? 0.52 : 0.72,
        });
        sh.tailRippleCd = poetic ? 0.9 : 0.45;
      }
      sh.tailRippleCd -= dt;
      if (sh.tailRippleCd <= 0) {
        const nearSurface = clamp((tailDepth - 0.58) / 0.42, 0, 1);
        const energy = nearSurface * (0.35 + clamp(Math.abs(sh.turn) * 0.65, 0, 0.7) + sh.startle * 0.85 + (sh.diveTimer > 2.8 ? 0.45 : 0));
        if (energy > (poetic ? 0.22 : 0.16)) {
          const tailIdx = (SHARK_NODES - 2) * 2;
          this.events.push({
            kind: "ripple",
            x: nodes[tailIdx],
            y: nodes[tailIdx + 1],
            radius: 22 + 12 * nearSurface,
            strength: clamp(0.18 + energy * 0.42, 0.18, poetic ? 0.56 : 0.72),
          });
          sh.tailRippleCd = poetic ? (sh.startle > 0.25 ? 0.55 : 1.15) : (sh.startle > 0.25 ? 0.24 : 0.52);
        } else {
          sh.tailRippleCd = poetic ? 0.7 : 0.4;
        }
      }

      // 3D top-down projection of forward motion: diving foreshortens horizontal travel
      // and deeper whales glide more slowly across screen pixels via perspective.
      const headScale = depthScale(sh.depth);
      const horizStep = sh.speed * Math.cos(sh.pitch) * headScale * dt;
      nodes[0] += Math.cos(sh.heading) * horizStep;
      nodes[1] += Math.sin(sh.heading) * horizStep;

      // Propagate depth head-to-tail along the 3D spine so a diving whale noses down
      // first while its tail flukes trail near the surface before slipping under.
      const seg3D = L / (SHARK_NODES - 1);
      const nDepth = sh.nodeDepth;
      const depthFollow = clamp((sh.speed * dt) / Math.max(4, seg3D), 0.04, 0.75);
      for (let k = SHARK_NODES - 1; k >= 1; k--) {
        nDepth[k] += (nDepth[k - 1] - nDepth[k]) * depthFollow;
      }
      nDepth[0] = sh.depth;

      // Follow-the-leader 3D spine projected to 2D: each segment shrinks with perspective
      // depthScale(z) and foreshortens by cos(localPitch) when diving or rising steeply.
      const maxBend = 0.16 * this.turnAgility;
      const depthToPx = L * 0.68;
      let prevAngle = sh.heading + Math.PI;
      for (let k = 1; k < SHARK_NODES; k++) {
        const px = nodes[(k - 1) * 2];
        const py = nodes[(k - 1) * 2 + 1];
        const dzPx = (nDepth[k] - nDepth[k - 1]) * depthToPx;
        const slopeFrac = Math.min(0.68, (dzPx / (seg3D || 1)) ** 2);
        const cosLocalPitch = Math.sqrt(Math.max(0.32, 1 - slopeFrac));
        const seg2D = seg3D * cosLocalPitch * depthScale(0.5 * (nDepth[k - 1] + nDepth[k]));
        let angle = Math.atan2(nodes[k * 2 + 1] - py, nodes[k * 2] - px);
        angle = prevAngle + clamp(angleDiff(prevAngle, angle), -maxBend, maxBend);
        nodes[k * 2] = px + Math.cos(angle) * seg2D;
        nodes[k * 2 + 1] = py + Math.sin(angle) * seg2D;
        prevAngle = angle;
      }

      // Feed.
      if (sh.hunger > 0.15) {
        const mouthR = L * 0.05 + 8;
        const mx = nodes[0];
        const my = nodes[1];
        for (const f of this.fish) {
          if (!f.alive) continue;
          if ((f.x - mx) ** 2 + (f.y - my) ** 2 < mouthR * mouthR) {
            f.alive = false;
            f.respawnAt = time + rand(3, 8);
            sh.hunger = Math.max(0, sh.hunger - 0.16);
            this.events.push({ kind: "eat", x: f.x, y: f.y });
          }
        }
      }
    }
  }

  /**
   * Pick prey in the shark's forward cone, preferring close fish in sparse
   * buckets (stragglers) over fish buried in a dense school.
   */
  private findPrey(sh: Shark): Fish | null {
    const range = sh.length * 0.9 + 160;
    const hx = sh.nodes[0];
    const hy = sh.nodes[1];
    const fx = Math.cos(sh.heading);
    const fy = Math.sin(sh.heading);
    let best: Fish | null = null;
    let bestScore = Infinity;
    let currentScore = Infinity;

    for (const f of this.fish) {
      if (!f.alive) continue;
      const dx = f.x - hx;
      const dy = f.y - hy;
      const d = Math.hypot(dx, dy);
      if (d > range || d < 1e-3) continue;
      const cos = (dx * fx + dy * fy) / d;
      if (cos < 0.2) continue;
      const crowd = this.bucketCount[this.bucketOf(f.x, f.y)];
      const score = d * (1 + (1 - cos) * 0.8) * (1 + crowd * 0.07);
      if (score < bestScore) {
        bestScore = score;
        best = f;
      }
      if (f === sh.target) currentScore = score;
    }
    // Stick with the current target unless something is clearly better.
    if (sh.target && currentScore < bestScore * 1.3) return sh.target;
    return best;
  }

  private respawn() {
    const { time, width: W, height: H } = this;
    const due: Fish[] = [];
    for (const f of this.fish) if (!f.alive && f.respawnAt <= time) due.push(f);
    if (due.length === 0) return;
    if (due.length < 6 && time - this.lastSpawn < 9) return;
    this.lastSpawn = time;

    // A new school swims in from a random edge.
    const side = randInt(0, 3);
    const along = rand(0.15, 0.85);
    const x = side === 0 ? -20 : side === 1 ? W + 20 : along * W;
    const y = side === 2 ? -20 : side === 3 ? H + 20 : along * H;
    const inward = Math.atan2(H / 2 - y, W / 2 - x) + rand(-0.5, 0.5);
    const species = pickSpecies();
    const sp = SPECIES[species];
    const millDir: 1 | -1 = Math.random() < 0.5 ? 1 : -1;
    for (const f of due.slice(0, sp.schoolSize[1])) {
      f.alive = true;
      f.species = species;
      f.alarm = 0;
      f.turn = 0;
      f.millDir = millDir;
      f.x = x + rand(-1, 1) * this.perception;
      f.y = y + rand(-1, 1) * this.perception;
      f.vx = Math.cos(inward) * sp.cruise * 1.4;
      f.vy = Math.sin(inward) * sp.cruise * 1.4;
    }
  }
}
