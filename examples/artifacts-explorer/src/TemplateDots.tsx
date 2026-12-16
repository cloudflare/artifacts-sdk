import { useEffect, useRef } from 'react';

/*
 * The template card's corner dot grid ("Chain Hop").
 *
 * At rest every seat has a dot. On hover a few dots in the visible corner
 * pause, then walk two seats in an L and back, on uneven cycles; they may
 * land on a seat that already has a dot. When the pointer leaves, each dot
 * snaps to its nearest seat, and every seat left empty is filled from one of
 * its four neighbours, in a random direction: a spare dot stacked there
 * slides over, or else a copy of the neighbour does. Spare dots far from home
 * are dropped. Then every seat holds one dot again, so the grid resets to its
 * start without a visible change.
 *
 * CSS can't do the settle: where the dots are depends on when the pointer
 * left, so it is worked out here with the Web Animations API.
 */

const STEP = 10;
const COLS = 16;
const ROWS = 12;
const WIDTH = COLS * STEP;
const HEIGHT = ROWS * STEP;
/** Past this distance from the top-right corner, the mask in styles.css hides the dots. */
const VISIBLE_RADIUS = 110;
/** Uneven cycle lengths (ms), so the hops never fall into a steady rhythm. */
const DURATIONS = [9700, 11_300, 13_100, 15_700, 17_900];
const HOP_EASING = 'cubic-bezier(0.25, 1, 0.5, 1)';
const SETTLE_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';
const SETTLE_MS = 520;
const SVG_NS = 'http://www.w3.org/2000/svg';

interface Offset {
  x: number;
  y: number;
}

interface Hop {
  s1x: number;
  s1y: number;
  s2x: number;
  s2y: number;
  duration: number;
  delay: number;
}

interface Seat {
  col: number;
  row: number;
  x: number;
  y: number;
  hop?: Hop;
}

/** A stable 0..1 value per seat, so the layout is the same on every render. */
function seatHash(col: number, row: number, salt: number) {
  const v = Math.sin((col + 1) * (12.9898 + salt) + (row + 1) * (78.233 + salt * 3.1)) * 43_758.5453;
  return v - Math.floor(v);
}

const inGrid = (col: number, row: number) => col >= 0 && col < COLS && row >= 0 && row < ROWS;
const seatKey = (col: number, row: number) => `${col},${row}`;
const seatCenter = (index: number) => 5 + index * STEP;
const nearestIndex = (pos: number, count: number) => Math.min(count - 1, Math.max(0, Math.round((pos - 5) / STEP)));

const DIRS: ReadonlyArray<readonly [number, number]> = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

const SEATS: ReadonlyArray<Seat> = (() => {
  const seats: Array<Seat> = [];
  for (let row = 0; row < ROWS; row += 1) {
    for (let col = 0; col < COLS; col += 1) {
      const x = seatCenter(col);
      const y = seatCenter(row);
      const seat: Seat = { col, row, x, y };
      const visible = Math.hypot(x - WIDTH, y) <= VISIBLE_RADIUS;
      if (visible && seatHash(col, row, 5.1) < 0.38) {
        const first = DIRS.filter(([dx, dy]) => inGrid(col + dx, row + dy));
        const [dx, dy] = first[Math.floor(seatHash(col, row, 7.7) * first.length)] ?? [0, 0];
        // The second step turns 90 degrees.
        const turns = DIRS.filter(([tx, ty]) => (dx === 0 ? ty === 0 : tx === 0) && inGrid(col + dx + tx, row + dy + ty));
        const [tx, ty] = turns[Math.floor(seatHash(col, row, 3.3) * turns.length)] ?? [0, 0];
        const duration = DURATIONS[Math.floor(seatHash(col, row, 9.4) * DURATIONS.length)] ?? 13_100;
        seat.hop = {
          s1x: dx * STEP,
          s1y: dy * STEP,
          s2x: (dx + tx) * STEP,
          s2y: (dy + ty) * STEP,
          duration,
          // Dots start at rest, and the first hops come within a couple of seconds.
          delay: Math.round(seatHash(col, row, 11.2) * 2400),
        };
      }
      seats.push(seat);
    }
  }
  return seats;
})();

/** The item with the smallest `distance`, or undefined for an empty list. */
function closest<T>(items: ReadonlyArray<T>, distance: (item: T) => number): T | undefined {
  let best: T | undefined;
  let bestDistance = Infinity;
  for (const item of items) {
    const d = distance(item);
    if (d < bestDistance) {
      best = item;
      bestDistance = d;
    }
  }
  return best;
}

