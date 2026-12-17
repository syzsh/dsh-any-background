/**
 * dsh-any-background — browser half entry.
 *
 * Wires the plugin lifecycle: theme registration, wallpaper layer, viewport
 * watch, i18n, settings-section injection, boot restore, watchdog. The heavy
 * lifting lives in the sibling modules (state/rpc/wallpaper/utils/components).
 */
import { defineStore } from './runtime'
import type { Ctx, RpcResultLike, BoundActions, ThemeSectionProps, PartOpacities, PartBlurs, BackgroundType, ProfileAppearance, ProfileEntry, RotationItem, ScheduleConfig, SchemeOverride, UploadOutcome, StoreInstance, HistoryEntry } from './types'
import { NS, zh, en } from './i18n'
import { cfg, rHasColor, rColor, rWp, rWpVideo, rBgState, rVideoBgState, setWpImageUrl, setWpVideoUrl, setWpVideoSnapshot, setBgState, adoptConfig, DEFAULT_CONFIG, setBgDark, rBgDark, rThemeEnabled, rProfiles, rRotation, rSchedule, rScheme, rColorScheme, rSchemeOverride, rExtractColorOnSwap, rWallpaperHistory, systemPrefersDark, currentAppearance, applyAppearance, settleVideoKey, resetVideoKeySettled } from './state'
import { RPC_CHANNEL, VIDEO_SERVE_URL, FONT_SERVE_URL, fontServeUrl, initRpc, saveConfig, flushSave, loadPersisted, persistWallpaper, persistVideo, persistConfig, uploadVideo, uploadFont, setFraming as rpcSetFraming, removeWallpaperHistory as rpcRemoveWallpaperHistory, removeFont as rpcRemoveFont, rotationAdd, rotationAddVideo, rotationRemove, rotationActivate, rotationRestore, rotationFileUrl, setVideoFromUrl as rpcSetVideoFromUrl, filePathOf, setFromHistory as rpcSetFromHistory, historyLiveness as rpcHistoryLiveness } from './rpc'
import type { RotationPoolEntry } from './rpc'
import { applyWp, teardownWp, applySettingsOverrides, applyPanelOverrides, applyFontFace, watchParts, watchThemeResets, applyThemeColor, watchWallpaperDragQuality, clearThemeTokens, onVerdictApplied, onColorAdopted, LABEL_TOKENS, SETTINGS_PANEL_SEL } from './wallpaper'
import { mountStaticStyles, setStaticStylesEnabled } from './host-compat/styles'
import { genTokens, hslToHsv, hsvToHsl, extractWallpaperColor } from './utils/color'
import { captureVideoSnapshot } from './utils/video'
import { readImgAsync, makeThumb, blobToDataUrl } from './utils/image'
import { ThemeSection } from './components/ThemeSection'
import { registerThemeSidebarTab } from './sidebar/tab'
import { registerNativeSidebarTab } from './sidebar/native-tab'
import { SUN_PATHS, SunIcon } from './components/icons'
import { startBetterSidebarWatch } from './env'
import { startThirdPartyWatch } from './third-party'
import { startHeaderPopoverTagging } from './header-tag'
import { watchDom } from './dom-watch'
import { rotationDue as sharedRotationDue, pickNextRotationIndex as sharedPickNext, rotationAdvancesLive as sharedRotationAdvancesLive } from '../shared/rotation'

export const name = 'dsh-any-background'
export const inject = ['slots', 'locale', 'theme', 'connection']

const CUSTOM_ID = 'custom-color'

