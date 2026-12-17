/**
 * Node half of dsh-any-background: file-backed theme persistence.
 *
 * Owns the `~/.dsh/.dsh-any-background-data/` store and exposes a small RPC
 * surface on the dedicated `/dsh-any-background` channel (never the shared
 * `/api`, so slash commands stay intact).
 *
 *   theme-config.json   settings
 *   wallpaper.jpg       background image
 *   wallpaper.<ext>     background video, named by MIME (mp4/webm/ogv/mov/mkv);
 *                       played over HTTP route /dsh-any-background/video and
 *                       uploaded to /dsh-any-background/video/upload as raw
 *                       bytes — never base64 through the RPC channel.
 */
import { access, copyFile, mkdir, open, readdir, readFile, writeFile, rm, rename, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { Readable } from 'node:stream'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { resolveHostInfo, type HostInfo } from './host-compat/detect'
import { UNKNOWN_HOST_INFO } from './host-compat/channel'
import { rotationDue, pickNextRotationIndex, TIME_INTERVALS } from './shared/rotation'
import type { RotationInterval } from './shared/rotation'

export const name = 'dsh-any-background'
// Only the services the plugin cannot run without. `profileContext` is NOT
// here: cordis starts a plugin only once EVERY injected service exists
// ("pending (waiting for service: …)" — measured on a launcher profile that
// registers none), so listing an optional service would park the whole plugin
// forever on hosts that do not provide it. It is read inside a nested
// `ctx.inject(['profileContext'], …)` instead (see `readInstallAnchor`), where
// the callback simply never runs without the service.
export const inject = ['connection', 'webServer']

const DATA_DIR = '.dsh-any-background-data'
const CONFIG_FILE = 'theme-config.json'
const WALLPAPER_FILE = 'wallpaper.jpg'
// Rotation pool: each candidate wallpaper lives here as its own file; the
// config index stores { file, thumb } entries pointing into this directory.
const ROTATION_DIR = 'rotation'
const VIDEO_ROUTE = '/dsh-any-background/video'
const UPLOAD_ROUTE = '/dsh-any-background/video/upload'
const WALLPAPER_ROUTE = '/dsh-any-background/wallpaper'
const WALLPAPER_UPLOAD_ROUTE = '/dsh-any-background/wallpaper/upload'
const FONT_ROUTE = '/dsh-any-background/font'
const FONT_UPLOAD_ROUTE = '/dsh-any-background/font/upload'
/** Serves one rotation-pool image by name (the export path fetches these). */
const ROTATION_FILE_ROUTE = '/dsh-any-background/rotation/file'
const UPLOAD_TMP = 'wallpaper.upload.tmp'
const VIDEO_UPLOAD_TMP = 'video.upload.tmp'
const FONT_UPLOAD_TMP = 'font.upload.tmp'
const VIDEO_DOWNLOAD_TMP = 'video.download.tmp'
const WALLPAPER_UPLOAD_MAX = 100 * 1024 * 1024
const VIDEO_UPLOAD_MAX = 2 * 1024 * 1024 * 1024
// CJK font files routinely reach tens of MB; the cap only guards the drive.
const FONT_UPLOAD_MAX = 100 * 1024 * 1024
// Network-URL wallpaper fetch: cap the download and time it out so a bad link
// can't stall the UI or fill the drive. The video variant streams (never
// buffered whole) with its own, larger caps.
const WALLPAPER_FETCH_MAX = 25 * 1024 * 1024
const WALLPAPER_FETCH_TIMEOUT = 20_000
const VIDEO_FETCH_MAX = 2 * 1024 * 1024 * 1024
const VIDEO_FETCH_TIMEOUT = 60_000
// Once streaming, a hard total-time budget would reject a 2 GB download on
// slower links; watch for inactivity instead (no bytes for this long = dead).
const VIDEO_FETCH_IDLE_TIMEOUT = 60_000

function videoFileName(mime: string | null): string {
  switch (mime) {
    case 'video/mp4': return 'wallpaper.mp4'
    case 'video/webm': return 'wallpaper.webm'
    case 'video/ogg': return 'wallpaper.ogv'
    case 'video/quicktime': return 'wallpaper.mov'
    case 'video/x-matroska': return 'wallpaper.mkv'
    default: return 'wallpaper.video'
  }
}
const VIDEO_CANDIDATES = ['wallpaper.mp4', 'wallpaper.webm', 'wallpaper.ogv', 'wallpaper.mov', 'wallpaper.mkv', 'wallpaper.video']

/** Reverse of videoFileName for the stray-adoption path below: a config that
 *  lost videoMime would otherwise serve the stored file as
 *  application/octet-stream, which no <video> element plays. The legacy
 *  extensionless name keeps null — its container is unknowable from the name. */
function mimeForVideoFile(name: string): string | null {
  switch (name) {
    case 'wallpaper.mp4': return 'video/mp4'
    case 'wallpaper.webm': return 'video/webm'
    case 'wallpaper.ogv': return 'video/ogg'
    case 'wallpaper.mov': return 'video/quicktime'
    case 'wallpaper.mkv': return 'video/x-matroska'
    default: return null
  }
}

/** Font slot: one font owns the slot, named by format like the video slot. */
function fontFileName(mime: string | null): string {
  switch (mime) {
    case 'font/woff2': return 'font.woff2'
    case 'font/woff': return 'font.woff'
    case 'font/otf': return 'font.otf'
    case 'font/ttf': return 'font.ttf'
    default: return 'font.ttf'
  }
}
const FONT_CANDIDATES = ['font.woff2', 'font.woff', 'font.otf', 'font.ttf']

/** Sniff a font's container format from its leading magic bytes (null when the
 *  bytes are not a recognized font — uploads are rejected rather than stored). */
function sniffFontMime(buf: Buffer): string | null {
  if (buf.length >= 4 && buf[0] === 0x77 && buf[1] === 0x4f && buf[2] === 0x46 && buf[3] === 0x32) return 'font/woff2' // 'wOF2'
  if (buf.length >= 4 && buf[0] === 0x77 && buf[1] === 0x4f && buf[2] === 0x46 && buf[3] === 0x46) return 'font/woff' // 'wOFF'
  if (buf.length >= 4 && buf[0] === 0x4f && buf[1] === 0x54 && buf[2] === 0x54 && buf[3] === 0x4f) return 'font/otf' // 'OTTO'
  if (buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x01 && buf[2] === 0x00 && buf[3] === 0x00) return 'font/ttf'
  return null
}

interface BgState {
  zoom: number; x: number; y: number; iw: number; ih: number
}
interface PartOpacities {
  bg: number; sidebar: number; card: number; input: number
}
interface PartBlurs {
  bg: number; sidebar: number; card: number; settings: number; chat: number; trajectory: number; input: number; panel: number; produced: number; header: number; headerBar: number
}
/** The two media a background can be. The procedural kinds (`mesh` / `shader` /
 *  `pattern`) were removed in v0.6.9; a config still naming one normalizes to
 *  `image` (see `normalizeConfig`). */
type BackgroundType = 'image' | 'video'
type BgMode = 'fit' | 'fill' | 'stretch' | 'tile' | 'center'
type SchemeOverride = 'auto' | 'light' | 'dark' | 'system'

/** Appearance-only snapshot a saved profile restores (wallpaper files are
 *  machine-local and deliberately excluded). */
interface ProfileAppearance {
  color: [number, number, number] | null
  opacities: PartOpacities
  blurs: PartBlurs
  settingsOpacity: number
  wallpaperOpacity: number
  blur: number
  chatTextOpacity: number
  trajectoryOpacity: number
  panelOpacity: number
  producedOpacity: number
  headerOpacity: number
  headerBarOpacity: number
}
interface ProfileEntry { id: string; name: string; createdAt: string; config: ProfileAppearance }
/** One pool entry. Exactly one of the two pointers is set, mirroring the
 *  "recently used" strip: images are COPIED into `rotation/` (`file`), videos
 *  keep only the absolute original path (`srcPath`).
 *
 *  Videos must never be copied: the pool holds up to 30 items and a video is
 *  100 MB+, so copying would turn one pool into gigabytes of duplicated media
 *  for no benefit -- the original already lives on this machine. The trade-off
 *  is the same one the history strip accepted: a video entry whose original was
 *  moved or deleted is dead, and the UI greys it out instead of offering a
 *  click that fails. */
interface RotationItem { file?: string; srcPath?: string; mime?: string; thumb: string }
/** One recently used wallpaper. Exactly one of `file` (a full copy under
 *  `history/`, images) and `srcPath` (an absolute original path, videos) is
 *  set: the two pointer kinds need different restore paths and different
 *  liveness checks. `thumb` is a small inline JPEG data URL for the strip. */
interface HistoryEntry {
  kind: 'image' | 'video'
  thumb: string
  file?: string
  srcPath?: string
  mime?: string
  /** Identity of the SOURCE the user picked, used to de-duplicate the strip.
   *  Desktop shell only (`__DSH_HOST_PATHS__.pathFor`): the browser never
   *  reveals a picked file's path, so on the web build this stays undefined and
   *  every upload is treated as new. For images this is the ORIGINAL path the
   *  file was uploaded from (the archived copy under `history/` has a random
   *  name and cannot identify it); for videos it is the same path `srcPath`
   *  already holds, so videos match on that and leave this unset. */
  origin?: string
  /** The framing committed in the editor at the moment this entry was used
   *  (zoom/pan plus the source's intrinsic size). Restoring the tile restores
   *  the crop too — without it, going back to a wallpaper silently threw away
   *  the position the user had picked for it, which is what "记住编辑后的位置"
   *  means. Absent on entries recorded before this field existed, and on
   *  videos (whose framing lives in `videoBgState`; see `handleHistorySet`). */
  bgState?: BgState
  at: number
}
interface RotationConfig {
  enabled: boolean
  mode: 'shuffle' | 'order'
  interval: RotationInterval
  current: number
  items: RotationItem[]
  lastRotate: string | null
}
interface ScheduleConfig {
  enabled: boolean
  mode: 'time' | 'system'
  dayProfile: string | null
  nightProfile: string | null
  dayStart: string
  nightStart: string
}

/** One clip's playback settings. All three are stored so a clip keeps its own
 *  rhythm without a global switch having to be consistent across the pool. */
interface VideoPref {
  rate: number
  /** Hold the last frame this long before restarting (ms). */
  gapMs: number
  /** Freeze on the last frame instead of repeating; overrides `gapMs`. */
  freeze: boolean
}

/** A clip with no saved settings plays at 1x and loops with NO gap, which is the
 *  `<video loop>` behaviour — what every user had before these settings existed,
 *  and therefore the least surprising default. */
const DEFAULT_VIDEO_PREF: VideoPref = { rate: 1, gapMs: 0, freeze: false }
const MAX_VIDEO_PREFS = 60

interface ThemeConfig {
  /** Saved HSL theme color; null means "use the system theme". */
  color: [number, number, number] | null
  opacities: PartOpacities
  blurs: PartBlurs
  settingsOpacity: number
  wallpaperOpacity: number
  blur: number
  bgState: BgState
  videoBgState: BgState
  backgroundType: BackgroundType
  bgMode: BgMode
  videoMime: string | null
  /** Per-clip playback settings, keyed by the clip's SOURCE path.
   *
   *  Keyed by path rather than by the slot or by index because the same clip
   *  arrives through several doors — uploaded, activated from the rotation pool,
   *  restored from the recent strip — and each of them ends with the same bytes
   *  in `wallpaper.mp4`. Path identity means "this file remembers its own speed",
   *  so a clip picked from the pool keeps the settings it had when uploaded.
   *  A clip with no entry uses `DEFAULT_VIDEO_PREF`. */
  videoPrefs: Record<string, VideoPref>
  /** Source path of the video currently in the slot; keys into `videoPrefs`.
   *  Null for a clip with no known path (web upload), which therefore always
   *  uses the default and cannot be remembered — the browser never reveals it. */
  videoKey: string | null
  /** MIME of the persisted custom font (null when none stored). */
  fontMime: string | null
  /** Whether the stored custom font is applied to the interface. */
  fontEnabled: boolean
  chatTextOpacity: number
  trajectoryOpacity: number
  /** Opacity of the dsh-better-sidebar workbench panel. */
  panelOpacity: number
  /** Opacity of produced/artifact surfaces (code blocks + highlight chips). */
  producedOpacity: number
  /** Opacity of the header popovers (Agent Team panel + job list). */
  headerOpacity: number
  /** Opacity of the session header bar (the「标题栏」part). */
  headerBarOpacity: number
  /** Who owns the desktop caption strip's chrome ink: 'auto' | 'theme' | 'white' |
   *  'black'. The host half only stores and whitelists it (an unlisted key is dropped
   *  at write time, which is exactly how「标题栏」lost its settings in 0.3.7); the
   *  browser half reads it through `rCaptionInk`. */
  captionInk: string
  /** Whether the third-party compatibility pins stay active (see the browser half's
   *  `third-party.ts`): a surface that fills from a token this plugin fades — another
   *  plugin's, not the host's — gets pinned back to a legible density. Like
   *  `fontEnabled`, this is a behavior switch rather than an appearance value, so it is
   *  deliberately NOT in `ProfileAppearance`: applying a look must not silently change
   *  how a third-party plugin renders. */
  protectThirdParty: boolean
  /** Whether swapping the wallpaper (manual pick / URL / video / an automatic
   *  rotation step) re-extracts the theme color from the new picture. A behavior
   *  switch like `fontEnabled` and `protectThirdParty`, so it is deliberately
   *  NOT part of `ProfileAppearance` —restoring a look must not change whether
   *  the color follows the background. Defaults to false: before v0.4.3 a swap
   *  never replaced a color the user already had (except inside the rotation),
   *  and enabling this by default would silently start overriding hand-picked
   *  colors on upgrade. */
  extractColorOnSwap: boolean
  /** Master switch: false tears the whole theme down (wallpaper, tokens, every
   *  per-surface override) and hands the host back its own look, while the
   *  settings page stays registered so the user can turn it back on. Before
   *  this the only way to get the stock UI back was disabling the plugin on the
   *  Plugins page, which also hid the settings page. A behavior switch like
   *  `fontEnabled`, so it is NOT part of `ProfileAppearance`: restoring a saved
   *  look must not silently re-enable a theme the user switched off. */
  themeEnabled: boolean
  /** Recently used wallpapers: a small inline thumbnail plus a POINTER back to
   *  the original, so the strip costs kilobytes instead of one full copy per
   *  entry. Two pointer kinds, because the two media differ in size:
   *  · images keep a full `file` copy under `history/` (a few hundred KB, and
   *    it survives the original being moved or deleted);
   *  · videos keep only `srcPath`, the absolute path the desktop shell handed
   *    over — a 100 MB+ video is never duplicated. `srcPath` is desktop-only
   *    (a browser never exposes a file path), so no video entry is recorded on
   *    the web build. Newest first; capped at HISTORY_MAX. */
  wallpaperHistory: HistoryEntry[]
  /** Saved appearance profiles (name + appearance snapshot). */
  profiles: ProfileEntry[]
  /** Wallpaper rotation pool + cadence. */
  rotation: RotationConfig
  /** Day/night profile auto-switch schedule. */
  schedule: ScheduleConfig
  /** Forced interface scheme ('auto' derives from the color's lightness). */
  schemeOverride: SchemeOverride
  /** Id of the profile last applied (drives schedule no-op detection). */
  activeProfile: string | null
}

// The persisted config shape is declared twice — once here and once in the
// browser half. Exported so tests can assert the two halves declare exactly the
// same keys: a field declared on only one side is dropped by this sanitizer,
// which is precisely how v0.2.8 and v0.2.9 each lost a setting.
export const DEFAULT_CONFIG: ThemeConfig = {
  // Mirror of the browser half's DEFAULT_CONFIG. The v0.2.8 lesson: any
  // default that exists on only one side silently reverts to THIS side's
  // value on the next write, which is exactly how a slider ends up looking
  // like it "saved" and then lost the value.
  color: null,
  opacities: { bg: 0, sidebar: 0.5, card: 0.5, input: 0.5 },
  blurs: { bg: 0, sidebar: 30, card: 30, settings: 30, chat: 30, trajectory: 30, input: 30, panel: 30, produced: 30, header: 30, headerBar: 30 },
  settingsOpacity: 0.5,
  wallpaperOpacity: 1,
  blur: 0,
  bgState: { zoom: 1, x: 0, y: 0, iw: 0, ih: 0 },
  videoBgState: { zoom: 1, x: 0, y: 0, iw: 0, ih: 0 },
  backgroundType: 'image',
  bgMode: 'fill',
  videoMime: null,
  videoPrefs: {},
  videoKey: null,
  fontMime: null,
  fontEnabled: true,
  chatTextOpacity: 0.5,
  trajectoryOpacity: 0.5,
  panelOpacity: 0.5,
  producedOpacity: 0.5,
  headerOpacity: 0.5,
  headerBarOpacity: 0.5,
  captionInk: 'auto',
  protectThirdParty: true,
  extractColorOnSwap: true,
  themeEnabled: true,
  wallpaperHistory: [],
  profiles: [],
  rotation: { enabled: false, mode: 'shuffle', interval: 'daily', current: 0, items: [], lastRotate: null },
  schedule: { enabled: false, mode: 'time', dayProfile: null, nightProfile: null, dayStart: '07:00', nightStart: '19:00' },
  schemeOverride: 'auto',
  activeProfile: null,
}

// ── Host version detection ────────────────────────────────────────────────────
// Resolved by the front door in `host-compat/detect.ts` (which reads the release
// out of the running app's own manifest, as pointed at by `ctx.profileContext
// .installAnchor`) and handed to the client half through the `read` payload. The
// client gates per-version behaviour on that verdict and falls back to DOM-shape
// probing whenever the release could not be determined — see `client/host-compat/`.
const dataDir = (): string => dshHomePath(DATA_DIR)
const configPath = (): string => dshHomePath(DATA_DIR, CONFIG_FILE)
const wallpaperPath = (): string => dshHomePath(DATA_DIR, WALLPAPER_FILE)
const videoPathFor = (mime: string | null): string => dshHomePath(DATA_DIR, videoFileName(mime))
const fontPathFor = (mime: string | null): string => dshHomePath(DATA_DIR, fontFileName(mime))

const exists = async (p: string): Promise<boolean> => { try { await access(p); return true } catch { return false } }

/** Read a file's first bytes for magic-number sniffing (null when unreadable). */
const readHead = async (p: string, n: number): Promise<Buffer | null> => {
  try {
    const head = Buffer.alloc(n)
    const fh = await open(p, 'r')
    try {
      const { bytesRead } = await fh.read(head, 0, n, 0)
      return bytesRead === 0 ? null : head.subarray(0, bytesRead)
    } finally {
      await fh.close()
    }
  } catch {
    return null
  }
}

/** Locate the stored video: the recorded MIME decides the expected name; a
 *  legacy extensionless wallpaper.video is renamed on first access. */
async function findVideoFile(): Promise<{ path: string; mime: string | null } | null> {
  const cfg = await readConfig()
  const expected = videoPathFor(cfg.videoMime)
  if (await exists(expected)) return { path: expected, mime: cfg.videoMime }
  for (const name of VIDEO_CANDIDATES) {
    const p = dshHomePath(DATA_DIR, name)
    if (!(await exists(p))) continue
    if (cfg.videoMime !== null && name !== videoFileName(cfg.videoMime)) {
      // Stray file from a lost config write: adopt it via rename.
      try { await rename(p, expected); return { path: expected, mime: cfg.videoMime } } catch { return null }
    }
    if (cfg.videoMime === null) {
      // The config lost the MIME (a corrupt-config reset, a lost write): the
      // extension decides it and the answer is persisted, so the next lookup
      // resolves by name instead of serving the file as an octet stream.
      const mime = mimeForVideoFile(name)
      if (mime !== null) {
        const fresh = await readConfig()
        if (fresh.videoMime !== mime) {
          fresh.videoMime = mime
          await writeConfig(fresh)
        }
        return { path: p, mime }
      }
    }
    return { path: p, mime: cfg.videoMime }
  }
  return null
}

function clamp(n: unknown, lo: number, hi: number, def: number): number {
  return typeof n === 'number' && isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def
}

/** Locate the stored font: the recorded MIME decides the expected name. A
 *  stray from a lost config write (or one whose recorded MIME no longer
 *  matches the bytes on disk) is adopted by sniffing the file's REAL container
 *  magic — never by trusting its name: the old name-based rename moved woff2
 *  bytes into font.ttf, and the next lookup then served them as font/ttf. The
 *  sniffed answer is renamed into place and persisted, so later lookups
 *  resolve by name (mirrors the video slot's recovery). */
async function findFontFile(): Promise<{ path: string; mime: string } | null> {
  const cfg = await readConfig()
  if (cfg.fontMime !== null) {
    const expected = fontPathFor(cfg.fontMime)
    if (await exists(expected)) return { path: expected, mime: cfg.fontMime }
  }
  for (const name of FONT_CANDIDATES) {
    const p = dshHomePath(DATA_DIR, name)
    if (!(await exists(p))) continue
    const head = await readHead(p, 4)
    if (head === null) continue
    const sniffed = sniffFontMime(head)
    if (sniffed === null) continue
    const target = fontPathFor(sniffed)
    try {
      if (target !== p) {
        await rm(target, { force: true }) // Windows rename refuses to overwrite
        await rename(p, target)
      }
    } catch {
      return null
    }
    // Record the MIME server-side (mirrors the video slot) so the next lookup
    // resolves by name instead of re-sniffing.
    const fresh = await readConfig()
    if (fresh.fontMime !== sniffed) {
      fresh.fontMime = sniffed
      await writeConfig(fresh)
    }
    return { path: target, mime: sniffed }
  }
  return null
}

async function fontUrl(): Promise<string | null> {
  return (await findFontFile()) ? FONT_ROUTE : null
}

function normalizeBgState(s: Partial<BgState>): BgState {
  return {
    zoom: clamp(s.zoom, 0.1, 10, 1),
    x: typeof s.x === 'number' && isFinite(s.x) ? s.x : 0,
    y: typeof s.y === 'number' && isFinite(s.y) ? s.y : 0,
    iw: typeof s.iw === 'number' && s.iw > 0 ? s.iw : 0,
    ih: typeof s.ih === 'number' && s.ih > 0 ? s.ih : 0,
  }
}

/** Coerce an unknown persisted value into a valid ThemeConfig, falling back per-field. */
function normalizeConfig(raw: unknown): ThemeConfig {
  const r = (raw ?? {}) as Partial<ThemeConfig> & { opacity?: unknown }
  const c = r.color
  const color: [number, number, number] | null =
    Array.isArray(c) && c.length === 3 && c.every(x => typeof x === 'number' && isFinite(x))
      ? [clamp(c[0], 0, 360, 220), clamp(c[1], 0, 1, 0.55), clamp(c[2], 0, 1, 0.25)]
      : null
  // Only the two media remain (v0.6.9 removed the procedural kinds). A config
  // still naming `mesh` / `shader` / `pattern` normalizes to `image`: those
  // backgrounds had no bytes on disk, so the uploaded picture is what the user
  // is left with. Spelled out rather than left to "unknown → default" so the
  // migration is a decision, not a coincidence (the client's `adoptConfig`
  // says the same, and the smoke asserts both).
  const bgType: BackgroundType = r.backgroundType === 'video' ? 'video' : 'image'
  const bgMode: BgMode = ['fill', 'fit', 'stretch', 'center', 'tile'].includes(r.bgMode as string)
    ? (r.bgMode as BgMode)
    : DEFAULT_CONFIG.bgMode
  // Migration: the legacy single main-interface opacity becomes per-part,
  // keeping the sidebar's former +0.08 offset.
  const legacy = typeof r.opacity === 'number' ? r.opacity : null
  const ops = (r.opacities ?? {}) as Partial<PartOpacities>
  const bl = (r.blurs ?? {}) as Partial<PartBlurs>
  const blurs = {} as PartBlurs
  for (const k of ['bg', 'sidebar', 'card', 'settings', 'chat', 'trajectory', 'input', 'panel', 'produced', 'header', 'headerBar'] as const) {
    blurs[k] = clamp(bl[k], 0, 60, DEFAULT_CONFIG.blurs[k])
  }
  return {
    color,
    opacities: {
      bg: clamp(ops.bg, 0, 1, legacy ?? DEFAULT_CONFIG.opacities.bg),
      sidebar: clamp(ops.sidebar, 0, 1, legacy !== null ? Math.min(1, legacy + 0.08) : DEFAULT_CONFIG.opacities.sidebar),
      card: clamp(ops.card, 0, 1, DEFAULT_CONFIG.opacities.card),
      input: clamp(ops.input, 0, 1, DEFAULT_CONFIG.opacities.input),
    },
    blurs,
    settingsOpacity: clamp(r.settingsOpacity, 0, 1, DEFAULT_CONFIG.settingsOpacity),
    wallpaperOpacity: clamp(r.wallpaperOpacity, 0, 1, DEFAULT_CONFIG.wallpaperOpacity),
    blur: clamp(r.blur, 0, 60, DEFAULT_CONFIG.blur),
    bgState: normalizeBgState((r.bgState ?? {}) as Partial<BgState>),
    videoBgState: normalizeBgState((r.videoBgState ?? {}) as Partial<BgState>),
    backgroundType: bgType,
    bgMode,
    videoMime: typeof r.videoMime === 'string' ? r.videoMime : null,
    // Clamped rather than whitelisted: a rate outside these bounds makes the
    // wallpaper either a slideshow or a strobe, and an absurd gap (a typo like
    // 10000 meaning 10 s) would look like a frozen wallpaper. Out-of-range or
    // non-numeric falls back to the default, per the config-key discipline.
    videoPrefs: normalizeVideoPrefs(r.videoPrefs),
    videoKey: typeof r.videoKey === 'string' && isAbsolute(r.videoKey) ? r.videoKey : null,
    fontMime: typeof r.fontMime === 'string' ? r.fontMime : null,
    fontEnabled: typeof r.fontEnabled === 'boolean' ? r.fontEnabled : DEFAULT_CONFIG.fontEnabled,
    chatTextOpacity: clamp(r.chatTextOpacity, 0, 1, DEFAULT_CONFIG.chatTextOpacity),
    trajectoryOpacity: clamp(r.trajectoryOpacity, 0, 1, DEFAULT_CONFIG.trajectoryOpacity),
    panelOpacity: clamp(r.panelOpacity, 0, 1, DEFAULT_CONFIG.panelOpacity),
    producedOpacity: clamp(r.producedOpacity, 0, 1, DEFAULT_CONFIG.producedOpacity),
    headerOpacity: clamp(r.headerOpacity, 0, 1, DEFAULT_CONFIG.headerOpacity),
    headerBarOpacity: clamp(r.headerBarOpacity, 0, 1, DEFAULT_CONFIG.headerBarOpacity),
    captionInk: r.captionInk === 'theme' || r.captionInk === 'white' || r.captionInk === 'black' ? r.captionInk : 'auto',
    protectThirdParty: typeof r.protectThirdParty === 'boolean' ? r.protectThirdParty : DEFAULT_CONFIG.protectThirdParty,
    extractColorOnSwap: typeof r.extractColorOnSwap === 'boolean' ? r.extractColorOnSwap : DEFAULT_CONFIG.extractColorOnSwap,
    themeEnabled: typeof r.themeEnabled === 'boolean' ? r.themeEnabled : DEFAULT_CONFIG.themeEnabled,
    wallpaperHistory: normalizeHistory(r.wallpaperHistory),
    profiles: normalizeProfiles(r.profiles),
    rotation: normalizeRotation(r.rotation),
    schedule: normalizeSchedule(r.schedule),
    schemeOverride: r.schemeOverride === 'light' || r.schemeOverride === 'dark' || r.schemeOverride === 'system' ? r.schemeOverride : 'auto',
    activeProfile: typeof r.activeProfile === 'string' ? r.activeProfile : null,
  }
}

// ── Profiles / rotation / schedule normalization ──────────────────────────────
const MAX_PROFILES = 20
const MAX_ROTATION_ITEMS = 30
const MAX_THUMB_BYTES = 64 * 1024
// The recent strip has no cap (v0.6.9). It used to keep the newest 10, but the
// list is the user's own history of backgrounds: each entry is a
// few-hundred-KB image copy or a bare path pointer (videos), so there is no
// storage reason to throw any away, and a tile the user wanted to get back to
// silently falling off the end read as "it forgot my wallpaper". The list is
// still de-duplicated on source identity, so the count is the number of
// distinct pictures ever picked.
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/

/** Coerce an unknown value into a ProfileAppearance (appearance subset only). */
function normalizeProfileAppearance(raw: unknown): ProfileAppearance {
  const a = (raw ?? {}) as Partial<ProfileAppearance>
  const c = a.color
  const ops = (a.opacities ?? {}) as Partial<PartOpacities>
  const bl = (a.blurs ?? {}) as Partial<PartBlurs>
  const blurs = {} as PartBlurs
  for (const k of ['bg', 'sidebar', 'card', 'settings', 'chat', 'trajectory', 'input', 'panel', 'produced', 'header', 'headerBar'] as const) {
    blurs[k] = clamp(bl[k], 0, 60, DEFAULT_CONFIG.blurs[k])
  }
  return {
    color: Array.isArray(c) && c.length === 3 && c.every(x => typeof x === 'number' && isFinite(x))
      ? [clamp(c[0], 0, 360, 220), clamp(c[1], 0, 1, 0.55), clamp(c[2], 0, 1, 0.25)]
      : null,
    opacities: {
      bg: clamp(ops.bg, 0, 1, DEFAULT_CONFIG.opacities.bg),
      sidebar: clamp(ops.sidebar, 0, 1, DEFAULT_CONFIG.opacities.sidebar),
      card: clamp(ops.card, 0, 1, DEFAULT_CONFIG.opacities.card),
      input: clamp(ops.input, 0, 1, DEFAULT_CONFIG.opacities.input),
    },
    blurs,
    settingsOpacity: clamp(a.settingsOpacity, 0, 1, DEFAULT_CONFIG.settingsOpacity),
    wallpaperOpacity: clamp(a.wallpaperOpacity, 0, 1, DEFAULT_CONFIG.wallpaperOpacity),
    blur: clamp(a.blur, 0, 60, DEFAULT_CONFIG.blur),
    chatTextOpacity: clamp(a.chatTextOpacity, 0, 1, DEFAULT_CONFIG.chatTextOpacity),
    trajectoryOpacity: clamp(a.trajectoryOpacity, 0, 1, DEFAULT_CONFIG.trajectoryOpacity),
    panelOpacity: clamp(a.panelOpacity, 0, 1, DEFAULT_CONFIG.panelOpacity),
    producedOpacity: clamp(a.producedOpacity, 0, 1, DEFAULT_CONFIG.producedOpacity),
    headerOpacity: clamp(a.headerOpacity, 0, 1, DEFAULT_CONFIG.headerOpacity),
    headerBarOpacity: clamp(a.headerBarOpacity, 0, 1, DEFAULT_CONFIG.headerBarOpacity),
  }
}

function normalizeProfiles(raw: unknown): ProfileEntry[] {
  if (!Array.isArray(raw)) return []
  const out: ProfileEntry[] = []
  for (const item of raw.slice(0, MAX_PROFILES)) {
    const p = (item ?? {}) as Partial<ProfileEntry>
    if (typeof p.id !== 'string' || p.id.length === 0 || p.id.length > 64) continue
    if (out.some(e => e.id === p.id)) continue
    out.push({
      id: p.id,
      name: typeof p.name === 'string' && p.name.trim() ? p.name.slice(0, 60) : 'Profile',
      createdAt: typeof p.createdAt === 'string' ? p.createdAt : '',
      config: normalizeProfileAppearance(p.config),
    })
  }
  return out
}

/** Rotation items live as files under the rotation dir; only the server
 *  creates those names, so a stored `file` is accepted only when it is a bare
 *  filename with a known image extension (no path traversal). */
function safeRotationFile(name: unknown): string | null {
  if (typeof name !== 'string' || !/^[\w-]+\.(jpg|jpeg|png|gif|webp)$/i.test(name)) return null
  return name
}

/** Sanitize the per-clip playback map.
 *
 *  Entries are dropped rather than repaired when their key is not an absolute
 *  path: the key IS the identity, so a relative or empty key cannot match any
 *  clip and would only accumulate as dead weight. Values are clamped to the same
 *  bounds the client enforces (0.25–2x, 0–60 s); an out-of-range value falls back
 *  to the default instead of being silently pinned to the edge, so a typo reads
 *  the same as "never set".
 *
 *  The map is capped so a long-lived install cannot grow it without bound: clips
 *  are keyed by path and nothing prunes them when a file is deleted. Insertion
 *  order is preserved, so the cap drops the OLDEST entries first — the ones least
 *  likely to be picked again. */
function normalizeVideoPrefs(raw: unknown): Record<string, VideoPref> {
  const src = (raw ?? {}) as Record<string, unknown>
  const out: Record<string, VideoPref> = {}
  if (typeof src !== 'object') return out
  const keys = Object.keys(src)
  for (const key of keys) {
    if (!isAbsolute(key)) continue
    const v = (src[key] ?? {}) as Partial<VideoPref>
    const rate = typeof v.rate === 'number' && Number.isFinite(v.rate) && v.rate >= 0.25 && v.rate <= 2
      ? v.rate : DEFAULT_VIDEO_PREF.rate
    const gapMs = typeof v.gapMs === 'number' && Number.isFinite(v.gapMs) && v.gapMs >= 0 && v.gapMs <= 60000
      ? Math.round(v.gapMs) : DEFAULT_VIDEO_PREF.gapMs
    out[key] = { rate, gapMs, freeze: v.freeze === true }
  }
  const all = Object.keys(out)
  if (all.length > MAX_VIDEO_PREFS) {
    const kept: Record<string, VideoPref> = {}
    for (const k of all.slice(-MAX_VIDEO_PREFS)) kept[k] = out[k]
    return kept
  }
  return out
}

/** Point `videoKey` at the clip now occupying the slot.
 *
 *  Called from every path that installs video bytes (upload, pool activation,
 *  history restore, URL fetch) so the client can look up that clip's own
 *  playback settings. A null/relative path clears the key: the clip then plays
 *  with the default, which is the honest answer for the web build where the
 *  browser never reveals a path.
 *
 *  Idempotent on purpose — the same clip re-installed (picking it from the pool
 *  twice) must not write the config a second time. */
async function setVideoKey(srcPath: string | null): Promise<void> {
  const next = srcPath !== null && isAbsolute(srcPath) ? srcPath : null
  const fresh = await readConfig()
  if (fresh.videoKey === next) return
  await writeConfig({ ...fresh, videoKey: next })
}

function normalizeRotation(raw: unknown): RotationConfig {
  const r = (raw ?? {}) as Partial<RotationConfig>
  const items: RotationItem[] = []
  if (Array.isArray(r.items)) {
    for (const item of r.items.slice(0, MAX_ROTATION_ITEMS)) {
      const it = (item ?? {}) as Partial<RotationItem>
      const thumb = typeof it.thumb === 'string' && it.thumb.startsWith('data:image/') && it.thumb.length <= MAX_THUMB_BYTES ? it.thumb : ''
      // A video pointer wins only when it is an absolute path; otherwise fall
      // through to the image pointer, so an entry with a broken `srcPath` but a
      // valid `file` stays usable rather than being dropped.
      const srcPath = typeof it.srcPath === 'string' && isAbsolute(it.srcPath) ? it.srcPath : null
      if (srcPath !== null) {
        const mime = typeof it.mime === 'string' && it.mime.startsWith('video/') ? it.mime : undefined
        items.push({ srcPath, mime, thumb })
        continue
      }
      const file = safeRotationFile(it.file)
      if (file === null) continue
      items.push({ file, thumb })
    }
  }
  return {
    enabled: r.enabled === true,
    mode: r.mode === 'order' ? 'order' : 'shuffle',
    // 'weekly' is gone: a config saved with it reads back as 'daily' rather than
    // being dropped, so an existing install keeps rotating (just more often).
    interval: r.interval === 'reload' || (TIME_INTERVALS as readonly string[]).includes(r.interval as string)
      ? (r.interval as RotationInterval) : 'daily',
    current: typeof r.current === 'number' && isFinite(r.current) && r.current >= 0 ? Math.floor(r.current) : 0,
    items,
    lastRotate: typeof r.lastRotate === 'string' ? r.lastRotate : null,
  }
}

function normalizeSchedule(raw: unknown): ScheduleConfig {
  const r = (raw ?? {}) as Partial<ScheduleConfig>
  return {
    enabled: r.enabled === true,
    mode: r.mode === 'system' ? 'system' : 'time',
    dayProfile: typeof r.dayProfile === 'string' ? r.dayProfile : null,
    nightProfile: typeof r.nightProfile === 'string' ? r.nightProfile : null,
    dayStart: typeof r.dayStart === 'string' && HHMM_RE.test(r.dayStart) ? r.dayStart : DEFAULT_CONFIG.schedule.dayStart,
    nightStart: typeof r.nightStart === 'string' && HHMM_RE.test(r.nightStart) ? r.nightStart : DEFAULT_CONFIG.schedule.nightStart,
  }
}

// Memoized per process: every readConfig/writeConfig call used to re-issue
// the recursive mkdir syscall, and readConfig sits under every video Range
// seek. A failure stays un-memoized so a later call can retry — a transient
// EACCES must not brick persistence for the whole session.
let dirEnsured = false
async function ensureDir(): Promise<void> {
  if (dirEnsured) return
  try {
    await mkdir(dataDir(), { recursive: true })
    dirEnsured = true
  } catch (e) {
    console.warn(`dsh-any-background: cannot create data dir "${dataDir()}"`, e)
  }
}

// Parsed-config cache keyed on (mtime, size): the video/font serve routes and
// the read RPC all resolve their slot through readConfig, and a Range seek on
// a looping video otherwise re-reads and re-parses the JSON on every request.
// Invalidation is mtime-driven, plus an explicit drop in writeConfig below.
let configCacheKey: { mtimeMs: number; size: number } | null = null
let configCacheValue: ThemeConfig | null = null

function dropConfigCache(): void {
  configCacheKey = null
  configCacheValue = null
}

async function readConfig(): Promise<ThemeConfig> {
  await ensureDir()
  const file = configPath()
  // Only a genuine PARSE failure may count as corruption. A stat/read failure
  // — the missing file of a first run, or a transient EBUSY/EPERM while
  // another process holds the file — must never be treated as one: archiving a
  // perfectly good config under a timestamped name makes the next `read` see
  // "no config, first run" and write the defaults over it, which is exactly the
  // silent settings wipe the atomic write above exists to prevent.
  let text: string
  let key: { mtimeMs: number; size: number }
  try {
    const st = await stat(file)
    key = { mtimeMs: st.mtimeMs, size: st.size }
    if (configCacheKey !== null && configCacheValue !== null
      && configCacheKey.mtimeMs === key.mtimeMs && configCacheKey.size === key.size) {
      return configCacheValue
    }
    text = await readFile(file, 'utf8')
  } catch {
    // Absent or momentarily unreadable: serve the defaults and leave whatever
    // is on disk untouched (a file that exists also keeps `firstRun` false, so
    // nothing overwrites it either). structuredClone, not a spread: callers
    // mutate the returned object's nested arrays (rotation add/remove), and a
    // shallow copy shares those arrays with DEFAULT_CONFIG itself — the
    // module-level defaults would then carry ghost pool items forever.
    dropConfigCache()
    return structuredClone(DEFAULT_CONFIG)
  }
  try {
    const parsed = normalizeConfig(JSON.parse(text))
    configCacheKey = key
    configCacheValue = parsed
    return parsed
  } catch (e) {
    // Truncated or corrupt JSON (a killed write, a bad editor save). Silently
    // falling back to the defaults would quietly wipe every setting, so archive
    // the bad bytes under a timestamped name first — the user keeps them for
    // manual recovery and the log says what happened.
    try {
      const into = `${file}.corrupt-${Date.now()}`
      await rename(file, into)
      console.warn(`dsh-any-background: theme-config.json was corrupt, archived to "${into}" and reset to defaults`, e)
    } catch {
      // Unmovable file: the defaults below are still the right answer.
    }
    dropConfigCache()
    return structuredClone(DEFAULT_CONFIG)
  }
}

// The config shape is declared twice — once here (persistence sanitizer) and
// once in the browser half (the UI's own view of it). A field added to only one
// side is silently dropped by the sanitizer, which makes the matching slider
// look like it "saved" (it stays live in memory) and then revert on the next
// load. Warn once per unknown key so that drift shows up in the host log
// instead of quietly discarding a setting.
// Keys a config on disk may still carry that this half deliberately no longer
// writes: `opacity` (folded into the per-part map), the two removed
// procedural-background fields and the removed per-part text-stroke map
// `strokes` (v0.6.9 — the feature is gone, so a stored map is simply dropped on
// the next write). Listing them keeps an old config from producing a drift
// warning that reads like a half-declared key.
const LEGACY_CONFIG_KEYS = new Set(['opacity', 'generatedBg', 'regenerateOnReload', 'strokes'])
const warnedConfigKeys = new Set<string>()

function warnUnknownConfigKeys(raw: unknown, normalized: ThemeConfig): void {
  if (raw === null || typeof raw !== 'object') return
  const r = raw as Record<string, unknown>
  const warn = (id: string): void => {
    if (warnedConfigKeys.has(id)) return
    warnedConfigKeys.add(id)
    console.warn(`dsh-any-background: ignoring unknown config field "${id}" (declared in one half only?)`)
  }
  const known = new Set(Object.keys(normalized))
  for (const key of Object.keys(r)) {
    if (known.has(key) || LEGACY_CONFIG_KEYS.has(key)) continue
    warn(key)
  }
  // Nested appearance maps drift the same way (e.g. blurs.produced).
  for (const group of ['blurs', 'opacities'] as const) {
    const got = r[group]
    if (got === null || typeof got !== 'object') continue
    const have = new Set(Object.keys(normalized[group] as unknown as Record<string, unknown>))
    for (const key of Object.keys(got as Record<string, unknown>)) {
      if (!have.has(key)) warn(`${group}.${key}`)
    }
  }
}

// Write through a temp file + same-volume rename: a crash or kill mid-write
// otherwise leaves a truncated JSON on disk, and readConfig's fallback then
// silently resets every setting to the defaults (which is exactly how a
// "my whole theme reverted" report looks). rename() is atomic on the same
// filesystem, so the reader always sees either the old or the new full file.
async function writeConfig(config: ThemeConfig): Promise<boolean> {
  await ensureDir()
  // Drop the cache BEFORE writing: callers mutate the object readConfig handed
  // out (rotation add/remove, the MIME write-backs below), so a FAILED write
  // would leave the cache describing changes the disk never got — and with the
  // file's mtime unchanged (or under the coarse mtime granularity some
  // filesystems hand back for back-to-back writes), that stale entry keeps
  // hitting until the next successful write.
  dropConfigCache()
  // Unique temp name per write. A single `${CONFIG_FILE}.tmp` was safe only
  // while every writer was awaited by its caller; the recent-wallpaper strip
  // makes writes genuinely concurrent (a wallpaper upload records its history
  // after the response is already sent, so the user can trigger the next action
  // meanwhile). Two writers then share one temp file and the second rename
  // fails with ENOENT after the first consumed it. Same fix the rotation pool
  // uses for same-millisecond file names (§2-U, race collision).
  const tmp = `${configPath()}.${randomUUID().slice(0, 8)}.tmp`
  try {
    const normalized = normalizeConfig(config)
    warnUnknownConfigKeys(config, normalized)
    await writeFile(tmp, JSON.stringify(normalized, null, 2), 'utf8')
    await rename(tmp, configPath())
    return true
  } catch (e) {
    console.error(`dsh-any-background: failed to write "${CONFIG_FILE}"`, e)
    // A failed write must not leave a half-written temp file next to the real
    // config: it would be picked up by any later scan of the data directory.
    try { await rm(tmp, { force: true }) } catch { /* best effort */ }
    return false
  }
}

/** The wallpaper slot is served over HTTP (never shipped as base64 inside the
 *  read RPC): the browser decodes it natively through the same pipeline as any
 *  <img>, so boot only transfers a tiny URL instead of the whole image. */
async function wallpaperServeUrl(): Promise<string | null> {
  try {
    return (await stat(wallpaperPath())).size > 0 ? WALLPAPER_ROUTE : null
  } catch {
    return null
  }
}

/** Persist a wallpaper (null removes it); false keeps the previous file. */
async function writeWallpaper(dataUrl: string | null, thumb = ''): Promise<boolean | HistoryEntry[]> {
  await ensureDir()
  try {
    if (dataUrl === null) {
      await rm(wallpaperPath(), { force: true })
      return true
    }
    const m = /^data:image\/[a-zA-Z0-9.+-]+;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl)
    if (!m) return false
    const buf = Buffer.from(m[1]!, 'base64')
    await writeFile(wallpaperPath(), buf)
    // Recent-strip entry: a full copy (a few hundred KB) beside the slot, so the
    // strip survives the original being moved or deleted. Awaited so a fast
    // second swap cannot interleave two read-modify-write cycles on the list.
    return await recordImageHistory(buf, thumb)
  } catch (e) {
    console.error(`dsh-any-background: failed to write "${WALLPAPER_FILE}"`, e)
    return false
  }
}

