import { useState } from 'react'
import type { CSSProperties } from 'react'
import type { ThemeSectionProps, ThemeStoreState, SchemeOverride } from '../../types'
import { hsvToHsl, hslToRgb, hslToHsv, rgbToHex } from '../../utils/color'
import { rExtractColorOnSwap } from '../../state'
import { ColorWheel } from '../ColorWheel'
import { ColorInputs } from '../ColorInputs'
import { ColorPicker } from '../ColorPicker'
import { PipetteIcon, SparkleIcon } from '../icons'

/** Curated quick-pick hues (HSL, s .72 l .55). */
const SWATCHES: Array<[number, number, number]> = [
  [356, 0.72, 0.55], [24, 0.78, 0.55], [44, 0.8, 0.55], [152, 0.62, 0.5],
  [174, 0.68, 0.48], [208, 0.72, 0.55], [252, 0.68, 0.6], [300, 0.64, 0.58],
]

// Order is by how much the user decides: automatic sources first (background,
// then system), explicit choices last -- the same "broadest first" reading the
// tab order uses. Both automatic entries lead so the default view starts on a
// hands-off option.
const SCHEME_LABELS: Record<SchemeOverride, string> = {
  auto: 'schemeAuto', system: 'schemeSystem', light: 'schemeLight', dark: 'schemeDark',
}
const SCHEME_ORDER: SchemeOverride[] = ['auto', 'system', 'light', 'dark']

