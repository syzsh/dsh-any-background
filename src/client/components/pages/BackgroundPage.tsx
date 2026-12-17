import { useEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import type { ThemeSectionProps, ThemeStoreState, BgMode } from '../../types'
import { cfg, rBgMode, rVideoPref, setVideoPref, rRotationOpBusy, subscribeRotationOp, runRotationOp } from '../../state'
import { saveConfig, setWallpaperFromUrl, uploadWallpaper, uploadRefusalText, filePathOf, WALLPAPER_SERVE_URL } from '../../rpc'
import { applyWp } from '../../wallpaper'
import { makeThumb } from '../../utils/image'
import { BgEditor } from '../BgEditor'
import { ThumbStrip } from '../ThumbStrip'
import { UploadIcon, EditIcon, VideoIcon, PlusIcon } from '../icons'
/**
 * Order matters twice over: `fill` leads because it is the default (a row whose
 * first chip is not the active one reads as "nothing selected"), and `tile` is
 * last because it is the only mode that repeats the picture — keeping it at the
 * far right keeps the four "one picture, fitted somehow" modes together.
 */
// Five steps, the same five the browser's own media controls offer. Narrower
// than the full range on purpose: below 0.5x a clip looks broken, above 1.5x it
// is a strobe rather than a wallpaper.
const VIDEO_RATES = [0.5, 0.75, 1, 1.25, 1.5]

// Hold times after the last frame. 0 = straight loop (the <video loop>
// behaviour); the rest are the "let it breathe" values this setting exists for.
// Hold times after the last frame. There is no "continuous" entry: a short clip
// restarting instantly is exactly the stutter this setting exists to remove, so
// the shortest option still pauses. The keys are stored per gap, not per label,
// which is where 1m differs from 60 s (see the label map below).
// 0 first: it is the default AND the least surprising choice -- it reproduces
// the plain `<video loop>` behaviour the clip had before these settings existed.
const VIDEO_GAPS = [0, 10000, 30000, 60000]

const BG_MODES: Array<{ mode: BgMode; labelKey: string }> = [
  { mode: 'fill', labelKey: 'bgModeFill' },
  { mode: 'fit', labelKey: 'bgModeFit' },
  { mode: 'stretch', labelKey: 'bgModeStretch' },
  { mode: 'center', labelKey: 'bgModeCenter' },
  { mode: 'tile', labelKey: 'bgModeTile' },
]

export function BackgroundPage({ p, notify }: { p: ThemeSectionProps; notify: (msg: string, ok?: boolean) => void }) {
  const { t, setWpFromServer, setVideo, setRotation, addRotationItems, removeRotationItem, activateRotationItem, commitFraming, removeWallpaperHistory, setVideoFromUrl, setFromHistory, historyMissing, useStore } = p
  // Field-level store subscriptions: dragging sliders / picking colors changes
  // only the color fields, and the background page has no reason to re-render
  // for those — full-state subscription re-renders this whole page (hero img,
  // thumbnails, sliders) on every unrelated store write.
  const storeUrl = useStore((s: ThemeStoreState) => s.url)
  const backgroundType = useStore((s: ThemeStoreState) => s.backgroundType)
  const rotation = useStore((s: ThemeStoreState) => s.rotation)
  const history = useStore((s: ThemeStoreState) => s.wallpaperHistory)

  const fileRef = useRef<HTMLInputElement>(null)
  const rotFileRef = useRef<HTMLInputElement>(null)
  const [editorOpen, setEditorOpen] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  // Rotation busy is SHARED with the header's 「立即切换」 button through the
  // module-level lock in state.ts: every pool operation here and the header
  // switch run under `runRotationOp`, so they stay mutually exclusive even
  // though they now live in two components. The synchronous lock inside it is
  // what stops a fast repeat click from re-entering before React re-renders
  // (the old rotLockRef lesson — observed as the pool "cycling through
  // everything"); this subscription only mirrors the flag for `disabled`.
  const [rotBusy, setRotBusy] = useState(rRotationOpBusy)
  useEffect(() => subscribeRotationOp(setRotBusy), [])
  /** Indices of recent entries whose source no longer resolves (a video whose
   *  original was moved or deleted). Probed once per history change. */
  const [missing, setMissing] = useState<Set<number>>(() => new Set())
  const [histBusy, setHistBusy] = useState(false)
  /** Same synchronous re-entry guard as the rotation strip (see runRotationOp). */
  const histLockRef = useRef(false)
  useEffect(() => {
    let alive = true
    void historyMissing().then(list => { if (alive) setMissing(new Set(list)) })
    return () => { alive = false }
  }, [history, historyMissing])
  const onPickHistory = async (index: number): Promise<void> => {
    if (histBusy) return
    setHistBusy(true)
    try {
      const ok = await setFromHistory(index)
      if (!ok) {
        // Most likely the original went away between the probe and the click.
        notify(t('histMissing'), false)
        void historyMissing().then(list => setMissing(new Set(list)))
      }
    } finally {
      setHistBusy(false)
    }
  }
  const [urlVal, setUrlVal] = useState('')
  const [urlBusy, setUrlBusy] = useState(false)
  const [urlErr, setUrlErr] = useState<string | null>(null)
  // Layout mode is owned by cfg (persisted on click); local mirror only so
  // the chip row re-renders on selection. It must re-derive from cfg whenever
  // the store's bgRev moves: importTheme rewrites cfg.bgMode through
  // adoptConfig without touching this local state, which would otherwise leave
  // the chips showing the abandoned layout mode.
  const bgRev = useStore((s: ThemeStoreState) => s.bgRev)
  const [mode, setModeState] = useState<BgMode>(rBgMode())
  useEffect(() => { setModeState(rBgMode()) }, [bgRev])

  const isVideo = backgroundType === 'video'
  // Video playback options, read once per render so the chips reflect the live
  // config (they are written through `setVideoOpts` below).
  // Settings for the clip currently in the slot; a clip that has never been
  // configured shows the default (1x, no gap).
  const videoPref = rVideoPref()
  const videoRate = videoPref.rate
  const videoGapMs = videoPref.gapMs
  const videoFreeze = videoPref.freeze
  /** Write to the CURRENT clip's entry, then let the wallpaper layer re-apply it.
   *  These chips read straight off `cfg`, which React does not track: mutating it
   *  changes the wallpaper but leaves the row rendering the OLD `is-active`, so a
   *  click looked like a no-op (v0.6.1). The counter forces the re-render. */
  const [videoOptRev, setVideoOptRev] = useState(0)
  void videoOptRev
  const setVideoOpts = (patch: { rate?: number; gapMs?: number; freeze?: boolean }): void => {
    setVideoPref(patch)
    applyWp()
    setVideoOptRev(v => v + 1)
    saveConfig()
  }
  const onFileSelect = async (f: File): Promise<void> => {
    if (f.type.startsWith('video/')) {
      // Hand the raw file over directly: it streams to disk over the
      // binary upload route. A data-URL detour would inflate the bytes by a
      // third (base64) and blow the RPC body limit on large clips. The clip
      // plays from a local object URL straight away, so only a refusal of the
      // background upload needs saying — silently it would just fail to persist
      // and be gone after a reload.
      // The File itself goes along: on the desktop shell it yields the real
      // path, which is what lets this clip enter the recent strip without a copy.
      const outcome = await setVideo(f, f.type, f)
      if (!outcome.ok) notify(uploadRefusalText(outcome, t, 'videoUploadFail'), false)
      return
    }
    // Stream the original bytes straight to disk (no base64 round-trip, no
    // re-encoding), then point the wallpaper at the serve URL. The browser
    // decodes it natively like any <img>. The thumbnail is rendered here
    // because the node half has no image decoder to make one.
    const objUrl = URL.createObjectURL(f)
    let thumb = ''
    try {
      thumb = (await makeThumb(objUrl, 96)) ?? ''
    } finally {
      // The blob URL pinned the whole image in memory for the lifetime of the
      // page; release it as soon as the thumbnail has been rendered.
      URL.revokeObjectURL(objUrl)
    }
    // The picked file's own path (desktop shell only) identifies the picture
    // for the recent strip's de-duplication.
    const outcome = await uploadWallpaper(f, thumb, filePathOf(f))
    // The host records the entry before answering, so its response already holds
    // the de-duplicated, newest-first strip — no follow-up fetch needed.
    if (outcome.ok) setWpFromServer(WALLPAPER_SERVE_URL, outcome.history)
    else notify(uploadRefusalText(outcome, t, 'bgUploadFail'), false)
  }

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault()
    setDragOver(false)
    const f = e.dataTransfer.files?.[0]
    if (f && (f.type.startsWith('image/') || f.type.startsWith('video/'))) void onFileSelect(f)
  }

  const applyUrl = async () => {
    const u = urlVal.trim()
    if (!/^https?:\/\//i.test(u)) { setUrlErr(t('bgUrlBadHttp')); return }
    setUrlBusy(true)
    setUrlErr(null)
    // Render the tile's thumbnail BEFORE asking the host: the node half has no
    // image decoder, so this is the only place a URL wallpaper can get one.
    // Best-effort — a failed render just yields an entry without a picture.
    const thumb = (await makeThumb(u, 96).catch(() => null)) ?? ''
    const r = await setWallpaperFromUrl(u, thumb)
    if (r.ok) {
      // The host already replaced the local wallpaper file; just switch the
      // theme to image mode and point the display at the serve URL.
      setWpFromServer(r.wallpaperUrl ?? null, r.history)
      setUrlVal('')
    } else if (r.error === 'not an image') {
      // A video URL: stream it into the video slot through the server and
      // play from the serve route.
      const ok = await setVideoFromUrl(u)
      if (ok) {
          setUrlVal('')
      } else {
        setUrlErr(t('bgUrlVideoFail'))
      }
    } else {
      setUrlErr(r.error === 'invalid url' || r.error === 'unsupported scheme'
        ? t('bgUrlBadHttp')
        : (r.error ?? t('bgUrlFail')))
    }
    setUrlBusy(false)
  }

  const setMode = (m: BgMode) => {
    if (m === mode) return
    setModeState(m)
    cfg.bgMode = m
    applyWp()
    saveConfig()
  }

  return (
    <>

      {/* Preview hero with hover veil */}
      <section className="dab-rise" style={{ '--d': 0 } as CSSProperties}>
        <div className="dab-hero">
          {storeUrl ? (
            <>
              <img className="dab-hero-img" src={storeUrl} alt="" draggable={false} />
              {isVideo ? (
                <span className="dab-hero-badge"><VideoIcon size={11} />{t('bgVideoBadge')}</span>
              ) : null}
              <div className="dab-hero-veil">
                <button type="button" className="dab-btn dab-btn-primary" onClick={() => fileRef.current?.click()}>
                  <UploadIcon size={13} />{t('bgChoose')}
                </button>
                {/* Framing now applies to `fill` as well (see applyImageWp), so
                    the editor is no longer gated on `fit`. `fill` is the default
                    mode, and gating on `fit` made 「编辑位置」 look broken to
                    everyone who never switched to 适应. */}
                <button type="button" className="dab-btn dab-hero-ghost"
                  onClick={() => setEditorOpen(true)}>
                  <EditIcon size={13} />{t('bgEdit')}
                </button>
              </div>
            </>
          ) : (
            <button
                type="button"
                className={`dab-hero-empty${dragOver ? ' is-over' : ''}`}
                onClick={() => fileRef.current?.click()}
                onDragOver={e => { e.preventDefault(); setDragOver(true) }}
                onDragLeave={() => setDragOver(false)}
                onDrop={onDrop}>
                <UploadIcon size={20} />
                <span>{t('dropHint')}</span>
              </button>
          )}
        </div>
        {/* Recently used wallpapers: the last few swaps, one click to restore.
            A video entry stores only its original path (never a 100 MB+ copy),
            so an entry whose original moved away is greyed out rather than
            offered as a click that fails. */}
        {history.length > 0 ? (
          <div className="dab-histstrip">
            <ThumbStrip
              busy={histBusy}
              removeTitle={t('histRemove')}
              items={history.map((it, i) => ({
                // `at` is re-stamped whenever an entry is used, so it cannot key
                // the list; the storage pointer is stable for an entry's life.
                key: `${it.kind}-${it.file ?? it.srcPath ?? i}`,
                thumb: it.thumb,
                kind: it.kind,
                dead: missing.has(i),
                title: missing.has(i) ? t('histMissing') : it.kind === 'video' ? t('histVideoBadge') : undefined,
              }))}
              onPick={i => void onPickHistory(i)}
              onRemove={i => { if (!histLockRef.current) { histLockRef.current = true; setHistBusy(true); void removeWallpaperHistory(i).finally(() => { histLockRef.current = false; setHistBusy(false) }) } }}
            />
          </div>
        ) : null}
      </section>

      {/* Mode content */}
      <>
        <section className="dab-card dab-card-hover dab-rise" style={{ '--d': 4 } as CSSProperties}>
          {/* Adaptive placement for image/video backgrounds. "fit" keeps the
              editor-committed framing; the pan/zoom editor only applies there. */}
          <div>
            <div className="dab-swatch-title">{t('bgModeTitle')}</div>
            <div className="dab-chip-row">
              {BG_MODES.map(m => (
                <button key={m.mode} type="button" className={`dab-chip${mode === m.mode ? ' is-active' : ''}`}
                  onClick={() => setMode(m.mode)}>
                  {t(m.labelKey)}
                </button>
              ))}
            </div>
          </div>
        </section>

        {/* Video playback: speed and repeat. Only while a video is the active
            background -- on an image these three controls would silently do
            nothing, which is the dead-control problem the caption-ink select
            already taught us to avoid. */}
        {isVideo ? (
          <section className="dab-card dab-card-hover dab-rise" style={{ '--d': 4 } as CSSProperties}>
            {/* Label and control sit on ONE line, like the caption-ink row on the
                interface page: these are two single settings, not two blocks, and
                stacking them under a heading put a lot of empty space on a card
                that only has six buttons and a select. `.dab-inline-block` wraps
                only when the card is too narrow to hold both. */}
            <div className="dab-inline-block">
              <span className="dab-slider-label">{t('videoPlayTitle')}</span>
              <div className="dab-inline-control">
                {VIDEO_RATES.map(r => (
                  <button key={r} type="button" className={`dab-chip${videoRate === r ? ' is-active' : ''}`}
                    onClick={() => setVideoOpts({ rate: r })}>
                    {r}x
                  </button>
                ))}
              </div>
            </div>
            {/* Freeze is the "no loop" case: with it on, the gap select has
                nothing to act on, so it is disabled rather than hidden -- the
                layout stays put and the relationship between the two stays
                readable. */}
            <div className="dab-inline-block" style={{ marginTop: 12 }}>
              <span className="dab-slider-label">{t('videoGapLabel')}</span>
              <div className="dab-inline-control">
              {/* Chips, matching the speed row above: both rows are "pick one of
                  a few", so they should look and behave the same. The freeze
                  option shares this row rather than forming a separate switch --
                  "hold 30 s" and "hold forever" are points on one axis, and two
                  controls would let them disagree (freeze on + a gap selected). */}
              {VIDEO_GAPS.map(ms => (
                <button key={ms} type="button"
                  className={`dab-chip${!videoFreeze && videoGapMs === ms ? ' is-active' : ''}`}
                  onClick={() => setVideoOpts({ freeze: false, gapMs: ms })}>
                  {ms === 0 ? t('videoGapNone')
                    : ms === 60000 ? t('videoGap1m')
                    : t('videoGapSecsShort').replace('{n}', String(ms / 1000))}
                </button>
              ))}
              <button type="button" className={`dab-chip${videoFreeze ? ' is-active' : ''}`}
                onClick={() => setVideoOpts({ freeze: true })}>
                {t('videoGapFreeze')}
              </button>
              </div>
            </div>
          </section>
        ) : null}

        {/* Wallpaper rotation pool */}
        <section className="dab-card dab-rise" style={{ '--d': 5 } as CSSProperties}>
          <div className="dab-row-head">
            <div className="dab-swatch-title" style={{ marginBottom: 0 }}>{t('rotTitle')}</div>
            <button type="button" className={`dab-toggle${rotation.enabled ? ' is-on' : ''}`} role="switch" aria-checked={rotation.enabled}
              onClick={() => setRotation({ enabled: !rotation.enabled })}>
              <span className="dab-toggle-knob" />
            </button>
          </div>
          {/* Closed by default: an off switch means "no rotation", so the pool
              and its cadence chips have nothing to operate on and would only
              add noise to the page. (The manual 「立即切换」 button used to sit
              in the chip row below; it now lives in the section header, where
              it stays reachable from every page.) Same collapse mechanism as
              the day/night card, so the two read alike. No aria-hidden: the
              closed state is visibility:hidden, which already takes the
              content out of the a11y tree (and out of tab order). */}
          <div className={`dab-collapse${rotation.enabled ? ' is-open' : ''}`}>
            <div className="dab-collapse-clip">
          <p className="dab-hint" style={{ marginTop: 8 }}>{t('rotHint')}</p>
          <ThumbStrip
            busy={rotBusy}
            removeTitle={t('rotRemove')}
            items={rotation.items.map((it, i) => ({
              // A video item has no `file` (it is stored by path), so keying on
              // `file` alone gave every video tile the same `undefined` key.
              key: it.file ?? it.srcPath ?? `item-${i}`,
              thumb: it.thumb,
              // Two pointer kinds: a copied image file, or a video by absolute
              // path. The strip paints a corner glyph for anything not `image`,
              // so this is what gives pool videos the same badge the recent-
              // list thumbnails already carry.
              kind: it.srcPath !== undefined ? 'video' : 'image',
              current: rotation.enabled && i === rotation.current,
              title: it.srcPath !== undefined ? t('histVideoBadge') : t('rotUse'),
            }))}
            onPick={i => { void runRotationOp(() => activateRotationItem(i)) }}
            onRemove={i => { void runRotationOp(() => removeRotationItem(i)) }}
            trailing={(
              <button type="button" className="dab-thumb dab-thumb-add" title={t('rotAdd')} disabled={rotBusy}
                onClick={() => rotFileRef.current?.click()}>
                <PlusIcon size={16} />
              </button>
            )}
          />
          {rotation.items.length > 0 ? (
            <div className="dab-chip-row" style={{ marginTop: 12 }}>
              <button type="button" className={`dab-chip${rotation.mode === 'shuffle' ? ' is-active' : ''}`}
                onClick={() => setRotation({ mode: 'shuffle' })}>{t('rotShuffle')}</button>
              <button type="button" className={`dab-chip${rotation.mode === 'order' ? ' is-active' : ''}`}
                onClick={() => setRotation({ mode: 'order' })}>{t('rotOrder')}</button>
              <span className="dab-chip-sep" />
              <button type="button" className={`dab-chip${rotation.interval === 'reload' ? ' is-active' : ''}`}
                onClick={() => setRotation({ interval: 'reload' })}>{t('rotReload')}</button>
              <button type="button" className={`dab-chip${rotation.interval === 'm10' ? ' is-active' : ''}`}
                onClick={() => setRotation({ interval: 'm10' })}>{t('rotM10')}</button>
              <button type="button" className={`dab-chip${rotation.interval === 'm30' ? ' is-active' : ''}`}
                onClick={() => setRotation({ interval: 'm30' })}>{t('rotM30')}</button>
              <button type="button" className={`dab-chip${rotation.interval === 'hourly' ? ' is-active' : ''}`}
                onClick={() => setRotation({ interval: 'hourly' })}>{t('rotHourly')}</button>
              <button type="button" className={`dab-chip${rotation.interval === 'daily' ? ' is-active' : ''}`}
                onClick={() => setRotation({ interval: 'daily' })}>{t('rotDaily')}</button>
            </div>
          ) : null}
          <input ref={rotFileRef} type="file" accept="image/*,video/*" multiple style={{ display: 'none' }} onChange={e => {
            const files = Array.from(e.target.files ?? [])
            e.target.value = ''
            if (files.length === 0) return
            void runRotationOp(() => addRotationItems(files))
          }} />
            </div>
          </div>
        </section>

        {/* Network address: last, under the rotation card (v0.6.9). It is the
            least-used way to pick a background, so it no longer leads the page;
            still its own card because it is an input action with a field and a
            confirm step. */}
        <section className="dab-card dab-card-hover dab-rise" style={{ '--d': 6 } as CSSProperties}>
          <div className="dab-swatch-title">{t('bgUrlTitle')}</div>
          <div className="dab-urlrow">
            <input type="text" className="dab-urlinput" value={urlVal} placeholder={t('bgUrlPlaceholder')}
              onChange={e => setUrlVal(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void applyUrl() } }} />
            <button type="button" className="dab-btn dab-btn-primary" disabled={urlBusy || urlVal.trim() === ''}
              onClick={() => void applyUrl()}>
              {urlBusy ? t('bgUrlApplying') : t('bgUrlApply')}
            </button>
          </div>
          {urlErr ? <p className="dab-urlerr">{urlErr}</p> : null}
        </section>

      </>

      <input ref={fileRef} type="file" accept="image/*,video/*" style={{ display: 'none' }} onChange={e => {
        const f = e.target.files?.[0]; if (!f) return
        void onFileSelect(f); e.target.value = ''
      }} />

      {/* Background editor modal (image/video + fit mode only). For videos
          the reference is the captured frame snapshot — same pixels as the
          playing video, so the committed framing maps 1:1 onto the layer. */}
      {editorOpen && storeUrl ? (
        <BgEditor url={storeUrl} t={t} onClose={() => setEditorOpen(false)}
          onCommit={(z, x, y, iw, ih) => {
            // One call: applies the crop, persists it, and stamps it onto the
            // history entry for this wallpaper so returning to it later
            // restores this exact position.
            void commitFraming(backgroundType === 'video' ? 'video' : 'image', { zoom: z, x, y, iw, ih })
            setEditorOpen(false)
          }} />
      ) : null}
    </>
  )
}
