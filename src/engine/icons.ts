import { DataTexture, LinearFilter, LinearMipmapLinearFilter, RGBAFormat, UnsignedByteType } from "three";

/** Aircraft silhouettes, nose up, drawn once into an atlas. R holds the crisp shape, G a soft halo. */
export const ATLAS = 4;
const CELL = 128;
/** Glyph used when aircraft are only a few pixels wide. */
export const ICON_DART = 12;

type P = [number, number];
const mirror = (right: P[]): P[] => [...right, ...right.slice().reverse().map(([x, y]): P => [-x, y])];

const jet = (span: number, sweep: number, chord: number, w: number, tail = 15): P[] =>
  mirror([[0, -47], [w * 0.55, -44], [w, -37], [w, -13 - chord * 0.3], [span, sweep], [span, sweep + 5], [w, -8 + chord], [w * 0.85, 30], [tail, 40], [tail, 44.5], [w * 0.4, 41], [0, 47]]);
const pod = (x: number, y: number, w: number, h: number): P[] => [[x - w, y], [x + w, y], [x + w * 0.8, y + h], [x - w * 0.8, y + h]];
const pods = (list: [number, number][], w = 2.7, h = 10): P[][] => list.flatMap(([x, y]) => [pod(x, y, w, h), pod(-x, y, w, h)]);

const SHAPES: ((c: CanvasRenderingContext2D) => void)[] = [];
const poly = (c: CanvasRenderingContext2D, ...shapes: P[][]) => {
  for (const s of shapes) {
    c.beginPath();
    s.forEach(([x, y], i) => (i ? c.lineTo(x, y) : c.moveTo(x, y)));
    c.closePath();
    c.fill();
    c.lineJoin = "round";
    c.lineWidth = 1.6;
    c.stroke();
  }
};
const disc = (c: CanvasRenderingContext2D, x: number, y: number, r: number) => { c.beginPath(); c.arc(x, y, r, 0, 7); c.fill(); };

SHAPES[0] = (c) => poly(c, jet(41, 14, 12, 4.6), ...pods([[14, -14]])); // airliner
SHAPES[1] = (c) => poly(c, jet(47, 18, 15, 5.4, 17), ...pods([[16, -14]], 3.6, 12)); // widebody twin
SHAPES[2] = (c) => poly(c, jet(48, 20, 16, 5.8, 18), ...pods([[15, -14], [29, -3]], 3, 10)); // four engines
SHAPES[3] = (c) => poly(c, mirror([[0, -44], [3.4, -39], [4, -12], [44, -8], [44, -2], [4, 3], [3.4, 32], [15, 36], [15, 41], [0, 43]]), ...pods([[14, -18]], 2.4, 14)); // turboprop
SHAPES[4] = (c) => poly(c, mirror([[0, -45], [2.6, -39], [3.4, -30], [3.4, -4], [34, 15], [34, 19], [3.4, 12], [3.4, 24], [16, 38], [16, 42], [0, 40]]), ...pods([[7, 13]], 2.4, 13)); // business jet
SHAPES[5] = (c) => poly(c, mirror([[0, -34], [3.6, -31], [3.6, -14], [43, -13], [43, -3], [3.4, 0], [2.2, 27], [14, 29], [14, 35], [0, 36]])); // light single
SHAPES[6] = (c) => {
  poly(c, mirror([[0, -26], [6, -20], [7, -6], [4, 8], [1.8, 14], [1.8, 38], [8, 40], [8, 43], [0, 44]]));
  c.lineWidth = 3.4;
  for (const a of [0.7, 0.7 + Math.PI / 2]) { c.beginPath(); c.moveTo(-40 * Math.cos(a), -8 - 40 * Math.sin(a)); c.lineTo(40 * Math.cos(a), -8 + 40 * Math.sin(a)); c.stroke(); }
}; // helicopter
SHAPES[7] = (c) => poly(c, mirror([[0, -48], [3, -36], [4.5, -16], [30, 16], [30, 22], [7, 20], [6, 28], [17, 40], [17, 44], [4, 41], [0, 38]])); // fighter
SHAPES[8] = (c) => poly(c, mirror([[0, -30], [2.4, -26], [2.4, -10], [48, -7], [48, -3], [2.2, 0], [1.4, 30], [11, 32], [11, 36], [0, 36]])); // glider
SHAPES[9] = (c) => { disc(c, 0, -8, 27); poly(c, mirror([[0, 26], [6, 26], [6, 36], [0, 36]])); }; // balloon
SHAPES[10] = (c) => { poly(c, mirror([[0, -14], [5, -10], [5, 10], [0, 14]])); c.lineWidth = 4; for (const s of [-1, 1]) { c.beginPath(); c.moveTo(-24 * s, -24); c.lineTo(24 * s, 24); c.stroke(); } for (const x of [-24, 24]) for (const y of [-24, 24]) disc(c, x, y, 10); }; // drone
SHAPES[11] = (c) => poly(c, mirror([[0, -18], [11, -18], [11, 18], [0, 18]])); // ground vehicle
SHAPES[ICON_DART] = (c) => poly(c, mirror([[0, -40], [25, 32], [0, 17]])); // far-zoom arrow

export function makeAtlas(): DataTexture {
  const size = CELL * ATLAS;
  const draw = (blur: number) => {
    const cv = document.createElement("canvas");
    cv.width = cv.height = size;
    const c = cv.getContext("2d", { willReadFrequently: true })!;
    c.fillStyle = c.strokeStyle = "#fff";
    SHAPES.forEach((shape, i) => {
      c.save();
      const cx = ((i % ATLAS) + 0.5) * CELL, cy = (Math.floor(i / ATLAS) + 0.5) * CELL;
      c.beginPath();
      c.rect(cx - CELL / 2, cy - CELL / 2, CELL, CELL);
      c.clip();
      if (blur) {
        // Draw off-canvas and keep only the shadow: blurs everywhere, including browsers without ctx.filter.
        c.shadowColor = "#fff";
        c.shadowBlur = blur;
        c.shadowOffsetX = size * 2;
        c.translate(cx - size * 2, cy);
      } else c.translate(cx, cy);
      c.scale(0.98, 0.98);
      shape(c);
      c.restore();
    });
    return c.getImageData(0, 0, size, size).data;
  };
  const crisp = draw(0), soft = draw(16);
  const out = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const s = (y * size + x) * 4, d = ((size - 1 - y) * size + x) * 4;
      out[d] = crisp[s + 3];
      out[d + 1] = soft[s + 3];
      out[d + 3] = 255;
    }
  const t = new DataTexture(out, size, size, RGBAFormat, UnsignedByteType);
  t.minFilter = LinearMipmapLinearFilter;
  t.magFilter = LinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = 8;
  t.needsUpdate = true;
  return t;
}
