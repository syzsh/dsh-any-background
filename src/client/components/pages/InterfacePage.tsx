import { useEffect, useState } from 'react'
import type { CSSProperties, ComponentType } from 'react'
import type { ThemeSectionProps, ThemeStoreState, PartOpacities, PartBlurs, CaptionInkMode } from '../../types'
import { cfg, rOps, rSop, rBlurs, rChatTextOpacity, rTrajectoryOpacity, rPanelOpacity, rProducedOpacity, rHeaderOpacity, rHeaderBarOpacity, rCaptionInk, rProtectThirdParty } from '../../state'
import { saveConfig } from '../../rpc'
import { applyCustomTokens, applySettingsOverrides, setPartBlur, applyViewCards, applyTrajectoryOverrides, applyPanelOverrides, applyProduced, applyHeaderPopovers, applyHeaderBar, applyReaderLanes } from '../../wallpaper'
import { subscribeThirdParty, thirdPartySightings } from '../../third-party'
import { LiveSlider } from '../LiveSlider'
import { CanvasIcon, SidebarIcon, ChatIcon, GearIcon, TextIcon, TrajectoryIcon, InputIcon, PanelIcon, HeaderBarIcon } from '../icons'

interface PartDef {
  labelKey: string
  Icon: ComponentType<{ size?: number }>
  /** Homepage part key; absent for the settings-panel part. */
  opKey?: keyof PartOpacities
  isSettings?: boolean
  /** Conversation text region: tint opacity + blur over the message column. */
  isChat?: boolean
  /** Trajectory view: tint opacity + blur over the whole view surface. */
  isTrajectory?: boolean
  /** The host's own right Sidebar column: opacity + blur. */
  isPanel?: boolean
  /** Produced/highlight surfaces — code blocks, inline code, produced chips and
   *  the dsh-better-sidebar workbench: opacity + blur. */
  isProduced?: boolean
  /** Header popovers (Agent Team panel + background-job list): opacity + blur. */
  isHeader?: boolean
  /** Session header bar (the conversation's title / actions / view tabs):
   *  opacity + blur. Inert where the host renders that slot bare. */
  isHeaderBar?: boolean
}

// Card order is the order they appear in the grid, and it is deliberately NOT
// the historical one: the eight surfaces the user actually tunes day to day
// come first, in the order they reach for them, and the rest follow. Adding a
// row here also shifts every `--d` stagger below it, which is fine -- the
// stagger is derived from the index, not hard-coded.
const PARTS: PartDef[] = [
  { isSettings: true, labelKey: 'uiSop', Icon: GearIcon },
  { opKey: 'bg', labelKey: 'uiOpacityBg', Icon: CanvasIcon },
  { isChat: true, labelKey: 'uiChatRegion', Icon: TextIcon },
  { opKey: 'input', labelKey: 'uiOpacityInput', Icon: InputIcon },
  { isHeaderBar: true, labelKey: 'uiHeaderBar', Icon: HeaderBarIcon },
  { opKey: 'sidebar', labelKey: 'uiOpacitySide', Icon: SidebarIcon },
  { isPanel: true, labelKey: 'uiPanelNative', Icon: PanelIcon },
  { isProduced: true, labelKey: 'uiProduced', Icon: TextIcon },
  { opKey: 'card', labelKey: 'uiOpacityCard', Icon: ChatIcon },
  // Not named in the requested order: keep these after the eight above.
  { isTrajectory: true, labelKey: 'uiTrajectory', Icon: TrajectoryIcon },
  { isHeader: true, labelKey: 'uiHeader', Icon: PanelIcon },
]

