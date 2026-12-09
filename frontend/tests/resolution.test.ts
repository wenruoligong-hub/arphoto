import { afterEach, expect, it, vi } from 'vitest'
import { ResolutionGovernor } from '../src/rendering'

afterEach(() => vi.restoreAllMocks())

const BUDGET = 1000 / 30
/** Run frames for `seconds`; `interval` gives the frame interval in ms for the scale in use. */
function run(governor: ResolutionGovernor, moving: boolean, interval: number | ((scale: number, i: number) => number),
  seconds: number, clock: { now: number }) {
  let i = 0
  for (let t = 0; t < seconds * 1000; i++) {
    const step = typeof interval === 'number' ? interval : interval(governor.scale(moving), i)
    clock.now += step
    t += step
    governor.frame(moving, BUDGET)
  }
}
function setup() {
  const clock = { now: 1000 }
  vi.spyOn(performance, 'now').mockImplementation(() => clock.now)
  return { clock, governor: new ResolutionGovernor() }
}

it('lowers resolution while frames miss the camera rate and restores it once they keep up', () => {
  const { clock, governor } = setup()
  expect(governor.scale(false)).toBe(.8)
  // Holding still at 15 fps against a 30 fps camera steps the still scale down.
  run(governor, false, 66, 6, clock)
  const lowered = governor.scale(false)
  expect(lowered).toBeLessThan(.8)
  // Moving never renders sharper than holding still.
  expect(governor.scale(true)).toBeLessThanOrEqual(lowered)
  // Keeping up for a while steps it back up, one level at a time.
  run(governor, false, 33.3, 12, clock)
  expect(governor.scale(false)).toBeGreaterThan(lowered)
  run(governor, false, 33.3, 60, clock)
  expect(governor.scale(false)).toBe(1)
})

it('adapts the moving scale separately from holding still', () => {
  const { clock, governor } = setup()
  const start = governor.scale(true)
  run(governor, true, 33.3, 30, clock)
  // Moving climbs while it keeps up, but never past the still level.
  expect(governor.scale(true)).toBe(governor.scale(false))
  run(governor, true, 66, 6, clock)
  expect(governor.scale(true)).toBeLessThan(governor.scale(false))
  expect(governor.scale(false)).toBe(.8)
  expect(start).toBeLessThan(1)
})

it('ignores display jitter and held frames', () => {
  const { clock, governor } = setup()
  // A 30 fps camera on a 60 Hz display: mostly 33 ms, sometimes 50 followed by 17.
  run(governor, false, (_, i) => [33.3, 33.3, 50, 16.7][i % 4], 40, clock)
  expect(governor.scale(false)).toBe(1)
  for (let i = 0; i < 90; i++) { clock.now += 80; governor.hold() }
  expect(governor.scale(false)).toBe(1)
})

it('settles below a level that runs steadily slower, without oscillating', () => {
  const { clock, governor } = setup()
  // Measured on iPhone: full resolution at 27.5 fps without long frames, 90% at 30 fps.
  const phone = (scale: number) => scale === 1 ? 36.4 : 33.3
  const seen: number[] = []
  for (let s = 0; s < 120; s++) { run(governor, false, phone, 1, clock); seen.push(governor.scale(false)) }
  // The failed level is retried with a doubling back-off (7, 14, 28, 56 s ...).
  const visits = seen.map((scale, i) => scale === 1 && seen[i - 1] !== 1 ? i : -1).filter(i => i >= 0)
  expect(visits.length).toBeGreaterThan(0)
  expect(visits.length).toBeLessThanOrEqual(5)
  expect(visits.filter(i => i >= 60).length).toBeLessThanOrEqual(1)
  expect(seen.filter(scale => scale === .9).length).toBeGreaterThan(100)
})

it('does not blame resolution when the camera itself runs slower', () => {
  const { clock, governor } = setup()
  // Low light: the camera delivers 25 fps whatever the scale.
  run(governor, false, 40, 90, clock)
  expect(governor.scale(false)).toBe(1)
  // Light changes: the camera speeds up and slows down again; the scale does not slide to the bottom.
  run(governor, false, 33.3, 20, clock)
  const seen: number[] = []
  for (let s = 0; s < 60; s++) { run(governor, false, 40, 1, clock); seen.push(governor.scale(false)) }
  expect(Math.min(...seen)).toBeGreaterThanOrEqual(.8)
  expect(seen.at(-1)).toBe(1)
})