export function apply(ctx: Ctx): void {
  // Bind the dedicated `/dsh-any-background` RPC caller so the persistence
  // module can reach the node half's file-backed store.
  initRpc((endpoint, payload) =>
    ctx.connection.rpc.call(RPC_CHANNEL, endpoint, payload).then((res: any) => res as RpcResultLike | undefined)
  )

  // 1. Restore custom color and register as a skin. The skin MUST go through
  // the host theme service — the host presenter paints fonts from the
  // registered theme, so a stylesheet-only override loses to it.
  //   · picked color  → genTokens in the effective scheme;
  //   · forced scheme → neutral palette in the forced direction;
  //   · auto, no color→ adopt the host's own palette in the background
  //                     brightness verdict's direction, fonts flipped to match
  //                     the wallpaper (perceptual luma, threshold 0.5).
  const [initH, initS, initL] = rColor()
  let customDispose: (() => void) | null = null
  // Records that the host theme service rejected our skin for a reason other
  // than the HMR duplicate below: logged once so the 1s watchdog's retries do
  // not spam the console (or, worse, fail in total silence while the user's
  // theme quietly never applies).
  let registerFailed = false
  // registerCustom takes HSL (the storage/wheel space and genTokens space).
  const registerCustom = (h?: number, s?: number, l?: number): boolean => {
    customDispose?.()
    // Master switch OFF: never (re-)register the skin. Every path that would
    // re-activate it — boot restore, the deferred restore timers, the 1 s
    // watchdog, the theme/change handler — either comes through here or
    // gates on the registry still holding CUSTOM_ID, so this one gate keeps a
    // disabled theme disabled instead of re-asserting itself a tick later.
    if (!rThemeEnabled()) { customDispose = null; return false }
    try {
      let colorScheme: 'light' | 'dark'
      let tokens: Record<string, string>
      if (rHasColor()) {
        ;({ colorScheme, tokens } = genTokens(h ?? rColor()[0], s ?? rColor()[1], l ?? rColor()[2], rColorScheme()))
      } else if (rSchemeOverride() !== 'auto') {
        const dark = rScheme() === 'dark'
        ;({ colorScheme, tokens } = genTokens(220, 0.04, dark ? 0.14 : 0.92, dark ? 'dark' : 'light'))
      } else {
        const verdict = rBgDark()
        if (verdict === null) { customDispose = null; return false }
        const snap = ctx.theme.getTheme()
        const wantScheme = verdict ? 'dark' : 'light'
        const source = snap.themes.find(t => t.id !== CUSTOM_ID && t.colorScheme === wantScheme)
          ?? snap.themes.find(t => t.id !== CUSTOM_ID)
        if (source === undefined) { customDispose = null; return false }
        colorScheme = wantScheme
        tokens = { ...source.tokens }
        const font = verdict ? '#fff' : '#000'
        for (const name of LABEL_TOKENS) tokens[name] = font
      }
      customDispose = ctx.theme.register({ id: CUSTOM_ID, colorScheme, tokens })
    } catch (e) {
      // HMR tolerance: an earlier apply pass may still hold a live registration
      // for this id, and register throws on the duplicate — the registry then
      // already contains the skin, so fall through and activate it below.
      // Any OTHER failure (host API drift, version mismatch) must not be
      // swallowed here: the watchdog would retry it every second forever.
      const alreadyLive = (() => { try { return ctx.theme.getTheme().themes.some(t => t.id === CUSTOM_ID) } catch { return false } })()
      if (!alreadyLive) {
        if (!registerFailed) {
          registerFailed = true
          console.error('dsh-any-background: host theme register failed; the custom skin will stay inactive', e)
        }
        customDispose = null
        return false
      }
      customDispose = null
    }
    // Only activate the custom theme if it is actually registered.
    const present = (() => { try { return ctx.theme.getTheme().themes.some(t => t.id === CUSTOM_ID) } catch { return false } })()
    if (present) ctx.theme.setTheme(CUSTOM_ID)
    return present
  }
  // Restore saved color on boot.
  if (rHasColor()) registerCustom(initH, initS, initL)
  // A fresh background brightness verdict (a wallpaper swapped in) re-registration
  // trigger: without a picked color the adopted skin must be rebuilt so its fonts
  // follow the new wallpaper.
  const disposeVerdict = onVerdictApplied(() => {
    if (!rHasColor()) registerCustom()
  })
  // A wallpaper-extracted color adopted by the auto path (applyThemeColor's
  // no-saved-pick branch) must finish the full adaptation here: register the
  // skin in the color's direction, persist, and sync the editor wheel — the
  // bare cfg.color write in wallpaper.ts cannot reach any of those.
  const disposeColorAdopted = onColorAdopted(hsl => {
    registerCustom(hsl[0], hsl[1], hsl[2])
    saveConfig()
    colorRev++
    bound?.syncColor(hslToHsv(hsl[0], hsl[1], hsl[2]), colorRev)
  })
  // Drop this apply's listener closures on teardown: HMR re-runs apply and the
  // module-level slots would otherwise keep invoking the previous session's
  // callbacks (and the closures above hold dead `bound`/`customDispose` state).
  ctx.effect(() => () => { disposeVerdict(); disposeColorAdopted() }, 'dsh-any-background: verdict/color listeners')
  ctx.effect(() => () => {
    customDispose?.()
    if (colorTimerRef.current !== null) window.clearTimeout(colorTimerRef.current)
  }, 'dsh-any-background: skin dispose')

  // 2. The plugin's static stylesheet — the dark-mode gradient plus every
  // host-override rule. Assembled in `host-compat/styles`, which owns the rule
  // order and slots in the panel arm chosen by the host's release adapter (the
  // first sheet is the unresolved one; it is re-cut when the verdict lands).
  ctx.effect(() => mountStaticStyles(), 'dsh-any-background: stylesheet')

  // Wallpaper downscales to a low-res copy during slider drags, restored on release.
  const disposeDragQuality = watchWallpaperDragQuality()
  ctx.effect(() => () => disposeDragQuality(), 'dsh-any-background: drag quality')

  // 3. State store. defineStore is null on a host variant where neither store
  //    package resolved (see runtime.ts): keep applying theme/wallpaper and skip
  //    only the settings section rather than crashing the whole client half.
  //
  //    `defineStore` returns two different things across host builds:
  //      · newer builds hand back the STORE INSTANCE (getSnapshot/subscribe/
  //        actions) directly;
  //      · dsh-client-store 0.1.2-alpha.x hands back a DECLARATION
  //        `{ spec, create(scopeKey) }` that the renderer instantiates per scope
  //        — the object the plugin holds has neither getSnapshot nor actions.
  //    The settings panel only ever worked because the renderer did the
  //    instantiation; anything the plugin itself reads off that object has to
  //    normalize first.
  let rev = 0
  let colorRev = 0
  let bgRev = 0
  const colorTimerRef: { current: number | null } = { current: null }
  // One-click: derive a theme color from the current background. Purely
  // client-side — no RPC traffic; the sample is a 64×64 canvas. Defined ONCE
  // and shared by the 「从背景提取主题色」 button (`extractColor` action) and the
  // "recolor on wallpaper change" switch, so the two can never drift: video
  // mode reads `rWp()`, which is the frame snapshot, and extracts through the
  // video placement state.
  const extractBackgroundColor = async (): Promise<boolean> => {
    const url = rWp()
    if (!url) return false
    const st = cfg.backgroundType === 'video' ? rVideoBgState() : rBgState()
    const hsl = await extractWallpaperColor(url, st)
    if (!hsl) return false
    cfg.color = hsl
    registerCustom(hsl[0], hsl[1], hsl[2])
    applyWp()
    saveConfig()
    const hsv = hslToHsv(hsl[0], hsl[1], hsl[2])
    colorRev++
    bound?.syncColor(hsv, colorRev)
    return true
  }

  const storeSpec = defineStore === null ? null : defineStore({
    init: () => ({
      url: null as string | null,
      rev: -1,
      colorRev: -1,
      color: null as [number, number, number] | null,
      backgroundType: cfg.backgroundType,
      bgRev: -1,
      profiles: [] as ProfileEntry[],
      rotation: { ...DEFAULT_CONFIG.rotation, items: [] },
      schedule: { ...DEFAULT_CONFIG.schedule },
      schemeOverride: 'auto' as SchemeOverride,
      activeProfile: null as string | null,
      metaRev: -1,
    }),
    actions: {
      syncBg: (d: any, url: string | null, r: number, bgType?: BackgroundType, bgr?: number) => {
        if (r > d.rev) { d.url = url; d.rev = r }
        if (bgr !== undefined && bgr > d.bgRev) { d.backgroundType = bgType!; d.bgRev = bgr }
      },
      syncColor: (d: any, hsv: [number, number, number], r: number) => { if (r > d.colorRev) { d.color = hsv; d.colorRev = r } },
      syncMeta: (d: any, profiles: ProfileEntry[], rotation: typeof cfg.rotation, schedule: typeof cfg.schedule, schemeOverride: SchemeOverride, activeProfile: string | null, r: number, history: typeof cfg.wallpaperHistory) => {
        if (r > d.metaRev) {
          d.profiles = profiles; d.rotation = rotation; d.schedule = schedule
          d.schemeOverride = schemeOverride; d.activeProfile = activeProfile; d.metaRev = r
          if (Array.isArray(history)) d.wallpaperHistory = history
        }
      },
    },
  })
  /** One shared instance, whatever the host build handed back.
   *
   *  The plugin publishes a single appearance state that BOTH surfaces read —
   *  the settings section (through the renderer's `useStore`) and the
   *  better-sidebar page (through the hook in `sidebar/store-hook`). Handing the
   *  host a declaration whose `create` always returns this very instance is what
   *  keeps them from drifting: letting the renderer mint its own would give the
   *  sidebar a second, permanently empty copy of the state. */
  const storeInstance = storeSpec === null
    ? null
    : (typeof (storeSpec as { getSnapshot?: unknown }).getSnapshot === 'function'
      ? storeSpec as StoreInstance
      : (storeSpec as { create: (scopeKey?: string) => StoreInstance }).create())
  /** What gets registered: the instance on newer builds, a single-instance
   *  declaration on the ones that expect a declaration. */
  const store = storeSpec === null || storeInstance === storeSpec
    ? storeSpec
    : { spec: (storeSpec as { spec?: unknown }).spec ?? {}, create: () => storeInstance }
  // The instance's actions ARE the sync face the settings slot hands back
  // (`defineStore` bakes the draft into each action, so their signatures match
  // BoundActions exactly). Binding them here rather than waiting for the
  // settings section's first render keeps the store fed from boot: the
  // better-sidebar page can be opened without the settings panel ever having
  // been, and it must not render boot-time defaults for profiles/rotation.
  let bound: BoundActions | null = null
  if (storeInstance !== null) bound = storeInstance.actions as BoundActions
  const syncBg = () => {
    rev++; bgRev++
    bound?.syncBg(rWp(), rev, cfg.backgroundType, bgRev)
  }

  /** Capture the first frame of the video now applied and finish its
   *  adaptation: the frame stands in for every still-image API (previews,
   *  color extraction) and the brightness verdict follows it. The stale guard
   *  skips a capture whose video was swapped out from under it (another
   *  upload or a rotation switch landing mid-decode). */
  /** Capture the video's preview frame and publish it as the display URL, then
   *  — when `recolor` — run the SAME extractor the 「从背景提取主题色」 button
   *  runs, so video swaps get exactly the button's behaviour (frame snapshot
   *  through the video placement state) instead of a second implementation.
   *
   *  `recolor` is the switch decision, taken by the caller before this async
   *  capture starts. It has to fire HERE rather than from a follow-up poll:
   *  `setWpVideoUrl` does NOT clear `wpVideoSnapshot`, so until this capture
   *  resolves `rWp()` still returns the PREVIOUS clip's frame (or null on the
   *  first clip) — a poller started right after the swap would read the stale
   *  frame or bail on null, which is why video swaps never recolored. */
  const captureAndApplyVideo = (url: string | null, recolor = false): Promise<string | null> => {
    if (url === null) return Promise.resolve(null)
    const snapP = captureVideoSnapshot(url)
    void snapP.then(snap => {
      if (rWpVideo() !== url) return
      setWpVideoSnapshot(snap)
      // Not applyThemeColor(): recolor reuses the button's extractor verbatim.
      if (recolor) void extractBackgroundColor()
      else applyThemeColor()
      syncBg()
    })
    // The captured frame is handed back so callers can reuse it instead of
    // decoding the clip a second time (see the history thumbnail below).
    return snapP
  }

  // ── Profiles / scheme / rotation / schedule ──────────────────────────────────
  let metaRev = 0
  const syncMetaNow = (): void => {
    metaRev++
    bound?.syncMeta(rProfiles(), rRotation(), rSchedule(), rSchemeOverride(), cfg.activeProfile, metaRev, rWallpaperHistory())
  }

  /** Apply an appearance snapshot (a saved profile) to the whole interface:
   *  re-register the skin, re-emit tokens, persist. */
  const applyAppearanceLive = (ap: ProfileAppearance): void => {
    applyAppearance(ap)
    if (rHasColor()) {
      const [h, s, l] = rColor()
      registerCustom(h, s, l)
    } else if (!registerCustom()) {
      // Nothing to assert (no color, auto, no verdict): hand the palette back
      // to the host theme.
      customDispose?.()
      customDispose = null
      clearThemeTokens()
      const snap = ctx.theme.getTheme()
      const fallback = snap.themes.find(t => t.id !== CUSTOM_ID)
      if (fallback !== undefined && snap.preference === CUSTOM_ID) ctx.theme.setTheme(fallback.id)
    }
    applyWp()
  }

  const applyProfileById = (id: string): boolean => {
    const entry = rProfiles().find(p => p.id === id)
    if (entry === undefined) return false
    applyAppearanceLive(entry.config)
    cfg.activeProfile = id
    applyWp()
    // Applying a profile REPLACES the theme color with the one the profile was
    // saved with -- unless 「自动提取主题色」 is on, in which case the current
    // background is the authority and the profile must not leave a stale color
    // behind. Same funnel every other recolor path uses (`extractBackgroundColor`
    // via `applyThemeColor`), never a second copy of the extraction logic.
    // Fired AFTER applyWp so the tokens and wallpaper are already the applied
    // ones when the extractor reads the background. Deliberately NOT awaited:
    // the click must return now, and `extractBackgroundColor` persists its own
    // result when the extraction lands (so the later write wins on color).
    if (rExtractColorOnSwap()) void extractBackgroundColor()
    persistConfig()
    syncMetaNow()
    return true
  }

  // ── Theme-color-follows-wallpaper switch ────────────────────────────────────
  // One decision, shared by every path that swaps in a different picture. The
  // switch is opt-in (default false), so by default a swap keeps the color the
  // user already has — exactly the behaviour every release through v0.4.2 had on
  // the manual paths, while the rotation below has always replaced it. Reading
  // it here (not inside applyThemeColor) keeps boot restore and type switches on
  // their own terms.
  const wantsColorResync = (): boolean => rExtractColorOnSwap()

  /** Switch the theme to image mode against an already-persisted wallpaper.
   *  Shared by the `setWpFromServer` action and the recent-strip restore, so the
   *  two can never diverge (see the original comment on the action). */
  const applyServerWallpaper = (u: string | null, keepFraming = false): void => {
    cfg.backgroundType = 'image'
    // Retain the upload in its own slot so switching to a video never loses it.
    setBgDark(null)
    setWpImageUrl(u)
    // A fresh picture carries no crop, so the slot is cleared by default. A
    // RESTORE passes `keepFraming` because the caller has already put the
    // remembered crop into `cfg.bgState` — clearing it here is what silently
    // discarded a history entry's saved position on every activation.
    if (!keepFraming) setBgState({ ...DEFAULT_CONFIG.bgState })
    if (u === null) {
      // Removing the background clears the stored video as well.
      setWpVideoUrl(null, null)
      void persistVideo(null)
      persistWallpaper(null)
      // Removal must tear the layer down AND persist in the same step, not lean
      // on applyThemeColor's indirect repaint and skip the save. Without the
      // explicit applyWp the cleared state only reached the preview (store url
      // → null) while the wallpaper layer could outlive it — the "thumbnail
      // gone, background still there" report. applyWp is the single full
      // repaint: with both slots null it removes the image AND the video
      // element. saveConfig persists backgroundType='image' + the cleared slots
      // so a reload does not re-read the stale type and restore the old clip.
      applyWp()
      saveConfig()
      syncBg()
      return
    }
    // A fresh upload / URL / activation is a different picture: follow it
    // when the switch is on (removal leaves no picture to follow). Reuses
    // the button's extractor when on; the plain apply otherwise.
    if (wantsColorResync()) void extractBackgroundColor()
    applyThemeColor()
    syncBg()
  }

  /**
   * Pull the recent strip from the host and publish it.
   *
   * The host archives the entry AFTER the upload response has been sent, so the
   * list is not ready the instant the upload resolves. Retry a few times over a
   * short window rather than requiring a restart — this only runs after an
   * upload, so the cost is nil when nothing is happening.
   */
  /**
   * Publish the strip exactly as the host just reported it.
   *
   * The upload responses carry the resulting list (the host records the entry
   * before answering), so this is a plain assignment — no polling, and therefore
   * nothing that can land after a later action and overwrite it with a stale or
   * shuffled order. The host already de-duplicated and put the newest first.
   */
  const setHistory = (list: HistoryEntry[] | undefined): void => {
    if (list === undefined) return
    cfg.wallpaperHistory = list
    syncMetaNow()
  }

  // ── Wallpaper rotation ───────────────────────────────────────────────────────
  /** Extract the theme color once from a freshly activated wallpaper and run
   *  the full adaptation (host skin + editor wheel sync); the caller persists. */
  const adoptWallpaperColor = async (dataUrl: string): Promise<void> => {
    const hsl = await extractWallpaperColor(dataUrl, rBgState())
    // The wallpaper may have been swapped while the image was decoding; a stale
    // pick must not overwrite the new picture's color.
    if (!hsl || rWp() !== dataUrl) return
    cfg.color = hsl
    registerCustom(hsl[0], hsl[1], hsl[2])
    colorRev++
    bound?.syncColor(hslToHsv(hsl[0], hsl[1], hsl[2]), colorRev)
  }

  /** Activate a rotation item: the server copies its bytes into the wallpaper
   *  slot; the client applies the returned serve URL through the normal image
   *  path, then re-extracts the theme color from the new picture so the
   *  palette follows the rotation. */
  const applyRotationIndex = async (idx: number, auto: boolean): Promise<boolean> => {
    const rot = rRotation()
    if (idx < 0 || idx >= rot.items.length) return false
    const r = await rotationActivate(idx)
    // A pool item is EITHER an image or a video, and the server answers with
    // exactly one of the two keys. Testing `wallpaperUrl` alone made every
    // video entry look like a failure: the server had already switched the
    // foreground and recorded the history, but this function bailed out at the
    // guard, so the click appeared to do nothing at all.
    const isVideo = r.ok && r.wallpaperUrl === undefined && r.videoUrl !== undefined
    if (!r.ok || (!isVideo && r.wallpaperUrl === undefined)) {
      console.warn('dsh-any-background: rotation activate failed', r.error)
      return false
    }
    const item = rot.items[idx]
    cfg.rotation = { ...rot, current: idx, lastRotate: auto || rot.lastRotate === null ? new Date().toISOString() : rot.lastRotate }
    // The server already persisted the bytes into the right slot (image or
    // video); mirror setWpFromServer's state switch (bound is not initialized
    // yet here).
    setBgDark(null)
    if (isVideo) {
      // Same three steps `setVideoFromUrl` takes: the type decides the DOM
      // branch, the snapshot is cleared so the capture cannot read the previous
      // clip's frame, and the crop resets because the saved pick describes the
      // old background.
      cfg.backgroundType = 'video'
      cfg.videoBgState = { ...DEFAULT_CONFIG.bgState }
      // Clear the snapshot BEFORE the URL: `rWp()` returns it in video mode, and
      // until the new clip's frame is captured it would otherwise be the
      // PREVIOUS clip's frame -- exactly the stale-reading trap AGENTS §2-J
      // records for video recoloring.
      setWpVideoSnapshot(null)
      // Adopt the identity the server just installed, in the SAME step as the
      // switch. Clearing without adopting left `videoKey` null until the next
      // `read`, so the chips wrote against nothing and the clip came back at the
      // defaults (v0.6.7's symptom). The path is the pool item's own `srcPath`,
      // which the server echoes back as `videoKey`.
      cfg.videoKey = r.videoKey ?? item?.srcPath ?? null
      if (cfg.videoKey === null) settleVideoKey()
      else resetVideoKeySettled()
      setWpVideoUrl(r.videoUrl!, item?.mime ?? null)
      applyWp()
      // Recolor from the NEW clip's own frame. `captureAndApplyVideo` writes the
      // snapshot before extracting, which is the ordering the extractor needs
      // (see AGENTS §2-J); calling `applyThemeColor` here instead would read the
      // stale snapshot.
      captureAndApplyVideo(rWpVideo(), wantsColorResync())
    } else {
      cfg.backgroundType = 'image'
      setWpVideoUrl(null, null)
      setWpImageUrl(r.wallpaperUrl!)
      setBgState({ ...DEFAULT_CONFIG.bgState })
      // The video branch above already calls this; the image branch used not
      // to, and that is exactly why clicking an IMAGE in the pool did nothing
      // visible: every state variable moved (type, url, crop) but nothing ever
      // re-rendered the layer, so the old wallpaper stayed on screen until some
      // other action happened to call applyWp. Videos looked fine, which is what
      // made this read as a video-only problem.
      applyWp()
    }
    // The picture just switched, so any saved pick describes the old wallpaper:
    // extract once from the new one to re-adapt (placement state matches the
    // previous image, so a size mismatch makes the extractor fall back to the
    // whole picture — the desired behavior for a fresh wallpaper).
    //
    // Gated ONLY by the switch, never by `auto`. The previous `auto &&` meant a
    // manual pick (clicking a pool thumbnail, or 「立即切换」) left the theme
    // color on the OLD picture while an automatic step recolored — the exact
    // opposite of "换背景时自动取色". A manual switch is still a background
    // change, so it extracts too. The one case that stays out is a boot
    // restore, which arrives here as `auto` and re-extracts harmlessly.
    if (!isVideo && wantsColorResync() && cfg.backgroundType === 'image') {
      // Capture the URL ONCE and hand it to both the extractor and
      // adoptWallpaperColor: `setWpImageUrl` cache-busts on a module counter that
      // can move on the very next statement, and the adopt guard compares the
      // URL it was given with `rWp()` — a re-read here would make every
      // comparison fail and swallow the color as a stale one.
      const url = rWp()
      if (url !== null) await adoptWallpaperColor(url)
    }
    // A video recolors from its captured frame above; an image recolors here.
    if (!isVideo) applyThemeColor()
    syncBg()
    // A rotation step is a background change, so the host folded it into the
    // recent list before answering; adopt that list in the same step.
    setHistory(r.history)
    saveConfig()
    syncMetaNow()
    return true
  }

  // The cadence math is the shared implementation (`src/shared/rotation.ts`)
  // — the same one the server advances with inside `read`, so the fallback
  // here can never disagree with the server on a day/week boundary.
  const rotationDue = (): boolean => sharedRotationDue(rRotation())

  const pickNextRotationIndex = (): number => sharedPickNext(rRotation())

  const maybeRotate = async (): Promise<void> => {
    if (!rotationDue()) return
    await applyRotationIndex(pickNextRotationIndex(), true)
  }

  // ── Day/night profile schedule ───────────────────────────────────────────────
  const parseHHMM = (s: string): number => {
    const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(s)
    return m === null ? -1 : Number(m[1]) * 60 + Number(m[2])
  }

  const isNightNow = (sc: ScheduleConfig): boolean => {
    const now = new Date()
    const cur = now.getHours() * 60 + now.getMinutes()
    const day = parseHHMM(sc.dayStart)
    const night = parseHHMM(sc.nightStart)
    if (day < 0 || night < 0) return false
    // Normal window (day 07:00 → night 19:00): night wraps midnight.
    if (day <= night) return cur >= night || cur < day
    // Overnight window (e.g. day 22:00 → night 06:00): night is the middle span.
    return cur >= night && cur < day
  }

  // Last known OS dark-mode verdict, so the 30 s tick only repaints on a flip.
  // `null` = not observed yet: the first tick adopts the current value without
  // forcing a rebuild (boot already applied the palette).
  let lastSystemDark: boolean | null = null
  const scheduleTick = (): void => {
    // Rotation re-checks on every tick, not only on reload: an 'hourly'
    // cadence now actually advances while the page stays open. Time-based
    // cadences only — 'reload' advances exactly once per read (the server
    // does it inside `read`; rotationDue is always true for it), so the
    // tick must not drive it or the wallpaper flips every 30 s.
    if (sharedRotationAdvancesLive(rRotation())) void maybeRotate()
    // 'system' scheme: the OS flip must repaint even when no day/night schedule
    // is enabled, so this sits BEFORE the schedule's early return. Re-applying
    // only on an actual change keeps the 30 s tick from rebuilding the palette
    // every time it fires.
    if (rSchemeOverride() === 'system') {
      const want = systemPrefersDark()
      if (want !== lastSystemDark) {
        lastSystemDark = want
        applyThemeColor()
      }
    }
    const sc = rSchedule()
    if (!sc.enabled) return
    // Both steps are optional: `matchMedia?.(…)` alone still throws on the
    // `.matches` read, and this runs inside the boot restore chain and the 30 s
    // schedule timer — a throw here would abort the whole restore (font, skin,
    // wallpaper) and then repeat every tick.
    const night = sc.mode === 'system'
      ? (window.matchMedia?.('(prefers-color-scheme: dark)')?.matches ?? false)
      : isNightNow(sc)
    const want = night ? sc.nightProfile : sc.dayProfile
    if (!want || want === cfg.activeProfile) return
    applyProfileById(want)
  }

  // 4. Wallpaper.
  applyWp(); syncBg()
  // The AppFrame mounts after this apply; watch for it so persisted per-part
  // blurs land as soon as the shell renders.
  watchParts()
  // Load the file-backed theme and re-apply once it lands (defaults are already
  // applied above; the deferred restore below re-asserts too). The server
  // advances a due rotation inside the read itself, so the restored wallpaper
  // is already the new pick and paints from the first apply — no old→new flash.
  void loadPersisted().then(async ({ rotated: serverRotated, firstRun }) => {
    // The sheet mounts in `apply` before the config is read, so its first cut
    // is always the theme-ON one. A config that was saved with the theme OFF
    // has to cut it down here, on the first read — otherwise the settings
    // dialog's layer tokens stay re-scoped to variables that never arrive.
    setStaticStylesEnabled(rThemeEnabled())
    if (firstRun) {
      // Nothing was ever persisted on this machine (no theme-config.json).
      // Write the browser half's full default set straight away and re-read it
      // back once, so the restored appearance genuinely comes from disk rather
      // than from in-memory defaults that exist on no reboot.
      persistConfig()
      await loadPersisted()
      applyWp()
    }
    syncMetaNow()
    // The stored custom font (if any) applies immediately; fontEnabled gates
    // the token override without touching the file.
    applyFontFace(fontServeUrl, cfg.fontEnabled, cfg.fontMime)
    // Re-register the skin with the restored color so UI and theme never diverge.
    if (rHasColor()) {
      const [h, s, l] = rColor()
      registerCustom(h, s, l)
    }
    if (serverRotated) {
      // The wallpaper was swapped server-side while the theme color still
      // describes the previous picture: re-extract once so the palette
      // follows the rotation (same adaptation as a client-side advance).
      // Persist the extracted pick — the disk still holds the old color, and
      // without this every later reload would restore it over the new
      // wallpaper.
      if (cfg.backgroundType === 'image' && rWp()) {
        await adoptWallpaperColor(rWp()!)
        saveConfig()
      }
    } else {
      // Fallback client-side advance (server flag missing / older half), still
      // before the branch restore so the fresh wallpaper is what gets applied.
      await maybeRotate()
    }
    if (cfg.backgroundType === 'video') {
      const v = rWpVideo()
      if (v) {
        // The frame snapshot is not persisted: re-capture it for previews.
        captureAndApplyVideo(v)
        applyWp()
      } else {
        // Stored video missing: fall back to the retained image slot.
        cfg.backgroundType = 'image'
        applyThemeColor()
      }
    } else {
      // Saved pick wins; otherwise extract from the uploaded wallpaper.
      applyThemeColor()
    }
    syncBg()
    scheduleTick()
    if (rHasColor()) { colorRev++; bound?.syncColor(hslToHsv(...rColor()), colorRev) }
  })
  // Schedule cadence: check every 30s (covers fixed-clock switches) and react
  // immediately when the OS scheme flips in 'system' mode.
  const schemeMq = window.matchMedia?.('(prefers-color-scheme: dark)')
  const scheduleTimer = window.setInterval(scheduleTick, 30_000)
  schemeMq?.addEventListener?.('change', scheduleTick)
  ctx.effect(() => () => {
    window.clearInterval(scheduleTimer)
    schemeMq?.removeEventListener?.('change', scheduleTick)
  }, 'dsh-any-background: schedule timer')
  ctx.effect(() => () => { teardownWp() }, 'dsh-any-background: wp cleanup')
  ctx.effect(() => startBetterSidebarWatch(), 'dsh-any-background: better-sidebar watch')
  ctx.effect(() => startThirdPartyWatch(), 'dsh-any-background: third-party scan')
  ctx.effect(() => startHeaderPopoverTagging(), 'dsh-any-background: header popover tagging')
  ctx.effect(() => ctx.on('theme/change', () => {
    // The custom theme's preference lives in memory, so a host adoption can
    // silently reset it; re-assert it while the skin has anything to say (a
    // color, a brightness verdict, or a forced scheme). Guard on registry
    // presence — registerCustom disposes the old skin first, so during that
    // transient the registry lacks CUSTOM_ID.
    if (rHasColor() || rBgDark() !== null || rSchemeOverride() !== 'auto') {
      const snapshot = ctx.theme.getTheme()
      if (snapshot.preference !== CUSTOM_ID && snapshot.themes.some(t => t.id === CUSTOM_ID)) {
        ctx.theme.setTheme(CUSTOM_ID)
      }
    }
    applyWp()
  }), 'dsh-any-background: theme change')
  // Wallpaper placement is computed in absolute viewport pixels, so watch the
  // viewport itself: a fixed inset:0 sentinel's box always equals the viewport,
  // so a ResizeObserver on it catches any viewport change (window resize,
  // monitor moves, panel splitters, zoom); a resolution media query catches
  // DPI-only moves. Re-applies are coalesced to one per animation frame.
  let frame = 0
  const applySoon = (): void => {
    if (frame !== 0) return
    frame = requestAnimationFrame(() => { frame = 0; applyWp() })
  }
  const sentinel = document.createElement('div')
  sentinel.style.cssText = 'position:fixed;inset:0;pointer-events:none;visibility:hidden'
  document.body.append(sentinel)
  const viewportObserver = new ResizeObserver(applySoon)
  viewportObserver.observe(sentinel)
  // A DPI-only move changes no layout box, so the sentinel above misses it;
  // a resolution media query catches it. Optional-chained like the scheme
  // query above: an old WebView without matchMedia must not take down the
  // rest of apply (i18n, section injection, the watchdogs) with a TypeError.
  const dprQuery = window.matchMedia?.(`(resolution: ${window.devicePixelRatio}dppx)`)
  dprQuery?.addEventListener?.('change', applySoon)
  ctx.effect(() => () => {
    viewportObserver.disconnect()
    dprQuery?.removeEventListener?.('change', applySoon)
    sentinel.remove()
  }, 'dsh-any-background: viewport watch')

  // 5. Locale.
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-any-background: i18n')

  // 6. Section injection.
  /** The business face, built once on first use and shared by both surfaces
   *  (the settings section and the better-sidebar page). Memoizing is not just
   *  about cost: the face closes over per-surface state — the font preview blob
   *  URL behind releaseFontPreview — so a second build would give the sidebar
   *  its own preview slot and leak whichever copy never gets released. */
  let themeFace: Omit<ThemeSectionProps, 'useStore'> | null = null
  const buildFace = (): Omit<ThemeSectionProps, 'useStore'> => {
    if (themeFace !== null) return themeFace
    // Both surfaces open long after boot: push the current snapshots so the
    // profiles / rotation / schedule controls render live state, not the
    // store's boot-time defaults.
    syncBg()
    syncMetaNow()
    // Play a picked/imported video instantly from a local object URL while its
    // raw bytes stream to disk in the background — no upload + first-buffer
    // wait after import. The serve URL takes over on the next reload. The
    // upload's outcome is returned so the panel can report a refusal: a video
    // that streams to disk but is refused (oversized) still plays locally and
    // would otherwise look saved.
    const playVideoFromBlob = (blob: Blob, mime: string | null, srcFile: File | null = null): Promise<UploadOutcome> => {
      const localUrl = URL.createObjectURL(blob)
      // A DIFFERENT clip is about to own the slot, and its own identity is only
      // known after the upload lands (the server writes `videoKey`). Until then
      // the key still names the PREVIOUS clip, so a new video would play with
      // the old one's speed and gap — the "settings carried over" symptom.
      // Clearing it makes this clip fall back to the defaults (1x, no gap)
      // immediately, which is also the correct answer for a clip that has never
      // been configured.
      cfg.videoKey = null
      settleVideoKey()
      cfg.backgroundType = 'video'
      cfg.videoBgState = { ...DEFAULT_CONFIG.bgState }
      setWpVideoUrl(localUrl, mime ?? blob.type ?? 'video/mp4')
      applyWp()
      syncBg()
      // A picked / imported clip is a different picture: the capture below
      // recolors from its own frame when the switch is on.
      const snapP = captureAndApplyVideo(rWpVideo(), wantsColorResync())
      // The recent strip needs a thumbnail and (on the desktop shell) the
      // original's path. Both are produced here, before the upload, because
      // the node half has no image decoder and never sees the file path.
      //
      // The thumbnail is derived from the frame we JUST captured for the
      // background preview — not from a second <video> pass. `makeThumb` alone
      // cannot work here (an <img> cannot decode a video, so it yielded '' and
      // every video entry rendered thumbless), and re-decoding the clip just to
      // shrink one frame costs a full seek, which can stall on some decoders.
      const thumbP = snapP
        .then(snap => (snap === null ? null : makeThumb(snap, 96)))
        .then(t => t ?? '')
        .catch(() => '')
      return Promise.all([thumbP, Promise.resolve(filePathOf(srcFile))]).then(([thumb, srcPath]) =>
        uploadVideo(blob, mime ?? blob.type ?? 'video/mp4', srcPath, thumb).then(outcome => {
          if (outcome.ok) {
            // The server has installed this clip under `srcPath`, so that IS its
            // identity: adopt it here rather than leaving `videoKey` null until
            // the next `read` (the v0.6.7 symptom — the chips then had nothing to
            // save against). A browser upload has no path, so it stays on the
            // defaults, which is the honest answer for an unidentifiable clip.
            if (srcPath !== null) { cfg.videoKey = srcPath; resetVideoKeySettled() }
            persistConfig()
            // The response carries the strip's new state (see setHistory).
            setHistory(outcome.history)
          }
          return outcome
        }),
      )
    }
    // ── Custom interface font ────────────────────────────────────────────────
    // The file itself lives in the server-side font slot (see uploadFont); the
    // UI only ever sees GTK's serve URL. A picked file is additionally rendered
    // from a local blob URL so the glyph swap is visible while the bytes are
    // still streaming to disk — that preview is released once the slot takes
    // over (a short delay lets any in-flight glyph load finish against it).
    const FONT_EXT_MIME: Record<string, string> = { woff2: 'font/woff2', woff: 'font/woff', otf: 'font/otf', ttf: 'font/ttf' }
    const fontMimeFromName = (name: string): string => {
      const ext = name.split('.').pop()?.toLowerCase() ?? ''
      return FONT_EXT_MIME[ext] ?? 'font/ttf'
    }
    let fontPreviewUrl: string | null = null
    const releaseFontPreview = (delay: number): void => {
      if (fontPreviewUrl === null) return
      const url = fontPreviewUrl
      fontPreviewUrl = null
      window.setTimeout(() => URL.revokeObjectURL(url), delay)
    }
    /** Point the @font-face at whatever is authoritative right now: the
     *  persisted slot when one exists, otherwise nothing. */
    const applyStoredFont = (): void => {
      applyFontFace(cfg.fontMime !== null ? FONT_SERVE_URL : null, cfg.fontEnabled, cfg.fontMime)
    }

    const [wh, ws, wl] = rColor()
    const [dh, ds, dv] = hslToHsv(wh, ws, wl)
    const built: Omit<ThemeSectionProps, 'useStore'> = {
      t: ctx.locale.bind(NS),
      hue: dh, sat: ds, lit: dv,
      setColor: (nh: number, ns: number, nl: number) => {
        const [sh, ss, sl] = hsvToHsl(nh, ns, nl)
        cfg.color = [sh, ss, sl]
        // Preview UI stays synchronous for instant feedback; the expensive work
        // (theme registration + token writes + persist) is debounced by 80ms.
        if (colorTimerRef.current !== null) window.clearTimeout(colorTimerRef.current)
        colorTimerRef.current = window.setTimeout(() => {
          colorTimerRef.current = null
          registerCustom(sh, ss, sl)
          applyWp()
          saveConfig()
        }, 80)
        // Keep the canonical color in the store so programmatic changes and
        // remounts share one source.
        colorRev++
        bound?.syncColor([nh, ns, nl], colorRev)
      },
      // Server-side set: the wallpaper bytes are ALREADY persisted by the caller
      // (raw upload / URL download / rotation), so this only switches the theme
      // to image mode and points the display at the serve URL. null removes the
      // stored image and video.
      setWpFromServer: (u: string | null, history?: HistoryEntry[]) => {
        // A NEW picture has no crop of its own yet. `bgState` used to survive a
        // swap, so the previous wallpaper's zoom/pan was silently applied to the
        // next one. `applyServerWallpaper` clears the slot unless told to keep
        // it; a history restore goes through `setFromHistory` instead, which
        // pre-loads the remembered crop and passes `keepFraming`.
        applyServerWallpaper(u)
        // An upload's response carries the new strip state; adopt it in the same
        // step as the wallpaper so the two can never disagree on screen.
        if (history !== undefined) setHistory(history)
      },
      setVideo: async (u: Blob | string | null, mime: string | null, srcFile: File | null = null): Promise<UploadOutcome> => {
        setBgDark(null)
        if (u === null) {
          // Removing: clear the stored video and return to the image slot.
          setWpVideoUrl(null, null)
          cfg.backgroundType = 'image'
          void persistVideo(null)
          applyThemeColor()
          syncBg()
          saveConfig()
          return { ok: true }
        }
        if (typeof u !== 'string') {
          // A picked file plays instantly from a local object URL while its raw
          // bytes stream to disk in the background — no upload + buffer wait.
          return playVideoFromBlob(u, mime, srcFile)
        }
        // Legacy data-URL string path: persist, then play from the serve URL.
        const ok = await persistVideo(u)
        const live = ok ? VIDEO_SERVE_URL : u
        // Same reason as `playVideoFromBlob`: this clip has no identity yet, and
        // keeping the previous one would lend it the previous settings.
        cfg.videoKey = null
        settleVideoKey()
        cfg.backgroundType = 'video'
        cfg.videoBgState = { ...DEFAULT_CONFIG.bgState }
        setWpVideoUrl(live, mime ?? null)
        applyWp()
        saveConfig()
        syncBg()
        // A different clip: the capture recolors from its own frame.
        captureAndApplyVideo(rWpVideo(), wantsColorResync())
        return { ok }
      },
      setOps: (ops: PartOpacities) => { cfg.opacities = ops; applyWp(); syncBg(); saveConfig() },
      setBlurs: (blurs: PartBlurs) => { cfg.blurs = blurs; applyWp(); syncBg(); saveConfig() },
      // Optimistic upload: render the picked file from a local blob URL at
      // once, stream the bytes to disk, then swap the @font-face to the
      // persisted slot. A rejected upload rolls the preview back to whatever
      // was stored before (nothing, on a first failure).
      setFont: async (file: File): Promise<UploadOutcome> => {
        releaseFontPreview(0)
        const localUrl = URL.createObjectURL(file)
        fontPreviewUrl = localUrl
        applyFontFace(localUrl, true, fontMimeFromName(file.name))
        const outcome = await uploadFont(file)
        if (!outcome.ok || outcome.mime === undefined) {
          applyStoredFont()
          releaseFontPreview(4000)
          return { ok: false, refusal: outcome.refusal }
        }
        cfg.fontMime = outcome.mime
        cfg.fontEnabled = true
        applyFontFace(FONT_SERVE_URL, true, outcome.mime)
        releaseFontPreview(4000)
        persistConfig()
        return { ok: true }
      },
      removeFont: () => {
        releaseFontPreview(0)
        cfg.fontMime = null
        applyFontFace(null, false, null)
        void rpcRemoveFont()
        persistConfig()
      },
      setFontEnabled: (v: boolean) => {
        cfg.fontEnabled = v
        applyStoredFont()
        persistConfig()
      },
      setSop: (v: number) => { cfg.settingsOpacity = v; applySettingsOverrides(v); saveConfig() },
      setPanelOp: (v: number) => { cfg.panelOpacity = v; applyPanelOverrides(v); saveConfig() },
      // The 「从背景提取主题色」 button: the shared extractor (see
      // `extractBackgroundColor` above).
      extractColor: (): Promise<boolean> => extractBackgroundColor(),
      // Persist the "re-extract on wallpaper swap" switch. A behavior switch,
      // so the write is immediate (no debounce to be cut off) and it never
      // touches ProfileAppearance — restoring a look must not change it.
      setExtractColorOnSwap: (v: boolean): void => {
        cfg.extractColorOnSwap = v
        persistConfig()
      },
      // Master switch. OFF tears the theme down through the same full reset
      // the plugin teardown uses (via applyWp's gate) and hands the host
      // theme preference back to a stock skin; ON re-registers the saved
      // color (if any) and repaints. Persisted at once, not debounced: the
      // state must survive a reload fired right after the click, and the
      // next boot reads it before anything paints.
      setThemeEnabled: (v: boolean): void => {
        cfg.themeEnabled = v
        // The static sheet carries two rules that re-scope host layer tokens
        // with NO fallback (the settings dialog and the trajectory view); with
        // the variables torn down those resolve to nothing and the dialog goes
        // transparent. So the sheet itself has to go when the theme does.
        setStaticStylesEnabled(v)
        if (!v) {
          customDispose?.()
          customDispose = null
          const snap = ctx.theme.getTheme()
          const fallback = snap.themes.find(t => t.id !== CUSTOM_ID)
          if (fallback !== undefined && snap.preference === CUSTOM_ID) ctx.theme.setTheme(fallback.id)
        } else if (rHasColor()) {
          const [h, s, l] = rColor()
          registerCustom(h, s, l)
        }
        applyWp()
        persistConfig()
        syncBg()
      },
      // Download the whole theme as dsh-any-theme.json: the config plus the
      // wallpaper data URL only when it is an uploaded image, and the video
      // bytes copied in as a data URL when a video background is active.
      exportTheme: async () => {
        let videoPayload: string | null = null
        if (cfg.backgroundType === 'video') {
          const vurl = rWpVideo()
          if (vurl) {
            try {
              const blob = await fetch(vurl).then(r => r.blob())
              videoPayload = await blobToDataUrl(blob)
              // The serve route may report a generic Content-Type; pin the
              // recorded MIME so the import detector sees data:video/….
              if (videoPayload && !/^data:video\//.test(videoPayload)) {
                videoPayload = videoPayload.replace(/^data:[^;,]*/, `data:${cfg.videoMime ?? 'video/mp4'}`)
              }
            } catch {
              videoPayload = null
            }
          }
        }
        // The wallpaper is displayed through the serve URL; exports embed the
        // bytes (fetched from that URL) so the file is portable.
        let wallpaperPayload: string | null = null
        if (cfg.backgroundType === 'image') {
          const wurl = rWp()
          if (wurl) {
            if (wurl.startsWith('data:')) {
              wallpaperPayload = wurl
            } else {
              try {
                const blob = await fetch(wurl).then(r => r.blob())
                wallpaperPayload = await blobToDataUrl(blob)
              } catch {
                wallpaperPayload = null
              }
            }
          }
        }
        // v3: the rotation pool travels as bytes too — fetch each image from
        // its serve route and embed it, so an import on another machine
        // rebuilds the pool instead of pointing at files it does not have.
        let pool: RotationPoolEntry[] | undefined
        const rotItems = rRotation().items
        if (rotItems.length > 0) {
          pool = []
          for (const it of rotItems) {
            // A video entry carries no bytes of its own (pointer only), and
            // inlining a 100 MB+ clip into an exported JSON theme is not an
            // option. Its path travels in the config; the pool slot is skipped.
            if (it.file === undefined) continue
            try {
              const blob = await fetch(rotationFileUrl(it.file)).then(r => {
                if (!r.ok) throw new Error(`http ${r.status}`)
                return r.blob()
              })
              pool.push({ file: it.file, thumb: it.thumb, dataUrl: await blobToDataUrl(blob) })
            } catch {
              // One unreadable pool image must not lose the whole export; the
              // import tolerates a pool shorter than the metadata.
              console.warn(`dsh-any-background: export skipped a rotation image (${it.file})`)
            }
          }
          if (pool.length === 0) pool = undefined
        }
        const payload = {
          version: 3,
          exportedAt: new Date().toISOString(),
          config: cfg,
          wallpaper: wallpaperPayload,
          video: videoPayload,
          pool,
        }
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = 'dsh-any-theme.json'
        a.click()
        // Firefox and Safari start the download asynchronously; revoking in the
        // same tick can abort it. releaseFontPreview below already uses this
        // delayed-revoke pattern for the same reason.
        window.setTimeout(() => URL.revokeObjectURL(url), 4000)
      },
      // Import a theme JSON: apply the config to memory, then persist through
      // the same paths as manual edits — config → theme-config.json, wallpaper
      // base64 → wallpaper.jpg (decoded on the node half).
      importTheme: async (file: File): Promise<boolean> => {
        try {
          const data: unknown = JSON.parse(await file.text())
          if (!data || typeof data !== 'object') return false
          const d = data as { version?: number; config?: unknown; wallpaper?: unknown; video?: unknown; pool?: unknown }
          if (typeof d.config !== 'object' || d.config === null) return false
          adoptConfig(d.config)
          if (cfg.backgroundType === 'video') {
            const video = typeof d.video === 'string' && /^data:video\//.test(d.video) ? d.video : null
            if (video !== null) {
              // Decode the embedded data URL to a blob and play it instantly
              // from a local object URL while the bytes stream to disk in the
              // background (the data-URL RPC path stays as the small fallback).
              let blob: Blob | null = null
              try { blob = await fetch(video).then(r => r.blob()) } catch { blob = null }
              if (blob !== null) {
                // Fire and forget: the import's own success/failure is already
                // reported, and the embedded video typically exceeds the upload
                // limit anyway (the same cap that made the fetch path win).
                void playVideoFromBlob(blob, cfg.videoMime)
              } else {
                const ok = await persistVideo(video)
                const live = ok ? VIDEO_SERVE_URL : video
                setWpVideoUrl(live, cfg.videoMime)
                applyWp()
                // The import brought a different clip: the capture recolors
                // from its own frame.
                captureAndApplyVideo(rWpVideo(), wantsColorResync())
              }
            } else {
              // Export lacked the video payload: fall back to no background.
              setWpVideoUrl(null, null)
              void persistVideo(null)
              cfg.backgroundType = 'image'
              setWpImageUrl(null)
              persistWallpaper(null)
              applyThemeColor()
            }
          } else {
            const wallpaper = typeof d.wallpaper === 'string' && /^data:image\//.test(d.wallpaper) ? d.wallpaper : null
            setWpImageUrl(wallpaper)
            persistWallpaper(wallpaper)
            applyThemeColor()
          }
          // v3 payloads carry the rotation pool's bytes: restore them under
          // their exported names so the imported metadata is live here. A v2
          // export could not carry bytes — its pool entries would point at
          // files this machine never got, so those drop to an empty pool
          // rather than dead entries that fail on every activation.
          const poolRaw = d.pool
          if (Array.isArray(poolRaw)) {
            if (poolRaw.length > 0) {
              const r = await rotationRestore(poolRaw as RotationPoolEntry[])
              if (r.ok && r.items) {
                cfg.rotation = { ...cfg.rotation, items: r.items, current: Math.min(cfg.rotation.current, Math.max(0, r.items.length - 1)) }
              } else {
                console.warn('dsh-any-background: rotation pool restore failed', r.error)
              }
            } else if (cfg.rotation.items.length > 0) {
              cfg.rotation = { ...cfg.rotation, items: [], current: 0 }
            }
          } else if ((typeof d.version !== 'number' || d.version < 3) && cfg.rotation.items.length > 0) {
            cfg.rotation = { ...cfg.rotation, items: [], current: 0 }
          }
          persistConfig()
          // The imported file carries profiles / rotation / schedule / scheme
          // too: push them into the meta store or the panels keep rendering the
          // previous lists until the next reload.
          syncMetaNow()
          if (rHasColor()) {
            const [h, s, l] = rColor()
            registerCustom(h, s, l)
          }
          syncBg()
          if (rHasColor()) {
            colorRev++
            bound?.syncColor(hslToHsv(...rColor()), colorRev)
          }
          return true
        } catch {
          return false
        }
      },
      // Save the current appearance as a named profile (oldest dropped at 20).
      saveProfile: (name: string): boolean => {
        const trimmed = name.trim()
        if (!trimmed) return false
        const profiles = [...rProfiles()]
        if (profiles.length >= 20) profiles.shift()
        const id = `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
        profiles.push({ id, name: trimmed.slice(0, 60), createdAt: new Date().toISOString(), config: currentAppearance() })
        cfg.profiles = profiles
        cfg.activeProfile = id
        persistConfig()
        syncMetaNow()
        return true
      },
      applyProfile: (id: string): boolean => applyProfileById(id),
      profileIsDirty: (id: string): boolean => {
        const entry = rProfiles().find(p => p.id === id)
        if (entry === undefined) return false
        // Order-insensitive, key-complete comparison of the SAME bundle the
        // apply button writes. Nested values (`color`) are compared structurally
        // -- a JSON round-trip is enough for these primitives and avoids a
        // hand-written deep equal that would silently miss a new field.
        const now = currentAppearance()
        const shape = (a: ProfileAppearance): string => JSON.stringify([
          a.color, a.opacities, a.blurs, a.settingsOpacity,
          a.wallpaperOpacity, a.blur, a.chatTextOpacity, a.trajectoryOpacity,
          a.panelOpacity, a.producedOpacity, a.headerOpacity, a.headerBarOpacity,
        ])
        return shape(now) !== shape(entry.config)
      },
      updateProfile: (id: string): boolean => {
        const before = rProfiles()
        const entry = before.find(p => p.id === id)
        if (entry === undefined) return false
        // Overwrite the appearance only: the id stays (so it is still the active
        // one) and the name stays (the card's title is not what 「更新」 edits).
        cfg.profiles = before.map(p =>
          p.id === id ? { ...p, config: currentAppearance(), createdAt: new Date().toISOString() } : p)
        cfg.activeProfile = id
        persistConfig()
        syncMetaNow()
        return true
      },
      renameProfile: (id: string, name: string): boolean => {
        const trimmed = name.trim()
        if (!trimmed) return false
        const before = rProfiles()
        if (!before.some(p => p.id === id)) return false
        cfg.profiles = before.map(p => (p.id === id ? { ...p, name: trimmed.slice(0, 60) } : p))
        persistConfig()
        syncMetaNow()
        return true
      },
      duplicateProfile: (id: string): boolean => {
        const before = rProfiles()
        const src = before.find(p => p.id === id)
        if (!src) return false
        const profiles = [...before]
        if (profiles.length >= 20) profiles.shift()
        const nid = `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
        profiles.push({ ...src, id: nid, name: `${src.name} (2)`.slice(0, 60), createdAt: new Date().toISOString() })
        cfg.profiles = profiles
        persistConfig()
        syncMetaNow()
        return true
      },
      deleteProfile: (id: string): boolean => {
        const before = rProfiles()
        if (!before.some(p => p.id === id)) return false
        cfg.profiles = before.filter(p => p.id !== id)
        if (cfg.activeProfile === id) cfg.activeProfile = null
        // Clear schedule references so the tick never targets a dead id.
        const sc = rSchedule()
        if (sc.dayProfile === id || sc.nightProfile === id) {
          cfg.schedule = {
            ...sc,
            dayProfile: sc.dayProfile === id ? null : sc.dayProfile,
            nightProfile: sc.nightProfile === id ? null : sc.nightProfile,
          }
        }
        persistConfig()
        syncMetaNow()
        return true
      },
      setSchemeOverride: (v: SchemeOverride): void => {
        cfg.schemeOverride = v
        // Re-register the skin in every case: with a color the palette follows
        // the forced direction; without one a neutral palette is registered so
        // the host presenter flips the fonts too.
        registerCustom()
        applyWp()
        saveConfig()
        syncMetaNow()
      },
      setSchedule: (patch: Partial<ScheduleConfig>): void => {
        cfg.schedule = { ...rSchedule(), ...patch }
        if (patch.enabled === true) scheduleTick()
        persistConfig()
        syncMetaNow()
      },
      setRotation: (patch: Partial<Pick<typeof cfg.rotation, 'enabled' | 'mode' | 'interval'>>): void => {
        cfg.rotation = { ...rRotation(), ...patch }
        if (patch.enabled === true) void maybeRotate()
        persistConfig()
        syncMetaNow()
      },
      // Re-install a recent wallpaper. The host does the file work (image: copy
      // the archived copy; video: copy the original in from its path), then
      // this applies the result like any other server-side swap: switch type,
      // point the display at the serve URL, repaint.
      commitFraming: async (kind: 'image' | 'video', st: { zoom: number; x: number; y: number; iw: number; ih: number }): Promise<void> => {
        // Local first so the preview updates instantly, then let the host own
        // the persisted truth (slot + the history entry's stored crop).
        if (kind === 'video') cfg.videoBgState = st
        else cfg.bgState = st
        applyWp()
        saveConfig()
        const r = await rpcSetFraming(kind, st)
        setHistory(r.history)
      },
      setFromHistory: async (index: number): Promise<boolean> => {
        const r = await rpcSetFromHistory(index)
        if (!r.ok) return false
        if (r.videoUrl) {
          setBgDark(null)
          cfg.backgroundType = 'video'
          // The host restored this clip's committed crop and returned it; adopt
          // it BEFORE applying so the first paint is already framed. Resetting
          // to the default here is what made a remembered position vanish.
          cfg.videoBgState = r.bgState !== undefined ? { ...r.bgState } : { ...DEFAULT_CONFIG.bgState }
          // The server installed this clip and returns its path as `videoKey`;
          // adopt it now so the first apply already uses THIS clip's speed and
          // the chips below write against the right entry.
          cfg.videoKey = r.videoKey ?? null
          if (cfg.videoKey === null) settleVideoKey()
          else resetVideoKeySettled()
          // The slot file changed under a fixed URL: rev it so <video> reloads.
          setWpVideoUrl(r.videoUrl, cfg.videoMime ?? null)
          applyWp()
          syncBg()
          captureAndApplyVideo(rWpVideo(), wantsColorResync())
          // Restoring a tile is a USE: the host re-stamped it to the head and
          // returned the new order, which this render is still displaying the
          // old version of.
          setHistory(r.history)
          saveConfig()
          return true
        }
        // The host cleared the video slot, so the image owns the foreground.
        setWpVideoUrl(null, null)
        // Same as above for images: take the restored crop first, so the
        // "a new picture has no crop" reset inside setWpFromServer does not
        // throw away the position the user saved for this one.
        if (r.bgState !== undefined) cfg.bgState = { ...r.bgState }
        applyServerWallpaper(r.wallpaperUrl ?? null, r.bgState !== undefined)
        setHistory(r.history)
        saveConfig()
        return true
      },
      historyMissing: (): Promise<number[]> => rpcHistoryLiveness(),
      addRotationItems: async (files: File[]): Promise<boolean> => {
        let added = false
        for (const f of files) {
          // Two storage strategies, chosen by kind exactly like the history
          // strip: an image is copied into the pool, a video is stored by
          // POINTER because the pool holds 30 items and a video is 100 MB+.
          // A pointer needs the real path, which only the desktop shell can
          // supply -- without it the file is skipped rather than half-added.
          if (f.type.startsWith('video/')) {
            const path = filePathOf(f)
            // No path bridge (browser build) = no pointer to store. Skip the
            // file rather than adding a pool entry that can never activate.
            if (path === null) continue
            // The host has no image decoder, so the tile picture has to come
            // from here: decode one frame of the clip and shrink it. The blob
            // URL is revoked in `finally` -- a 100 MB+ clip held alive would
            // keep its bytes pinned in the renderer.
            const objUrl = URL.createObjectURL(f)
            let thumb = ''
            try {
              const snap = await captureVideoSnapshot(objUrl)
              if (snap !== null) thumb = (await makeThumb(snap, 96)) ?? ''
            } catch { /* tile stays unillustrated */ } finally {
              URL.revokeObjectURL(objUrl)
            }
            const r = await rotationAddVideo(path, thumb, f.type)
            if (r.ok && r.items !== undefined) {
              cfg.rotation = { ...rRotation(), items: r.items as RotationItem[] }
              added = true
            }
            continue
          }
          if (!f.type.startsWith('image/')) continue
          const dataUrl = await readImgAsync(f)
          if (!dataUrl) continue
          const thumb = await makeThumb(dataUrl)
          const r = await rotationAdd(dataUrl, thumb ?? '')
          if (r.ok && r.items !== undefined) {
            cfg.rotation = { ...rRotation(), items: r.items as RotationItem[] }
            added = true
          }
        }
        if (added) {
          // Server already wrote the items into its config copy; re-persist so
          // the client's full config (meta included) stays authoritative.
          persistConfig()
          syncMetaNow()
          syncBg()
        }
        return added
      },
      removeRotationItem: async (index: number): Promise<boolean> => {
        const r = await rotationRemove(index)
        if (!r.ok || r.items === undefined) return false
        const rot = rRotation()
        cfg.rotation = {
          ...rot,
          items: r.items as RotationItem[],
          current: Math.max(0, Math.min(rot.current >= index ? rot.current - 1 : rot.current, Math.max(0, r.items.length - 1))),
        }
        persistConfig()
        syncMetaNow()
        return true
      },
      removeWallpaperHistory: async (index: number): Promise<boolean> => {
        const r = await rpcRemoveWallpaperHistory(index)
        // The response carries the list the removal left behind — no second
        // round-trip, and no window in which the strip shows a stale order.
        setHistory(r.history)
        return r.ok
      },
      rotateNow: async (): Promise<boolean> => {
        if (rRotation().items.length === 0) return false
        return applyRotationIndex(pickNextRotationIndex(), true)
      },
      // Clicking a pool thumbnail: install that exact item instead of advancing
      // the cursor. `auto` is false because a manual pick is not a scheduled
      // rotation — it must not consume the shuffle sequence.
      activateRotationItem: async (index: number): Promise<boolean> => applyRotationIndex(index, false),
      // Network video URL: the server streams it into the video slot; the
      // client switches to video mode and plays from the serve URL, then
      // captures the preview frame through the same path as local uploads.
      setVideoFromUrl: async (url: string): Promise<boolean> => {
        const r = await rpcSetVideoFromUrl(url)
        if (!r.ok || !r.mime) {
          console.warn('dsh-any-background: video url fetch failed', r.error)
          return false
        }
        setBgDark(null)
        cfg.backgroundType = 'video'
        cfg.videoBgState = { ...DEFAULT_CONFIG.bgState }
        setWpVideoUrl(VIDEO_SERVE_URL, r.mime)
        applyWp()
        saveConfig()
        syncBg()
        // A different clip: the capture recolors from its own frame.
        captureAndApplyVideo(rWpVideo(), wantsColorResync())
        return true
      },
    }
    themeFace = built
    return built
  }
  // The settings slot's inject face: it still owns binding the actions the host
  // hands over (the very actions of the shared instance), then returns the shared
  // face so both surfaces read one instance of it.
  const sectionInject = (actions: BoundActions): Omit<ThemeSectionProps, 'useStore'> => {
    bound = actions
    return buildFace()
  }
  if (store === null) {
    // No host store module (see runtime.ts): the section needs one to bind its
    // props, so register nothing. The theme/wallpaper half above still works.
    console.error('dsh-any-background: settings panel disabled on this host (no store module)')
  } else {
    // `order` drives the settings nav position (the host sorts ascending with
    // `a.order - b.order`). Host built-ins occupy -10 (account) / 0 (general) /
    // 10 (models) / 15 (plugins) / 20 (agent preset), so sitting one step below
    // the first of them puts this section at the top while leaving the built-in
    // ladder untouched.
    ctx.slots.inject('settings.section', () => ctx.slots.register({
      name: 'settings.section', id: 'dsh-any-background', order: -15,
      label: () => ctx.locale.bind(NS)('nav'),
      locale: NS, store, inject: sectionInject,
    }, ThemeSection as any))
  }

  // 6.1. Sidebar pages: the same five pages, registered twice by surface —
  // as a better-sidebar tab when that plugin is installed, and as a native
  // right-Sidebar tab ("主题" card on the official Sidebar's guide page) when
  // it is not. Both are runtime-optional — see the modules for how each
  // service is resolved without importing it. `storeInstance` (not the
  // declaration) is what either page's selector hook has to bind.
  registerThemeSidebarTab(ctx, { face: buildFace, store: storeInstance })
  registerNativeSidebarTab(ctx, { face: buildFace, store: storeInstance })

  // 6.5. Settings-nav icon. Two shapes, because the host gained a real hook for
  // this at 0.3.0:
  //   · `settings.section.icon` — the shell renders a section's glyph inside
  //     its own icon cell, addressed by the section id, so the plugin declares
  //     it and never touches host DOM. `slots.inject` runs the callback only
  //     once that slot is DECLARED, so on older hosts this is a no-op rather
  //     than a throw (registering into an undeclared slot throws).
  //   · hosts without the slot — patch the mounted nav cell in place, as before.
  // The `register` is guarded all the same: a declared slot can still refuse an
  // entry (a duplicate id), and `inject` rethrows a callback failure
  // synchronously — an unguarded throw here would abort the rest of `apply`,
  // the deferred boot restore included.
  ctx.slots.inject('settings.section.icon', () => {
    try {
      return ctx.slots.register({ name: 'settings.section.icon', id: 'dsh-any-background' }, SunIcon as any)
    } catch {
      return () => {}
    }
  })
  // Fallback patch: find the cell whose label matches this section's nav text
  // and swap its svg for the sun glyph. The label is NOT necessarily the cell's
  // first span any more — from 0.3.0 the cell is
  // `<span class=navIcon>{icon}</span><span class=navLabel>{label}</span>`, so
  // `querySelector('span')` matched the icon span (empty text) and the patch
  // silently stopped firing: the nav entry fell back to the settings gear.
  const navLabel = (): string => ctx.locale.bind(NS)('nav')
  const applyNavIcon = (): void => {
    // SETTINGS_PANEL_SEL rather than the ARIA shape: a confirm dialog is an
    // aria-modal dialog with a labelledby too, and document order decides which one
    // a loose query returns — so the glyph would go missing whenever that dialog
    // happens to precede a re-mounted settings panel. Same anchor as the styles.
    const panel = document.querySelector<HTMLElement>(SETTINGS_PANEL_SEL)
    const nav = panel?.querySelector('nav')
    if (!nav) return
    const target = navLabel()
    for (const cell of Array.from(nav.querySelectorAll('button'))) {
      // Any span, not the first: the icon span carries no text.
      const labelled = Array.from(cell.querySelectorAll('span')).some(s => s.textContent?.trim() === target)
      if (!labelled) continue
      // The slot already rendered our glyph here (SunIcon carries the marker).
      if (cell.querySelector('svg[data-dsh-any-icon]') !== null) return
      const svg = cell.querySelector('svg')
      if (svg && svg.dataset.dshAnyIcon !== '1') {
        const sun = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
        sun.setAttribute('width', '16')
        sun.setAttribute('height', '16')
        sun.setAttribute('viewBox', '0 0 16 16')
        sun.setAttribute('fill', 'none')
        sun.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
        sun.dataset.dshAnyIcon = '1'
        sun.innerHTML = SUN_PATHS
        svg.replaceWith(sun)
      }
      return
    }
  }
  let disposeNavWatch: (() => void) | null = null
  const watchNavIcon = (): void => {
    if (disposeNavWatch !== null || typeof MutationObserver === 'undefined') return
    // The shared body observer (dom-watch) — see that module for why there is
    // only one.
    disposeNavWatch = watchDom(records => {
      // React only when the settings panel (or its nav) is (re)created, so
      // chat-content mutations don't trigger a scan.
      const relevant = records.some(r => {
        for (const n of r.addedNodes) {
          if (n.nodeType !== 1) continue
          const el = n as Element
          if (el.matches?.(SETTINGS_PANEL_SEL) || el.querySelector?.(SETTINGS_PANEL_SEL)) return true
        }
        return false
      })
      if (relevant) applyNavIcon()
    })
    applyNavIcon()
  }
  watchNavIcon()
  ctx.effect(() => () => { disposeNavWatch?.(); disposeNavWatch = null }, 'dsh-any-background: nav icon watch')

  // 7. Deferred boot restore: the theme service and the host settings scope
  // settle asynchronously after this apply, so the synchronous restore can be
  // observed mid-flight — a late host adoption resets the preference, or the
  // presenter re-applies over our overrides. Re-running the saved-color and
  // wallpaper restore a few ticks later guarantees the saved records land.
  const restoreSaved = (): void => {
    if (rHasColor()) {
      const snapshot = ctx.theme.getTheme()
      if (!snapshot.themes.some(t => t.id === CUSTOM_ID)) {
        // Theme missing (host adoption dropped it): re-register + activate.
        const [h, s, l] = rColor()
        registerCustom(h, s, l)
      } else if (snapshot.preference !== CUSTOM_ID) {
        // Theme present but inactive: just re-assert the preference. Calling
        // registerCustom here would dispose + re-create the skin, flashing the
        // interface back to the system theme for a frame on every boot.
        ctx.theme.setTheme(CUSTOM_ID)
      }
    }
    applyWp()
  }
  const restoreTimers = [300, 1500].map(delay => window.setTimeout(restoreSaved, delay))
  ctx.effect(() => () => { restoreTimers.forEach(id => window.clearTimeout(id)) }, 'dsh-any-background: boot restore')

  // 8. Theme watchdog: the theme service keeps only built-in preferences in
  // memory, so ANY host-scope adoption can silently drop the custom theme —
  // reverting the label colors (white/black) and the inner surfaces to the
  // system palette. While the skin has anything to say (a color, a brightness
  // verdict, or a forced scheme), re-register and re-assert the custom theme
  // on a slow interval so the theme state always matches it, independent of
  // which event resets it.
  const watchdogId = window.setInterval(() => {
    if (!rHasColor() && rBgDark() === null && rSchemeOverride() === 'auto') return
    const snapshot = ctx.theme.getTheme()
    let changed = false
    if (!snapshot.themes.some(t => t.id === CUSTOM_ID)) {
      registerCustom()
      changed = true
    } else if (snapshot.preference !== CUSTOM_ID) {
      ctx.theme.setTheme(CUSTOM_ID)
      changed = true
    }
    if (changed) applyWp()
  }, 1000)
  ctx.effect(() => () => { window.clearInterval(watchdogId) }, 'dsh-any-background: theme watchdog')

  // 8.5. Theme-reset watchdog: counter the host re-asserting its own light
  // :root/body scheme after startup (refresh, cold load, settings adoption),
  // which would paint a frame of white surfaces.
  const disposeThemeResets = watchThemeResets()
  ctx.effect(() => () => { disposeThemeResets() }, 'dsh-any-background: theme resets watch')

  // 9. Flush any pending debounced config write when the page is hidden or
  // closed, so the last slider position is never lost to the debounce window.
  const onPageHide = (): void => flushSave()
  window.addEventListener('pagehide', onPageHide)
  ctx.effect(() => () => window.removeEventListener('pagehide', onPageHide), 'dsh-any-background: pagehide flush')
}