export function InterfacePage({ p }: { p: ThemeSectionProps }) {
  const { t, setOps, setBlurs, setSop, setPanelOp, useStore } = p
  // Presets, theme imports and profile restores mutate cfg directly and only
  // bump the store's metaRev — this page renders straight off cfg, so without
  // this subscription it never re-renders and the sliders keep showing the
  // values from before the change (while the interface itself already moved).
  const metaRev = useStore((s: ThemeStoreState) => s.metaRev)
  void metaRev
  // The third-party scan re-runs when another plugin's stylesheet lands in <head>,
  // which can be after this page mounted; without this the list would show whatever
  // was true when the page opened.
  const [tpRev, setTpRev] = useState(0)
  useEffect(() => subscribeThirdParty(() => setTpRev(v => v + 1)), [])
  void tpRev
  // Same v0.2.10 class, one control further down: 「标题条带文字」 is a CONTROLLED
  // <select> whose `value` is read straight off `cfg`, and its onChange only
  // mutates `cfg` + debounces the write -- neither bumps `metaRev`. React
  // therefore never re-rendered, the select kept rendering the OLD value, and
  // the choice only showed up after a restart re-read the config. Bumping this
  // counter forces that render; the read itself is unchanged, which is why the
  // dependency is recorded with `void` rather than inside the JSX.
  const [inkRev, setInkRev] = useState(0)
  void inkRev
  // 「标题条带文字」 only has anything to act on in the Windows desktop shell:
  // its whole implementation is gated on `data-windows-titlebar`, an attribute
  // the Windows preload stamps on <html>. On macOS the host writes
  // `data-platform='darwin'` and draws the top of the window with the system's
  // own traffic-light controls -- there is no strip, so the select would render,
  // save, and do nothing at all. Hidden rather than disabled: a control that can
  // never act is worse than no control.
  // Read per render, not memoised: if the host stamps the attribute after this
  // page first mounts, any later re-render (the page already subscribes to
  // metaRev) picks it up instead of freezing the wrong verdict.
  const hasCaptionStrip = typeof document !== 'undefined'
    && document.documentElement.getAttribute('data-platform') !== 'darwin'
  // The panel row owns the host's own right Sidebar only. The dsh-better-sidebar
  // workbench used to ride this row too, but it is an artifact viewer, not a page
  // column, so since 0.3.2 it belongs to the produced row below (PRODUCED_RULE).

  return (
    <>

      <div className="dab-grid-parts">
        {PARTS.map((part, i) => {
          const { labelKey, Icon, isSettings, isChat, isTrajectory, isPanel, isProduced, isHeader, isHeaderBar } = part
          const opKey = part.opKey
          const label = t(labelKey)
          // Homepage parts (bg/sidebar/card/input) bind to their own part only;
          // the settings panel (isSettings) binds exclusively to the 'settings'
          // part (--dsh-any-blur-settings / --dsh-any-bg-settings-surface) and
          // must never fall back to a homepage part key — otherwise the dialog
          // panel would track the homepage center/card blur and the home-page
          // opacities. The chat region (isChat) and the trajectory view
          // (isTrajectory) own their own blur keys plus their own tint
          // opacities; the header row (isHeader) owns the 'header' blur key and
          // cfg.headerOpacity; the panel row (isPanel, the host's own right
          // Sidebar column) owns the 'panel' blur key and cfg.panelOpacity.
          // Every homepage opKey is also a PartBlurs
          // key (input included), so the shared blur slider dereferences it
          // directly.
          const blurKey: keyof PartBlurs = isChat ? 'chat' : isTrajectory ? 'trajectory' : isSettings ? 'settings' : isPanel ? 'panel' : isProduced ? 'produced' : isHeader ? 'header' : isHeaderBar ? 'headerBar' : opKey!
          const opacity = isChat ? rChatTextOpacity() : isTrajectory ? rTrajectoryOpacity() : isSettings ? rSop() : isPanel ? rPanelOpacity() : isProduced ? rProducedOpacity() : isHeader ? rHeaderOpacity() : isHeaderBar ? rHeaderBarOpacity() : rOps()[opKey!]
          return (
            <section key={blurKey} className="dab-card dab-card-hover dab-rise" style={{ '--d': i } as CSSProperties}>
              <div className="dab-part-head">
                <div className="dab-part-ico"><Icon size={16} /></div>
                <div className="dab-part-name">{label}</div>
                <span className="dab-part-badge">{Math.round(opacity * 100)}%</span>
              </div>

              <LiveSlider label={t('uiOpacity')} min={0} max={100} step={1} def={Math.round(opacity * 100)}
                fmt={v => `${v}%`}
                onInput={v => {
                  const op = v / 100
                  if (isChat) {
                    cfg.chatTextOpacity = op
                    applyViewCards()
                  } else if (isTrajectory) {
                    cfg.trajectoryOpacity = op
                    applyTrajectoryOverrides(op)
                  } else if (isSettings) {
                    cfg.settingsOpacity = op
                    applySettingsOverrides(op)
                  } else if (isPanel) {
                    cfg.panelOpacity = op
                    applyPanelOverrides(op)
                  } else if (isProduced) {
                    cfg.producedOpacity = op
                    applyProduced()
                  } else if (isHeader) {
                    cfg.headerOpacity = op
                    applyHeaderPopovers()
                  } else if (isHeaderBar) {
                    cfg.headerBarOpacity = op
                    applyHeaderBar()
                  } else {
                    const ops = { ...rOps() }
                    ops[opKey!] = op
                    cfg.opacities = ops
                    applyCustomTokens(ops)
                  }
                  saveConfig()
                }}
                onChange={v => {
                  const op = v / 100
                  if (isChat) {
                    cfg.chatTextOpacity = op
                    applyViewCards()
                    saveConfig()
                  } else if (isTrajectory) {
                    cfg.trajectoryOpacity = op
                    applyTrajectoryOverrides(op)
                    saveConfig()
                  } else if (isSettings) {
                    setSop(op)
                  } else if (isPanel) {
                    setPanelOp(op)
                  } else if (isProduced) {
                    cfg.producedOpacity = op
                    applyProduced()
                    saveConfig()
                  } else if (isHeader) {
                    cfg.headerOpacity = op
                    applyHeaderPopovers()
                    saveConfig()
                  } else if (isHeaderBar) {
                    cfg.headerBarOpacity = op
                    applyHeaderBar()
                    saveConfig()
                  } else {
                    const ops = { ...rOps() }
                    ops[opKey!] = op
                    setOps(ops)
                  }
                }} />

              <LiveSlider label={t('uiBlur')} min={0} max={60} step={1} def={rBlurs()[blurKey]}
                fmt={v => `${v}px`}
                onInput={v => {
                  const blurs = { ...rBlurs() }
                  blurs[blurKey] = v
                  cfg.blurs = blurs
                  setPartBlur(blurKey, v)
                  saveConfig()
                }}
                onChange={v => {
                  const blurs = { ...rBlurs() }
                  blurs[blurKey] = v
                  setBlurs(blurs)
                }} />

              {/* The caption strip's ink belongs to the header card: the strip IS the
                  header bar's material once the sidebar is collapsed, and its chrome —
                  the native menubar plus the sidebar's fixed toggle — is the only text
                  that sits on it. Issue #30: following the strip's own brightness fixes
                  an invisible white toggle but turns 「应用 / 编辑」 black under a dark
                  theme, and the two reports wanted opposite winners, so this picks. */}
              {isHeaderBar && hasCaptionStrip && (
                <div className="dab-inline-block" title={t('captionInkHint')}>
                  <span className="dab-slider-label">{t('captionInkLabel')}</span>
                  <div className="dab-inline-control">
                    <select
                      className="dab-select"
                      value={rCaptionInk()}
                      onChange={e => {
                        cfg.captionInk = e.target.value as CaptionInkMode
                        // Re-emits the caption rule (which carries the ink bindings) and
                        // re-applies or releases the ink on the sidebar's fixed controls.
                        applyHeaderBar()
                        saveConfig()
                        // Without this the controlled `value` below is re-read from the
                        // same unchanged render and the box snaps back (v0.2.10 class).
                        setInkRev(v => v + 1)
                      }}>
                      <option value="auto">{t('captionInkAuto')}</option>
                      <option value="theme">{t('captionInkTheme')}</option>
                      <option value="white">{t('captionInkWhite')}</option>
                      <option value="black">{t('captionInkBlack')}</option>
                    </select>
                  </div>
                </div>
              )}
            </section>
          )
        })}
      </div>

      {/* Third-party compatibility. This plugin fades the HOST's tokens, so any other
          plugin that fills from them fades too — and its author had no way to know.
          The scan names who is installed and what of ours they read; this card is where
          that shows up, and where the whole class can be switched off. */}
      <section className="dab-card dab-rise" style={{ '--d': PARTS.length } as CSSProperties}>
        <div className="dab-row-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <div className="dab-part-ico"><PanelIcon size={16} /></div>
            <div className="dab-part-name">{t('tpTitle')}</div>
          </div>
          <button type="button" className={`dab-toggle${rProtectThirdParty() ? ' is-on' : ''}`} role="switch"
            aria-checked={rProtectThirdParty()} aria-label={t('tpEnabled')} title={t('tpHint')}
            onClick={() => {
              cfg.protectThirdParty = !rProtectThirdParty()
              // The pin lives entirely in its own sheet, so this single call emits or
              // removes all of it — merged geometry, frost and plate alike.
              applyReaderLanes()
              saveConfig()
              // …and bump the local counter: `saveConfig` only debounces the write, it
              // does not touch metaRev, so without this the switch would flip the
              // interface while its own knob stayed where it was (the v0.2.10 class).
              setTpRev(v => v + 1)
            }}>
            <span className="dab-toggle-knob" />
          </button>
        </div>
        <div className="dab-slider-block">
          <span className="dab-slider-label" title={t('tpHint')}>{t('tpEnabled')}</span>
          {thirdPartySightings().length === 0
            ? <span style={{ fontSize: 12 }}>{t('tpNone')}</span>
            : thirdPartySightings().map(s => (
              <span key={s.plugin} style={{ fontSize: 12 }} title={s.tokens.join(', ')}>
                {s.plugin}：{s.pinned && s.labelKey ? `${t(s.labelKey)} ${t('tpPinned')}` : s.pinned ? t('tpPinned') : t('tpUnpinned')}
              </span>
            ))}
        </div>
      </section>
    </>
  )
}
