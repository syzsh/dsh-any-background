export interface ThemeSnapshot {
  preference: string; revision: number
  active: { colorScheme: string; tokens: Record<string, string> }
  themes: Array<{ id: string; colorScheme: string; tokens: Record<string, string> }>
}
export interface ThemeService {
  getTheme(): ThemeSnapshot; setTheme(id: string): void
  register(def: { id: string; colorScheme: string; tokens: Record<string, string> }): () => void
  overrideTokens(source: string, overrides: Record<string, Record<string, string>>): () => void
}
export interface LocaleService {
  register(ns: string, dicts: { zh: Record<string, string>; en: Record<string, string> }): unknown
  bind(ns: string): (key: string) => string
  subscribe(cb: () => void): () => void; getSnapshot(): { active: string }
}
export interface SlotsService {
  inject(slot: string, register: () => unknown): void
  register(meta: Record<string, unknown>, component: () => unknown): unknown
}
export interface ConnectionService {
  rpc: { call(channel: string, endpoint: string, payload: unknown): Promise<unknown> }
}
/**
 * An observable store INSTANCE — what `defineStore` returns on newer host
 * builds. Older ones (`@deepseek-ai/dsh-client-store` 0.1.2-alpha.x) instead
 * return a declaration `{ spec, create(scopeKey) }` that the renderer
 * instantiates per scope, so the plugin must normalize before it reads
 * `getSnapshot` or `actions` off the object it asked for.
 */
export interface StoreInstance<S = ThemeStoreState> {
  getSnapshot: () => S
  subscribe: (onChange: () => void) => () => void
  /** Draft-baked actions: the same object the settings slot hands to `inject`. */
  actions: BoundActions
}

export interface Ctx {
  effect(cb: () => unknown, label?: string): void
  on(event: string, cb: (...a: any[]) => void): () => void
  /**
   * Cordis dynamic injection: runs the callback once every named service is
   * available (immediately when it already is, later when the providing plugin
   * mounts after this one) and never when it never arrives. Optional in this
   * declaration because the plugin only relies on it for the better-sidebar
   * integration, which must degrade to a no-op on a build that lacks it.
   */
  inject?(deps: string[], cb: (scope: Ctx) => void): unknown
  locale: LocaleService; slots: SlotsService; theme: ThemeService; connection: ConnectionService
}

export interface BgState { zoom: number; x: number; y: number; iw: number; ih: number }

/** Per-part main interface opacities (0..1). */
export interface PartOpacities {
  /** Main background (--dsw-alias-bg-base). */
  bg: number
  /** Sidebar (--dsw-specific-sidebar-fill). */
  sidebar: number
  /** Cards/panels (--dsw-alias-bg-layer-1/2/3, --dsw-specific-menu). */
  card: number
  /** Input/control surfaces (--dsw-specific-input-major). */
  input: number
}

/** Per-part interface blur (px, 0..60), applied via backdrop-filter. */
export interface PartBlurs {
  /** Main background (AppFrame grid). */
  bg: number
  /** Sidebar column. */
  sidebar: number
  /** Cards/panels (the center column's option boxes inside the settings dialog). */
  card: number
  /** Settings panel. */
  settings: number
  /** Conversation text region (message column of the chat view). */
  chat: number
  /** Trajectory view surface. */
  trajectory: number
  /** Input/control surfaces ([data-composer-card], [data-cordis-panel], and the
   *  takeover cards that sit in the composer seat beside the capsule). */
  input: number
  /** Third-party workbench panel (dsh-better-sidebar bottom panel). */
  panel: number
  /** Produced/artifact surfaces (highlighted code blocks + produced chips). */
  produced: number
  /** Header popovers: the Agent Team panel and the background-job list. */
  header: number
  /** Session header bar — the conversation's title / actions / view-tab row.
   *  Inert where the host renders that slot bare (before 0.1.7-alpha.1). */
  headerBar: number
}

/** Text-stroke color of one surface group. A preset key plus the free color
 *  used when the key is 'custom' — presets ('theme', 'auto') re-derive from
 *  the live theme so they follow scheme/color changes without a rewrite. */
export interface StrokeConfig {
  /** Stroke width in px (0 = off, 0.5 steps). */
  width: number
  /** 'auto' (contrast the font color) | 'gray' | 'black' | 'white' | 'theme' | 'custom'. */
  color: 'auto' | 'gray' | 'black' | 'white' | 'theme' | 'custom'
  /** Free hex color consumed only when color === 'custom'. */
  customColor: string
}

