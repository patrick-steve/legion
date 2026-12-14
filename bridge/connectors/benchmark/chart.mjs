// A bar chart as a PNG, with no dependencies: a tiny bitmap font, a pixel
// buffer, and Node's zlib for the PNG encoding. Good enough for a result
// picture on a Jira work item.

import { deflateSync } from "node:zlib";

// 5x7 glyphs, one string per row ("#" = ink). Text is drawn in capitals.
const GLYPHS = {
  "0": [".###.", "#...#", "#..##", "#.#.#", "##..#", "#...#", ".###."],
  "1": ["..#..", ".##..", "..#..", "..#..", "..#..", "..#..", ".###."],
  "2": [".###.", "#...#", "....#", "...#.", "..#..", ".#...", "#####"],
  "3": ["#####", "...#.", "..#..", "...#.", "....#", "#...#", ".###."],
  "4": ["...#.", "..##.", ".#.#.", "#..#.", "#####", "...#.", "...#."],
  "5": ["#####", "#....", "####.", "....#", "....#", "#...#", ".###."],
  "6": ["..##.", ".#...", "#....", "####.", "#...#", "#...#", ".###."],
  "7": ["#####", "....#", "...#.", "..#..", ".#...", ".#...", ".#..."],
  "8": [".###.", "#...#", "#...#", ".###.", "#...#", "#...#", ".###."],
  "9": [".###.", "#...#", "#...#", ".####", "....#", "...#.", ".##.."],
  A: [".###.", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"],
  B: ["####.", "#...#", "#...#", "####.", "#...#", "#...#", "####."],
  C: [".###.", "#...#", "#....", "#....", "#....", "#...#", ".###."],
  D: ["###..", "#..#.", "#...#", "#...#", "#...#", "#..#.", "###.."],
  E: ["#####", "#....", "#....", "####.", "#....", "#....", "#####"],
  F: ["#####", "#....", "#....", "####.", "#....", "#....", "#...."],
  G: [".###.", "#...#", "#....", "#.###", "#...#", "#...#", ".####"],
  H: ["#...#", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"],
  I: [".###.", "..#..", "..#..", "..#..", "..#..", "..#..", ".###."],
  J: ["..###", "...#.", "...#.", "...#.", "...#.", "#..#.", ".##.."],
  K: ["#...#", "#..#.", "#.#..", "##...", "#.#..", "#..#.", "#...#"],
  L: ["#....", "#....", "#....", "#....", "#....", "#....", "#####"],
  M: ["#...#", "##.##", "#.#.#", "#.#.#", "#...#", "#...#", "#...#"],
  N: ["#...#", "#...#", "##..#", "#.#.#", "#..##", "#...#", "#...#"],
  O: [".###.", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."],
  P: ["####.", "#...#", "#...#", "####.", "#....", "#....", "#...."],
  Q: [".###.", "#...#", "#...#", "#...#", "#.#.#", "#..#.", ".##.#"],
  R: ["####.", "#...#", "#...#", "####.", "#.#..", "#..#.", "#...#"],
  S: [".####", "#....", "#....", ".###.", "....#", "....#", "####."],
  T: ["#####", "..#..", "..#..", "..#..", "..#..", "..#..", "..#.."],
  U: ["#...#", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."],
  V: ["#...#", "#...#", "#...#", "#...#", "#...#", ".#.#.", "..#.."],
  W: ["#...#", "#...#", "#...#", "#.#.#", "#.#.#", "#.#.#", ".#.#."],
  X: ["#...#", "#...#", ".#.#.", "..#..", ".#.#.", "#...#", "#...#"],
  Y: ["#...#", "#...#", ".#.#.", "..#..", "..#..", "..#..", "..#.."],
  Z: ["#####", "....#", "...#.", "..#..", ".#...", "#....", "#####"],
  ".": [".....", ".....", ".....", ".....", ".....", ".##..", ".##.."],
  ",": [".....", ".....", ".....", ".....", ".##..", "..#..", ".#..."],
  ":": [".....", ".##..", ".##..", ".....", ".##..", ".##..", "....."],
  "/": [".....", "....#", "...#.", "..#..", ".#...", "#....", "....."],
  "-": [".....", ".....", ".....", "#####", ".....", ".....", "....."],
  "(": ["...#.", "..#..", ".#...", ".#...", ".#...", "..#..", "...#."],
  ")": [".#...", "..#..", "...#.", "...#.", "...#.", "..#..", ".#..."],
  "%": ["##...", "##..#", "...#.", "..#..", ".#...", "#..##", "...##"],
};

const hex = (color) => [1, 3, 5].map((index) => parseInt(color.slice(index, index + 2), 16));

class Canvas {
  constructor(width, height, background = "#ffffff") {
    this.width = width;
    this.height = height;
    this.pixels = Buffer.alloc(width * height * 3);
    this.rect(0, 0, width, height, background);
  }

  rect(x, y, width, height, color) {
    const [r, g, b] = hex(color);
    for (let row = Math.max(0, Math.round(y)); row < Math.min(this.height, Math.round(y + height)); row++)
      for (let column = Math.max(0, Math.round(x)); column < Math.min(this.width, Math.round(x + width)); column++) {
        const at = (row * this.width + column) * 3;
        this.pixels[at] = r;
        this.pixels[at + 1] = g;
        this.pixels[at + 2] = b;
      }
  }

  /** Width in pixels of `text` at `scale`. */
  static measure(text, scale) {
    return text.length ? text.length * 6 * scale - scale : 0;
  }

  /** Draws text with its top-left at (x, y); align "center" centres it on x. */
  text(value, x, y, { scale = 2, color = "#172b4d", align = "left" } = {}) {
    const text = String(value).toUpperCase();
    let left = align === "center" ? x - Canvas.measure(text, scale) / 2 : align === "right" ? x - Canvas.measure(text, scale) : x;
    for (const char of text) {
      const glyph = GLYPHS[char];
      if (glyph)
        glyph.forEach((row, rowIndex) =>
          [...row].forEach((cell, columnIndex) => {
            if (cell === "#") this.rect(left + columnIndex * scale, y + rowIndex * scale, scale, scale, color);
          }),
        );
      left += 6 * scale;
    }
  }

  png() {
    const raw = Buffer.alloc((this.width * 3 + 1) * this.height);
    for (let row = 0; row < this.height; row++) {
      raw[row * (this.width * 3 + 1)] = 0; // filter: none
      this.pixels.copy(raw, row * (this.width * 3 + 1) + 1, row * this.width * 3, (row + 1) * this.width * 3);
    }
    const header = Buffer.alloc(13);
    header.writeUInt32BE(this.width, 0);
    header.writeUInt32BE(this.height, 4);
    header[8] = 8; // bit depth
    header[9] = 2; // colour type: RGB
    return Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk("IHDR", header),
      chunk("IDAT", deflateSync(raw)),
      chunk("IEND", Buffer.alloc(0)),
    ]);
  }
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

const tidy = (value) => (value >= 100 ? Math.round(value).toLocaleString("en-US") : value.toFixed(1));

/**
 * A bar chart. bars: [{ label, value, color? }]. Labels under the bars are
 * thinned out when there are many; values are written on top when they fit.
 */
export function barChart({ title, subtitle = "", bars, width = 720, height = 400 }) {
  const canvas = new Canvas(width, height);
  canvas.text(title, 24, 20, { scale: 3 });
  if (subtitle) canvas.text(subtitle, 24, 50, { scale: 2, color: "#5e6c84" });
  const top = 90;
  const bottom = height - 40;
  const left = 24;
  const right = width - 24;
  const max = Math.max(...bars.map((bar) => bar.value), 1);
  const slot = (right - left) / bars.length;
  const barWidth = Math.max(2, slot * 0.7);
  const labelEvery = Math.ceil(bars.length / 15);
  canvas.rect(left, bottom, right - left, 2, "#5e6c84");
  bars.forEach((bar, index) => {
    const x = left + index * slot + (slot - barWidth) / 2;
    const barHeight = ((bottom - top - 24) * bar.value) / max;
    canvas.rect(x, bottom - barHeight, barWidth, barHeight, bar.color ?? "#0c66e4");
    const valueText = tidy(bar.value);
    const scale = bars.length <= 4 ? 3 : 2;
    if (Canvas.measure(valueText, scale) <= slot) canvas.text(valueText, x + barWidth / 2, bottom - barHeight - 8 * scale - 2, { scale, align: "center" });
    if (index % labelEvery === 0 || index === bars.length - 1)
      canvas.text(bar.label, x + barWidth / 2, bottom + 10, { scale: 2, align: "center", color: "#5e6c84" });
  });
  return canvas.png();
}
