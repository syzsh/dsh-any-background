import { useEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import type { ThemeSectionProps, ThemeStoreState, BackgroundType, GeneratedBgParams, BgMode } from '../../types'
import { cfg, rBgMode, rVideoPref, setVideoPref } from '../../state'
import { saveConfig, setWallpaperFromUrl, uploadWallpaper, uploadRefusalText, filePathOf, WALLPAPER_SERVE_URL } from '../../rpc'
import { applyWp, pauseGeneratedBg, resumeGeneratedBg } from '../../wallpaper'
import { defaultParamsFor } from '../../utils/bg-generators'
import { makeThumb } from '../../utils/image'
import { BgEditor } from '../BgEditor'
import { ThumbStrip } from '../ThumbStrip'
import { LiveSlider } from '../LiveSlider'
import { LockIcon, CheckIcon, RefreshIcon, SparkleIcon, TrashIcon, UploadIcon, EditIcon, VideoIcon, PlusIcon, PlayIcon, PauseIcon } from '../icons'

// Narrower than before: the icons are gone, so the labels alone set the width.
const SEG_W = 76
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
  const { t, setWpFromServer, setVideo, setBgType, setGeneratedBg, regenerateBg, setRegenerateOnReload, setRotation, addRotationItems, removeRotationItem, rotateNow, activateRotationItem, commitFraming, removeWallpaperHistory, setVideoFromUrl, setFromHistory, historyMissing, useStore } = p
  // Field-level store subscriptions: dragging sliders / picking colors changes
  // only the color fields, and the background page has no reason to re-render
  // for those — full-state subscription re-renders this whole page (hero img,
  // thumbnails, sliders) on every unrelated store write.
  const storeUrl = useStore((s: ThemeStoreState) => s.url)
  const backgroundType = useStore((s: ThemeStoreState) => s.backgroundType)
  const generatedBg = useStore((s: ThemeStoreState) => s.generatedBg)
  const regenerateOnReload = useStore((s: ThemeStoreState) => s.regenerateOnReload)
  const rotation = useStore((s: ThemeStoreState) => s.rotation)
  const history = useStore((s: ThemeStoreState) => s.wallpaperHistory)

  const fileRef = useRef<HTMLInputElement>(null)
  const rotFileRef = useRef<HTMLInputElement>(null)
  const [editorOpen, setEditorOpen] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [spinTick, setSpinTick] = useState(0)
  const [rotBusy, setRotBusy] = useState(false)
  // Synchronous re-entry lock. `setRotBusy(true)` only disables the buttons on
  // the NEXT render, so a fast repeat click (or a click landing while the
  // activation is still awaiting the host) re-entered the handler and ran a
  // second activation — observed as the pool "cycling through everything".
  const rotLockRef = useRef(false)
  /** Indices of recent entries whose source no longer resolves (a video whose
   *  original was moved or deleted). Probed once per history change. */
  const [missing, setMissing] = useState<Set<number>>(() => new Set())
  const [histBusy, setHistBusy] = useState(false)
  /** Same synchronous re-entry guard as the rotation strip (see rotLockRef). */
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
  // configured shows the default (1x, hold 1 minute).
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
  const isStatic = backgroundType === 'image' || isVideo
  const isGenerated = !isStatic
  const activeGenType: Exclude<BackgroundType, 'image' | 'video'> = isGenerated && generatedBg ? generatedBg.type : 'mesh'

  // Session-only pause state; any controller swap (type switch, regenerate)
  // recreates the loop running, so reset the button to match.
  const [paused, setPaused] = useState(false)
  const genPreset = generatedBg !== null && generatedBg.type !== 'mesh' ? generatedBg.preset : undefined
  useEffect(() => { setPaused(false) }, [activeGenType, genPreset, generatedBg?.seed])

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

  const switchToStatic = () => {
    if (isStatic) return
    setBgType(isVideo || cfg.videoMime !== null ? 'video' : 'image')
  }

  const setMode = (m: BgMode) => {
    if (m === mode) return
    setModeState(m)
    cfg.bgMode = m
    applyWp()
    saveConfig()
  }

  const setGenType = (type: Exclude<BackgroundType, 'image' | 'video'>) => {
    if (type === activeGenType) return
    setPaused(false)
    setBgType(type)
  }

  const ensureGenParams = (): GeneratedBgParams => generatedBg ?? defaultParamsFor(activeGenType)

  const updateGenerated = (patch: Partial<GeneratedBgParams>) => {
    // Any parameter change rebuilds the live controller, which restarts the
    // animation loop — reset the paused state so the button stays truthful.
    setPaused(false)
    setGeneratedBg({ ...ensureGenParams(), ...patch } as GeneratedBgParams)
  }

  const typeMeta: Array<{ type: Exclude<BackgroundType, 'image' | 'video'>; labelKey: string; descKey: string; thumb: string }> = [
    { type: 'mesh', labelKey: 'bgTypeMesh', descKey: 'bgMeshDesc', thumb: 'dab-thumb-mesh' },
    { type: 'shader', labelKey: 'bgTypeShader', descKey: 'bgShaderDesc', thumb: 'dab-thumb-shader' },
    { type: 'pattern', labelKey: 'bgTypePattern', descKey: 'bgPatternDesc', thumb: 'dab-thumb-pattern' },
  ]

  const presetLabel = (key: string) => {
    switch (key) {
      case 'aurora': return t('presetAurora')
      case 'nebula': return t('presetNebula')
      case 'noise': return t('presetNoise')
      case 'starfield': return t('presetStarfield')
      case 'dots': return t('presetDots')
      case 'waves': return t('presetWaves')
      case 'poly': return t('presetPoly')
      case 'rain': return t('presetRain')
      case 'contour': return t('presetContour')
      case 'meta': return t('presetMeta')
      default: return key
    }
  }

  return (
    <>

      {/* Preview hero with hover veil */}
      <section className="dab-rise" style={{ '--d': 0 } as CSSProperties}>
        <div className="dab-hero">
          {/* Source switch lives ON the preview: it chooses what the picture
              below shows, so it reads as part of that picture rather than as a
              separate card above it. Always visible (unlike the action menu,
              which only appears on hover) — it is the primary control. */}
          <div className="dab-hero-switch">
            <div className="dab-seg" style={{ '--w': `${SEG_W}px` } as CSSProperties}>
              <div className="dab-seg-thumb" style={{ transform: `translateX(${isGenerated ? SEG_W : 0}px)` }} />
              <button type="button" className={`dab-seg-item${!isGenerated ? ' is-active' : ''}`} onClick={switchToStatic}>
                {t('bgSourceImage')}
              </button>
              <button type="button" className={`dab-seg-item${isGenerated ? ' is-active' : ''}`}
                onClick={() => { if (!isGenerated) setBgType(generatedBg?.type ?? 'mesh') }}>
                {t('bgSourceGenerated')}
              </button>
            </div>
          </div>
          {storeUrl ? (
            <>
              <img className="dab-hero-img" src={storeUrl} alt="" draggable={false} />
              {isGenerated ? (
                <span className="dab-hero-badge"><SparkleIcon size={11} />{t('liveBadge')}</span>
              ) : isVideo ? (
                <span className="dab-hero-badge"><VideoIcon size={11} />{t('bgVideoBadge')}</span>
              ) : null}
              {/* The whole overlay is for uploaded media: 选择 replaces the file,
                  缩放裁切 reframes it, 移除 deletes it. A generated background has
                  none of those -- there is no file to replace or remove, and the
                  card below already carries its own 「重新生成」 control -- so the
                  row is not rendered at all in generated mode. Rendering it
                  conditionally (not hiding it with CSS) leaves no invisible
                  hit-target hovering over the preview. */}
              {isStatic ? (
                <div className="dab-hero-veil">
                  <button type="button" className="dab-btn dab-btn-primary" onClick={() => fileRef.current?.click()}>
                    <UploadIcon size={13} />{t('bgChoose')}
                  </button>
                  {storeUrl ? (
                    // Framing now applies to `fill` as well (see applyImageWp), so
                    // the editor is no longer gated on `fit`. `fill` is the
                    // default mode, and gating on `fit` made 「编辑位置」 look
                    // broken to everyone who never switched to 适应.
                    <button type="button" className="dab-btn dab-hero-ghost"
                      onClick={() => setEditorOpen(true)}>
                      <EditIcon size={13} />{t('bgEdit')}
                    </button>
                  ) : null}
                  <button type="button" className="dab-btn dab-btn-danger dab-hero-ghost" onClick={() => setWpFromServer(null)}>
                    <TrashIcon size={13} />{t('bgRemove')}
                  </button>
                </div>
              ) : null}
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
            offered as a click that fails.
            Hidden while a generated background is active: history only ever
            holds uploaded images/videos, so offering it beside a live
            procedural background reads as a second, competing source. */}
        {history.length > 0 && !isGenerated ? (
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
      {!isGenerated ? (
        <>
        {/* Network address: its own card rather than a panel folded into the
            layout card. Picking a picture by URL is an input action with its own
            field and confirm step, so it reads better standing on its own. */}
        <section className="dab-card dab-card-hover dab-rise" style={{ '--d': 3 } as CSSProperties}>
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
          {/* Closed by default: an off switch means "no rotation", so the pool,
              its cadence chips and the manual switch button have nothing to
              operate on and would only add noise to the page. Same collapse
              mechanism as the day/night card, so the two read alike. No
              aria-hidden: the closed state is visibility:hidden, which already
              takes the content out of the a11y tree (and out of tab order). */}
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
            onPick={i => { if (!rotLockRef.current) { rotLockRef.current = true; setRotBusy(true); void activateRotationItem(i).finally(() => { rotLockRef.current = false; setRotBusy(false) }) } }}
            onRemove={i => { if (!rotLockRef.current) { rotLockRef.current = true; setRotBusy(true); void removeRotationItem(i).finally(() => { rotLockRef.current = false; setRotBusy(false) }) } }}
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
              <button type="button" className="dab-btn dab-btn-primary" disabled={rotBusy}
                onClick={() => { setRotBusy(true); void rotateNow().finally(() => setRotBusy(false)) }}>
                <RefreshIcon size={13} />{t('rotNow')}
              </button>
            </div>
          ) : null}
          <input ref={rotFileRef} type="file" accept="image/*,video/*" multiple style={{ display: 'none' }} onChange={e => {
            const files = Array.from(e.target.files ?? [])
            e.target.value = ''
            if (files.length === 0) return
            setRotBusy(true)
            void addRotationItems(files).finally(() => setRotBusy(false))
          }} />
            </div>
          </div>
        </section>
        </>
      ) : (
        <section className="dab-card dab-rise" style={{ '--d': 3 } as CSSProperties}>
          {/* Type cards with animated thumbnails */}
          <div className="dab-types">
            {typeMeta.map((m, i) => (
              <button key={m.type} type="button" className={`dab-type${activeGenType === m.type ? ' is-active' : ''}`}
                style={{ '--i': i } as CSSProperties} onClick={() => setGenType(m.type)}>
                <div className={`dab-type-thumb ${m.thumb}`} />
                <div className="dab-type-name">{t(m.labelKey)}</div>
                <div className="dab-type-desc">{t(m.descKey)}</div>
                <span className="dab-type-check"><CheckIcon size={11} /></span>
              </button>
            ))}
          </div>

          {/* Presets (shader / pattern) */}
          {activeGenType === 'shader' && generatedBg?.type === 'shader' ? (
            <div style={{ marginTop: 14 }}>
              <div className="dab-swatch-title">{t('bgShaderPreset')}</div>
              <div className="dab-chip-row">
                {(['aurora', 'nebula', 'noise', 'starfield'] as const).map(pr => (
                  <button key={pr} type="button" className={`dab-chip${generatedBg.preset === pr ? ' is-active' : ''}`}
                    onClick={() => updateGenerated({ preset: pr })}>
                    {presetLabel(pr)}
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          {activeGenType === 'pattern' && generatedBg?.type === 'pattern' ? (
            <div style={{ marginTop: 14 }}>
              <div className="dab-swatch-title">{t('bgPatternPreset')}</div>
              <div className="dab-chip-row">
                {(['dots', 'waves', 'poly', 'rain', 'contour', 'meta'] as const).map(pr => (
                  <button key={pr} type="button" className={`dab-chip${generatedBg.preset === pr ? ' is-active' : ''}`}
                    onClick={() => updateGenerated({ preset: pr })}>
                    {presetLabel(pr)}
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          {/* Parameter sliders */}
          <div style={{ marginTop: 16 }}>
            {activeGenType === 'mesh' && generatedBg?.type === 'mesh' ? (
              <>
                <LiveSlider label={t('bgMeshScale')} min={30} max={300} step={1} def={Math.round(generatedBg.scale * 100)}
                  fmt={v => `${v}%`} onChange={v => updateGenerated({ scale: v / 100 })} />
                <LiveSlider label={t('bgMeshIntensity')} min={0} max={100} step={1} def={Math.round(generatedBg.intensity * 100)}
                  fmt={v => `${v}%`} onChange={v => updateGenerated({ intensity: v / 100 })} />
              </>
            ) : null}
            {activeGenType === 'shader' && generatedBg?.type === 'shader' ? (
              <>
                <LiveSlider label={t('bgShaderSpeed')} min={0} max={200} step={1} def={Math.round(generatedBg.speed * 100)}
                  fmt={v => `${v}%`} onChange={v => updateGenerated({ speed: v / 100 })} />
                <LiveSlider label={t('bgShaderScale')} min={30} max={300} step={1} def={Math.round(generatedBg.scale * 100)}
                  fmt={v => `${v}%`} onChange={v => updateGenerated({ scale: v / 100 })} />
              </>
            ) : null}
            {activeGenType === 'pattern' && generatedBg?.type === 'pattern' ? (
              <>
                <LiveSlider label={t('bgPatternDensity')} min={0} max={100} step={1} def={Math.round(generatedBg.density * 100)}
                  fmt={v => `${v}%`} onChange={v => updateGenerated({ density: v / 100 })} />
                <LiveSlider label={t('bgPatternScale')} min={30} max={300} step={1} def={Math.round(generatedBg.scale * 100)}
                  fmt={v => `${v}%`} onChange={v => updateGenerated({ scale: v / 100 })} />
              </>
            ) : null}
          </div>

          {/* Seed lock + regenerate + pause */}
          <div className="dab-seed">
            <span className="dab-seed-ico"><LockIcon size={15} /></span>
            <div className="dab-seed-txt">
              <div className="dab-seed-title">{t('seedLock')}</div>
              <div className="dab-seed-desc">{!regenerateOnReload ? t('bgSeedLocked') : t('bgSeedUnlocked')}</div>
            </div>
            <button type="button" className={`dab-toggle${!regenerateOnReload ? ' is-on' : ''}`}
              role="switch" aria-checked={!regenerateOnReload}
              onClick={() => setRegenerateOnReload(!regenerateOnReload)}>
              <span className="dab-toggle-knob" />
            </button>
            <button type="button" className="dab-btn" onClick={() => {
              if (paused) { resumeGeneratedBg(); setPaused(false) }
              else { pauseGeneratedBg(); setPaused(true) }
            }}>
              {paused ? <PlayIcon size={13} /> : <PauseIcon size={13} />}{paused ? t('bgResume') : t('bgPause')}
            </button>
            <button type="button" className="dab-btn dab-btn-primary" onClick={() => { regenerateBg(); setPaused(false); setSpinTick(x => x + 1) }}>
              <span key={spinTick} className="dab-spin" style={{ display: 'grid' }}><RefreshIcon size={13} /></span>
              {t('bgRegenerate')}
            </button>
          </div>
        </section>
      )}

      <input ref={fileRef} type="file" accept="image/*,video/*" style={{ display: 'none' }} onChange={e => {
        const f = e.target.files?.[0]; if (!f) return
        void onFileSelect(f); e.target.value = ''
      }} />

      {/* Background editor modal (image/video + fit mode only). For videos
          the reference is the captured frame snapshot — same pixels as the
          playing video, so the committed framing maps 1:1 onto the layer. */}
      {editorOpen && storeUrl && isStatic ? (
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