/** Sniff an image's MIME from its leading magic bytes (defaults to JPEG). */
function sniffImageMime(buf: Buffer): string {
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png'
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf.length >= 6 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif'
  if (buf.length >= 12 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return 'image/webp'
  return 'image/jpeg'
}

/** True when the leading bytes are a container the serve route knows how to
 *  sniff. The Content-Type only reflects what the server claims; validating the
 *  bytes themselves rejects a mislabeled or hostile payload with a clear error
 *  instead of persisting a file that renders as a broken image. */
function isImageBytes(buf: Buffer): boolean {
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true
  if (buf.length >= 6 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return true
  if (buf.length >= 12 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return true
  return false
}

/** Download a wallpaper from a network URL and persist it into the local
 *  wallpaper.jpg slot (replacing whatever was stored), so type switches and
 *  rotation keep working through the single active slot. The response carries
 *  the serve URL, never the bytes. null removes the wallpaper.
 *  Returns { ok, wallpaperUrl?, error? }. */
async function writeWallpaperFromUrl(url: string | null, thumb = ''): Promise<{ ok: boolean; wallpaperUrl?: string | null; history?: HistoryEntry[]; error?: string }> {
  if (url === null) {
    // Removing the background records nothing, so this branch ignores the
    // recorder's list (writeWallpaper returns entries only for a real write).
    const res = await writeWallpaper(null)
    const ok = res !== false
    return { ok, wallpaperUrl: null, error: ok ? undefined : 'remove failed' }
  }
  let u: URL
  try { u = new URL(url) } catch { return { ok: false, error: 'invalid url' } }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, error: 'unsupported scheme' }
  let res: Response
  try {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), WALLPAPER_FETCH_TIMEOUT)
    try { res = await fetch(url, { redirect: 'follow', signal: ctl.signal }) }
    finally { clearTimeout(timer) }
  } catch (e) {
    return { ok: false, error: e instanceof Error && e.name === 'AbortError' ? 'timeout' : 'network error' }
  }
  if (!res.ok) return { ok: false, error: `http ${res.status}` }
  const ct = res.headers.get('content-type') ?? ''
  if (ct && !/^image\//.test(ct)) return { ok: false, error: 'not an image' }
  let buf: Buffer
  try {
    const arr = await res.arrayBuffer()
    if (arr.byteLength === 0) return { ok: false, error: 'empty response' }
    if (arr.byteLength > WALLPAPER_FETCH_MAX) return { ok: false, error: 'too large' }
    buf = Buffer.from(arr)
  } catch {
    return { ok: false, error: 'read failed' }
  }
  // The declared Content-Type said image/*, but the bytes must agree: a
  // mismatched or hostile payload gets a clear error instead of a slot that
  // later renders as a broken image.
  if (!isImageBytes(buf)) return { ok: false, error: 'not an image' }
  // Write the downloaded bytes straight to disk — no base64 string round-trip.
  await ensureDir()
  try {
    await writeFile(wallpaperPath(), buf)
  } catch (e) {
    console.error('dsh-any-background: failed to write the downloaded wallpaper', e)
    return { ok: false, error: 'write failed' }
  }
  // Recent-strip entry: the downloaded bytes are in hand, so archive them
  // directly. Awaited — the URL path has no response-timing constraint here.
  // The thumbnail comes from the caller (the browser renders it from the same
  // URL before asking); without it the tile would be a picture-less slot, which
  // is what `''` here used to produce for every URL wallpaper.
  const history = await recordImageHistory(buf, thumb, url)
  return { ok: true, wallpaperUrl: WALLPAPER_ROUTE, history }
}

// ── Wallpaper rotation pool ───────────────────────────────────────────────────
// Each candidate wallpaper is its own file under rotation/; the config's
// rotation.items holds { file, thumb } entries. Advancing copies the chosen
// file over wallpaper.jpg, so every downstream path (boot restore, theme
// export, color extraction) keeps working through the single active slot.

const rotationDir = (): string => dshHomePath(DATA_DIR, ROTATION_DIR)

async function ensureRotationDir(): Promise<void> {
  try { await mkdir(rotationDir(), { recursive: true }) } catch { /* read paths tolerate absence */ }
}

function imageExtFor(mime: string): string {
  if (mime === 'image/png') return 'png'
  if (mime === 'image/gif') return 'gif'
  if (mime === 'image/webp') return 'webp'
  return 'jpg'
}

/** Accept only an inline base64 image data URL (same fence as writeWallpaper). */
function decodeImageDataUrl(dataUrl: unknown): Buffer | null {
  if (typeof dataUrl !== 'string') return null
  const m = /^data:image\/[a-zA-Z0-9.+-]+;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl)
  if (!m) return null
  const buf = Buffer.from(m[1]!, 'base64')
  return buf.length > 0 ? buf : null
}

