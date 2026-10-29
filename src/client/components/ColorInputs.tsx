import { useState, useEffect, useRef } from 'react'
import type { CSSProperties } from 'react'
import { hsvToHsl, hslToRgb, rgbToHsl, hslToHsv, rgbToHex, hexToRgb } from '../utils/color'

type Mode = 'hsl' | 'rgb'


/**
 * Ink colour for text sitting ON a filled swatch. Rec.709 luma (the same
 * measure the wallpaper verdict and frame analysis use), with a 0.5 split:
 * above it the swatch is bright enough that white text disappears, below it
 * dark text does. Pure black/white rather than tinted ink so contrast against
 * an arbitrary user colour is as high as it can get.
 */
function hexInk(h: number, s: number, l: number): string {
  const [r, g, b] = hslToRgb(h, s, l)
  const luma = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
  return luma > 0.5 ? '#000' : '#fff'
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v))
}

/**
 * HEX entry, drawn ON the preview swatch. Same contract as NumField: a local
 * draft while focused so a half-typed "#3B8" is never clobbered by the parent
 * re-rendering the canonical value, committed live once it parses, and reset to
 * the canonical value on blur. The swatch background is this element's own, so
 * the box IS the preview — no separate colour chip to keep in sync.
 */
function HexField({ h, s, l, hex, onHex }: {
  h: number; s: number; l: number; hex: string
  onHex: (r: number, g: number, b: number) => void
}) {
  const [text, setText] = useState(hex)
  const focused = useRef(false)

  useEffect(() => {
    if (!focused.current) setText(hex)
  }, [hex])

  return (
    <input
      className="dab-swatch-lg dab-swatch-lg-hex"
      value={text}
      style={{ background: `hsl(${Math.round(h)} ${Math.round(s * 100)}% ${Math.round(l * 100)}%)`, color: hexInk(h, s, l) }}
      spellCheck={false}
      autoComplete="off"
      aria-label="HEX"
      onFocus={() => { focused.current = true }}
      onBlur={() => { focused.current = false; setText(hex) }}
      onChange={e => {
        const v = e.target.value
        setText(v)
        // Half-typed values ("#3B") simply do not commit; they must not be
        // forced to channel 0 the way Number('') would.
        const rgb = hexToRgb(v)
        if (rgb) onHex(rgb[0], rgb[1], rgb[2])
      }}
      onKeyDown={e => { if (e.key === 'Enter' || e.key === 'Escape') (e.target as HTMLInputElement).blur() }}
    />
  )
}

/**
 * A single numeric field that edits one color channel. Keeps its own text
 * while focused so typing never gets clobbered by the parent re-rendering the
 * canonical value; commits every valid keystroke live and re-normalizes on
 * blur. The value prop only pushes back in when the field is not focused
 * (wheel drags, wallpaper extraction, mode switches).
 */
function NumField({ label, value, min, max, step, onChange }: {
  label: string; value: number; min: number; max: number; step: number
  onChange: (v: number) => void
}) {
  const [text, setText] = useState(String(value))
  const focused = useRef(false)

  useEffect(() => {
    if (!focused.current) setText(String(value))
  }, [value])

  return (
    <label className="dab-field">
      <span className="dab-field-label">{label}</span>
      <input
        type="number"
        min={min} max={max} step={step}
        value={text}
        className="dab-num"
        onFocus={() => { focused.current = true }}
        onBlur={() => { focused.current = false; setText(String(value)) }}
        onChange={e => {
          setText(e.target.value)
          // An emptied field is Number('') === 0 — a finite value — so without
          // this guard clearing the box for a moment would commit the channel
          // to its minimum and yank the color under the user's fingers.
          if (e.target.value === '') return
          const v = Number(e.target.value)
          if (Number.isFinite(v)) onChange(clamp(v, min, max))
        }}
      />
    </label>
  )
}

/**
 * Precise color entry next to the wheel: a HSL/RGB segmented toggle plus three
 * numeric channel fields and a live swatch. The wheel is HSV end-to-end, so
 * this panel converts at the boundary — HSL fields map straight onto the
 * stored HSL, RGB fields round-trip through rgbToHsl — and both emit HSV via
 * the same onChange the wheel uses, keeping one canonical color.
 */
export function ColorInputs({ hue, sat, lit, onChange }: {
  hue: number; sat: number; lit: number
  onChange: (h: number, s: number, l: number) => void
}) {
  const [mode, setMode] = useState<Mode>('hsl')
  const [h, s, l] = hsvToHsl(hue, sat, lit)
  const [r, g, b] = hslToRgb(h, s, l)
  // Uppercase, no alpha: matches what the eyedropper and the export write.
  const hex = rgbToHex([r, g, b]).toUpperCase()

  const setHsl = (nh: number, ns: number, nl: number) => onChange(...hslToHsv(nh, ns, nl))
  const setRgb = (nr: number, ng: number, nb: number) => {
    const [nh, ns, nl] = rgbToHsl(nr, ng, nb)
    onChange(...hslToHsv(nh, ns, nl))
  }

  return (
    <div className="dab-inputs">
      {/* Layout order is: mode switch, numeric fields, then the preview LAST.
          The preview carries the HEX on top of itself, so it closes the column
          with the answer ("this is the color you just built") rather than
          pushing the editable fields down. */}
      {/* Fill mode (see .dab-seg-fill): the two cells split the column, and the
          thumb slides by exactly one cell width in percent. Widths are never
          hard-coded here — the column width is whatever the layout gives us. */}
      <div className="dab-seg dab-seg-fill" style={{ '--n': 2 } as CSSProperties}>
        <div className="dab-seg-thumb" style={{ transform: `translateX(${mode === 'hsl' ? 0 : 100}%)` }} />
        <button type="button" className={`dab-seg-item${mode === 'hsl' ? ' is-active' : ''}`} onClick={() => setMode('hsl')}>HSL</button>
        <button type="button" className={`dab-seg-item${mode === 'rgb' ? ' is-active' : ''}`} onClick={() => setMode('rgb')}>RGB</button>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
        {mode === 'hsl' ? (
          <>
            <NumField label="H" value={Math.round(h)} min={0} max={360} step={1} onChange={v => setHsl(v, s, l)} />
            <NumField label="S" value={Math.round(s * 100)} min={0} max={100} step={1} onChange={v => setHsl(h, v / 100, l)} />
            <NumField label="L" value={Math.round(l * 100)} min={0} max={100} step={1} onChange={v => setHsl(h, s, v / 100)} />
          </>
        ) : (
          <>
            <NumField label="R" value={r} min={0} max={255} step={1} onChange={v => setRgb(v, g, b)} />
            <NumField label="G" value={g} min={0} max={255} step={1} onChange={v => setRgb(r, v, b)} />
            <NumField label="B" value={b} min={0} max={255} step={1} onChange={v => setRgb(r, g, v)} />
          </>
        )}
      </div>
      {/* Preview swatch with the HEX written across it. Ink follows the swatch's
          own luminance, because a fixed colour is unreadable on one half of the
          range: white text vanishes on yellow, black text vanishes on navy.
          Editable, accepting the same shapes toRgba parses. */}
      <HexField h={h} s={s} l={l} hex={hex}
        onHex={(nr, ng, nb) => setRgb(nr, ng, nb)} />
    </div>
  )
}
