/**
 * dsh-any-background — appearance shell for the four pages.
 *
 * Two surfaces render this shell, and only the chrome differs:
 *   · `settings` — injected into the host settings dialog's content column,
 *     which supplies the modal frame (nav rail on the left, brand block, page
 *     max-width, the dialog's own scrolling);
 *   · `sidebar`  — a page inside dsh-better-sidebar, where the panel is much
 *     narrower, is handed a full-height column, and has to own its own scroll
 *     region. The brand block is dropped (the sidebar's tab bar already names
 *     the page) and the rail turns into a compact row.
 * The four pages themselves never branch on the surface: width-driven
 * adaptation lives in the stylesheet's container queries, which measure the
 * shell itself rather than assuming either surface's width.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ThemeSectionProps, ThemeStoreState } from '../types'
import { ensureUiCss, NAV_ITEM_H, NAV_GAP } from './ui.css'
import { DropletIcon, LayersIcon, PhotoIcon, SlidersIcon, CheckIcon, AlertIcon, RefreshIcon } from './icons'
import { rThemeEnabled, rRotationOpBusy, subscribeRotationOp, runRotationOp } from '../state'
import { ErrorBoundary } from './ErrorBoundary'
import { Portal } from './Portal'
import { ColorPage } from './pages/ColorPage'
import { InterfacePage } from './pages/InterfacePage'
import { BackgroundPage } from './pages/BackgroundPage'
import { ProfilePage } from './pages/ProfilePage'

/** Which chrome wraps the pages; see the module doc. */
export type ThemeSurface = 'settings' | 'sidebar'

export function ThemeSection(props: ThemeSectionProps & { surface?: ThemeSurface }) {
  ensureUiCss()
  const { t } = props
  const surface = props.surface ?? 'settings'
  const [page, setPage] = useState(0)
  const [toast, setToast] = useState<{ msg: string; ok: boolean } | null>(null)
  const toastTimer = useRef<number | undefined>(undefined)
  // Master-switch mirror: the value lives on `cfg`, which React does not
  // track, so the toggle needs its own tick to re-render on click (the same
  // reason the video-rate chips carry a counter).
  const [enabledTick, setEnabledTick] = useState(0)
  void enabledTick
  const themeOn = rThemeEnabled()
  // 「立即切换」 moved up from the rotation card's chip row to the tab row, so
  // it stays reachable from every page. It reads the pool through the store
  // (the same field BackgroundPage subscribes to) and shares the module-level
  // rotation lock with the pool strip — see state.ts runRotationOp.
  const rotation = props.useStore((s: ThemeStoreState) => s.rotation)
  const [rotBusy, setRotBusy] = useState(rRotationOpBusy)
  useEffect(() => subscribeRotationOp(setRotBusy), [])
  // The button used to be RENDERED only while rotation was on and the pool
  // non-empty; in the tab row it is always visible, so the same condition
  // becomes a disabled state with a hint instead of a dead-looking control.
  const rotNowDisabled = rotBusy || !rotation.enabled || rotation.items.length === 0
  // ONE row, left to right: the page tabs, then 「立即切换」, then the
  // 「启用主题」 label + toggle pair hugging the right edge. The controls live
  // INSIDE the nav (after the tab list), not in a row of their own — on the
  // horizontal tab row they sit right of the tabs; on the wide vertical rail
  // the stylesheet lifts them above the tabs (order:-1), where the master
  // switch used to sit. Same placement on both surfaces.
  const navControls = (
    <div className="dab-nav-ctl">
      <button type="button" className="dab-btn dab-btn-primary" disabled={rotNowDisabled}
        title={rotNowDisabled ? t('rotNowHint') : t('rotNow')}
        onClick={() => { void runRotationOp(() => props.rotateNow()) }}>
        <RefreshIcon size={13} />{t('rotNow')}
      </button>
      <div className="dab-master">
        <span className="dab-master-txt">{t('masterSwitch')}</span>
        <button type="button" className={`dab-toggle${themeOn ? ' is-on' : ''}`} role="switch"
          aria-checked={themeOn} aria-label={t('masterSwitch')}
          onClick={() => { props.setThemeEnabled(!themeOn); setEnabledTick(x => x + 1) }}>
          <span className="dab-toggle-knob" />
        </button>
      </div>
    </div>
  )

  useEffect(() => () => window.clearTimeout(toastTimer.current), [])

  const notify = useCallback((msg: string, ok = true): void => {
    setToast({ msg, ok })
    window.clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => setToast(null), 2600)
  }, [])

  // Stable element identities: an inline notify + inline array rebuilds every
  // page element on each render, so a toast appearing (or any state tick)
  // re-renders all four pages at once. That churn is what makes LiveSlider's
  // sync effect fire mid-drag and yank the thumb back, so keep the elements
  // memoized on the few props that actually change them.
  // Order is deliberate: 背景 → 界面 → 色彩 → 配置.
  //
  // Background leads because it is what people open this panel to change, and
  // the tab that is selected on open should be the one with the broadest
  // everyday use. 配置 (saved profiles / import / export) is a bulk,
  // occasional action — it belongs at the end, after the per-surface knobs,
  // not in front of them.
  // (The former 字体 page is gone: its custom-font card now closes the 界面
  // page, and the text-outline feature that made up the rest of it was removed.)
  //
  // `page` defaults to 0, so the FIRST entry here is the one shown on open.
  const pages = useMemo(() => [
    { label: t('pageBackground'), Icon: PhotoIcon, node: <BackgroundPage p={props} notify={notify} /> },
    { label: t('pageInterface'), Icon: LayersIcon, node: <InterfacePage p={props} notify={notify} /> },
    { label: t('pageColor'), Icon: DropletIcon, node: <ColorPage p={props} notify={notify} /> },
    { label: t('pageProfile'), Icon: SlidersIcon, node: <ProfilePage p={props} notify={notify} /> },
  ], [t, props, notify])

  return (
    <ErrorBoundary t={t}>
      <div className="dab-root" data-dab-surface={surface}>
        <div className="dab-shell">
          <nav className="dab-nav">
            <div className="dab-nav-list">
              <div className="dab-nav-ind" style={{ transform: `translateY(${page * (NAV_ITEM_H + NAV_GAP)}px)` }} />
              {pages.map((pg, i) => (
                <button
                  key={pg.label} type="button"
                  className={`dab-nav-item${i === page ? ' is-active' : ''}`}
                  onClick={() => setPage(i)}>
                  <pg.Icon size={16} />
                  <span>{pg.label}</span>
                </button>
              ))}
            </div>
            {/* The master switch REPLACES the brand header (v0.6.9): the page's
                title is already the host's nav label, so the slot is better
                spent on the one control that has to stay reachable while the
                theme is off. It shares the tab row with 「立即切换」, both
                right-aligned, on BOTH surfaces. */}
            {navControls}
          </nav>

          <div className="dab-page" key={page}>
            {pages[page].node}
          </div>
        </div>
      </div>

      {toast ? (
        <Portal>
          <div className="dab-toast" role="status">
            <span className={toast.ok ? 'dab-toast-ok' : 'dab-toast-err'}>
              {toast.ok ? <CheckIcon size={14} /> : <AlertIcon size={14} />}
            </span>
            <span>{toast.msg}</span>
          </div>
        </Portal>
      ) : null}
    </ErrorBoundary>
  )
}