/** Persist a thumbnail string only when it is a small inline image data URL. */
function sanitizeThumb(thumb: unknown): string {
  return typeof thumb === 'string' && thumb.startsWith('data:image/') && thumb.length <= MAX_THUMB_BYTES ? thumb : ''
}

/** Basename-only guard for a history copy: the entry is a file we wrote into
 *  `history/`, so anything with a separator or a traversal segment is rejected
 *  rather than joined onto the data dir. */
function safeHistoryFile(name: unknown): string | null {
  return typeof name === 'string' && /^[A-Za-z0-9._-]+$/.test(name) && !name.startsWith('.') ? name : null
}

/** Normalize the persisted history list: drop entries that lost their pointer
 *  and reject thumbs over the cap; there is no length cap (v0.6.9). Order is
 *  meaningful (newest first) and preserved as written. */
/**
 * What makes two strip entries "the same picture".
 *
 * The user picks a FILE, so the file's own path is the identity — re-picking an
 * edited copy of the same path is deliberately treated as the same picture.
 * Images are matched on the path they were uploaded FROM (`origin`), because the
 * archived copy under `history/` is named randomly. Videos already store their
 * original path, so `srcPath` is the identity and `origin` is never needed.
 *
 * Returns null when the entry carries no identity (recorded before this field
 * existed, or uploaded on the web build where the path is not exposed) — those
 * must never collapse into each other.
 */