export function ColorPage({ p, notify }: { p: ThemeSectionProps; notify: (msg: string, ok?: boolean) => void }) {
  const { t, hue, sat, lit, setColor, extractColor, setSchemeOverride, setExtractColorOnSwap, useStore } = p
  // Field-level subscriptions: only url (extract/eyedropper gating), the forced
  // scheme and the stored color change this page's output.
  const storeUrl = useStore((s: ThemeStoreState) => s.url)
  const schemeOverride = useStore((s: ThemeStoreState) => s.schemeOverride)
  const color = useStore((s: ThemeStoreState) => s.color)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [extracting, setExtracting] = useState(false)
  // The wheel is a disclosure, closed on first render: the far more common path
  // is "use the color extracted from the background", and the swatches cover
  // the quick picks. Page-local only — an open/closed preference is not worth a
  // config key (§2-A) and the wheel has no persisted state of its own.
  const [wheelOpen, setWheelOpen] = useState(false)
  // Local mirror so the knob flips immediately: cfg + persist happen in the
  // action, and this page does not re-render on a bare cfg write.
  const [followOn, setFollowOn] = useState(() => rExtractColorOnSwap())

  const wheel = (color ?? [hue, sat, lit]) as [number, number, number]
  const [h, s, l] = hsvToHsl(wheel[0], wheel[1], wheel[2])
  const [r, g, b] = hslToRgb(h, s, l)
  const hex = rgbToHex([r, g, b])

  const onExtract = async () => {
    if (!storeUrl || extracting) return
    setExtracting(true)
    try {
      const ok = await extractColor()
      notify(ok ? t('extractDone') : t('extractFail'), ok)
    } catch {
      notify(t('extractFail'), false)
    } finally {
      setExtracting(false)
    }
  }

  return (
    <>

      {/* Card 1: where the color comes from. The follow switch lives here
          because it governs exactly that: whether a wallpaper change re-derives
          the color. */}
      <section className="dab-card dab-card-hover dab-rise" style={{ '--d': 0 } as CSSProperties}>
        {/* .dab-hero-accent was dropped here: it is a horizontal flex row (it used
            to hold the orb beside the readout), so wrapping the title and the
            controls in it left the card with a tall band of empty space. A plain
            card stacks the title and its one row naturally, and .dab-swatch-title
            already supplies the 10px gap. */}
        <div className="dab-swatch-title">{t('autoPickTitle')}</div>
        {/* One flow row: the two pick buttons and the follow switch are peers in
            the same flex-wrap container, so the switch sits right after them and
            wraps like they do. */}
        <div className="dab-chip-row">
          <button type="button" className="dab-btn" disabled={!storeUrl || extracting} onClick={onExtract}>
            <SparkleIcon size={14} />{extracting ? t('extracting') : t('extractColor')}
          </button>
          <button type="button" className="dab-btn" disabled={!storeUrl} onClick={() => setPickerOpen(true)}>
            <PipetteIcon size={14} />{t('eyedropper')}
          </button>
          {/* Recolor on wallpaper change sits with the extract button because it
              governs the same behaviour: when the color is re-derived from the
              background. On by default as of v0.4.4 — through v0.4.2 a manual
              swap kept an already-picked color, which read as "the color stopped
              following the wallpaper". */}
          {/* Label left, switch right. Two siblings in a plain row -- not one
              wrapping button: a full-width card button around the switch read
              as a second, boxier control next to the two pick buttons above. */}
          <div className="dab-follow">
            <div className="dab-follow-name">{t('colorFollowTitle')}</div>
            <button type="button" className={`dab-toggle${followOn ? ' is-on' : ''}`} role="switch"
              aria-checked={followOn} aria-label={t('colorFollowTitle')} title={t('colorFollowHint')}
              onClick={() => { setFollowOn(v => !v); setExtractColorOnSwap(!followOn) }}>
              <span className="dab-toggle-knob" />
            </button>
          </div>
        </div>
      </section>

      {/* Card 2: interface scheme, on its own because it is not about where the
          color comes from — it decides how the UI is built around it. */}
      <section className="dab-card dab-card-hover dab-rise" style={{ '--d': 2 } as CSSProperties}>
        {/* Title on its own line, like the swatch card above it: .dab-swatch-title
            supplies the bottom margin, so the control starts on the next line. */}
        <div className="dab-swatch-title">{t('schemeTitle')}</div>
        {/* Chips, not a sliding switch. A theme scheme is a SETTING with no
            continuum behind it — unlike 「图片/视频 · 动态生成」, picking one does
            not morph the content below it, so a switch implied a continuum that
            does not exist. Same .dab-chip form the background page uses for
            布局模式, so the two pages read as one control vocabulary. */}
        <div className="dab-chip-row">
          {SCHEME_ORDER.map(k => (
            <button key={k} type="button"
              className={`dab-chip${schemeOverride === k ? ' is-active' : ''}`}
              onClick={() => setSchemeOverride(k)}>{t(SCHEME_LABELS[k])}</button>
          ))}
        </div>
        <p className="dab-hint" style={{ marginTop: 10 }}>{t('schemeHint')}</p>
      </section>

      {/* Swatches + the wheel behind a disclosure. The color normally comes
          from the background (the extract button in the hero card above), so
          the wheel is the occasional tool, not the default view: it stays
          collapsed until asked for. Swatches are one tap and are always shown. */}
      <section className="dab-card dab-card-hover dab-rise" style={{ '--d': 3 } as CSSProperties}>
        <div className="dab-row-head">
          <div className="dab-swatch-title" style={{ marginBottom: 0 }}>{t('swatchTitle')}</div>
          <button type="button" className="dab-btn dab-btn-soft" aria-expanded={wheelOpen}
            onClick={() => setWheelOpen(o => !o)}>
            <PipetteIcon size={14} />{t('wheelToggle')}
          </button>
        </div>
        <div className="dab-swatches" style={{ marginTop: 12 }}>
          {SWATCHES.map(([sh, ss, sl], i) => {
            // Circular hue distance via the (Δ+540)%360 trick. A swatch is "on"
            // only when the current color actually matches it (hue within 3°,
            // sat/lightness within 0.05). Picking a custom color in the wheel
            // clears the swatch selection instead of keeping it highlighted
            // based on hue proximity alone.
            const dist = Math.abs(((wheel[0] - sh + 540) % 360) - 180)
            const on = dist < 3 && Math.abs(s - ss) < 0.05 && Math.abs(l - sl) < 0.05
            return (
              <button
                key={i} type="button"
                className={`dab-swatch${on ? ' is-on' : ''}`}
                style={{ background: `hsl(${sh} ${Math.round(ss * 100)}% ${Math.round(sl * 100)}%)` }}
                title={rgbToHex(hslToRgb(sh, ss, sl)).toUpperCase()}
                onClick={() => setColor(...hslToHsv(sh, ss, sl))} />
            )
          })}
        </div>
        <div className={`dab-collapse${wheelOpen ? ' is-open' : ''}`}>
          <div className="dab-collapse-clip">
            <div className="dab-wheel-pad">
              <div className="dab-wheel-card">
                <div className="dab-wheel-glow" style={{ background: hex }} />
                <ColorWheel hue={wheel[0]} sat={wheel[1]} lit={wheel[2]} onChange={setColor} />
                <ColorInputs hue={wheel[0]} sat={wheel[1]} lit={wheel[2]} onChange={setColor} />
              </div>
            </div>
            <p className="dab-hint" style={{ marginTop: 10 }}>{t('colorHint')}</p>
          </div>
        </div>
      </section>

      {/* Eyedropper modal */}
      {pickerOpen && storeUrl ? (
        <ColorPicker url={storeUrl} t={t} onClose={() => setPickerOpen(false)}
          onPick={hsv => { setColor(hsv[0], hsv[1], hsv[2]); setPickerOpen(false) }} />
      ) : null}
    </>
  )
}