/** Per-part text stroke (-webkit-text-stroke), same group keys as PartBlurs. */
export type PartStrokes = Record<keyof PartBlurs, StrokeConfig>

export type BackgroundType = 'image' | 'video' | 'mesh' | 'shader' | 'pattern'

/** Adaptive placement of a static (image/video) background. */
export type BgMode = 'fit' | 'fill' | 'stretch' | 'tile' | 'center'

/** Forced interface scheme: 'auto' derives light/dark from the color's lightness. */
export type SchemeOverride = 'auto' | 'light' | 'dark' | 'system'

/** Who owns the ink of the desktop caption strip's chrome — the native menubar
 *  (「应用 / 编辑」) and the sidebar's fixed caption controls.
 *   · `auto`   — the strip's own composite: the picked palette past ~85% opacity, the
 *                wallpaper's brightness below it (0.3.8 behaviour, what made an
 *                invisible white toggle visible again).
 *   · `theme`  — the interface's own label tokens, i.e. nothing is overridden
 *                (0.3.7 behaviour, what issue #30 asked for).
 *   · `white` / `black` — pinned, whatever the strip or the theme says.
 *  The two reports of the same situation (dark theme, bright wallpaper, low sidebar
 *  opacity) wanted opposite answers, so the conflict is the user's to settle. */
export type CaptionInkMode = 'auto' | 'theme' | 'white' | 'black'

/** Appearance-only snapshot a saved profile (or built-in preset) restores.
 *  Wallpaper files are machine-local and deliberately excluded. */
export interface ProfileAppearance {
  color: [number, number, number] | null
  opacities: PartOpacities
  blurs: PartBlurs
  strokes: PartStrokes
  settingsOpacity: number
  wallpaperOpacity: number
  blur: number
  chatTextOpacity: number
  trajectoryOpacity: number
  panelOpacity: number
  /** Opacity of produced/artifact surfaces (0 = none, 1 = solid). */
  producedOpacity: number
  /** Opacity of the header popovers (Agent Team panel + job list). */
  headerOpacity: number
  /** Opacity of the session header bar (inert on hosts that render the slot bare). */
  headerBarOpacity: number
}

/** A named, saved appearance profile. */
export interface ProfileEntry {
  id: string
  name: string
  createdAt: string
  config: ProfileAppearance
}

/** One candidate wallpaper in the rotation pool (server-side file + thumbnail). */
/**
 * One rotation pool entry. Exactly one of the two pointers is set, mirroring
 * the "recently used" strip: images are copied into the pool (`file`), videos
 * keep only the absolute original path (`srcPath`) because a pool of 30 items
 * x a 100 MB+ clip is not something to duplicate on disk.
 *
 * A `srcPath` item is only as alive as the user's file: it can be moved or
 * deleted, so the UI must treat a missing source as a dead tile rather than a
 * broken click.
 */
export interface RotationItem {
  file?: string
  srcPath?: string
  mime?: string
  thumb: string
}

/** One recently used wallpaper in the strip under the preview. Exactly one
 *  pointer is set: `file` is a copy kept under `history/` (images — a few
 *  hundred KB, survives the original being moved), `srcPath` is the absolute
 *  original path (videos — never copied, desktop-only because a browser cannot
 *  expose a path). */
export interface HistoryEntry {
  kind: 'image' | 'video'
  thumb: string
  file?: string
  srcPath?: string
  mime?: string
  /** Source path the file was picked from (desktop shell only). The host uses it
   *  to recognise a repeat pick; the client only ever echoes it back. */
  origin?: string
  at: number
}

/** Wallpaper rotation pool + cadence. Advancing copies the chosen file into
 *  the active wallpaper slot, so the rest of the pipeline is untouched. */
/** How often the pool advances (see `shared/rotation.ts`, which owns the math).
 *  Mirrors `RotationInterval` there; `weekly` was removed in favour of the two
 *  sub-hour cadences. */
export type RotationInterval = 'reload' | 'm10' | 'm30' | 'hourly' | 'daily'