function historyIdentity(e: HistoryEntry): string | null {
  const path = e.kind === 'video' ? e.srcPath : e.origin
  if (typeof path !== 'string' || path === '') return null
  return `${e.kind}\u0000${path}`
}

function normalizeHistory(raw: unknown): HistoryEntry[] {
  if (!Array.isArray(raw)) return []
  const out: HistoryEntry[] = []
  for (const it of raw) {
    if (typeof it !== 'object' || it === null) continue
    const e = it as { kind?: unknown; thumb?: unknown; file?: unknown; srcPath?: unknown; mime?: unknown; origin?: unknown; bgState?: unknown; at?: unknown }
    const thumb = sanitizeThumb(e.thumb)
    const at = typeof e.at === 'number' && isFinite(e.at) ? e.at : 0
    // Optional in both branches: entries recorded before this field existed
    // simply never match anything.
    const origin = typeof e.origin === 'string' && isAbsolute(e.origin) ? e.origin : undefined
    // A framing is only meaningful when it carries a real intrinsic size;
    // `normalizeBgState` already clamps the rest and defaults `iw` to 0.
    const rawBg = e.bgState
    const bgState = typeof rawBg === 'object' && rawBg !== null
      ? normalizeBgState(rawBg as Partial<BgState>)
      : undefined
    if (e.kind === 'image') {
      const file = safeHistoryFile(e.file)
      if (file === null) continue
      out.push({ kind: 'image', thumb, file, origin, bgState, at })
    } else if (e.kind === 'video') {
      // An absolute path only: a relative one would resolve against the data
      // dir and silently point at nothing.
      const srcPath = typeof e.srcPath === 'string' && isAbsolute(e.srcPath) ? e.srcPath : null
      if (srcPath === null) continue
      const mime = typeof e.mime === 'string' && e.mime.startsWith('video/') ? e.mime : null
      out.push({ kind: 'video', thumb, srcPath, mime: mime ?? undefined, origin, bgState, at })
    }
  }
  // De-duplicate on the source identity, newest first. Same picture picked twice
  // is one entry that moves to the front, not two tiles. Entries without an
  // origin (pre-upgrade, or the web build where no path is available) are keyed
  // by their own storage pointer so they are never collapsed together.
  const seen = new Set<string>()
  const deduped: HistoryEntry[] = []
  for (const e of out) {
    const key = historyIdentity(e)
    if (key !== null) {
      if (seen.has(key)) continue
      seen.add(key)
    }
    deduped.push(e)
  }
  return deduped
}

async function handleRotationAdd(payload: unknown): Promise<{ ok: boolean; index?: number; items?: RotationItem[]; error?: string }> {
  const buf = decodeImageDataUrl((payload as { dataUrl?: unknown } | null)?.dataUrl)
  if (buf === null) return { ok: false, error: 'invalid image' }
  const thumb = sanitizeThumb((payload as { thumb?: unknown } | null)?.thumb)
  await ensureDir()
  await ensureRotationDir()
  const cfg = await readConfig()
  if (cfg.rotation.items.length >= MAX_ROTATION_ITEMS) return { ok: false, error: 'too many items' }
  // Millisecond timestamp + random suffix: two tabs adding in the same
  // millisecond must not overwrite each other's pool file.
  const file = `wp-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}.${imageExtFor(sniffImageMime(buf))}`
  try {
    await writeFile(dshHomePath(DATA_DIR, ROTATION_DIR, file), buf)
  } catch (e) {
    console.error('dsh-any-background: failed to write a rotation wallpaper', e)
    return { ok: false, error: 'write failed' }
  }
  // Read-modify-write so a concurrent client config write cannot drop the item.
  const fresh = await readConfig()
  fresh.rotation.items.push({ file, thumb })
  if (!(await writeConfig(fresh))) return { ok: false, error: 'config write failed' }
  return { ok: true, index: fresh.rotation.items.length - 1, items: fresh.rotation.items }
}

/** Add a VIDEO to the rotation pool BY POINTER, never by copy.
 *
 *  Mirrors `handleRotationAdd` (images) and `recordVideoHistory`: the original
 *  stays where the user keeps it, the item stores its absolute path. The
 *  desktop shell hands the path over via `__DSH_HOST_PATHS__.pathFor`; the
 *  browser build has no such bridge and must not call this at all.
 *
 *  The path is validated here rather than trusted from the client: it must be
 *  absolute and must currently exist, so a pool never gains an entry that is
 *  dead on arrival. */
async function handleRotationAddVideo(payload: unknown): Promise<{ ok: boolean; index?: number; items?: RotationItem[]; error?: string }> {
  const p = payload as { srcPath?: unknown; thumb?: unknown; mime?: unknown } | null
  const srcPath = typeof p?.srcPath === 'string' && isAbsolute(p.srcPath) ? p.srcPath : null
  if (srcPath === null) return { ok: false, error: 'invalid path' }
  if (!(await historySourceAlive(srcPath))) return { ok: false, error: 'source missing' }
  const thumb = sanitizeThumb(p?.thumb)
  const rawMime = typeof p?.mime === 'string' && p.mime.startsWith('video/') ? p.mime : null
  const mime = rawMime ?? videoMimeFromName(srcPath) ?? 'video/mp4'
  const cfg = await readConfig()
  if (cfg.rotation.items.length >= MAX_ROTATION_ITEMS) return { ok: false, error: 'too many items' }
  // Same video twice would show two identical tiles that switch to the same
  // file: de-duplicate on the pointer, exactly like the history strip does.
  if (cfg.rotation.items.some(it => it.srcPath === srcPath)) {
    return { ok: false, error: 'already added' }
  }
  const fresh = await readConfig()
  fresh.rotation.items.push({ srcPath, mime, thumb })
  if (!(await writeConfig(fresh))) return { ok: false, error: 'config write failed' }
  return { ok: true, index: fresh.rotation.items.length - 1, items: fresh.rotation.items }
}

async function handleRotationRemove(payload: unknown): Promise<{ ok: boolean; items?: RotationItem[]; error?: string }> {
  const idx = (payload as { index?: unknown } | null)?.index
  if (typeof idx !== 'number' || !isFinite(idx)) return { ok: false, error: 'invalid index' }
  const cfg = await readConfig()
  const i = Math.floor(idx)
  if (i < 0 || i >= cfg.rotation.items.length) return { ok: false, error: 'not found' }
  const [removed] = cfg.rotation.items.splice(i, 1)
  cfg.rotation.current = Math.max(0, Math.min(cfg.rotation.current >= i ? cfg.rotation.current - 1 : cfg.rotation.current, Math.max(0, cfg.rotation.items.length - 1)))
  // Only a COPIED image owns a file here. A video entry points at the user's own
  // original, which must never be deleted just because they dropped it from a
  // pool -- that would destroy a file the plugin never owned.
  if (removed?.file !== undefined) {
    try { await rm(dshHomePath(DATA_DIR, ROTATION_DIR, removed.file), { force: true }) } catch { /* already gone */ }
  }
  if (!(await writeConfig(cfg))) return { ok: false, error: 'config write failed' }
  return { ok: true, items: cfg.rotation.items }
}

/** Record the wallpaper that is IN the slot right now. Used by the paths that
 *  hand the bytes to `rename`/`copyFile` rather than holding a Buffer (the raw
 *  upload, the URL download): read the promoted file back and archive a copy.
 *  A file already at the cap is still only a few hundred KB, and reading it
 *  here keeps the recording logic in one place. */
async function recordImageHistoryFromSlot(thumb: string, origin?: string): Promise<HistoryEntry[]> {
  try {
    const buf = await readFile(wallpaperPath())
    return await recordImageHistory(buf, thumb, origin)
  } catch (e) {
    console.warn('dsh-any-background: failed to archive the wallpaper for the recent strip', e)
    return []
  }
}

/** History floor: the copies live beside the pool but are owned by the
 *  "recently used" strip, so they get their own directory and their own sweep. */
const HISTORY_DIR = 'history'
const historyDir = (): string => dshHomePath(DATA_DIR, HISTORY_DIR)

/**
 * Serializes every read-modify-write of `wallpaperHistory`.
 *
 * Each recorder does "read config -> prepend entry -> write config". Several of
 * them run detached (`void recordX(...)`, right after an upload response), so two
 * can interleave: both read the same snapshot, both prepend only their own entry,
 * and the second write silently drops the first one's. That is how a wallpaper
 * swap could leave an orphan file in `history/` with no matching entry in the
 * config — the file was written, then the entry was clobbered.
 *
 * A single promise chain is enough: the plugin's config writes are all in this
 * one process, so an in-memory mutex covers every writer. It must never reject,
 * or the chain would stay broken.
 */
let historyWriteChain: Promise<unknown> = Promise.resolve()
function withHistoryLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = historyWriteChain.then(fn, fn)
  historyWriteChain = run.catch(() => undefined)
  return run
}

async function ensureHistoryDir(): Promise<void> {
  try { await mkdir(historyDir(), { recursive: true }) } catch { /* read paths tolerate absence */ }
}

/** Record an IMAGE wallpaper in the recent strip: write a full copy into
 *  `history/` (a few hundred KB) so the entry survives the original being
 *  moved or deleted, then push it to the front. The caller passes the bytes it
 *  just stored, and a thumbnail it already rendered.
 *
 *  Read-modify-write on the FRESHEST config, exactly like `handleRotationAdd`:
 *  a slider save landing inside this window must not be clobbered. */
async function recordImageHistory(buf: Buffer, thumb: string, origin?: string): Promise<HistoryEntry[]> {
  if (buf.length === 0) return []
  return withHistoryLock(async (): Promise<HistoryEntry[]> => {
  try {
    await ensureHistoryDir()
    const fresh = await readConfig()
    // Re-picking the same FILE must not write a second archived copy: the bytes
    // are identical, so the existing copy is reused and only the entry moves to
    // the front. Matching goes through `historyIdentity`, the same rule
    // `normalizeHistory` applies, so the two can never disagree.
    const key = origin === undefined ? null : historyIdentity({ kind: 'image', thumb: '', file: 'probe', origin, at: 0 })
    const prev = key === null
      ? undefined
      : fresh.wallpaperHistory.find(e => historyIdentity(e) === key)
    // Only reuse when the copy is really still on disk; otherwise fall through
    // to writing a fresh one rather than pointing the entry at a dead file.
    const prevFile = prev?.file !== undefined && existsSync(dshHomePath(DATA_DIR, HISTORY_DIR, prev.file))
      ? prev.file
      : null
    let file: string
    if (prevFile !== null) {
      file = prevFile
    } else {
      file = `h-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}.${imageExtFor(sniffImageMime(buf))}`
      await writeFile(dshHomePath(DATA_DIR, HISTORY_DIR, file), buf)
    }
    // A merged entry keeps its old thumbnail when this upload brought none.
    const thumbFinal = sanitizeThumb(thumb) || (prev?.thumb ?? '')
    const entry: HistoryEntry = { kind: 'image', thumb: thumbFinal, file, origin, at: Date.now() }
    const next = normalizeHistory([entry, ...fresh.wallpaperHistory])
    // Sweep the copies that just fell off the capped list.
    const keep = new Set(next.map(e => e.file).filter((f): f is string => typeof f === 'string'))
    await sweepHistoryFiles(keep)
    if (!(await writeConfig({ ...fresh, wallpaperHistory: next }))) {
      // The config write failed, so nothing references the copy: drop it rather
      // than leave an orphan the sweep would have to re-discover later.
      try { await rm(dshHomePath(DATA_DIR, HISTORY_DIR, file), { force: true }) } catch { /* best effort */ }
      return fresh.wallpaperHistory
    }
    // The caller answers its request with this, so it is the single source of
    // truth for the strip — no client-side polling.
    return next
  } catch (e) {
    // History is a convenience: a failure here must never fail the wallpaper
    // write itself, which already succeeded.
    try { return (await readConfig()).wallpaperHistory } catch { return [] }
  }
  })
}

/** A path arrives percent-encoded in a header. `decodeURIComponent` throws on a
 *  malformed sequence, so fall back to the raw value: a bad path then fails the
 *  "not absolute" check instead of turning into a 500. */