/** A copy of `items` in random order, so each settle picks its directions afresh. */
function shuffled<T>(items: ReadonlyArray<T>): Array<T> {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const a = copy[i];
    const b = copy[j];
    if (a === undefined || b === undefined) {continue;}
    copy[i] = b;
    copy[j] = a;
  }
  return copy;
}

const translate = (x: number, y: number) => `translate(${x}px, ${y}px)`;

function hopKeyframe(offset: number, x: number, y: number): Keyframe {
  return { offset, transform: translate(x, y), easing: HOP_EASING };
}

/** Moves first, then rests: the long pause comes at the end of each cycle, so a hover shows movement straight away. */
function hopKeyframes({ s1x, s1y, s2x, s2y }: Hop): Array<Keyframe> {
  const at = hopKeyframe;
  return [
    at(0, 0, 0),
    at(0.04, 0, 0),
    at(0.1, s1x, s1y),
    at(0.18, s1x, s1y),
    at(0.24, s2x, s2y),
    at(0.56, s2x, s2y),
    at(0.62, s1x, s1y),
    at(0.68, s1x, s1y),
    at(0.74, 0, 0),
    at(1, 0, 0),
  ];
}

/** The live translate of an element that is mid-animation. */
function currentOffset(el: SVGCircleElement): Offset {
  const transform = getComputedStyle(el).transform;
  if (!transform || transform === 'none') {return { x: 0, y: 0 };}
  const m = new DOMMatrixReadOnly(transform);
  return { x: m.e, y: m.f };
}

interface Engine {
  loops: Map<SVGCircleElement, Animation>;
  settling: boolean;
  /** The pointer came back during a settle; start hopping once it ends. */
  pending: boolean;
}

function startHops(circles: ReadonlyArray<SVGCircleElement>, engine: Engine) {
  circles.forEach((el, i) => {
    const hop = SEATS[i]?.hop;
    if (!hop) {return;}
    engine.loops.set(el, el.animate(hopKeyframes(hop), { duration: hop.duration, delay: hop.delay, iterations: Infinity }));
  });
}

function createDot(svg: SVGSVGElement, x: number, y: number) {
  const dot = document.createElementNS(SVG_NS, 'circle');
  dot.setAttribute('cx', String(x));
  dot.setAttribute('cy', String(y));
  dot.setAttribute('r', '1');
  dot.setAttribute('class', 'template-dot');
  svg.append(dot);
  return dot;
}

interface Placed {
  el: SVGCircleElement;
  /** Where the element is drawn (cx, cy). */
  homeX: number;
  homeY: number;
  /** Where it is now, after its translate. */
  x: number;
  y: number;
}

