/**
 * Packed single-canvas glyph sprite sheet.
 * Rasterizes each (glyph, color) pair once into a shared offscreen canvas so
 * hot draw loops can blit cells with a single GPU texture via drawImage()
 * instead of calling fillText() thousands of times per frame.
 */
const MAX_ATLAS_DIM = 2048;

export class GlyphSheet {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D | null = null;
  private entries = new Map<string, number>();
  private tileW = 0;
  private tileH = 0;
  private cols = 1;
  private capacity = 0;
  private nextSlot = 0;
  private fontCss = "";
  private maxWidth: number | undefined;
  private yOffset = 0;
  private baseline = 0;

  constructor(
    private fontWeight: number,
    private fontRatio: number,
    public family: string,
    private useBaselineMeasure = false,
  ) {
    this.canvas = document.createElement("canvas");
  }

  setFamily(family: string) {
    if (!family || family === this.family) return;
    this.family = family;
    if (this.tileW > 0 && this.tileH > 0) {
      const w = this.tileW;
      const h = this.tileH;
      const yOff = this.yOffset;
      const maxW = this.maxWidth;
      this.tileW = 0;
      this.configure(w, h, yOff, maxW);
    }
  }

  configure(tileW: number, tileH: number, yOffset = 0, maxWidth?: number) {
    const w = Math.max(1, Math.round(tileW));
    const h = Math.max(1, Math.round(tileH));
    if (w === this.tileW && h === this.tileH && yOffset === this.yOffset && maxWidth === this.maxWidth && this.ctx) {
      return;
    }
    this.tileW = w;
    this.tileH = h;
    this.yOffset = yOffset;
    this.maxWidth = maxWidth;
    this.entries.clear();
    this.nextSlot = 0;

    const targetW = Math.min(MAX_ATLAS_DIM, Math.max(w * 8, 1024));
    this.cols = Math.max(1, Math.floor(targetW / w));
    const maxRows = Math.max(1, Math.floor(MAX_ATLAS_DIM / h));
    const rows = Math.min(maxRows, Math.max(8, Math.ceil(512 / this.cols)));
    this.capacity = this.cols * rows;

    this.canvas.width = this.cols * w;
    this.canvas.height = rows * h;
    this.ctx = this.canvas.getContext("2d", { alpha: true });

    const fontPx = Math.max(1, Math.round(h * this.fontRatio));
    this.fontCss = `${this.fontWeight} ${fontPx}px ${this.family}`;

    if (this.ctx) {
      this.ctx.font = this.fontCss;
      this.ctx.textAlign = "center";
      if (this.useBaselineMeasure) {
        this.ctx.textBaseline = "alphabetic";
        const m = this.ctx.measureText("国");
        this.baseline = h / 2 + (m.actualBoundingBoxAscent - m.actualBoundingBoxDescent) / 2;
      } else {
        this.ctx.textBaseline = "middle";
        this.baseline = h / 2 + yOffset;
      }
    }
  }

  draw(target: CanvasRenderingContext2D, glyph: string, color: string, dx: number, dy: number) {
    const g = this.ctx;
    if (!g || this.capacity === 0) return;
    const key = glyph + "\0" + color;
    let packed = this.entries.get(key);
    if (packed === undefined) {
      if (this.nextSlot >= this.capacity) {
        this.entries.clear();
        this.nextSlot = 0;
        g.clearRect(0, 0, this.canvas.width, this.canvas.height);
      }
      const slot = this.nextSlot++;
      const sx = (slot % this.cols) * this.tileW;
      const sy = ((slot / this.cols) | 0) * this.tileH;
      g.clearRect(sx, sy, this.tileW, this.tileH);
      g.font = this.fontCss;
      g.textAlign = "center";
      g.textBaseline = this.useBaselineMeasure ? "alphabetic" : "middle";
      g.fillStyle = color;
      if (this.maxWidth !== undefined) {
        g.fillText(glyph, sx + this.tileW / 2, sy + this.baseline, this.maxWidth);
      } else {
        g.fillText(glyph, sx + this.tileW / 2, sy + this.baseline);
      }
      packed = (sy << 16) | sx;
      this.entries.set(key, packed);
    }
    target.drawImage(
      this.canvas,
      packed & 0xffff,
      packed >>> 16,
      this.tileW,
      this.tileH,
      dx,
      dy,
      this.tileW,
      this.tileH,
    );
  }

  get size() {
    return this.entries.size;
  }

  get tileWidth() {
    return this.tileW;
  }

  get tileHeight() {
    return this.tileH;
  }

  dispose() {
    this.entries.clear();
    this.nextSlot = 0;
    this.capacity = 0;
    this.tileW = 0;
    this.tileH = 0;
    this.ctx = null;
    this.canvas.width = 0;
    this.canvas.height = 0;
  }
}