function decodeHeaderPath(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

/** Record a VIDEO wallpaper by POINTER only. `srcPath` comes from the desktop
 *  shell (`window.__DSH_HOST_PATHS__.pathFor`); a browser cannot produce one,
 *  so the web build simply records nothing. No bytes are copied: a video is
 *  routinely 100 MB+. */
async function recordVideoHistory(srcPath: string, thumb: string, mime: string | null): Promise<HistoryEntry[]> {
  if (!isAbsolute(srcPath)) return []
  return withHistoryLock(async (): Promise<HistoryEntry[]> => {
  try {
    const fresh = await readConfig()
    const entry: HistoryEntry = {
      kind: 'video',
      thumb: sanitizeThumb(thumb),
      srcPath,
      mime: mime !== null && mime.startsWith('video/') ? mime : undefined,
      at: Date.now(),
    }
    // Re-recording the clip that is already newest would otherwise fill the
    // strip with repeats of one file.
    const prev = fresh.wallpaperHistory.filter(e => !(e.kind === 'video' && e.srcPath === srcPath))
    const next = normalizeHistory([entry, ...prev])
    const keep = new Set(next.map(e => e.file).filter((f): f is string => typeof f === 'string'))
    await sweepHistoryFiles(keep)
    return (await writeConfig({ ...fresh, wallpaperHistory: next })) ? next : fresh.wallpaperHistory
  } catch (e) {
    console.warn('dsh-any-background: failed to record video history', e)
    try { return (await readConfig()).wallpaperHistory } catch { return [] }
  }
  })
}

/** Write a committed framing into the live config slot for its media type. */
async function setFraming(kind: 'image' | 'video', st: BgState): Promise<boolean> {
  return withHistoryLock(async () => {
    try {
      const fresh = await readConfig()
      const next: ThemeConfig = kind === 'video'
        ? { ...fresh, videoBgState: st }
        : { ...fresh, bgState: st }
      return await writeConfig(next)
    } catch { return false }
  })
}

/** Apply a stored framing to the config WITHOUT touching history. */
async function adoptFraming(kind: 'image' | 'video', st: BgState): Promise<void> {
  await setFraming(kind, normalizeBgState(st as unknown as Partial<BgState>))
}

/** Remember the crop on whichever history entry currently owns the foreground.
 *
 * Called after the editor commits. The entry is matched by the media the config
 * says is live (image → the archived copy behind the slot; video → `srcPath`),
 * so a commit always lands on the tile the user is actually looking at. Returns
 * the list so the response can carry it, same contract as every other writer.
 *
 * A miss (no entry yet, e.g. the picture was set before this feature existed) is
 * not an error: the framing is still saved in the config, it just has no tile
 * to attach to.
 */
async function stampFraming(kind: 'image' | 'video', st: BgState): Promise<HistoryEntry[]> {
  const clean = normalizeBgState(st as unknown as Partial<BgState>)
  return withHistoryLock(async (): Promise<HistoryEntry[]> => {
    try {
      const fresh = await readConfig()
      const list = fresh.wallpaperHistory
      // Newest-first: the live media is the head in the overwhelmingly common
      // case, and stamping the head is also the correct choice when the same
      // file appears once (de-duplication guarantees that).
      let idx = -1
      if (kind === 'image') {
        idx = list.findIndex(e => e.kind === 'image')
      } else {
        idx = list.findIndex(e => e.kind === 'video')
      }
      if (idx < 0) return list
      const next = list.slice()
      next[idx] = { ...next[idx]!, bgState: clean }
      await writeConfig({ ...fresh, wallpaperHistory: next })
      return next
    } catch { return [] }
  })
}

/** Drop `history/` copies no entry points at any more. Best effort: a file the
 *  sweep cannot remove is only wasted space, never a correctness problem. */
async function sweepHistoryFiles(keep: Set<string>): Promise<void> {
  try {
    for (const name of await readdir(historyDir())) {
      if (keep.has(name)) continue
      try { await rm(dshHomePath(DATA_DIR, HISTORY_DIR, name), { force: true }) } catch { /* best effort */ }
    }
  } catch { /* directory absent: nothing to sweep */ }
}

/** Is a video entry's original still there? The pointer is an absolute path
 *  OUTSIDE the plugin's store, so the answer changes without the plugin doing
 *  anything: a moved file, an unmounted volume, an evicted iCloud placeholder.
 *  `access` follows symlinks, so this reports the truth for a link too. */
async function historySourceAlive(srcPath: string): Promise<boolean> {
  try {
    const st = await stat(srcPath)
    return st.isFile()
  } catch {
    return false
  }
}

/** Activate a history entry: install that wallpaper again.
 *
 *  IMAGE — copy the stored copy over the active slot, like a rotation pick.
 *  VIDEO — the entry only holds a path, so the original is copied in now (this
 *    is the whole point of the pointer scheme) and the slot MIME follows the
 *    bytes. A missing original reports `source missing` instead of failing
 *    silently, so the strip can grey that entry out. */
/**
 * Drop one entry from the recent strip, and its archived copy with it.
 *
 * Deliberately does NOT touch the wallpaper slot: removing a tile from the
 * "recently used" list is not the same as removing the background — the picture
 * on screen may well be the one being forgotten, and it should stay.
 */
async function handleHistoryRemove(payload: unknown): Promise<{ ok: boolean; history?: HistoryEntry[]; error?: string }> {
  const idx = (payload as { index?: unknown } | null)?.index
  if (typeof idx !== 'number' || !isFinite(idx)) return { ok: false, error: 'invalid index' }
  return withHistoryLock(async () => {
    try {
      const fresh = await readConfig()
      const i = Math.floor(idx)
      const entry = fresh.wallpaperHistory[i]
      if (entry === undefined) return { ok: false, error: 'not found' }
      const next = fresh.wallpaperHistory.filter((_, n) => n !== i)
      if (!(await writeConfig({ ...fresh, wallpaperHistory: next }))) return { ok: false, error: 'write failed' }
      // Only after the list no longer references it, so a failed write can never
      // leave a tile pointing at a deleted copy.
      if (entry.kind === 'image') {
        const file = safeHistoryFile(entry.file)
        if (file !== null) {
          try { await rm(dshHomePath(DATA_DIR, HISTORY_DIR, file), { force: true }) } catch { /* already gone */ }
        }
      }
      return { ok: true, history: next }
    } catch (e) {
      console.warn('dsh-any-background: failed to remove a history entry', e)
      return { ok: false, error: 'write failed' }
    }
  })
}

/**
 * Move a strip entry to the front: the list is ordered by last USE, so clicking
 * a thumbnail has to re-stamp it, not just install the file. `at` is what the
 * ordering derives from, so it is bumped alongside the position.
 *
 * Takes the index rather than an identity because the caller already resolved
 * the entry it activated.
 */
async function touchHistory(index: number): Promise<HistoryEntry[]> {
  return withHistoryLock(async (): Promise<HistoryEntry[]> => {
    try {
      const fresh = await readConfig()
      const list = fresh.wallpaperHistory
      const entry = list[index]
      if (entry === undefined) return list
      const next = [{ ...entry, at: Date.now() }, ...list.filter((_, i) => i !== index)]
      // Returned so the response can carry the new order: the client rendered
      // the OLD order and has no other way to learn that this click re-stamped
      // the entry — which is why the list looked "updated on disk but frozen on
      // screen" until something else forced a re-read.
      return (await writeConfig({ ...fresh, wallpaperHistory: next })) ? next : list
    } catch (e) {
      // The wallpaper itself already switched; a failed reorder must not be
      // reported as a failed activation.
      console.warn('dsh-any-background: failed to reorder the recent strip', e)
      try { return (await readConfig()).wallpaperHistory } catch { return [] }
    }
  })
}

async function handleHistorySet(payload: unknown): Promise<{ ok: boolean; wallpaperUrl?: string; videoUrl?: string; videoKey?: string | null; history?: HistoryEntry[]; bgState?: BgState; error?: string }> {
  const idx = (payload as { index?: unknown } | null)?.index
  if (typeof idx !== 'number' || !isFinite(idx)) return { ok: false, error: 'invalid index' }
  const cfg = await readConfig()
  const i = Math.floor(idx)
  const entry = cfg.wallpaperHistory[i]
  if (entry === undefined) return { ok: false, error: 'not found' }
  try {
    if (entry.kind === 'image') {
      const file = safeHistoryFile(entry.file)
      if (file === null) return { ok: false, error: 'not found' }
      await copyFile(dshHomePath(DATA_DIR, HISTORY_DIR, file), wallpaperPath())
      // A video owns the foreground, so clear its state flags the same way a
      // rotation pick does; the client switches type and applies the URL.
      await clearVideoSlot()
      const history = await touchHistory(i)
      // Restore the crop along with the picture. `touchHistory` deep-copies the
      // entry, so read the framing from the returned list rather than the
      // (possibly stale) one this call started with.
      // ALWAYS adopt — including "no crop". Leaving the previous wallpaper's
      // framing in place when the target has none would apply one picture's
      // zoom/pan to another, and the next editor commit would then stamp that
      // borrowed crop onto the wrong entry.
      const restored = history.find(e => e.kind === 'image' && e.file === entry.file)?.bgState
      const applied = restored ?? DEFAULT_CONFIG.bgState
      await adoptFraming('image', applied)
      // Returned so the CLIENT can put it in its own config: the host wrote the
      // slot, but the client holds `cfg.bgState` in memory and its next save
      // would otherwise write the pre-restore value straight back.
      return { ok: true, wallpaperUrl: WALLPAPER_ROUTE, history, bgState: applied }
    }
    const srcPath = entry.srcPath
    if (srcPath === undefined) return { ok: false, error: 'not found' }
    if ((await installVideoFromPath(srcPath, entry.mime ?? null)) === null) {
      return { ok: false, error: 'source missing' }
    }
    const history = await touchHistory(i)
    const restored = history.find(e => e.kind === 'video' && e.srcPath === srcPath)?.bgState
    const applied = restored ?? DEFAULT_CONFIG.bgState
    await adoptFraming('video', applied)
    // Same reason as `handleRotationSet`: per-clip settings are indexed by this
    // path, so the client must learn it in the same step that switches the clip.
    return { ok: true, videoUrl: VIDEO_ROUTE, videoKey: srcPath, history, bgState: applied }
  } catch (e) {
    const code = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined
    console.error('dsh-any-background: failed to activate a history wallpaper', e)
    return { ok: false, error: code === 'ENOENT' ? 'source missing' : 'write failed' }
  }
}

/** Install the video at `srcPath` as the ACTIVE slot and return its MIME.
 *
 *  Shared by "restore from history" and "activate a rotation pool item": both
 *  switch the foreground to a video by pointer, and having two copies of this
 *  sequence is exactly how the crop-restore path drifted apart from the upload
 *  path before. Returns null when the source is gone (caller reports it).
 *
 *  Throws on a copy failure so each caller keeps its own error wording. */
async function installVideoFromPath(srcPath: string, declaredMime: string | null): Promise<string | null> {
  if (!(await historySourceAlive(srcPath))) return null
  const mime = declaredMime ?? videoMimeFromName(srcPath) ?? 'video/mp4'
  await ensureDir()
  const target = videoPathFor(mime)
  // One video owns the slot: retire every other variant, then copy the original
  // in (kernel-side, no heap round-trip for a 100 MB+ file).
  for (const name of VIDEO_CANDIDATES) {
    const p = dshHomePath(DATA_DIR, name)
    if (p !== target) await rm(p, { force: true })
  }
  await rm(target, { force: true }) // Windows copy refuses to overwrite an open/locked target
  await copyFile(srcPath, target)
  const fresh = await readConfig()
  await writeConfig({ ...fresh, videoMime: mime })
  await setVideoKey(srcPath)
  return mime
}

/** Best-effort MIME for a video pointer, from its extension alone. Only used
 *  when the entry did not record one. */
function videoMimeFromName(p: string): string | null {
  const m = /\.([A-Za-z0-9]+)$/.exec(p)
  if (m === null) return null
  switch (m[1]!.toLowerCase()) {
    case 'mp4': return 'video/mp4'
    case 'webm': return 'video/webm'
    case 'ogv':
    case 'ogg': return 'video/ogg'
    case 'mov': return 'video/quicktime'
    case 'mkv': return 'video/x-matroska'
    default: return null
  }
}

/** Liveness of every history entry, index-aligned with the stored list: image
 *  entries live in `history/` (true unless the sweep or a manual delete removed
 *  the copy), video entries live wherever the user keeps them. */
async function historyLiveness(): Promise<{ alive: boolean[]; missing: number[] }> {
  const cfg = await readConfig()
  const alive: boolean[] = []
  const missing: number[] = []
  for (let i = 0; i < cfg.wallpaperHistory.length; i++) {
    const e = cfg.wallpaperHistory[i]!
    let ok: boolean
    if (e.kind === 'image') {
      const file = safeHistoryFile(e.file)
      ok = file !== null && await exists(dshHomePath(DATA_DIR, HISTORY_DIR, file))
    } else {
      ok = e.srcPath !== undefined && await historySourceAlive(e.srcPath)
    }
    alive.push(ok)
    if (!ok) missing.push(i)
  }
  return { alive, missing }
}

/** Retire the stored video so an image wallpaper owns the foreground again. */
async function clearVideoSlot(): Promise<void> {
  for (const name of VIDEO_CANDIDATES) await rm(dshHomePath(DATA_DIR, name), { force: true })
  // No clip in the slot means no clip to remember settings for.
  await setVideoKey(null)
}

/** Identity of a pool item for the recent strip's de-duplication.
 *
 * A pool file lives inside the plugin's own store under a name the plugin
 * generated, so that name IS the stable identity of those bytes — unlike an
 * upload, where the identity is the path the user picked the file from. Returned
 * as an absolute path so it satisfies `origin`'s validation and can never
 * collide with a real user path (it is always under the data dir).
 *
 * Consequence, and it is the intended one: activating the same pool item twice
 * moves one tile rather than adding a second. */
function rotationOrigin(item: RotationItem): string | null {
  if (item.srcPath !== undefined) return item.srcPath
  return item.file !== undefined ? dshHomePath(DATA_DIR, ROTATION_DIR, item.file) : null
}

/** Activate a rotation item: copy its bytes over the active wallpaper slot and
 *  return the serve URL so the client applies it live (bytes never round-trip
 *  through the RPC response). */
/** Put a pool item into the foreground slot, whatever kind it is.
 *
 *  Images are copied into the wallpaper slot (kernel-side, so a multi-MB pool
 *  image never passes through the heap); videos are copied from the user's
 *  original into whichever `wallpaper.<ext>` name matches their MIME, retiring
 *  the other variants first (see `installVideoFromPath`).
 *
 *  Both activation paths -- the manual click (`handleRotationSet`) and the
 *  automatic advance (`advanceRotationIfDue`) -- differ only in what they do to
 *  the cursor afterwards, so the switching itself lives here once.
 *
 *  Returns the kind that ended up in the foreground, or an error code. */
async function applyPoolItem(item: RotationItem): Promise<{ kind: 'image' | 'video'; mime?: string; videoKey?: string } | { error: string }> {
  if (item.srcPath !== undefined) {
    try {
      const mime = await installVideoFromPath(item.srcPath, item.mime ?? null)
      if (mime === null) return { error: 'source missing' }
      // `videoKey` rides back so the caller can adopt it in the same step --
      // see the note on `handleRotationSet`.
      return { kind: 'video', mime, videoKey: item.srcPath }
    } catch (e) {
      const missing = typeof e === 'object' && e !== null && (e as { code?: string }).code === 'ENOENT'
      return { error: missing ? 'source missing' : 'write failed' }
    }
  }
  if (item.file === undefined) return { error: 'not found' }
  try {
    // An image takes the foreground back from a video: leaving the clip in its
    // slot would make the next `read` report BOTH urls, and the client would
    // resume the old video instead of the image it just switched to.
    await clearVideoSlot()
    await copyFile(dshHomePath(DATA_DIR, ROTATION_DIR, item.file), wallpaperPath())
    return { kind: 'image' }
  } catch (e) {
    const missing = typeof e === 'object' && e !== null && (e as { code?: string }).code === 'ENOENT'
    return { error: missing ? 'file missing' : 'write failed' }
  }
}

async function handleRotationSet(payload: unknown): Promise<{ ok: boolean; wallpaperUrl?: string; videoUrl?: string; videoKey?: string | null; history?: HistoryEntry[]; error?: string }> {
  const idx = (payload as { index?: unknown } | null)?.index
  if (typeof idx !== 'number' || !isFinite(idx)) return { ok: false, error: 'invalid index' }
  const cfg = await readConfig()
  const i = Math.floor(idx)
  const item = cfg.rotation.items[i]
  if (item === undefined) return { ok: false, error: 'not found' }
  const applied = await applyPoolItem(item)
  if ('error' in applied) {
    console.error('dsh-any-background: failed to activate a rotation item:', applied.error)
    return { ok: false, error: applied.error }
  }
  // Persist the cursor the way advanceRotationIfDue does — merged into the
  // FRESHEST on-disk config so a slider save landing inside this window is not
  // clobbered. Manual activation mirrors the client's own semantics: only
  // current moves; lastRotate fills in when it was never set, so a manual pick
  // does not reset the time-based cadence clock. A failed persist only
  // re-opens the reload race the client's debounced save already closes — the
  // wallpaper slot is switched either way, so this must not fail the response.
  try {
    const fresh = await readConfig()
    if (fresh.rotation.items[i] !== undefined) {
      const merged: ThemeConfig = {
        ...fresh,
        rotation: { ...fresh.rotation, current: i, lastRotate: fresh.rotation.lastRotate ?? new Date().toISOString() },
      }
      if (!(await writeConfig(merged))) {
        console.warn('dsh-any-background: rotation cursor did not persist (the client save will catch up)')
      }
    }
  } catch { /* best effort — see above */ }
  // A rotation step changes the current wallpaper, so it belongs in the recent
  // list — same rule as an upload: insert at the head, de-duplicate, cap.
  //
  // The pool entry already carries the thumbnail for exactly these bytes, so
  // pass it: the previous code recorded `''` here, which is why rotation steps
  // produced tiles with no picture. Awaited (not fire-and-forget) so the list is
  // final before the response and cannot be raced by the next action.
  let history: HistoryEntry[] = []
  try {
    // Kind-aware: an image step archives the promoted slot copy, while a video
    // step can only be recorded by POINTER. Recording a video through the image
    // recorder would archive a second full copy of a 100 MB+ file.
    if (applied.kind === 'video' && item.srcPath !== undefined) {
      history = await recordVideoHistory(item.srcPath, item.thumb, applied.mime ?? null)
    } else {
      history = await recordImageHistoryFromSlot(item.thumb, rotationOrigin(item) ?? undefined)
    }
  } catch { /* recorder logs and swallows */ }
  // `videoKey` is returned because the per-clip settings are indexed by it: the
  // client cannot look them up until it knows WHICH clip it is playing, and
  // waiting for the next `read` leaves a window where the 「视频播放」 chips write
  // against the previous clip (or nowhere at all).
  if (applied.kind === 'video') return { ok: true, videoUrl: VIDEO_ROUTE, videoKey: applied.videoKey ?? null, history }
  return { ok: true, wallpaperUrl: WALLPAPER_ROUTE, history }
}

/** Replace the whole rotation pool from an imported theme (v3 export): each
 *  entry's bytes are written under the name the exported config's metadata
 *  already points at, files the imported pool does not reference are dropped,
 *  and the config's item list is rebuilt. Wholesale replacement matches import
 *  semantics — the rotation state lands exactly as it left the source machine
 *  (a v2 export could not carry pool bytes, so its entries pointed at files
 *  that never travelled and every activation failed with 'file missing'). */
async function handleRotationRestore(payload: unknown): Promise<{ ok: boolean; items?: RotationItem[]; error?: string }> {
  const raw = (payload as { items?: unknown } | null)?.items
  if (!Array.isArray(raw)) return { ok: false, error: 'invalid payload' }
  const entries: Array<{ file: string; thumb: string; buf: Buffer }> = []
  for (const it of raw.slice(0, MAX_ROTATION_ITEMS)) {
    const e = (it ?? {}) as { file?: unknown; thumb?: unknown; dataUrl?: unknown }
    const file = safeRotationFile(e.file)
    if (file === null) return { ok: false, error: 'invalid file name' }
    if (entries.some(x => x.file === file)) continue
    const buf = decodeImageDataUrl(e.dataUrl)
    if (buf === null) return { ok: false, error: 'invalid image' }
    entries.push({ file, thumb: sanitizeThumb(e.thumb), buf })
  }
  await ensureDir()
  await ensureRotationDir()
  if (await exists(rotationDir())) {
    for (const name of await readdir(rotationDir())) {
      if (!entries.some(x => x.file === name)) {
        await rm(dshHomePath(DATA_DIR, ROTATION_DIR, name), { force: true })
      }
    }
  }
  try {
    for (const e of entries) await writeFile(dshHomePath(DATA_DIR, ROTATION_DIR, e.file), e.buf)
  } catch (err) {
    console.error('dsh-any-background: failed to restore the rotation pool', err)
    return { ok: false, error: 'write failed' }
  }
  // Merge the rebuilt item list into the FRESHEST on-disk config — the same
  // read-modify-write idiom as the other rotation handlers, so a concurrent
  // slider save cannot be clobbered. The cursor clamps into the new range.
  const items = entries.map(e => ({ file: e.file, thumb: e.thumb }))
  const fresh = await readConfig()
  const merged: ThemeConfig = {
    ...fresh,
    rotation: {
      ...fresh.rotation,
      current: Math.min(fresh.rotation.current, Math.max(0, items.length - 1)),
      items,
    },
  }
  if (!(await writeConfig(merged))) return { ok: false, error: 'config write failed' }
  return { ok: true, items }
}

async function videoUrl(): Promise<string | null> {
  return (await findVideoFile()) ? VIDEO_ROUTE : null
}

/** Guess a video MIME from the URL's path extension (fallback for servers that
 *  send no precise Content-Type). */
function videoMimeFromUrl(u: URL): string | null {
  const p = u.pathname.toLowerCase()
  if (/\.(mp4|m4v)$/.test(p)) return 'video/mp4'
  if (/\.webm$/.test(p)) return 'video/webm'
  if (/\.(ogg|ogv)$/.test(p)) return 'video/ogg'
  if (/\.(mov|qt)$/.test(p)) return 'video/quicktime'
  if (/\.(mkv|mk3d|mka)$/.test(p)) return 'video/x-matroska'
  return null
}

/** Download a background video from a network URL and store it in the video
 *  slot (streamed to a temp file — never buffered whole), then record the MIME
 *  in the config so findVideoFile/serve resolve immediately. */
async function writeVideoFromUrl(url: string | null): Promise<{ ok: boolean; mime?: string; error?: string }> {
  if (url === null) return { ok: false, error: 'invalid url' }
  let u: URL
  try { u = new URL(url) } catch { return { ok: false, error: 'invalid url' } }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, error: 'unsupported scheme' }
  let res: Response
  try {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), VIDEO_FETCH_TIMEOUT)
    try { res = await fetch(url, { redirect: 'follow', signal: ctl.signal }) }
    finally { clearTimeout(timer) }
  } catch (e) {
    return { ok: false, error: e instanceof Error && e.name === 'AbortError' ? 'timeout' : 'network error' }
  }
  if (!res.ok) return { ok: false, error: `http ${res.status}` }
  let mime = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
  if (mime === '' || mime === 'application/octet-stream' || mime === 'binary/octet-stream') {
    mime = videoMimeFromUrl(u) ?? 'video/mp4'
  }
  if (!mime.startsWith('video/')) return { ok: false, error: 'not a video' }
  const declared = Number(res.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > VIDEO_FETCH_MAX) return { ok: false, error: 'too large' }
  await ensureDir()
  const tmp = dshHomePath(DATA_DIR, VIDEO_DOWNLOAD_TMP)
  const target = videoPathFor(mime)
  try {
    if (res.body === null) return { ok: false, error: 'empty response' }
    const out = createWriteStream(tmp)
    let received = 0
    let failed = false
    const nodeStream = Readable.fromWeb(res.body as any)
    // The 2 GB cap makes a hard total-time budget meaningless on slower links;
    // arm an inactivity watchdog that refreshes on every chunk instead.
    let idle: NodeJS.Timeout | null = null
    const clearIdle = (): void => { if (idle !== null) { clearTimeout(idle); idle = null } }
    const pokeIdle = (): void => {
      clearIdle()
      idle = setTimeout(() => { nodeStream.destroy(); fail() }, VIDEO_FETCH_IDLE_TIMEOUT)
    }
    const fail = (): void => {
      if (failed) return
      failed = true
      clearIdle()
      out.destroy()
      rmWhenClosed(out, tmp)
    }
    nodeStream.on('data', (chunk: Buffer) => {
      pokeIdle()
      received += chunk.byteLength
      if (received > VIDEO_FETCH_MAX) {
        nodeStream.destroy()
        fail()
      }
    })
    nodeStream.on('end', clearIdle)
    nodeStream.on('aborted', fail)
    nodeStream.on('error', fail)
    out.on('error', fail)
    pokeIdle()
    await new Promise<void>((resolve, reject) => {
      nodeStream.pipe(out)
      out.on('finish', () => resolve())
      out.on('close', () => { if (failed) reject(new Error('download failed')) })
      nodeStream.on('error', () => reject(new Error('download failed')))
    })
    if (failed) return { ok: false, error: 'read failed' }
    // One video owns the slot: clear every other variant, then promote.
    for (const name of VIDEO_CANDIDATES) {
      const p = dshHomePath(DATA_DIR, name)
      if (p !== target) await rm(p, { force: true })
    }
    await rm(target, { force: true }) // Windows rename refuses to overwrite
    await rename(tmp, target)
    // Record the MIME server-side so the serve route resolves the correct
    // file even before the client's next config write lands.
    const cfg = await readConfig()
    if (cfg.videoMime !== mime) {
      cfg.videoMime = mime
      await writeConfig(cfg)
    }
    // A fetched clip has no local path, so it has no identity to remember
    // settings under: it always plays with the default.
    await setVideoKey(null)
    return { ok: true, mime }
  } catch (e) {
    console.error('dsh-any-background: failed to download the background video', e)
    void rm(tmp, { force: true })
    return { ok: false, error: e instanceof Error && e.message === 'download failed' ? 'read failed' : 'write failed' }
  }
}