export interface RotationConfig {
  enabled: boolean
  mode: 'shuffle' | 'order'
  interval: RotationInterval
  /** Index of the item currently active. */
  current: number
  items: RotationItem[]
  /** ISO timestamp of the last automatic advance (drives the time cadences). */
  lastRotate: string | null
}

/** Day/night profile auto-switch schedule. */
export interface ScheduleConfig {
  enabled: boolean
  /** 'time' switches at fixed clock times; 'system' follows prefers-color-scheme. */
  mode: 'time' | 'system'
  dayProfile: string | null
  nightProfile: string | null
  /** HH:MM — the day profile applies from dayStart until nightStart. */
  dayStart: string
  nightStart: string
}

export interface MeshGradientParams {
  type: 'mesh'
  seed: number
  scale: number
  intensity: number
}

export interface ShaderParams {
  type: 'shader'
  preset: 'aurora' | 'nebula' | 'noise' | 'starfield'
  speed: number
  scale: number
  /** Visual random seed; changing it regenerates the same preset with new variation. */
  seed: number
}

export interface PatternParams {
  type: 'pattern'
  preset: 'dots' | 'waves' | 'poly' | 'rain' | 'contour' | 'meta'
  density: number
  scale: number
  /** Visual random seed; changing it regenerates the same preset with new variation. */
  seed: number
}

export type GeneratedBgParams = MeshGradientParams | ShaderParams | PatternParams

/** Material-You-style palette extracted from a wallpaper or generated background. */
export interface ColorPalette {
  /** Dominant / primary hue (HSL). */
  primary: [number, number, number]
  /** Secondary / analogous hue. */
  secondary: [number, number, number]
  /** Tertiary / complementary accent. */
  tertiary: [number, number, number]
  /** Neutral surface used for backgrounds. */
  surface: [number, number, number]
  /** Average lightness of the source image (0..1) for auto light/dark. */
  luminance: number
}

/** One clip's playback settings (see `ThemeConfig.videoPrefs`). */
export interface VideoPref {
  rate: number
  gapMs: number
  freeze: boolean
}

/** Settings a clip uses until it gets its own: 1x, loop with no gap. Must match
 *  the host's `DEFAULT_VIDEO_PREF` — a clip the server has no entry for has to
 *  look the same in both halves. */
export const DEFAULT_VIDEO_PREF: VideoPref = { rate: 1, gapMs: 0, freeze: false }

export interface ThemeConfig {
  /** Saved HSL theme color; null means "use the system theme". */
  color: [number, number, number] | null
  /** Per-part main interface opacities. */
  opacities: PartOpacities
  /** Per-part interface blur (px). */
  blurs: PartBlurs
  /** Per-part text stroke (width + color). */
  strokes: PartStrokes
  /** Settings-panel opacity (0..1). */
  settingsOpacity: number
  /** Wallpaper opacity (0..1). */
  wallpaperOpacity: number
  /** Wallpaper blur (px, 0..60). */
  blur: number
  /** Wallpaper placement state (zoom + fractional center + intrinsic size). */
  bgState: BgState
  /** Video placement state — a separate slot so editing the video framing
   *  never clobbers the image framing and vice versa. */
  videoBgState: BgState
  /** Current background source type. */
  backgroundType: BackgroundType
  /** Placement mode for image/video backgrounds (default: editor-driven fit). */
  bgMode: BgMode
  /** MIME type of the persisted video background (null when none stored). */
  videoMime: string | null
  /** Per-clip playback settings, keyed by the clip's source path. A clip with no
   *  entry plays with `DEFAULT_VIDEO_PREF`. */
  videoPrefs: Record<string, VideoPref>
  /** Source path of the clip currently in the slot (null when unknown). */
  videoKey: string | null
  /** MIME type of the persisted custom font (null when none stored). */
  fontMime: string | null
  /** Whether the stored custom font is applied to the interface. */
  fontEnabled: boolean
  /** Parameters for generated backgrounds (not used for images). */
  generatedBg: GeneratedBgParams | null
  /** Whether to regenerate generated backgrounds on page reload. */
  regenerateOnReload: boolean
  /** Translucent tint over the conversation text region (0 = none, 1 = solid). */
  chatTextOpacity: number
  /** Translucent tint over the trajectory view surface (0 = none, 1 = solid). */
  trajectoryOpacity: number
  /** Opacity of the dsh-better-sidebar workbench panel (0 = none, 1 = solid). */
  panelOpacity: number
  /** Opacity of produced/artifact surfaces (0 = none, 1 = solid). */
  producedOpacity: number
  /** Opacity of the header popovers (Agent Team panel + job list). */
  headerOpacity: number
  /** Opacity of the session header bar (inert on hosts that render the slot bare). */
  headerBarOpacity: number
  /** Who wins on the desktop caption strip when the theme's direction and the strip's
   *  actual brightness disagree — see `CaptionInkMode`. */
  captionInk: CaptionInkMode
  /** Whether the third-party compatibility pins are active (`third-party.ts`): another
   *  plugin's surface that fills from a token this plugin fades gets pinned back to a
   *  legible density. A behavior switch like `fontEnabled`, so it is not part of a
   *  profile's appearance snapshot. */
  protectThirdParty: boolean
  /** Whether swapping the wallpaper (manual pick / URL / video / an automatic
   *  rotation step) re-extracts the theme color from the new picture. A behavior
   *  switch like `fontEnabled`, so it is not part of a profile's appearance
   *  snapshot. Default false — see the host half's field comment. */
  extractColorOnSwap: boolean
  /** Recently used wallpapers (newest first, capped by the host half). */
  wallpaperHistory: HistoryEntry[]
  /** Saved appearance profiles. */
  profiles: ProfileEntry[]
  /** Wallpaper rotation pool + cadence. */
  rotation: RotationConfig
  /** Day/night profile auto-switch schedule. */
  schedule: ScheduleConfig
  /** Forced interface scheme. */
  schemeOverride: SchemeOverride
  /** Id of the profile last applied. */
  activeProfile: string | null
}

