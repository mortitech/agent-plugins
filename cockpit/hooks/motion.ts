// The cockpit's springs, as the Motion Library tunes them: stiffness and damping at mass 1.

// motion: toggle. The switch knob's leading edge rides LEAD; its trailing edge rides TRAIL, 30 ms behind.
export const LEAD = { k: 320, c: 30.0528 }
export const TRAIL = { k: 150, c: 22.0454, delay: 30 }
// motion: progress-bar. A gauge's fill springs to each new reading.
export const FILL = { k: 120, c: 19.2798 }

// One animated value: where it is, its speed, where it heads, its spring, and how long it still waits to start (ms).
export type Spring = { x: number; v: number; to: number; k: number; c: number; wait: number }

export const spring = (x: number): Spring => ({ x, v: 0, to: x, k: FILL.k, c: FILL.c, wait: 0 })

// Sends a spring to a new value from where it is, keeping its speed, so a move that is interrupted turns back smoothly.
export function aim(s: Spring, to: number, by: { k: number; c: number }, wait = 0) {
  s.to = to
  s.k = by.k
  s.c = by.c
  s.wait = wait
}

export const isAtRest = (s: Spring) => s.x === s.to && s.v === 0

// Moves a spring on by `ms`, in steps of at most 4 ms (semi-implicit Euler); true while it still moves.
export function step(s: Spring, ms: number): boolean {
  let left = ms
  const waited = Math.min(s.wait, left)
  s.wait -= waited
  left -= waited
  while (left > 0) {
    const h = Math.min(4, left)
    s.v += (s.k * (s.to - s.x) - s.c * s.v) * (h / 1000)
    s.x += s.v * (h / 1000)
    left -= h
  }
  if (s.wait > 0) return true
  if (Math.abs(s.to - s.x) < 1e-3 && Math.abs(s.v) < 1e-2) {
    s.x = s.to
    s.v = 0
    return false
  }
  return true
}