/** Persist a video from a data URL (null removes every variant); only used
 *  for removal and small legacy/import payloads. */
async function writeVideo(dataUrl: string | null): Promise<boolean> {
  await ensureDir()
  try {
    if (dataUrl === null) {
      for (const name of VIDEO_CANDIDATES) await rm(dshHomePath(DATA_DIR, name), { force: true })
      await setVideoKey(null)
      return true
    }
    const m = /^data:(video\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl)
    if (!m) return false
    const target = videoPathFor(m[1]!)
    for (const name of VIDEO_CANDIDATES) {
      const p = dshHomePath(DATA_DIR, name)
      if (p !== target) await rm(p, { force: true })
    }
    await writeFile(target, Buffer.from(m[2]!, 'base64'))
    return true
  } catch (e) {
    console.error('dsh-any-background: failed to write the background video', e)
    return false
  }
}

/** Drop a partial upload's temp file once its sink is really closed. Windows
 *  refuses to unlink a file that still has an open handle, so removing it in the
 *  same tick as `out.destroy()` silently fails and leaves the aborted transfer
 *  on disk (up to the full limit) until some later upload overwrites it. */
function rmWhenClosed(out: any, tmp: string): void {
  const drop = (): void => { void rm(tmp, { force: true }) }
  if (out.closed === true) drop()
  else out.once('close', drop)
}

/** Reject an oversized upload with a real status and tear the transfer down.
 *  The bare req.destroy()+fail() path left the client holding a network error
 *  with no way to tell "too large" from "connection died". The body is machine
 *  readable (`error` + the enforced `limit`) so the panel can phrase the
 *  refusal in the user's own language, with `message` kept for logs. */
function rejectOversizedUpload(req: any, res: any, fail: () => void, limit: string): void {
  try {
    res.writeHead(413, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'too large', limit, message: `too large (limit ${limit})` }))
  } catch { /* response already sent */ }
  fail()
  try { req.destroy() } catch { /* already gone */ }
}

/** Stream the stored video: correct MIME, no caching, Range answers so the
 *  browser can seek (snapshot capture does). */