function settle(svg: SVGSVGElement, circles: ReadonlyArray<SVGCircleElement>, engine: Engine, onDone: () => void) {
  engine.settling = true;

  // Freeze every moving dot where it is, then find which seat each one is on.
  const bySeat = new Map<string, Array<Placed>>();
  const add = (p: Placed) => {
    const key = seatKey(nearestIndex(p.x, COLS), nearestIndex(p.y, ROWS));
    bySeat.set(key, [...(bySeat.get(key) ?? []), p]);
  };
  circles.forEach((el, i) => {
    const seat = SEATS[i];
    if (!seat) {return;}
    const loop = engine.loops.get(el);
    let offset: Offset = { x: 0, y: 0 };
    if (loop) {
      offset = currentOffset(el);
      loop.cancel();
      el.style.transform = translate(offset.x, offset.y);
    }
    add({ el, homeX: seat.x, homeY: seat.y, x: seat.x + offset.x, y: seat.y + offset.y });
  });
  engine.loops.clear();

  // One dot stays on each occupied seat; the others are spares.
  const spares: Array<Placed> = [];
  const moves: Array<{ el: SVGCircleElement; from: { x: number; y: number }; to: { x: number; y: number } }> = [];
  for (const [key, placed] of bySeat) {
    const [col = 0, row = 0] = key.split(',').map(Number);
    const cx = seatCenter(col);
    const cy = seatCenter(row);
    const keeper = closest(placed, (p) => Math.hypot(p.x - cx, p.y - cy));
    const rest = placed.filter((p) => p !== keeper);
    if (keeper) {
      // A dot caught between seats slides onto its seat.
      if (keeper.x !== cx || keeper.y !== cy) {
        moves.push({ el: keeper.el, from: { x: keeper.x - keeper.homeX, y: keeper.y - keeper.homeY }, to: { x: cx - keeper.homeX, y: cy - keeper.homeY } });
      }
    }
    spares.push(...rest);
  }

  // Each gap is filled from a neighbour, picked from up, down, left and right
  // in a random order. A spare stacked on that seat slides over; otherwise a
  // copy of the neighbour splits off, so the neighbour's seat stays filled.
  // Spares that fill no gap slide onto their own seat, under its dot, and go
  // away when the grid resets.
  const clones: Array<SVGCircleElement> = [];
  const fades: Array<SVGCircleElement> = [];
  const usedSpares = new Set<Placed>();
  for (let row = 0; row < ROWS; row += 1) {
    for (let col = 0; col < COLS; col += 1) {
      if (bySeat.has(seatKey(col, row))) {continue;}
      const gx = seatCenter(col);
      const gy = seatCenter(row);
      const neighbours = shuffled(DIRS)
        .map(([dx, dy]) => bySeat.get(seatKey(col + dx, row + dy)))
        .filter((placed): placed is Array<Placed> => Boolean(placed?.length));
      const from = neighbours[0];
      if (!from) {
        // No neighbour has a dot to spare (rare): fade one in on the gap.
        const dot = createDot(svg, gx, gy);
        clones.push(dot);
        fades.push(dot);
        continue;
      }
      const spare = from.find((p) => spares.includes(p) && !usedSpares.has(p));
      if (spare) {
        usedSpares.add(spare);
        moves.push({ el: spare.el, from: { x: spare.x - spare.homeX, y: spare.y - spare.homeY }, to: { x: gx - spare.homeX, y: gy - spare.homeY } });
        continue;
      }
      // Start on the neighbour's seat, where its own dot is settling.
      const sx = seatCenter(nearestIndex(from[0]?.x ?? gx, COLS));
      const sy = seatCenter(nearestIndex(from[0]?.y ?? gy, ROWS));
      const clone = createDot(svg, sx, sy);
      clones.push(clone);
      moves.push({ el: clone, from: { x: 0, y: 0 }, to: { x: gx - sx, y: gy - sy } });
    }
  }

  for (const spare of spares) {
    if (usedSpares.has(spare)) {continue;}
    const cx = seatCenter(nearestIndex(spare.x, COLS));
    const cy = seatCenter(nearestIndex(spare.y, ROWS));
    moves.push({ el: spare.el, from: { x: spare.x - spare.homeX, y: spare.y - spare.homeY }, to: { x: cx - spare.homeX, y: cy - spare.homeY } });
  }

  // Every dot moves back at the same time.
  const timing: KeyframeAnimationOptions = { duration: SETTLE_MS, easing: SETTLE_EASING, fill: 'forwards' };
  const finished = [
    ...moves.map(({ el, from, to }) => el.animate([{ transform: translate(from.x, from.y) }, { transform: translate(to.x, to.y) }], timing).finished),
    ...fades.map((el) => el.animate([{ opacity: 0 }, { opacity: 1 }], timing).finished),
  ];

  void Promise.allSettled(finished).then(() => {
    // Every seat holds one dot now, so putting each dot back on its own seat looks the same.
    for (const el of circles) {
      for (const animation of el.getAnimations()) {animation.cancel();}
      el.style.transform = '';
    }
    for (const clone of clones) {clone.remove();}
    engine.settling = false;
    onDone();
  });
}

export function TemplateDots({ hovered }: { hovered: boolean }) {
  const svgRef = useRef<SVGSVGElement>(null);
  const engine = useRef<Engine>({ loops: new Map(), settling: false, pending: false });

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {return;}
    const state = engine.current;
    const circles = [...svg.querySelectorAll<SVGCircleElement>('circle[data-seat]')];
    if (hovered) {
      if (state.settling) {state.pending = true;}
      else if (state.loops.size === 0) {startHops(circles, state);}
      return;
    }
    state.pending = false;
    if (state.loops.size > 0) {
      settle(svg, circles, state, () => {
        if (state.pending) {
          state.pending = false;
          startHops(circles, state);
        }
      });
    }
  }, [hovered]);

  return (
    <svg
      ref={svgRef}
      aria-hidden="true"
      viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
      // Inset by half a gap, so the corner dots sit a full gap (STEP) from the card's edges.
      className="template-dots pointer-events-none absolute top-1.25 right-1.25 h-30 w-40"
    >
      {SEATS.map((seat) => (
        <circle key={seatKey(seat.col, seat.row)} data-seat="" cx={seat.x} cy={seat.y} r="1" className="template-dot" />
      ))}
    </svg>
  );
}
