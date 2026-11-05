/**
 * Rotation-cadence math shared by BOTH halves.
 *
 * The client used to carry a hand-mirrored copy of this logic, and a drift
 * between the two (the server advancing on one week boundary, the client's
 * fallback on another) would make them fight over `current`/`lastRotate`.
 * One implementation, inlined into both bundles by tsdown — change the cadence
 * semantics here only.
 */

/** How often the pool advances. Sub-hour cadences ('m10' / 'm30') sit below
 *  hourly; the old 'weekly' cadence was removed in favour of them. Stored as a
 *  token rather than a number of minutes so a saved config stays readable and
 *  so the UI can label each case in its own language. */
export type RotationInterval = 'reload' | 'm10' | 'm30' | 'hourly' | 'daily'

/** Every stored interval that is time-based (everything except 'reload', which
 *  is a once-per-READ pick). Used by the normalizers on both halves; a value
 *  outside this list falls back to 'daily'. 'weekly' is deliberately absent —
 *  a config saved with it now reads back as 'daily'. */
export const TIME_INTERVALS = ['m10', 'm30', 'hourly', 'daily'] as const

/** Everything the cadence math needs; both halves' RotationConfig satisfy it. */
export interface RotationCadence {
  enabled: boolean
  mode: 'shuffle' | 'order'
  interval: RotationInterval
  current: number
  items: ReadonlyArray<unknown>
  lastRotate: string | null
}

/** Whether the pool should advance right now. */
export function rotationDue(rot: RotationCadence, now: Date = new Date()): boolean {
  if (!rot.enabled || rot.items.length === 0) return false
  if (rot.interval === 'reload') return true
  const last = rot.lastRotate !== null ? new Date(rot.lastRotate) : null
  if (last === null || isNaN(last.getTime())) return true
  if (rot.interval === 'daily') return last.toDateString() !== now.toDateString()
  if (rot.interval === 'hourly') return hourKey(last) !== hourKey(now)
  // Sub-hour buckets. A fixed-length slice means "every 10 minutes counted from
  // the EPOCH", not "10 minutes after the last advance" — the latter would drift
  // with every manual switch, so a pool you pick from by hand would never tick
  // on a predictable minute. Aligned to the clock instead: :00, :10, :20 …
  const step = rot.interval === 'm10' ? 10 : 30
  return Math.floor(last.getTime() / (step * 60_000)) !== Math.floor(now.getTime() / (step * 60_000))
}

/** Epoch-hour bucket: hourly cadence advances on each full hour boundary
 *  (in whole-hour timezones — UTC+8 among them — that is exactly the local
 *  on-the-hour tick). */
const hourKey = (d: Date): number => Math.floor(d.getTime() / 3_600_000)

/** Whether an OPEN page should keep advancing this cadence on its timer.
 *  Only the time-based cadences tick live; 'reload' is a once-per-READ pick
 *  (the server advances it inside the `read` itself), so a live tick driving
 *  it would flip the wallpaper every 30 s — exactly the v0.4.0 regression
 *  (rotationDue is unconditionally true for 'reload'). */
export function rotationAdvancesLive(rot: Pick<RotationCadence, 'interval'>): boolean {
  return rot.interval !== 'reload'
}

/** Pick the next pool index under the configured mode. */
export function pickNextRotationIndex(rot: RotationCadence): number {
  const n = rot.items.length
  if (n === 0) return -1
  if (rot.mode === 'shuffle' && n > 1) {
    let idx = rot.current
    while (idx === rot.current) idx = Math.floor(Math.random() * n)
    return idx
  }
  return (rot.current + 1) % n
}