async function serveVideo(req: any, res: any): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    // A POST here means the exact-matched upload route is missing from this
    // process (old build): tell the user to restart instead of a bare 405.
    res.writeHead(405, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'video route only serves GET/HEAD; uploads need the plugin upload route — restart the web server to load it' }))
    return
  }
  try {
    const found = await findVideoFile()
    if (found === null) {
      res.writeHead(404)
      res.end('no background video stored')
      return
    }
    const st = await stat(found.path)
    const mime = found.mime ?? 'application/octet-stream'
    const baseHeaders = { 'Content-Type': mime, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' }
    const range = typeof req.headers.range === 'string' ? req.headers.range.trim() : ''
    const m = /^bytes=(\d*)-(\d*)$/.exec(range)
    if (m !== null && (m[1] !== '' || m[2] !== '')) {
      let start: number
      let end: number
      if (m[1] === '') {
        const suffix = parseInt(m[2]!, 10)
        start = Math.max(0, st.size - suffix)
        end = st.size - 1
      } else {
        start = parseInt(m[1]!, 10)
        end = m[2] !== '' ? Math.min(parseInt(m[2]!, 10), st.size - 1) : st.size - 1
      }
      if (start >= st.size || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${st.size}` })
        res.end()
        return
      }
      res.writeHead(206, { ...baseHeaders, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 })
      if (req.method === 'HEAD') { res.end(); return }
      createReadStream(found.path, { start, end }).pipe(res)
      return
    }
    res.writeHead(200, { ...baseHeaders, 'Content-Length': st.size })
    if (req.method === 'HEAD') { res.end(); return }
    createReadStream(found.path).pipe(res)
  } catch (e) {
    console.error('dsh-any-background: failed to serve the background video', e)
    try { res.writeHead(500); res.end() } catch { /* response already sent */ }
  }
}

/** Accept a raw video upload (POST): pipe the body into a temp file, then
 *  rename it into the MIME-derived slot. Aborted transfers clean up. */
async function handleVideoUpload(req: any, res: any): Promise<void> {
  if (req.method !== 'POST') {
    res.writeHead(405)
    res.end()
    return
  }
  const contentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : ''
  const mime = contentType.split(';')[0]!.trim()
  if (!mime.startsWith('video/')) {
    req.resume()
    res.writeHead(415, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'unsupported media type, expected video/*' }))
    return
  }
  try {
    await ensureDir()
    // Own temp file: a concurrent wallpaper upload must not corrupt this one.
    const tmp = dshHomePath(DATA_DIR, VIDEO_UPLOAD_TMP)
    const target = videoPathFor(mime)
    const out = createWriteStream(tmp)
    let received = 0
    let failed = false
    const fail = () => {
      if (failed) return
      failed = true
      out.destroy()
      rmWhenClosed(out, tmp)
    }
    req.on('aborted', fail)
    req.on('error', fail)
    req.on('data', (chunk: Buffer) => {
      // Idempotent: the destroy below needs a moment, and every chunk that
      // still arrives would otherwise re-send the 413 on a finished response.
      if (failed) return
      received += chunk.byteLength
      if (received > VIDEO_UPLOAD_MAX) rejectOversizedUpload(req, res, fail, '2 GB')
    })
    out.on('error', () => {
      fail()
      try { res.writeHead(500); res.end() } catch { /* response already sent */ }
    })
    req.pipe(out)
    out.on('finish', async () => {
      if (failed) return
      try {
        // One video owns the slot: clear every other variant, then promote.
        for (const name of VIDEO_CANDIDATES) {
          const p = dshHomePath(DATA_DIR, name)
          if (p !== target) await rm(p, { force: true })
        }
        // Windows rename refuses to overwrite (EEXIST): drop the old one first.
        await rm(target, { force: true })
        await rename(tmp, target)
        // Record the MIME server-side right away (mirrors writeVideoFromUrl), so
        // a reload between this response and the client's next config write
        // still resolves the correct file instead of renaming it by the old MIME.
        const cfg = await readConfig()
        if (cfg.videoMime !== mime) {
          cfg.videoMime = mime
          await writeConfig(cfg)
        }
        // Record the recent-usage entry BEFORE answering, and return the
        // resulting list — same contract as the image upload, so the strip never
        // has to poll and can never race its own reorder.
        // `x-dab-src-path` and `x-dab-thumb` are set by the desktop client from
        // the shell's path bridge; a browser sends neither, so the web build
        // records no video history at all (by design — it has no path).
        const rawSrc = req.headers['x-dab-src-path']
        const srcPath = typeof rawSrc === 'string' ? decodeHeaderPath(rawSrc) : ''
        const thumb = typeof req.headers['x-dab-thumb'] === 'string' ? req.headers['x-dab-thumb'] : ''
        let history: HistoryEntry[] = []
        try {
          history = srcPath !== '' && isAbsolute(srcPath)
            ? await recordVideoHistory(srcPath, thumb, mime)
            : (await readConfig()).wallpaperHistory
        } catch { /* recorder logs and swallows */ }
        // The clip that just landed is the one the settings card edits.
        try { await setVideoKey(isAbsolute(srcPath) ? srcPath : null) } catch { /* non-fatal */ }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, history }))
      } catch (e) {
        console.error('dsh-any-background: failed to finalize the uploaded video', e)
        void rm(tmp, { force: true })
        try { res.writeHead(500); res.end() } catch { /* response already sent */ }
      }
    })
  } catch (e) {
    console.error('dsh-any-background: failed to accept the video upload', e)
    try { res.writeHead(500); res.end() } catch { /* response already sent */ }
  }
}

/** Stream the stored wallpaper: sniffed MIME, no caching (uploads and rotation
 *  replace the file in place). */
async function serveWallpaper(req: any, res: any): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'wallpaper route only serves GET/HEAD' }))
    return
  }
  try {
    const st = await stat(wallpaperPath())
    if (st.size === 0) {
      res.writeHead(404)
      res.end()
      return
    }
    // Stream just the first 16 bytes so MIME sniffing never pulls a multi-MB
    // wallpaper into memory.
    const head = await readHead(wallpaperPath(), 16)
    if (head === null) {
      res.writeHead(404)
      res.end('no wallpaper stored')
      return
    }
    const mime = sniffImageMime(head)
    res.writeHead(200, { 'Content-Type': mime, 'Content-Length': st.size, 'Cache-Control': 'no-store' })
    if (req.method === 'HEAD') { res.end(); return }
    createReadStream(wallpaperPath()).pipe(res)
  } catch {
    res.writeHead(404)
    res.end('no wallpaper stored')
  }
}

/** Accept a raw wallpaper upload (POST): pipe the body straight into the
 *  wallpaper slot — no base64 inflation, original pixels preserved. */
async function handleWallpaperUpload(req: any, res: any): Promise<void> {
  if (req.method !== 'POST') {
    res.writeHead(405)
    res.end()
    return
  }
  const contentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : ''
  const mime = contentType.split(';')[0]!.trim()
  if (!mime.startsWith('image/')) {
    req.resume()
    res.writeHead(415, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'unsupported media type, expected image/*' }))
    return
  }
  try {
    await ensureDir()
    const tmp = dshHomePath(DATA_DIR, UPLOAD_TMP)
    const out = createWriteStream(tmp)
    let received = 0
    let failed = false
    const fail = () => {
      if (failed) return
      failed = true
      out.destroy()
      rmWhenClosed(out, tmp)
    }
    req.on('aborted', fail)
    req.on('error', fail)
    out.on('error', () => {
      fail()
      try { res.writeHead(500); res.end() } catch { /* response already sent */ }
    })
    req.on('data', (chunk: Buffer) => {
      // Idempotent (see the video upload above).
      if (failed) return
      received += chunk.byteLength
      if (received > WALLPAPER_UPLOAD_MAX) rejectOversizedUpload(req, res, fail, '100 MB')
    })
    req.pipe(out)
    out.on('finish', async () => {
      if (failed) return
      try {
        if (received === 0) {
          fail()
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'empty upload' }))
          return
        }
        // The declared Content-Type said image/*, but the bytes must agree —
        // the same fence as writeWallpaperFromUrl and the font upload, so a
        // mislabeled or hostile body is refused instead of persisted (the
        // serve route would re-sniff it later, but the stored slot would
        // render as a broken image either way).
        const head = await readHead(tmp, 12)
        if (head === null || !isImageBytes(head)) {
          await rm(tmp, { force: true })
          res.writeHead(415, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'not an image' }))
          return
        }
        // Windows rename refuses to overwrite (EEXIST): drop the old one first.
        await rm(wallpaperPath(), { force: true })
        await rename(tmp, wallpaperPath())
        // Record the entry BEFORE answering, and hand the resulting list back in
        // the response.
        //
        // It used to be fire-and-forget after the response, which forced the
        // client to poll for it — and that poll raced the strip's own reorder,
        // so the list could land on screen stale or shuffled. The bookkeeping is
        // a few file ops under the history lock; awaiting it makes the response
        // the single authoritative answer, and the client needs no polling at
        // all. It stays best-effort: a failure here is logged and swallowed so a
        // history problem can never fail an upload that has already landed.
        const thumb = typeof req.headers['x-dab-thumb'] === 'string' ? req.headers['x-dab-thumb'] : ''
        // The path the user picked the file from, when the desktop shell can
        // supply it — this is what lets the strip recognise a repeat pick.
        const rawOrigin = req.headers['x-dab-src-path']
        const origin = typeof rawOrigin === 'string' ? decodeHeaderPath(rawOrigin) : undefined
        let history: HistoryEntry[] = []
        try {
          history = await recordImageHistoryFromSlot(thumb, origin)
        } catch { /* recordImageHistoryFromSlot already logs and swallows */ }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, wallpaperUrl: WALLPAPER_ROUTE, history }))
      } catch (e) {
        console.error('dsh-any-background: failed to finalize the wallpaper upload', e)
        void rm(tmp, { force: true })
        try { res.writeHead(500); res.end() } catch { /* response already sent */ }
      }
    })
  } catch (e) {
    console.error('dsh-any-background: failed to accept the wallpaper upload', e)
    try { res.writeHead(500); res.end() } catch { /* response already sent */ }
  }
}

/** Serve one rotation-pool image by its `?f=<name>` query. The name goes
 *  through the same pattern fence the config sanitizer uses (bare file name
 *  with a known image extension), so there is no path traversal; unfenced like
 *  the other image serve routes (an <img> fetch carries no auth headers). */
async function serveRotationFile(req: any, res: any): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405)
    res.end()
    return
  }
  let name: string | null = null
  try {
    name = safeRotationFile(new URL(req.url ?? '/', 'http://localhost').searchParams.get('f'))
  } catch {
    name = null
  }
  if (name === null) {
    res.writeHead(400)
    res.end('invalid file name')
    return
  }
  try {
    const p = dshHomePath(DATA_DIR, ROTATION_DIR, name)
    const st = await stat(p)
    const head = await readHead(p, 12)
    if (head === null) throw new Error('unreadable')
    res.writeHead(200, { 'Content-Type': sniffImageMime(head), 'Content-Length': st.size, 'Cache-Control': 'no-store' })
    if (req.method === 'HEAD') { res.end(); return }
    createReadStream(p).pipe(res)
  } catch {
    res.writeHead(404)
    res.end('no such rotation image')
  }
}

/** Stream the stored custom font: sniffed MIME, no caching (uploads replace
 *  the file in place). Fonts need no Range support — the browser fetches once. */
async function serveFont(req: any, res: any): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'font route only serves GET/HEAD' }))
    return
  }
  try {
    const found = await findFontFile()
    if (found === null) {
      res.writeHead(404)
      res.end('no custom font stored')
      return
    }
    const st = await stat(found.path)
    res.writeHead(200, { 'Content-Type': found.mime, 'Content-Length': st.size, 'Cache-Control': 'no-store' })
    if (req.method === 'HEAD') { res.end(); return }
    createReadStream(found.path).pipe(res)
  } catch (e) {
    console.error('dsh-any-background: failed to serve the custom font', e)
    try { res.writeHead(500); res.end() } catch { /* response already sent */ }
  }
}

/** Accept a raw font upload (POST): pipe the body into a temp file, sniff the
 *  container format from its magic bytes (rejecting anything that is not a
 *  recognizable font), then rename it into the format-derived slot and record
 *  the MIME in the config so serve/find resolve immediately. */
async function handleFontUpload(req: any, res: any): Promise<void> {
  if (req.method !== 'POST') {
    res.writeHead(405)
    res.end()
    return
  }
  try {
    await ensureDir()
    const tmp = dshHomePath(DATA_DIR, FONT_UPLOAD_TMP)
    const out = createWriteStream(tmp)
    let received = 0
    let failed = false
    const fail = () => {
      if (failed) return
      failed = true
      out.destroy()
      rmWhenClosed(out, tmp)
    }
    req.on('aborted', fail)
    req.on('error', fail)
    out.on('error', () => {
      fail()
      try { res.writeHead(500); res.end() } catch { /* response already sent */ }
    })
    req.on('data', (chunk: Buffer) => {
      // Idempotent (see the video upload above).
      if (failed) return
      received += chunk.byteLength
      if (received > FONT_UPLOAD_MAX) rejectOversizedUpload(req, res, fail, '100 MB')
    })
    req.pipe(out)
    out.on('finish', async () => {
      if (failed) return
      try {
        if (received === 0) {
          fail()
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'empty upload' }))
          return
        }
        // Sniff the true container from the leading bytes: the browser's
        // Content-Type only reflects the file picker's guess.
        const head = await new Promise<Buffer>((resolve, reject) => {
          const chunks: Buffer[] = []
          const s = createReadStream(tmp, { start: 0, end: 15 })
          s.on('data', (c: Buffer) => chunks.push(c))
          s.on('end', () => resolve(Buffer.concat(chunks)))
          s.on('error', reject)
        })
        const mime = sniffFontMime(head)
        if (mime === null) {
          fail()
          res.writeHead(415, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'not a font (expected ttf/otf/woff/woff2)' }))
          return
        }
        const target = fontPathFor(mime)
        // One font owns the slot: clear every other variant, then promote.
        for (const name of FONT_CANDIDATES) {
          const p = dshHomePath(DATA_DIR, name)
          if (p !== target) await rm(p, { force: true })
        }
        // Windows rename refuses to overwrite (EEXIST): drop the old one first.
        await rm(target, { force: true })
        await rename(tmp, target)
        // Record the MIME server-side right away (mirrors the video slot), so a
        // reload between this response and the client's next config write still
        // resolves the correct file.
        const cfg = await readConfig()
        if (cfg.fontMime !== mime) {
          cfg.fontMime = mime
          await writeConfig(cfg)
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, fontUrl: FONT_ROUTE, mime }))
      } catch (e) {
        console.error('dsh-any-background: failed to finalize the font upload', e)
        void rm(tmp, { force: true })
        try { res.writeHead(500); res.end() } catch { /* response already sent */ }
      }
    })
  } catch (e) {
    console.error('dsh-any-background: failed to accept the font upload', e)
    try { res.writeHead(500); res.end() } catch { /* response already sent */ }
  }
}

/** Remove every stored font variant and clear the recorded MIME. */
async function removeFontFile(): Promise<boolean> {
  try {
    for (const name of FONT_CANDIDATES) await rm(dshHomePath(DATA_DIR, name), { force: true })
    await rm(dshHomePath(DATA_DIR, FONT_UPLOAD_TMP), { force: true })
    const cfg = await readConfig()
    if (cfg.fontMime !== null) {
      cfg.fontMime = null
      await writeConfig(cfg)
    }
    return true
  } catch (e) {
    console.error('dsh-any-background: failed to remove the custom font', e)
    return false
  }
}

const NS = 'dshAnyBackground'
const RPC_CHANNEL = '/dsh-any-background'
const RPC_BODY_MAX = 300 * 1024 * 1024

/** Advance the rotation pool when its cadence is due: pick the next item,
 *  copy it over the active wallpaper slot, and persist the rotation state.
 *  Runs inside `read` so a reload restores the NEW wallpaper directly — the
 *  old one never reaches the screen. The client's maybeRotate stays as a
 *  fallback and skips when this already advanced (the `rotated` flag).
 *  The due/next math is the SHARED implementation (`src/shared/rotation.ts`)
 *  so both halves can never disagree on a day/week boundary. */
async function advanceRotationIfDue(): Promise<boolean> {
  const cfg = await readConfig()
  const rot = cfg.rotation
  if (!rotationDue(rot)) return false
  const now = new Date()
  const idx = pickNextRotationIndex(rot)
  const item = rot.items[idx]
  if (item === undefined) return false
  const applied = await applyPoolItem(item)
  if ('error' in applied) {
    console.error('dsh-any-background: failed to advance the rotation pool:', applied.error)
    return false
  }
  // A rotation step is a background change, so it belongs in the recent list —
  // the same rule `handleRotationSet` follows, dispatched by the media that
  // actually landed in the foreground (`applied.kind`): a video is recorded by
  // POINTER, an image by archiving the slot copy. Recorded BEFORE the config
  // write below, so the `read` that triggered this advance answers with a
  // config that already carries the new entry.
  try {
    if (applied.kind === 'video' && item.srcPath !== undefined) {
      await recordVideoHistory(item.srcPath, item.thumb, applied.mime ?? null)
    } else {
      await recordImageHistoryFromSlot(item.thumb, rotationOrigin(item) ?? undefined)
    }
  } catch { /* recorder logs and swallows */ }
  // The foreground TYPE moves with the pool item, and this is the one switch
  // the manual path (`handleRotationSet`) gets from its client and the
  // automatic one has nobody to get it from. Without it `backgroundType` stayed
  // on the previous media, so `read` reported BOTH slot URLs and the client kept
  // painting the old one: a pool of videos never took the screen on a reload
  // (the step was invisible, and the clip's bytes sat in the slot unused).
  // `videoMime` / `videoKey` need no line here — `installVideoFromPath` already
  // wrote them, and the image branch's `clearVideoSlot()` already cleared the key.
  //
  // Persist merged into the FRESHEST on-disk config, under the same lock the
  // recorders use: the browser half saves slider moves on a 250 ms debounce and
  // the history record above just wrote, so writing the snapshot read at the top
  // of this function (before the multi-MB file copy) would clobber either. The
  // merge builds a COPY — readConfig hands back its cached object, and mutating
  // that in place would leave the cache describing a rotation the disk never got
  // if the write below fails. The rotation fields come from the freshest config
  // too, with only the cursor and the cadence stamp overridden.
  // A failed write means lastRotate/current never land on disk — report "not
  // advanced" so the client-side fallback performs (and persists) the switch.
  const persisted = await withHistoryLock(async () => {
    const fresh = await readConfig()
    return writeConfig({
      ...fresh,
      rotation: { ...fresh.rotation, current: idx, lastRotate: now.toISOString() },
      backgroundType: applied.kind,
    })
  })
  if (!persisted) return false
  return true
}

/** Dispatch one decoded RPC method to the matching persistence routine and
 *  return the wire `result` half of the server-response envelope. */
async function handleRpcMethod(
  endpoint: string,
  payload: unknown,
  hostInfo: Promise<HostInfo>,
): Promise<{ ok: boolean; value?: unknown; error?: { code: string; message: string; details: object } }> {
  const method = endpoint.slice(`${NS}/`.length)
  try {
    switch (method) {
      case 'read': {
        // Advance a due rotation BEFORE reading the wallpaper slot, so the
        // restore on (re)load paints the new picture from the first apply.
        const rotated = await advanceRotationIfDue()
        // Image, video and font all travel as serve URLs, never as bytes.
        const config = await readConfig()
        // Backfill the clip identity for a video that was installed before
        // `videoKey` existed: without it the client has no key to store
        // per-clip settings under, and the 「视频播放」 buttons do nothing. The
        // recent strip is the server's own record of which source path produced
        // the bytes now in the slot, so this is authoritative here (the client's
        // fallback is only for the window between install and this read).
        if (config.backgroundType === 'video' && config.videoKey === null && config.videoMime !== null) {
          const newest = config.wallpaperHistory.find(e => e.kind === 'video' && typeof e.srcPath === 'string')
          if (newest?.srcPath !== undefined) {
            config.videoKey = newest.srcPath
            try { await writeConfig({ ...config }) } catch { /* the read still works */ }
          }
        }
        // First run: no theme-config.json has ever been written. The CLIENT
        // owns the first persist — it writes the browser half's full default
        // set and re-reads once on this flag. The server used to write its own
        // defaults here too, which made every fresh install do two full-config
        // writes before the first paint finished.
        const firstRun = !(await exists(configPath()))
        // The three slot probes are independent — resolve them concurrently
        // instead of paying three sequential stat/read round-trips. (The locals
        // cannot reuse the probe function names `videoUrl`/`fontUrl`.)
        const [wpServeUrl, vidServeUrl, fntServeUrl, host] = await Promise.all([wallpaperServeUrl(), videoUrl(), fontUrl(), hostInfo])
        // `host` is the front door's verdict; the client picks a per-version
        // adapter from it and lets the DOM arbitrate when the release is
        // undetermined. See `host-compat/`.
        return { ok: true, value: { config, wallpaperUrl: wpServeUrl, videoUrl: vidServeUrl, fontUrl: fntServeUrl, rotated, firstRun, host } }
      }
      case 'writeConfig': {
        // `wallpaperHistory` is HOST-OWNED and must be taken from disk, never
        // from the payload. The browser keeps its own copy of the whole config
        // and rewrites it on every slider save / `persistConfig()`; that copy
        // is only refreshed through `syncMeta`, which no upload path calls.
        // So a client write arriving right after an upload used to replace the
        // just-recorded entry with the stale list — the recent strip silently
        // stopped growing. The host is the only party that knows what was
        // uploaded, so it is the only writer of this field.
        const incoming = (payload as { config?: unknown } | null)?.config as ThemeConfig ?? ({} as ThemeConfig)
        // Under the same lock the recorders use: the read of the current list
        // and the write that preserves it have to be one step, or a recorder
        // can land in between and be clobbered by exactly the bug above.
        const value = await withHistoryLock(async () => {
          const disk = await readConfig()
          return writeConfig({ ...incoming, wallpaperHistory: disk.wallpaperHistory })
        })
        return { ok: true, value }
      }
      case 'setWallpaper': {
        const p = payload as { dataUrl?: unknown; thumb?: unknown } | null
        const t = typeof p?.thumb === 'string' ? p.thumb : ''
        return { ok: true, value: await writeWallpaper((p?.dataUrl ?? null) as string | null, t) }
      }
      case 'setVideo':
        return { ok: true, value: await writeVideo(((payload as { dataUrl?: unknown } | null)?.dataUrl ?? null) as string | null) }
      case 'setWallpaperUrl': {
        const p = payload as { url?: unknown; thumb?: unknown } | null
        const t = typeof p?.thumb === 'string' ? p.thumb : ''
        return { ok: true, value: await writeWallpaperFromUrl((p?.url ?? null) as string | null, t) }
      }
      case 'setVideoUrl':
        return { ok: true, value: await writeVideoFromUrl(((payload as { url?: unknown } | null)?.url ?? null) as string | null) }
      case 'rotationAdd':
        return { ok: true, value: await handleRotationAdd(payload) }
      case 'rotationAddVideo':
        return { ok: true, value: await handleRotationAddVideo(payload) }
      case 'rotationRemove':
        return { ok: true, value: await handleRotationRemove(payload) }
      case 'rotationSet':
        return { ok: true, value: await handleRotationSet(payload) }
      case 'historySet':
        return { ok: true, value: await handleHistorySet(payload) }
      case 'historyAlive':
        // Which video entries still point at a file that exists. The client
        // greys the dead ones out instead of offering a click that fails.
        return { ok: true, value: await historyLiveness() }
      case 'historyRemove':
        return { ok: true, value: await handleHistoryRemove(payload) }
      case 'framingSet': {
        // The editor committed a crop: persist it into the live slot AND onto
        // the history entry that owns the foreground, so returning to that
        // wallpaper later restores the position the user chose.
        const p = payload as { kind?: unknown; bgState?: unknown } | null
        const kind = p?.kind === 'video' ? 'video' : 'image'
        const st = normalizeBgState((p?.bgState ?? {}) as Partial<BgState>)
        await setFraming(kind, st)
        return { ok: true, value: { ok: true, history: await stampFraming(kind, st) } }
      }
      case 'historyList':
        // The strip after an upload. The host records the entry AFTER the
        // upload response is already sent (history must never delay or fail the
        // upload), so the client's own copy is stale by the time it re-renders —
        // the list only used to update after a full reload. Re-read it here.
        // Waits on the same lock the recorders use, so a record still in flight
        // is included rather than missed.
        return { ok: true, value: await withHistoryLock(async () => (await readConfig()).wallpaperHistory) }
      case 'rotationRestore':
        return { ok: true, value: await handleRotationRestore(payload) }
      case 'removeFont':
        return { ok: true, value: await removeFontFile() }
      default:
        return { ok: false, error: { code: 'dsh-any-background/bad-request', message: `unknown endpoint ${endpoint}`, details: { issues: [] } } }
    }
  } catch (e) {
    return { ok: false, error: { code: 'dsh-any-background/internal', message: e instanceof Error ? e.message : String(e), details: {} } }
  }
}

/**
 * Read the running app's install anchor for release detection without ever
 * touching an undeclared service property on the plugin's own context.
 *
 * `ctx.profileContext?.installAnchor` is NOT safe: cordis's context proxy
 * serves service lookups through a `get` trap that THROWS for a property the
 * fiber did not inject (`cannot get property "…" without inject`), and an
 * optional chain only short-circuits a null *value* — it cannot catch a throw
 * from the read itself (verified against cordis 4.0.1's handler). Nor can the
 * service be added to the top-level `inject`: that would make the plugin wait
 * for a service some profiles never register.
 *
 * A nested `ctx.inject([...])` gives both: the callback runs with the service
 * when it exists and is never called when it does not, and the read inside it
 * is a declared one. Returns null when the service is absent, which `detect.ts`
 * treats as "no anchor" and falls back to the launcher layout.
 */
function readInstallAnchor(ctx: any): Promise<unknown> {
  return new Promise(resolve => {
    let settled = false
    const done = (v: unknown): void => { if (!settled) { settled = true; resolve(v) } }
    try {
      ctx.inject(['profileContext'], (scoped: any) => {
        try {
          const pc: unknown = scoped?.profileContext
          done(pc !== null && typeof pc === 'object' ? (pc as { installAnchor?: unknown }).installAnchor : undefined)
        } catch {
          done(undefined)
        }
      })
    } catch {
      done(undefined)
    }
    // The nested fiber may never start (no such service in this profile).
    // A short grace window keeps boot from stalling on it; detection then runs
    // the launcher-layout fallback exactly as it does on a host without the
    // service at all.
    setTimeout(() => done(undefined), 150)
  })
}

// ── Startup sweep ─────────────────────────────────────────────────────────────
// Crash leftovers and orphans the write paths cannot clean themselves:
//   · *.upload.tmp / video.download.tmp — a killed process leaves them behind
//     (the failure paths only run while the process is alive);
//   · theme-config.json.corrupt-<ts> — archived bad configs accumulate
//     forever; keep the newest few for manual recovery, drop the rest;
//   · rotation/ files the config no longer references — a pool write whose
//     config write failed (or a corrupt-config reset) strands them permanently.
// The sweep runs only at plugin load, before any user action. An unreferenced
// rotation file must also be older than the grace window, so a pool add whose
// config write is still in flight on another tab never loses its bytes.
const KEEP_CORRUPT_ARCHIVES = 3
const ORPHAN_GRACE_MS = 10 * 60 * 1000

async function sweepDataDir(): Promise<void> {
  try {
    const entries = await readdir(dataDir())
    for (const name of entries) {
      if (name === UPLOAD_TMP || name === VIDEO_UPLOAD_TMP || name === FONT_UPLOAD_TMP || name === VIDEO_DOWNLOAD_TMP) {
        await rm(dshHomePath(DATA_DIR, name), { force: true })
      }
    }
    // Newest-first by mtime; everything past the keep-count goes.
    const corrupts: Array<{ name: string; mtime: number }> = []
    for (const name of entries) {
      if (!/^theme-config\.json\.corrupt-\d+$/.test(name)) continue
      try {
        const st = await stat(dshHomePath(DATA_DIR, name))
        corrupts.push({ name, mtime: st.mtimeMs })
      } catch { /* vanished mid-sweep */ }
    }
    corrupts.sort((a, b) => b.mtime - a.mtime)
    for (const c of corrupts.slice(KEEP_CORRUPT_ARCHIVES)) {
      await rm(dshHomePath(DATA_DIR, c.name), { force: true })
    }
    if (await exists(rotationDir())) {
      const referenced = new Set((await readConfig()).rotation.items.map(it => it.file))
      const now = Date.now()
      for (const name of await readdir(rotationDir())) {
        if (referenced.has(name)) continue
        const p = dshHomePath(DATA_DIR, ROTATION_DIR, name)
        try {
          if (now - (await stat(p)).mtimeMs < ORPHAN_GRACE_MS) continue
        } catch { continue }
        await rm(p, { force: true })
      }
    }
  } catch {
    // A sweep failure is never worth failing the boot over.
  }
}

export function apply(ctx: any): void {
  // Clean crash leftovers before anything else touches the data dir.
  void sweepDataDir()
  // The host release is decided once, here, from the anchor the running app was
  // composed with (`installAnchor` is that app's own package.json). A detection
  // that throws must not take the `read` RPC down with it — that is the call the
  // UI restores the whole theme from — so the failure answer is `unknown`, which
  // sends the client half back to DOM-shape probing.
  const hostInfo: Promise<HostInfo> = resolveHostInfo(readInstallAnchor(ctx)).catch(e => {
    console.warn('dsh-any-background: host release detection failed, falling back to DOM probing', e)
    return UNKNOWN_HOST_INFO
  })
  // Register every route inside a connection+webServer-injected scope, exactly
  // as the connection plugin mounts its own `/api` transport. Doing this
  // synchronously in `apply` fails with "cannot get property webServer without
  // inject" on hosts where webServer is not yet resolvable at apply time.
  // The RPC channel is mounted here directly through `webServer.register`
  // (rather than `connection.rpc.handle`, whose effect binds to the connection
  // service's own context and never mounts on some 0.1.5 hosts), mirroring the
  // working `/api` route: bridge the JSON envelope inline, and leave admission
  // to whichever shape the host offers (see the block below).
  ctx.inject(['connection', 'webServer'], (webCtx: any) => {
    // ── Which admission shape is this host? ──────────────────────────────
    // Up to 0.2.1-rc.3 every route was public and the plugin fenced the two
    // writing surfaces itself through `connection.requestRejection(req)`.
    // 0.2.2-rc.2 removed that method and gave each route its own `auth` policy,
    // defaulting to `required`. Both halves of that change break the old code
    // at once, and silently: a handler that still calls `requestRejection`
    // throws on its FIRST line (the webserver answers 400, so every RPC fails
    // and the client restores an empty theme — the "all my wallpapers are
    // gone" report), while a serve route that never declared `auth` now answers
    // 401 to the browser's credential-free `<img>`/`<video>` fetch.
    //
    // Detect the shape once and keep BOTH hosts working, with every surface
    // keeping exactly the policy it always had:
    //   · RPC channel + the POST upload routes — authenticated. Legacy: the
    //     manual fence. New: the route's own `auth: 'required'`, which the
    //     webserver enforces BEFORE the handler runs and reports by passing the
    //     admitted Peer as the third argument — so there is nothing left to
    //     re-check here, and a second `admit` would only mint a Peer nobody
    //     uses.
    //   · the GET/HEAD serve routes — credential-free, because `<img>` and
    //     `<video>` fetch them. Legacy: no fence at all. New: an explicit
    //     `auth: 'anonymous'`; Connection's source checks still apply to those.
    // The `auth` field is added ONLY on the new shape: an older webserver never
    // saw it, so the legacy registration stays byte-identical.
    const legacyAdmission = typeof webCtx.connection?.requestRejection === 'function'
    if (!legacyAdmission && typeof webCtx.connection?.admit !== 'function') {
      console.warn('dsh-any-background: connection exposes neither requestRejection nor admit — the route auth policy is the only fence')
    }
    const routeAuth = (policy: 'anonymous' | 'required'): { auth?: 'anonymous' | 'required' } =>
      legacyAdmission ? {} : { auth: policy }

    webCtx.effect(
      () => webCtx.webServer.register({
        kind: 'prefix',
        path: RPC_CHANNEL,
        ...routeAuth('required'),
        handler: async (req: any, res: any) => {
          // Legacy only: on the new shape the route policy already admitted (or
          // refused) this request before the handler was called.
          if (legacyAdmission) {
            const rejection = webCtx.connection.requestRejection(req)
            if (rejection !== undefined) {
              res.writeHead(rejection)
              res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
              return
            }
          }
          if (req.method !== 'POST') {
            res.writeHead(405, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ok: false, error: { code: 'dsh-any-background/bad-request', message: 'expected POST', details: {} } }))
            return
          }
          // Byte-carrying payloads (video / wallpaper / font uploads) stream to
          // disk over their own HTTP routes; this channel carries JSON only.
          // Reject an oversized declared length BEFORE buffering it into memory:
          // the in-loop cap below still guards a lying or chunked sender.
          const declaredLen = Number(req.headers['content-length'] ?? '')
          if (Number.isFinite(declaredLen) && declaredLen > RPC_BODY_MAX) {
            res.writeHead(413, { 'Content-Type': 'application/json', connection: 'close' })
            res.end(JSON.stringify({ ok: false, error: { code: 'dsh-any-background/too-large', message: `body exceeds ${RPC_BODY_MAX} bytes; uploads must use the binary routes`, details: {} } }))
            return
          }
          const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname
          const endpoint = pathname.startsWith(`${RPC_CHANNEL}/`) ? pathname.slice(RPC_CHANNEL.length + 1) : undefined
          if (endpoint === undefined || endpoint.length === 0) {
            res.writeHead(404)
            res.end()
            return
          }
          const chunks: Buffer[] = []
          let received = 0
          for await (const chunk of req) {
            const buf = chunk as Buffer
            received += buf.byteLength
            if (received > RPC_BODY_MAX) {
              res.writeHead(413, { connection: 'close' })
              res.end()
              req.destroy()
              return
            }
            chunks.push(buf)
          }
          let env: { type?: unknown; rpcId?: unknown; method?: unknown; payload?: unknown }
          try {
            env = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ok: false, error: { code: 'dsh-any-background/bad-request', message: 'body is not JSON', details: {} } }))
            return
          }
          if (env === null || typeof env !== 'object' || env.type !== 'client-request' || typeof env.rpcId !== 'string' || typeof env.method !== 'string') {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ok: false, error: { code: 'dsh-any-background/bad-request', message: 'invalid client-request envelope', details: {} } }))
            return
          }
          if (env.method !== endpoint) {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ type: 'server-response', rpcId: env.rpcId, result: { ok: false, error: { code: 'dsh-any-background/bad-request', message: `method ${env.method} does not match endpoint ${endpoint}`, details: { issues: [] } } } }))
            return
          }
          const result = await handleRpcMethod(endpoint, env.payload, hostInfo)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ type: 'server-response', rpcId: env.rpcId, result }))
        },
      }),
      'dsh-any-background: rpc channel',
    )
    // Longest prefix wins over the RPC channel's shorter one; exact beats
    // prefix, so uploads land in the upload handler even though UPLOAD_ROUTE
    // sits inside VIDEO_ROUTE. Effects auto-dispose with the injected scope.
    // The GET/HEAD serve routes stay open (the browser's <img>/<video> fetches
    // carry no auth headers); the POST upload routes get the same Host/Origin
    // fence as the RPC channel so a stray cross-origin page cannot write files.
    // On the new shape that fence IS the route's `auth: 'required'`, and the
    // raw handler is handed over so the webserver awaits it and sees its errors.
    const fenceUpload = (handler: (req: any, res: any) => Promise<void>) => (req: any, res: any): void => {
      if (!legacyAdmission) { void handler(req, res); return }
      const rejection = webCtx.connection.requestRejection(req)
      if (rejection !== undefined) {
        res.writeHead(rejection)
        res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
        return
      }
      void handler(req, res)
    }
    const uploadHandler = (handler: (req: any, res: any) => Promise<void>) =>
      legacyAdmission ? fenceUpload(handler) : handler
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'prefix', path: VIDEO_ROUTE, handler: serveVideo, ...routeAuth('anonymous') }),
      'dsh-any-background: video route',
    )
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: UPLOAD_ROUTE, handler: uploadHandler(handleVideoUpload), ...routeAuth('required') }),
      'dsh-any-background: upload route',
    )
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'prefix', path: WALLPAPER_ROUTE, handler: serveWallpaper, ...routeAuth('anonymous') }),
      'dsh-any-background: wallpaper route',
    )
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: WALLPAPER_UPLOAD_ROUTE, handler: uploadHandler(handleWallpaperUpload), ...routeAuth('required') }),
      'dsh-any-background: wallpaper upload route',
    )
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'prefix', path: ROTATION_FILE_ROUTE, handler: serveRotationFile, ...routeAuth('anonymous') }),
      'dsh-any-background: rotation file route',
    )
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'prefix', path: FONT_ROUTE, handler: serveFont, ...routeAuth('anonymous') }),
      'dsh-any-background: font route',
    )
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: FONT_UPLOAD_ROUTE, handler: uploadHandler(handleFontUpload), ...routeAuth('required') }),
      'dsh-any-background: font upload route',
    )
  })
}