/** State shape of the section's reactive store (URL, color, background type). */
export interface ThemeStoreState {
  url: string | null
  rev: number
  colorRev: number
  color: [number, number, number] | null
  backgroundType: BackgroundType
  generatedBg: GeneratedBgParams | null
  bgRev: number
  regenerateOnReload: boolean
  /** Config metadata snapshot (profiles / rotation / schedule / scheme). */
  profiles: ProfileEntry[]
  rotation: RotationConfig
  /** Recently used wallpapers (newest first); rides on `metaRev` since the host
   *  owns the list. */
  wallpaperHistory: HistoryEntry[]
  schedule: ScheduleConfig
  schemeOverride: SchemeOverride
  activeProfile: string | null
  metaRev: number
}

/** Props the slots host injects into the theme section. */
/** Why a binary upload (wallpaper / video / font) was refused. The node half
 *  tags the reason and echoes the limit it enforced for a size refusal, so the
 *  panel can say what happened in the user's own language — a bare "the fetch
 *  failed" left an oversized wallpaper looking like a silent no-op. */
export interface UploadOutcome {
  ok: boolean
  refusal?: { kind: 'too-large' | 'http'; status: number; limit?: string }
}

export interface ThemeSectionProps {
  t: (key: string) => string
  /** Wheel/input color in HSV space. */
  hue: number
  sat: number
  lit: number
  /** Commit a new color (HSV); the section converts to HSL for storage. */
  setColor: (h: number, s: number, l: number) => void
  /** Point the wallpaper at a serve URL whose bytes are already persisted
   *  (raw upload / URL download / rotation). null removes the stored image. */
  setWpFromServer: (url: string | null, history?: HistoryEntry[]) => void
  /** Commit an editor crop: applied locally, persisted by the host, and stamped
   *  onto the history entry that owns the foreground. */
  commitFraming: (kind: 'image' | 'video', bgState: { zoom: number; x: number; y: number; iw: number; ih: number }) => Promise<void>
  /** Set/remove the background video. Prefers the raw Blob (streamed to
   *  disk over the binary upload route); a data URL string is the small-file
   *  legacy path through RPC. Resolves with the upload's outcome so the caller
   *  can report a refusal (the local playback starts either way).
   *  `srcFile` is the picked File itself: the desktop shell can turn it into a
   *  real path, which is what lets a video enter the recent strip WITHOUT
   *  copying it. Pass `null` when the origin is not a local pick (import). */
  setVideo: (source: Blob | string | null, mime: string | null, srcFile?: File | null) => Promise<UploadOutcome>
  setOps: (ops: PartOpacities) => void
  setBlurs: (blurs: PartBlurs) => void
  setStrokes: (strokes: PartStrokes) => void
  /** Upload a font file (raw bytes stream to disk); resolves with the stored
   *  MIME on success, or a refusal the caller can report. */
  setFont: (file: File) => Promise<UploadOutcome>
  /** Remove the stored custom font. */
  removeFont: () => void
  /** Toggle the stored custom font on/off without deleting it. */
  setFontEnabled: (v: boolean) => void
  setSop: (v: number) => void
  setPanelOp: (v: number) => void
  setBgType: (type: BackgroundType) => void
  setGeneratedBg: (params: GeneratedBgParams) => void
  regenerateBg: () => void
  setRegenerateOnReload: (v: boolean) => void
  extractColor: () => Promise<boolean>
  /** Persist the "re-extract the theme color when the wallpaper changes" switch. */
  setExtractColorOnSwap: (v: boolean) => void
  /** Save the current appearance as a named profile. */
  saveProfile: (name: string) => boolean
  /** Apply a saved profile by id. */
  applyProfile: (id: string) => boolean
  /** Overwrite a saved profile's appearance with the CURRENT one, keeping its
   *  name and id (the card's 「更新」 button). */
  updateProfile: (id: string) => boolean
  /** Whether the live appearance differs from what `id` has stored -- i.e. the
   *  card should offer 「更新」 instead of 「应用」. Compared field by field on
   *  the appearance bundle only (not on name/createdAt, which the button never
   *  writes). */
  profileIsDirty: (id: string) => boolean
  /** Delete a saved profile by id. */
  deleteProfile: (id: string) => boolean
  /** Rename a saved profile by id. */
  renameProfile: (id: string, name: string) => boolean
  /** Duplicate a saved profile under a fresh id (copy of name + appearance). */
  duplicateProfile: (id: string) => boolean
  /** Apply a built-in preset's appearance bundle. */
  applyPreset: (appearance: ProfileAppearance) => void
  /** Force the interface scheme ('auto' derives it from the color lightness). */
  setSchemeOverride: (v: SchemeOverride) => void
  /** Patch the day/night schedule config. */
  setSchedule: (patch: Partial<ScheduleConfig>) => void
  /** Patch the wallpaper rotation config (mode/interval/enabled). */
  setRotation: (patch: Partial<RotationConfig>) => void
  /** Add image files to the rotation pool. */
  addRotationItems: (files: File[]) => Promise<boolean>
  /** Re-install a recently used wallpaper by index (see `wallpaperHistory`).
   *  Resolves false when the entry's source is gone (a deleted video original). */
  setFromHistory: (index: number) => Promise<boolean>
  /** Indices of recent entries whose source no longer resolves, so the strip
   *  can grey them out instead of offering a click that fails. */
  historyMissing: () => Promise<number[]>
  /** Remove a rotation item by index. */
  removeRotationItem: (index: number) => Promise<boolean>
  /** Immediately advance the rotation to the next item. */
  rotateNow: () => Promise<boolean>
  /** Install a specific pool item (clicking its thumbnail), rather than
   *  advancing the rotation cursor to the next one. */
  activateRotationItem: (index: number) => Promise<boolean>
  /** Drop one entry from the recent strip (its archived copy goes with it). */
  removeWallpaperHistory: (index: number) => Promise<boolean>
  /** Download a background video from a network URL and activate it. */
  setVideoFromUrl: (url: string) => Promise<boolean>
  /** Download the current theme (config + wallpaper data URL) as JSON. */
  exportTheme: () => void
  /** Import a theme JSON: applies config + wallpaper and persists to disk. */
  importTheme: (file: File) => Promise<boolean>
  useStore: <T>(selector: (s: ThemeStoreState) => T) => T
}

/** The store's bound actions the slots host hands to sectionInject. */
export interface BoundActions {
  syncBg: (url: string | null, rev: number, backgroundType?: BackgroundType, generatedBg?: GeneratedBgParams | null, bgRev?: number, regenerateOnReload?: boolean) => void
  syncColor: (hsv: [number, number, number], rev: number) => void
  syncMeta: (profiles: ProfileEntry[], rotation: RotationConfig, schedule: ScheduleConfig, schemeOverride: SchemeOverride, activeProfile: string | null, rev: number, history?: HistoryEntry[]) => void
}

export interface RpcResultLike { ok: boolean; value?: any; error?: any }
