import { access, copyFile, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { Readable } from "node:stream";
import { dshHomePath } from "@deepseek-ai/dsh-home-paths";
//#region src/host-compat/channel.ts
/** What this plugin supports, in upgrade order. One row = one build whose facts
*  were checked; several rows may share a `channel` when a newer build was
*  verified as needing no change to that folder's adapter (as `0.2.1-alpha.2` was) —
*  a row then reports `exact` instead of `line`, and no new folder appears.
*  Rows may ALSO share a patch line while carrying different channels, which is
*  how a line says "the facts changed halfway through it" (`0.2.0-rc.2` opens a
*  second answer on a line that had one — see the note on `HostChannel` for why
*  that row is keyed to the build).
*  Adding an ADAPTER means adding a channel plus a folder in
*  `client/host-compat/versions/`. */
const SUPPORTED_RELEASES = [
	{
		channel: "0.2.0-rc",
		release: "0.2.0-rc.1"
	},
	{
		channel: "0.2.0-rc.2",
		release: "0.2.0-rc.2"
	},
	{
		channel: "0.2.1",
		release: "0.2.1-alpha.1"
	},
	{
		channel: "0.2.1",
		release: "0.2.1-alpha.2"
	},
	{
		channel: "0.2.1",
		release: "0.2.1-alpha.3"
	},
	{
		channel: "0.2.1",
		release: "0.2.1-alpha.4"
	},
	{
		channel: "0.2.1",
		release: "0.2.1-alpha.5"
	},
	{
		channel: "0.2.1",
		release: "0.2.1-rc.1"
	},
	{
		channel: "0.2.1",
		release: "0.2.1-rc.2"
	},
	{
		channel: "0.2.1",
		release: "0.2.1-rc.3"
	}
];
const UNKNOWN_HOST_INFO = {
	version: null,
	channel: "unknown"
};
/** True when a string looks like a release version. A bare `~/.dsh` directory
*  basename does not, which is why the disk probe sanity-checks before trusting
*  a path segment. */
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
function looksLikeVersion(value) {
	return VERSION_RE.test(value);
}
const PARSE_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
function parse(version) {
	const m = PARSE_RE.exec(version);
	if (m === null) return null;
	const parts = m[4] === void 0 ? [] : m[4].split(".");
	const build = parts.length > 1 ? Number(parts[1]) : NaN;
	return {
		core: [
			Number(m[1]),
			Number(m[2]),
			Number(m[3])
		],
		channel: parts.length > 0 ? parts[0] : null,
		build: Number.isFinite(build) ? build : null
	};
}
/** The table, parsed once: every row is a literal this file controls. */
const TABLE = SUPPORTED_RELEASES.map((row) => ({
	...row,
	parsed: parse(row.release)
}));
function cmpCore(a, b) {
	for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
	return 0;
}
/** Total order over releases, following the semver rule that a prerelease sorts
*  BELOW the release it precedes (`0.1.6-alpha.2 < 0.1.6`). */
function cmp(a, b) {
	const core = cmpCore(a.core, b.core);
	if (core !== 0) return core;
	if (a.channel === null || b.channel === null) {
		if (a.channel === b.channel) return 0;
		return a.channel === null ? 1 : -1;
	}
	if (a.channel !== b.channel) return a.channel < b.channel ? -1 : 1;
	const ab = a.build ?? 0;
	const bb = b.build ?? 0;
	return ab === bb ? 0 : ab < bb ? -1 : 1;
}
/** Pick the adapter for a release, clamping to the nearest verified line when the
*  release is outside everything this plugin has seen.
*
*  A release is matched by PATCH LINE before anything else: `0.2.1-alpha.3` and a
*  future `0.2.1` stable both belong to the line verified at `0.2.1-alpha.1…rc.2`, and
*  handing them that adapter beats giving up — the DOM probes only cover panel
*  mechanics, not the surface decisions the line is known for.
*
*  Outside every verified line the answer is a guess, so it is the closest one and
*  it says so (`nearest`): newer than the newest line → that newest adapter, older
*  than the oldest → the oldest, strictly between two → the LOWER one, because an
*  adapter may only claim what it was verified for. A release that will not parse
*  at all is `unknown`, and the DOM arbitrates there. */
function classifyRelease(version) {
	const host = version === null ? null : parse(version);
	if (host === null) return {
		channel: "unknown",
		match: "unresolved"
	};
	const sameLine = TABLE.filter((row) => cmpCore(row.parsed.core, host.core) === 0);
	if (sameLine.length > 0) {
		const exact = sameLine.find((row) => row.release === version);
		if (exact !== void 0) return {
			channel: exact.channel,
			match: "exact"
		};
		const atOrBelow = sameLine.filter((row) => cmp(row.parsed, host) <= 0);
		return {
			channel: (atOrBelow.length > 0 ? atOrBelow[atOrBelow.length - 1] : sameLine[0]).channel,
			match: "line"
		};
	}
	const older = TABLE.filter((row) => cmp(row.parsed, host) < 0);
	if (older.length === 0) return {
		channel: TABLE[0].channel,
		match: "nearest"
	};
	if (TABLE.filter((row) => cmp(row.parsed, host) > 0).length === 0) return {
		channel: TABLE[TABLE.length - 1].channel,
		match: "nearest"
	};
	return {
		channel: older[older.length - 1].channel,
		match: "nearest"
	};
}
//#endregion
//#region src/host-compat/detect.ts
/**
* The front door: resolve which DSH release this plugin is running under.
*
* WHY IT RUNS HERE (node) AND NOT IN THE BROWSER
* The client context exposes no host version — verified against the harness: no
* `hostVersion`/`dshVersion` field on `ctx`, and `window.__DSH_BOOT__.version` is
* the module-table format tag `'client'`, not a release. Capability probing alone
* is also not enough, because the obvious probes do not separate the release
* lines:
* `ctx.sidebarRightTabs` and the `[data-sidebar-right-panel]` marker both exist on
* 0.1.5-rc.2 already, so either one used as a "0.1.6+" test mis-classifies 0.1.5
* as newer. The install the process was composed FROM states the release directly,
* and only the node half can read it.
*
* Three hops, most authoritative first:
*   1. `ctx.profileContext.installAnchor` — the absolute path of the running
*      app's own manifest (`<…>/node_modules/@deepseek-ai/dsh/package.json`; the
*      host passes exactly that file, `new URL('../package.json', import.meta.url)`
*      of its `dsh` package). Whatever process is serving this plugin is what that
*      manifest versioned, so it needs no path guessing. Provided by
*      `dsh-app-boot` only in a dsh-launched profile, hence optional.
*   2. The installed manifest next to the launcher home:
*      `<root>/versions/<ver>/node_modules/@deepseek-ai/dsh/package.json`, reached
*      from `$DSH_HOME`'s `homes/<ver>` layout. For a host that gives no
*      `profileContext`.
*   3. `$DSH_HOME`'s basename, because launcher homes live in a folder named after
*      the release (`.../homes/0.2.1-alpha.2`). A user may point DSH_HOME at a
*      plain `~/.dsh` (no launcher layout at all), whose basename is not a
*      version — hence `looksLikeVersion` gates it.
*
* A release that resolves but matches no verified patch line is clamped to the
* nearest adapter by `classifyRelease()`; only a release that will not parse at
* all degrades to `version: null` / `channel: 'unknown'`, where the client half
* falls back to DOM-shape probing. That fallback is not hypothetical: a plain
* `~/.dsh` install lands here, and a wrong guess would silently restyle the
* user's window.
*
* @module
*/
/** What "the verified lines" are, spelled out for the clamp log below. */
const SUPPORTED_HINT = SUPPORTED_RELEASES.map((row) => row.release).join(" ~ ");
/** Read the `version` field of a package manifest, or null when the file is
*  missing, unreadable, not JSON or does not declare a release-looking version —
*  every one of which just means "this hop has no answer". */
async function manifestVersion(file) {
	try {
		const raw = JSON.parse(await readFile(file, "utf8"));
		if (typeof raw.version === "string" && looksLikeVersion(raw.version.trim())) return raw.version.trim();
	} catch {}
	return null;
}
/** Hop 1: the anchor the host itself hands us. A custom composition may point it
*  at its own manifest, whose `version` is whatever that project calls itself —
*  `looksLikeVersion` inside `manifestVersion` is what keeps a non-release out. */
async function versionFromAnchor(anchor) {
	if (typeof anchor !== "string" || anchor === "") return null;
	if (!/[/\\]package\.json$/.test(anchor)) return null;
	return manifestVersion(anchor);
}
/** Hop 2: the installed manifest two levels up from a launcher home
*  (`<root>/homes/<ver>` → `<root>/versions/<ver>`), or null when the layout does
*  not apply (plain `~/.dsh`, non-launcher hosts). */
async function versionFromLauncher(homeDir) {
	const root = dirname(dirname(homeDir));
	const versionSeg = basename(homeDir);
	if (!looksLikeVersion(versionSeg)) return null;
	return manifestVersion(join(root, "versions", versionSeg, "node_modules", "@deepseek-ai", "dsh", "package.json"));
}
/** Cached verdict: the probe touches the filesystem, and the host release never
*  changes within a process lifetime. */
let cache;
/** Resolve (and cache) the host release + channel. `installAnchor` is
*  `ctx.profileContext?.installAnchor`, read at plugin mount time.
*
*  A clamped verdict (`nearest`) is logged once: it means the plugin is styling a
*  release it was never verified against, and that is the first thing to know when
*  a new host build reports a broken surface. */
async function resolveHostInfo(installAnchor) {
	if (cache !== void 0) return cache;
	const homeDir = dshHomePath();
	let version = await versionFromAnchor(installAnchor);
	if (version === null) version = await versionFromLauncher(homeDir);
	if (version === null) {
		const seg = basename(homeDir);
		if (looksLikeVersion(seg)) version = seg;
	}
	const verdict = classifyRelease(version);
	if (verdict.match === "nearest") console.log(`dsh-any-background: host release ${version} is outside the verified lines, styling it as ${verdict.channel} (supports ${SUPPORTED_HINT})`);
	cache = {
		version,
		channel: verdict.channel
	};
	return cache;
}
//#endregion
//#region src/shared/rotation.ts
/** Every stored interval that is time-based (everything except 'reload', which
*  is a once-per-READ pick). Used by the normalizers on both halves; a value
*  outside this list falls back to 'daily'. 'weekly' is deliberately absent —
*  a config saved with it now reads back as 'daily'. */
const TIME_INTERVALS = [
	"m10",
	"m30",
	"hourly",
	"daily"
];
/** Whether the pool should advance right now. */
function rotationDue(rot, now = /* @__PURE__ */ new Date()) {
	if (!rot.enabled || rot.items.length === 0) return false;
	if (rot.interval === "reload") return true;
	const last = rot.lastRotate !== null ? new Date(rot.lastRotate) : null;
	if (last === null || isNaN(last.getTime())) return true;
	if (rot.interval === "daily") return last.toDateString() !== now.toDateString();
	if (rot.interval === "hourly") return hourKey(last) !== hourKey(now);
	const step = rot.interval === "m10" ? 10 : 30;
	return Math.floor(last.getTime() / (step * 6e4)) !== Math.floor(now.getTime() / (step * 6e4));
}
/** Epoch-hour bucket: hourly cadence advances on each full hour boundary
*  (in whole-hour timezones — UTC+8 among them — that is exactly the local
*  on-the-hour tick). */
const hourKey = (d) => Math.floor(d.getTime() / 36e5);
/** Pick the next pool index under the configured mode. */
function pickNextRotationIndex(rot) {
	const n = rot.items.length;
	if (n === 0) return -1;
	if (rot.mode === "shuffle" && n > 1) {
		let idx = rot.current;
		while (idx === rot.current) idx = Math.floor(Math.random() * n);
		return idx;
	}
	return (rot.current + 1) % n;
}
//#endregion
//#region src/index.ts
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
const name = "dsh-any-background";
const inject = ["connection", "webServer"];
const DATA_DIR = ".dsh-any-background-data";
const CONFIG_FILE = "theme-config.json";
const WALLPAPER_FILE = "wallpaper.jpg";
const ROTATION_DIR = "rotation";
const VIDEO_ROUTE = "/dsh-any-background/video";
const UPLOAD_ROUTE = "/dsh-any-background/video/upload";
const WALLPAPER_ROUTE = "/dsh-any-background/wallpaper";
const WALLPAPER_UPLOAD_ROUTE = "/dsh-any-background/wallpaper/upload";
const FONT_ROUTE = "/dsh-any-background/font";
const FONT_UPLOAD_ROUTE = "/dsh-any-background/font/upload";
/** Serves one rotation-pool image by name (the export path fetches these). */
const ROTATION_FILE_ROUTE = "/dsh-any-background/rotation/file";
const UPLOAD_TMP = "wallpaper.upload.tmp";
const VIDEO_UPLOAD_TMP = "video.upload.tmp";
const FONT_UPLOAD_TMP = "font.upload.tmp";
const VIDEO_DOWNLOAD_TMP = "video.download.tmp";
const WALLPAPER_UPLOAD_MAX = 104857600;
const VIDEO_UPLOAD_MAX = 2147483648;
const FONT_UPLOAD_MAX = 104857600;
const WALLPAPER_FETCH_MAX = 26214400;
const WALLPAPER_FETCH_TIMEOUT = 2e4;
const VIDEO_FETCH_MAX = 2147483648;
const VIDEO_FETCH_TIMEOUT = 6e4;
const VIDEO_FETCH_IDLE_TIMEOUT = 6e4;
function videoFileName(mime) {
	switch (mime) {
		case "video/mp4": return "wallpaper.mp4";
		case "video/webm": return "wallpaper.webm";
		case "video/ogg": return "wallpaper.ogv";
		case "video/quicktime": return "wallpaper.mov";
		case "video/x-matroska": return "wallpaper.mkv";
		default: return "wallpaper.video";
	}
}
const VIDEO_CANDIDATES = [
	"wallpaper.mp4",
	"wallpaper.webm",
	"wallpaper.ogv",
	"wallpaper.mov",
	"wallpaper.mkv",
	"wallpaper.video"
];
/** Reverse of videoFileName for the stray-adoption path below: a config that
*  lost videoMime would otherwise serve the stored file as
*  application/octet-stream, which no <video> element plays. The legacy
*  extensionless name keeps null — its container is unknowable from the name. */
function mimeForVideoFile(name) {
	switch (name) {
		case "wallpaper.mp4": return "video/mp4";
		case "wallpaper.webm": return "video/webm";
		case "wallpaper.ogv": return "video/ogg";
		case "wallpaper.mov": return "video/quicktime";
		case "wallpaper.mkv": return "video/x-matroska";
		default: return null;
	}
}
/** Font slot: one font owns the slot, named by format like the video slot. */
function fontFileName(mime) {
	switch (mime) {
		case "font/woff2": return "font.woff2";
		case "font/woff": return "font.woff";
		case "font/otf": return "font.otf";
		case "font/ttf": return "font.ttf";
		default: return "font.ttf";
	}
}
const FONT_CANDIDATES = [
	"font.woff2",
	"font.woff",
	"font.otf",
	"font.ttf"
];
/** Sniff a font's container format from its leading magic bytes (null when the
*  bytes are not a recognized font — uploads are rejected rather than stored). */
function sniffFontMime(buf) {
	if (buf.length >= 4 && buf[0] === 119 && buf[1] === 79 && buf[2] === 70 && buf[3] === 50) return "font/woff2";
	if (buf.length >= 4 && buf[0] === 119 && buf[1] === 79 && buf[2] === 70 && buf[3] === 70) return "font/woff";
	if (buf.length >= 4 && buf[0] === 79 && buf[1] === 84 && buf[2] === 84 && buf[3] === 79) return "font/otf";
	if (buf.length >= 4 && buf[0] === 0 && buf[1] === 1 && buf[2] === 0 && buf[3] === 0) return "font/ttf";
	return null;
}
/** A clip with no saved settings plays at 1x and loops with NO gap, which is the
*  `<video loop>` behaviour — what every user had before these settings existed,
*  and therefore the least surprising default. */
const DEFAULT_VIDEO_PREF = {
	rate: 1,
	gapMs: 0,
	freeze: false
};
const MAX_VIDEO_PREFS = 60;
const DEFAULT_CONFIG = {
	color: null,
	opacities: {
		bg: 0,
		sidebar: .5,
		card: .5,
		input: .5
	},
	blurs: {
		bg: 0,
		sidebar: 30,
		card: 30,
		settings: 30,
		chat: 30,
		trajectory: 30,
		input: 30,
		panel: 30,
		produced: 30,
		header: 30,
		headerBar: 30
	},
	strokes: {
		bg: {
			width: 0,
			color: "auto",
			customColor: "#808080"
		},
		sidebar: {
			width: 0,
			color: "auto",
			customColor: "#808080"
		},
		card: {
			width: 0,
			color: "auto",
			customColor: "#808080"
		},
		settings: {
			width: 0,
			color: "auto",
			customColor: "#808080"
		},
		chat: {
			width: 0,
			color: "auto",
			customColor: "#808080"
		},
		trajectory: {
			width: 0,
			color: "auto",
			customColor: "#808080"
		},
		input: {
			width: 0,
			color: "auto",
			customColor: "#808080"
		},
		panel: {
			width: 0,
			color: "auto",
			customColor: "#808080"
		},
		produced: {
			width: 0,
			color: "auto",
			customColor: "#808080"
		},
		header: {
			width: 0,
			color: "auto",
			customColor: "#808080"
		},
		headerBar: {
			width: 0,
			color: "auto",
			customColor: "#808080"
		}
	},
	settingsOpacity: .5,
	wallpaperOpacity: 1,
	blur: 0,
	bgState: {
		zoom: 1,
		x: 0,
		y: 0,
		iw: 0,
		ih: 0
	},
	videoBgState: {
		zoom: 1,
		x: 0,
		y: 0,
		iw: 0,
		ih: 0
	},
	backgroundType: "image",
	bgMode: "fill",
	videoMime: null,
	videoPrefs: {},
	videoKey: null,
	fontMime: null,
	fontEnabled: true,
	generatedBg: null,
	regenerateOnReload: false,
	chatTextOpacity: .5,
	trajectoryOpacity: .5,
	panelOpacity: .5,
	producedOpacity: .5,
	headerOpacity: .5,
	headerBarOpacity: .5,
	captionInk: "auto",
	protectThirdParty: true,
	extractColorOnSwap: true,
	wallpaperHistory: [],
	profiles: [],
	rotation: {
		enabled: false,
		mode: "shuffle",
		interval: "daily",
		current: 0,
		items: [],
		lastRotate: null
	},
	schedule: {
		enabled: false,
		mode: "time",
		dayProfile: null,
		nightProfile: null,
		dayStart: "07:00",
		nightStart: "19:00"
	},
	schemeOverride: "auto",
	activeProfile: null
};
const dataDir = () => dshHomePath(DATA_DIR);
const configPath = () => dshHomePath(DATA_DIR, CONFIG_FILE);
const wallpaperPath = () => dshHomePath(DATA_DIR, WALLPAPER_FILE);
const videoPathFor = (mime) => dshHomePath(DATA_DIR, videoFileName(mime));
const fontPathFor = (mime) => dshHomePath(DATA_DIR, fontFileName(mime));
const exists = async (p) => {
	try {
		await access(p);
		return true;
	} catch {
		return false;
	}
};
/** Read a file's first bytes for magic-number sniffing (null when unreadable). */
const readHead = async (p, n) => {
	try {
		const head = Buffer.alloc(n);
		const fh = await open(p, "r");
		try {
			const { bytesRead } = await fh.read(head, 0, n, 0);
			return bytesRead === 0 ? null : head.subarray(0, bytesRead);
		} finally {
			await fh.close();
		}
	} catch {
		return null;
	}
};
/** Locate the stored video: the recorded MIME decides the expected name; a
*  legacy extensionless wallpaper.video is renamed on first access. */
async function findVideoFile() {
	const cfg = await readConfig();
	const expected = videoPathFor(cfg.videoMime);
	if (await exists(expected)) return {
		path: expected,
		mime: cfg.videoMime
	};
	for (const name of VIDEO_CANDIDATES) {
		const p = dshHomePath(DATA_DIR, name);
		if (!await exists(p)) continue;
		if (cfg.videoMime !== null && name !== videoFileName(cfg.videoMime)) try {
			await rename(p, expected);
			return {
				path: expected,
				mime: cfg.videoMime
			};
		} catch {
			return null;
		}
		if (cfg.videoMime === null) {
			const mime = mimeForVideoFile(name);
			if (mime !== null) {
				const fresh = await readConfig();
				if (fresh.videoMime !== mime) {
					fresh.videoMime = mime;
					await writeConfig(fresh);
				}
				return {
					path: p,
					mime
				};
			}
		}
		return {
			path: p,
			mime: cfg.videoMime
		};
	}
	return null;
}
function clamp(n, lo, hi, def) {
	return typeof n === "number" && isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def;
}
/** Locate the stored font: the recorded MIME decides the expected name. A
*  stray from a lost config write (or one whose recorded MIME no longer
*  matches the bytes on disk) is adopted by sniffing the file's REAL container
*  magic — never by trusting its name: the old name-based rename moved woff2
*  bytes into font.ttf, and the next lookup then served them as font/ttf. The
*  sniffed answer is renamed into place and persisted, so later lookups
*  resolve by name (mirrors the video slot's recovery). */
async function findFontFile() {
	const cfg = await readConfig();
	if (cfg.fontMime !== null) {
		const expected = fontPathFor(cfg.fontMime);
		if (await exists(expected)) return {
			path: expected,
			mime: cfg.fontMime
		};
	}
	for (const name of FONT_CANDIDATES) {
		const p = dshHomePath(DATA_DIR, name);
		if (!await exists(p)) continue;
		const head = await readHead(p, 4);
		if (head === null) continue;
		const sniffed = sniffFontMime(head);
		if (sniffed === null) continue;
		const target = fontPathFor(sniffed);
		try {
			if (target !== p) {
				await rm(target, { force: true });
				await rename(p, target);
			}
		} catch {
			return null;
		}
		const fresh = await readConfig();
		if (fresh.fontMime !== sniffed) {
			fresh.fontMime = sniffed;
			await writeConfig(fresh);
		}
		return {
			path: target,
			mime: sniffed
		};
	}
	return null;
}
async function fontUrl() {
	return await findFontFile() ? FONT_ROUTE : null;
}
function normalizeBgState(s) {
	return {
		zoom: clamp(s.zoom, .1, 10, 1),
		x: typeof s.x === "number" && isFinite(s.x) ? s.x : 0,
		y: typeof s.y === "number" && isFinite(s.y) ? s.y : 0,
		iw: typeof s.iw === "number" && s.iw > 0 ? s.iw : 0,
		ih: typeof s.ih === "number" && s.ih > 0 ? s.ih : 0
	};
}
/** Coerce an unknown persisted value into a valid ThemeConfig, falling back per-field. */
const STROKE_GROUPS = [
	"bg",
	"sidebar",
	"card",
	"settings",
	"chat",
	"trajectory",
	"input",
	"panel",
	"produced",
	"header",
	"headerBar"
];
const STROKE_COLOR_KEYS = [
	"auto",
	"gray",
	"black",
	"white",
	"theme",
	"custom"
];
const HEX_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
function normalizeStroke(raw) {
	const s = raw ?? {};
	return {
		width: clamp(s.width, 0, 4, 0),
		color: STROKE_COLOR_KEYS.includes(s.color) ? s.color : "auto",
		customColor: typeof s.customColor === "string" && HEX_RE.test(s.customColor) ? s.customColor : "#808080"
	};
}
function normalizeStrokes(raw) {
	const s = raw ?? {};
	const out = {};
	for (const k of STROKE_GROUPS) out[k] = normalizeStroke(s[k]);
	return out;
}
function normalizeConfig(raw) {
	const r = raw ?? {};
	const c = r.color;
	const color = Array.isArray(c) && c.length === 3 && c.every((x) => typeof x === "number" && isFinite(x)) ? [
		clamp(c[0], 0, 360, 220),
		clamp(c[1], 0, 1, .55),
		clamp(c[2], 0, 1, .25)
	] : null;
	const bgType = [
		"image",
		"video",
		"mesh",
		"shader",
		"pattern"
	].includes(r.backgroundType) ? r.backgroundType : DEFAULT_CONFIG.backgroundType;
	const bgMode = [
		"fill",
		"fit",
		"stretch",
		"center",
		"tile"
	].includes(r.bgMode) ? r.bgMode : DEFAULT_CONFIG.bgMode;
	const gen = r.generatedBg && typeof r.generatedBg === "object" ? r.generatedBg : null;
	const generatedBg = gen && gen.type === bgType ? normalizeGeneratedBg(r.generatedBg) : null;
	const legacy = typeof r.opacity === "number" ? r.opacity : null;
	const ops = r.opacities ?? {};
	const bl = r.blurs ?? {};
	const blurs = {};
	for (const k of [
		"bg",
		"sidebar",
		"card",
		"settings",
		"chat",
		"trajectory",
		"input",
		"panel",
		"produced",
		"header",
		"headerBar"
	]) blurs[k] = clamp(bl[k], 0, 60, DEFAULT_CONFIG.blurs[k]);
	return {
		color,
		opacities: {
			bg: clamp(ops.bg, 0, 1, legacy ?? DEFAULT_CONFIG.opacities.bg),
			sidebar: clamp(ops.sidebar, 0, 1, legacy !== null ? Math.min(1, legacy + .08) : DEFAULT_CONFIG.opacities.sidebar),
			card: clamp(ops.card, 0, 1, DEFAULT_CONFIG.opacities.card),
			input: clamp(ops.input, 0, 1, DEFAULT_CONFIG.opacities.input)
		},
		blurs,
		strokes: normalizeStrokes(r.strokes),
		settingsOpacity: clamp(r.settingsOpacity, 0, 1, DEFAULT_CONFIG.settingsOpacity),
		wallpaperOpacity: clamp(r.wallpaperOpacity, 0, 1, DEFAULT_CONFIG.wallpaperOpacity),
		blur: clamp(r.blur, 0, 60, DEFAULT_CONFIG.blur),
		bgState: normalizeBgState(r.bgState ?? {}),
		videoBgState: normalizeBgState(r.videoBgState ?? {}),
		backgroundType: bgType,
		bgMode,
		videoMime: typeof r.videoMime === "string" ? r.videoMime : null,
		videoPrefs: normalizeVideoPrefs(r.videoPrefs),
		videoKey: typeof r.videoKey === "string" && isAbsolute(r.videoKey) ? r.videoKey : null,
		fontMime: typeof r.fontMime === "string" ? r.fontMime : null,
		fontEnabled: typeof r.fontEnabled === "boolean" ? r.fontEnabled : DEFAULT_CONFIG.fontEnabled,
		generatedBg,
		regenerateOnReload: typeof r.regenerateOnReload === "boolean" ? r.regenerateOnReload : DEFAULT_CONFIG.regenerateOnReload,
		chatTextOpacity: clamp(r.chatTextOpacity, 0, 1, DEFAULT_CONFIG.chatTextOpacity),
		trajectoryOpacity: clamp(r.trajectoryOpacity, 0, 1, DEFAULT_CONFIG.trajectoryOpacity),
		panelOpacity: clamp(r.panelOpacity, 0, 1, DEFAULT_CONFIG.panelOpacity),
		producedOpacity: clamp(r.producedOpacity, 0, 1, DEFAULT_CONFIG.producedOpacity),
		headerOpacity: clamp(r.headerOpacity, 0, 1, DEFAULT_CONFIG.headerOpacity),
		headerBarOpacity: clamp(r.headerBarOpacity, 0, 1, DEFAULT_CONFIG.headerBarOpacity),
		captionInk: r.captionInk === "theme" || r.captionInk === "white" || r.captionInk === "black" ? r.captionInk : "auto",
		protectThirdParty: typeof r.protectThirdParty === "boolean" ? r.protectThirdParty : DEFAULT_CONFIG.protectThirdParty,
		extractColorOnSwap: typeof r.extractColorOnSwap === "boolean" ? r.extractColorOnSwap : DEFAULT_CONFIG.extractColorOnSwap,
		wallpaperHistory: normalizeHistory(r.wallpaperHistory),
		profiles: normalizeProfiles(r.profiles),
		rotation: normalizeRotation(r.rotation),
		schedule: normalizeSchedule(r.schedule),
		schemeOverride: r.schemeOverride === "light" || r.schemeOverride === "dark" || r.schemeOverride === "system" ? r.schemeOverride : "auto",
		activeProfile: typeof r.activeProfile === "string" ? r.activeProfile : null
	};
}
function normalizeGeneratedBg(p) {
	if (p.type === "mesh") return {
		type: "mesh",
		seed: typeof p.seed === "number" ? p.seed : 0,
		scale: clamp(p.scale, .3, 3, 1),
		intensity: clamp(p.intensity, 0, 1, .6)
	};
	if (p.type === "shader") return {
		type: "shader",
		preset: [
			"aurora",
			"nebula",
			"noise",
			"starfield"
		].includes(p.preset) ? p.preset : "aurora",
		speed: clamp(p.speed, 0, 2, .3),
		scale: clamp(p.scale, .3, 3, 1),
		seed: typeof p.seed === "number" ? Math.floor(p.seed) : 0
	};
	if (p.type === "pattern") return {
		type: "pattern",
		preset: [
			"dots",
			"waves",
			"poly",
			"rain",
			"contour",
			"meta"
		].includes(p.preset) ? p.preset : "dots",
		density: clamp(p.density, 0, 1, .5),
		scale: clamp(p.scale, .3, 3, 1),
		seed: typeof p.seed === "number" ? Math.floor(p.seed) : 0
	};
	return null;
}
const MAX_PROFILES = 20;
const MAX_ROTATION_ITEMS = 30;
const MAX_THUMB_BYTES = 65536;
/** How many recently used wallpapers the strip keeps. */
const MAX_HISTORY_ITEMS = 10;
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
/** Coerce an unknown value into a ProfileAppearance (appearance subset only). */
function normalizeProfileAppearance(raw) {
	const a = raw ?? {};
	const c = a.color;
	const ops = a.opacities ?? {};
	const bl = a.blurs ?? {};
	const blurs = {};
	for (const k of [
		"bg",
		"sidebar",
		"card",
		"settings",
		"chat",
		"trajectory",
		"input",
		"panel",
		"produced",
		"header",
		"headerBar"
	]) blurs[k] = clamp(bl[k], 0, 60, DEFAULT_CONFIG.blurs[k]);
	return {
		color: Array.isArray(c) && c.length === 3 && c.every((x) => typeof x === "number" && isFinite(x)) ? [
			clamp(c[0], 0, 360, 220),
			clamp(c[1], 0, 1, .55),
			clamp(c[2], 0, 1, .25)
		] : null,
		opacities: {
			bg: clamp(ops.bg, 0, 1, DEFAULT_CONFIG.opacities.bg),
			sidebar: clamp(ops.sidebar, 0, 1, DEFAULT_CONFIG.opacities.sidebar),
			card: clamp(ops.card, 0, 1, DEFAULT_CONFIG.opacities.card),
			input: clamp(ops.input, 0, 1, DEFAULT_CONFIG.opacities.input)
		},
		blurs,
		strokes: normalizeStrokes(a.strokes),
		settingsOpacity: clamp(a.settingsOpacity, 0, 1, DEFAULT_CONFIG.settingsOpacity),
		wallpaperOpacity: clamp(a.wallpaperOpacity, 0, 1, DEFAULT_CONFIG.wallpaperOpacity),
		blur: clamp(a.blur, 0, 60, DEFAULT_CONFIG.blur),
		chatTextOpacity: clamp(a.chatTextOpacity, 0, 1, DEFAULT_CONFIG.chatTextOpacity),
		trajectoryOpacity: clamp(a.trajectoryOpacity, 0, 1, DEFAULT_CONFIG.trajectoryOpacity),
		panelOpacity: clamp(a.panelOpacity, 0, 1, DEFAULT_CONFIG.panelOpacity),
		producedOpacity: clamp(a.producedOpacity, 0, 1, DEFAULT_CONFIG.producedOpacity),
		headerOpacity: clamp(a.headerOpacity, 0, 1, DEFAULT_CONFIG.headerOpacity),
		headerBarOpacity: clamp(a.headerBarOpacity, 0, 1, DEFAULT_CONFIG.headerBarOpacity)
	};
}
function normalizeProfiles(raw) {
	if (!Array.isArray(raw)) return [];
	const out = [];
	for (const item of raw.slice(0, MAX_PROFILES)) {
		const p = item ?? {};
		if (typeof p.id !== "string" || p.id.length === 0 || p.id.length > 64) continue;
		if (out.some((e) => e.id === p.id)) continue;
		out.push({
			id: p.id,
			name: typeof p.name === "string" && p.name.trim() ? p.name.slice(0, 60) : "Profile",
			createdAt: typeof p.createdAt === "string" ? p.createdAt : "",
			config: normalizeProfileAppearance(p.config)
		});
	}
	return out;
}
/** Rotation items live as files under the rotation dir; only the server
*  creates those names, so a stored `file` is accepted only when it is a bare
*  filename with a known image extension (no path traversal). */
function safeRotationFile(name) {
	if (typeof name !== "string" || !/^[\w-]+\.(jpg|jpeg|png|gif|webp)$/i.test(name)) return null;
	return name;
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
function normalizeVideoPrefs(raw) {
	const src = raw ?? {};
	const out = {};
	if (typeof src !== "object") return out;
	const keys = Object.keys(src);
	for (const key of keys) {
		if (!isAbsolute(key)) continue;
		const v = src[key] ?? {};
		out[key] = {
			rate: typeof v.rate === "number" && Number.isFinite(v.rate) && v.rate >= .25 && v.rate <= 2 ? v.rate : DEFAULT_VIDEO_PREF.rate,
			gapMs: typeof v.gapMs === "number" && Number.isFinite(v.gapMs) && v.gapMs >= 0 && v.gapMs <= 6e4 ? Math.round(v.gapMs) : DEFAULT_VIDEO_PREF.gapMs,
			freeze: v.freeze === true
		};
	}
	const all = Object.keys(out);
	if (all.length > MAX_VIDEO_PREFS) {
		const kept = {};
		for (const k of all.slice(-60)) kept[k] = out[k];
		return kept;
	}
	return out;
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
async function setVideoKey(srcPath) {
	const next = srcPath !== null && isAbsolute(srcPath) ? srcPath : null;
	const fresh = await readConfig();
	if (fresh.videoKey === next) return;
	await writeConfig({
		...fresh,
		videoKey: next
	});
}
function normalizeRotation(raw) {
	const r = raw ?? {};
	const items = [];
	if (Array.isArray(r.items)) for (const item of r.items.slice(0, MAX_ROTATION_ITEMS)) {
		const it = item ?? {};
		const thumb = typeof it.thumb === "string" && it.thumb.startsWith("data:image/") && it.thumb.length <= MAX_THUMB_BYTES ? it.thumb : "";
		const srcPath = typeof it.srcPath === "string" && isAbsolute(it.srcPath) ? it.srcPath : null;
		if (srcPath !== null) {
			const mime = typeof it.mime === "string" && it.mime.startsWith("video/") ? it.mime : void 0;
			items.push({
				srcPath,
				mime,
				thumb
			});
			continue;
		}
		const file = safeRotationFile(it.file);
		if (file === null) continue;
		items.push({
			file,
			thumb
		});
	}
	return {
		enabled: r.enabled === true,
		mode: r.mode === "order" ? "order" : "shuffle",
		interval: r.interval === "reload" || TIME_INTERVALS.includes(r.interval) ? r.interval : "daily",
		current: typeof r.current === "number" && isFinite(r.current) && r.current >= 0 ? Math.floor(r.current) : 0,
		items,
		lastRotate: typeof r.lastRotate === "string" ? r.lastRotate : null
	};
}
function normalizeSchedule(raw) {
	const r = raw ?? {};
	return {
		enabled: r.enabled === true,
		mode: r.mode === "system" ? "system" : "time",
		dayProfile: typeof r.dayProfile === "string" ? r.dayProfile : null,
		nightProfile: typeof r.nightProfile === "string" ? r.nightProfile : null,
		dayStart: typeof r.dayStart === "string" && HHMM_RE.test(r.dayStart) ? r.dayStart : DEFAULT_CONFIG.schedule.dayStart,
		nightStart: typeof r.nightStart === "string" && HHMM_RE.test(r.nightStart) ? r.nightStart : DEFAULT_CONFIG.schedule.nightStart
	};
}
let dirEnsured = false;
async function ensureDir() {
	if (dirEnsured) return;
	try {
		await mkdir(dataDir(), { recursive: true });
		dirEnsured = true;
	} catch (e) {
		console.warn(`dsh-any-background: cannot create data dir "${dataDir()}"`, e);
	}
}
let configCacheKey = null;
let configCacheValue = null;
function dropConfigCache() {
	configCacheKey = null;
	configCacheValue = null;
}
async function readConfig() {
	await ensureDir();
	const file = configPath();
	let text;
	let key;
	try {
		const st = await stat(file);
		key = {
			mtimeMs: st.mtimeMs,
			size: st.size
		};
		if (configCacheKey !== null && configCacheValue !== null && configCacheKey.mtimeMs === key.mtimeMs && configCacheKey.size === key.size) return configCacheValue;
		text = await readFile(file, "utf8");
	} catch {
		dropConfigCache();
		return structuredClone(DEFAULT_CONFIG);
	}
	try {
		const parsed = normalizeConfig(JSON.parse(text));
		configCacheKey = key;
		configCacheValue = parsed;
		return parsed;
	} catch (e) {
		try {
			const into = `${file}.corrupt-${Date.now()}`;
			await rename(file, into);
			console.warn(`dsh-any-background: theme-config.json was corrupt, archived to "${into}" and reset to defaults`, e);
		} catch {}
		dropConfigCache();
		return structuredClone(DEFAULT_CONFIG);
	}
}
const LEGACY_CONFIG_KEYS = /* @__PURE__ */ new Set(["opacity"]);
const warnedConfigKeys = /* @__PURE__ */ new Set();
function warnUnknownConfigKeys(raw, normalized) {
	if (raw === null || typeof raw !== "object") return;
	const r = raw;
	const warn = (id) => {
		if (warnedConfigKeys.has(id)) return;
		warnedConfigKeys.add(id);
		console.warn(`dsh-any-background: ignoring unknown config field "${id}" (declared in one half only?)`);
	};
	const known = new Set(Object.keys(normalized));
	for (const key of Object.keys(r)) {
		if (known.has(key) || LEGACY_CONFIG_KEYS.has(key)) continue;
		warn(key);
	}
	for (const group of [
		"blurs",
		"opacities",
		"strokes"
	]) {
		const got = r[group];
		if (got === null || typeof got !== "object") continue;
		const have = new Set(Object.keys(normalized[group]));
		for (const key of Object.keys(got)) if (!have.has(key)) warn(`${group}.${key}`);
	}
}
async function writeConfig(config) {
	await ensureDir();
	dropConfigCache();
	const tmp = `${configPath()}.${randomUUID().slice(0, 8)}.tmp`;
	try {
		const normalized = normalizeConfig(config);
		warnUnknownConfigKeys(config, normalized);
		await writeFile(tmp, JSON.stringify(normalized, null, 2), "utf8");
		await rename(tmp, configPath());
		return true;
	} catch (e) {
		console.error(`dsh-any-background: failed to write "${CONFIG_FILE}"`, e);
		try {
			await rm(tmp, { force: true });
		} catch {}
		return false;
	}
}
/** The wallpaper slot is served over HTTP (never shipped as base64 inside the
*  read RPC): the browser decodes it natively through the same pipeline as any
*  <img>, so boot only transfers a tiny URL instead of the whole image. */
async function wallpaperServeUrl() {
	try {
		return (await stat(wallpaperPath())).size > 0 ? WALLPAPER_ROUTE : null;
	} catch {
		return null;
	}
}
/** Persist a wallpaper (null removes it); false keeps the previous file. */
async function writeWallpaper(dataUrl, thumb = "") {
	await ensureDir();
	try {
		if (dataUrl === null) {
			await rm(wallpaperPath(), { force: true });
			return true;
		}
		const m = /^data:image\/[a-zA-Z0-9.+-]+;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
		if (!m) return false;
		const buf = Buffer.from(m[1], "base64");
		await writeFile(wallpaperPath(), buf);
		return await recordImageHistory(buf, thumb);
	} catch (e) {
		console.error(`dsh-any-background: failed to write "${WALLPAPER_FILE}"`, e);
		return false;
	}
}
/** Sniff an image's MIME from its leading magic bytes (defaults to JPEG). */
function sniffImageMime(buf) {
	if (buf.length >= 4 && buf[0] === 137 && buf[1] === 80 && buf[2] === 78 && buf[3] === 71) return "image/png";
	if (buf.length >= 3 && buf[0] === 255 && buf[1] === 216 && buf[2] === 255) return "image/jpeg";
	if (buf.length >= 6 && buf[0] === 71 && buf[1] === 73 && buf[2] === 70) return "image/gif";
	if (buf.length >= 12 && buf[0] === 82 && buf[1] === 73 && buf[2] === 70 && buf[3] === 70 && buf[8] === 87 && buf[9] === 69 && buf[10] === 66 && buf[11] === 80) return "image/webp";
	return "image/jpeg";
}
/** True when the leading bytes are a container the serve route knows how to
*  sniff. The Content-Type only reflects what the server claims; validating the
*  bytes themselves rejects a mislabeled or hostile payload with a clear error
*  instead of persisting a file that renders as a broken image. */
function isImageBytes(buf) {
	if (buf.length >= 4 && buf[0] === 137 && buf[1] === 80 && buf[2] === 78 && buf[3] === 71) return true;
	if (buf.length >= 3 && buf[0] === 255 && buf[1] === 216 && buf[2] === 255) return true;
	if (buf.length >= 6 && buf[0] === 71 && buf[1] === 73 && buf[2] === 70) return true;
	if (buf.length >= 12 && buf[0] === 82 && buf[1] === 73 && buf[2] === 70 && buf[3] === 70 && buf[8] === 87 && buf[9] === 69 && buf[10] === 66 && buf[11] === 80) return true;
	return false;
}
/** Download a wallpaper from a network URL and persist it into the local
*  wallpaper.jpg slot (replacing whatever was stored), so type switches and
*  rotation keep working through the single active slot. The response carries
*  the serve URL, never the bytes. null removes the wallpaper.
*  Returns { ok, wallpaperUrl?, error? }. */
async function writeWallpaperFromUrl(url, thumb = "") {
	if (url === null) {
		const ok = await writeWallpaper(null) !== false;
		return {
			ok,
			wallpaperUrl: null,
			error: ok ? void 0 : "remove failed"
		};
	}
	let u;
	try {
		u = new URL(url);
	} catch {
		return {
			ok: false,
			error: "invalid url"
		};
	}
	if (u.protocol !== "http:" && u.protocol !== "https:") return {
		ok: false,
		error: "unsupported scheme"
	};
	let res;
	try {
		const ctl = new AbortController();
		const timer = setTimeout(() => ctl.abort(), WALLPAPER_FETCH_TIMEOUT);
		try {
			res = await fetch(url, {
				redirect: "follow",
				signal: ctl.signal
			});
		} finally {
			clearTimeout(timer);
		}
	} catch (e) {
		return {
			ok: false,
			error: e instanceof Error && e.name === "AbortError" ? "timeout" : "network error"
		};
	}
	if (!res.ok) return {
		ok: false,
		error: `http ${res.status}`
	};
	const ct = res.headers.get("content-type") ?? "";
	if (ct && !/^image\//.test(ct)) return {
		ok: false,
		error: "not an image"
	};
	let buf;
	try {
		const arr = await res.arrayBuffer();
		if (arr.byteLength === 0) return {
			ok: false,
			error: "empty response"
		};
		if (arr.byteLength > WALLPAPER_FETCH_MAX) return {
			ok: false,
			error: "too large"
		};
		buf = Buffer.from(arr);
	} catch {
		return {
			ok: false,
			error: "read failed"
		};
	}
	if (!isImageBytes(buf)) return {
		ok: false,
		error: "not an image"
	};
	await ensureDir();
	try {
		await writeFile(wallpaperPath(), buf);
	} catch (e) {
		console.error("dsh-any-background: failed to write the downloaded wallpaper", e);
		return {
			ok: false,
			error: "write failed"
		};
	}
	const history = await recordImageHistory(buf, thumb, url);
	return {
		ok: true,
		wallpaperUrl: WALLPAPER_ROUTE,
		history
	};
}
const rotationDir = () => dshHomePath(DATA_DIR, ROTATION_DIR);
async function ensureRotationDir() {
	try {
		await mkdir(rotationDir(), { recursive: true });
	} catch {}
}
function imageExtFor(mime) {
	if (mime === "image/png") return "png";
	if (mime === "image/gif") return "gif";
	if (mime === "image/webp") return "webp";
	return "jpg";
}
/** Accept only an inline base64 image data URL (same fence as writeWallpaper). */
function decodeImageDataUrl(dataUrl) {
	if (typeof dataUrl !== "string") return null;
	const m = /^data:image\/[a-zA-Z0-9.+-]+;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
	if (!m) return null;
	const buf = Buffer.from(m[1], "base64");
	return buf.length > 0 ? buf : null;
}
/** Persist a thumbnail string only when it is a small inline image data URL. */
function sanitizeThumb(thumb) {
	return typeof thumb === "string" && thumb.startsWith("data:image/") && thumb.length <= MAX_THUMB_BYTES ? thumb : "";
}
/** Basename-only guard for a history copy: the entry is a file we wrote into
*  `history/`, so anything with a separator or a traversal segment is rejected
*  rather than joined onto the data dir. */
function safeHistoryFile(name) {
	return typeof name === "string" && /^[A-Za-z0-9._-]+$/.test(name) && !name.startsWith(".") ? name : null;
}
/** Normalize the persisted history list: drop entries that lost their pointer,
*  keep the newest MAX_HISTORY_ITEMS, and reject thumbs over the cap. Order is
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
function historyIdentity(e) {
	const path = e.kind === "video" ? e.srcPath : e.origin;
	if (typeof path !== "string" || path === "") return null;
	return `${e.kind}\u0000${path}`;
}
function normalizeHistory(raw) {
	if (!Array.isArray(raw)) return [];
	const out = [];
	for (const it of raw) {
		if (typeof it !== "object" || it === null) continue;
		const e = it;
		const thumb = sanitizeThumb(e.thumb);
		const at = typeof e.at === "number" && isFinite(e.at) ? e.at : 0;
		const origin = typeof e.origin === "string" && isAbsolute(e.origin) ? e.origin : void 0;
		const rawBg = e.bgState;
		const bgState = typeof rawBg === "object" && rawBg !== null ? normalizeBgState(rawBg) : void 0;
		if (e.kind === "image") {
			const file = safeHistoryFile(e.file);
			if (file === null) continue;
			out.push({
				kind: "image",
				thumb,
				file,
				origin,
				bgState,
				at
			});
		} else if (e.kind === "video") {
			const srcPath = typeof e.srcPath === "string" && isAbsolute(e.srcPath) ? e.srcPath : null;
			if (srcPath === null) continue;
			const mime = typeof e.mime === "string" && e.mime.startsWith("video/") ? e.mime : null;
			out.push({
				kind: "video",
				thumb,
				srcPath,
				mime: mime ?? void 0,
				origin,
				bgState,
				at
			});
		}
	}
	const seen = /* @__PURE__ */ new Set();
	const deduped = [];
	for (const e of out) {
		const key = historyIdentity(e);
		if (key !== null) {
			if (seen.has(key)) continue;
			seen.add(key);
		}
		deduped.push(e);
	}
	return deduped.slice(0, MAX_HISTORY_ITEMS);
}
async function handleRotationAdd(payload) {
	const buf = decodeImageDataUrl(payload?.dataUrl);
	if (buf === null) return {
		ok: false,
		error: "invalid image"
	};
	const thumb = sanitizeThumb(payload?.thumb);
	await ensureDir();
	await ensureRotationDir();
	if ((await readConfig()).rotation.items.length >= MAX_ROTATION_ITEMS) return {
		ok: false,
		error: "too many items"
	};
	const file = `wp-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}.${imageExtFor(sniffImageMime(buf))}`;
	try {
		await writeFile(dshHomePath(DATA_DIR, ROTATION_DIR, file), buf);
	} catch (e) {
		console.error("dsh-any-background: failed to write a rotation wallpaper", e);
		return {
			ok: false,
			error: "write failed"
		};
	}
	const fresh = await readConfig();
	fresh.rotation.items.push({
		file,
		thumb
	});
	if (!await writeConfig(fresh)) return {
		ok: false,
		error: "config write failed"
	};
	return {
		ok: true,
		index: fresh.rotation.items.length - 1,
		items: fresh.rotation.items
	};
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
async function handleRotationAddVideo(payload) {
	const p = payload;
	const srcPath = typeof p?.srcPath === "string" && isAbsolute(p.srcPath) ? p.srcPath : null;
	if (srcPath === null) return {
		ok: false,
		error: "invalid path"
	};
	if (!await historySourceAlive(srcPath)) return {
		ok: false,
		error: "source missing"
	};
	const thumb = sanitizeThumb(p?.thumb);
	const mime = (typeof p?.mime === "string" && p.mime.startsWith("video/") ? p.mime : null) ?? videoMimeFromName(srcPath) ?? "video/mp4";
	const cfg = await readConfig();
	if (cfg.rotation.items.length >= MAX_ROTATION_ITEMS) return {
		ok: false,
		error: "too many items"
	};
	if (cfg.rotation.items.some((it) => it.srcPath === srcPath)) return {
		ok: false,
		error: "already added"
	};
	const fresh = await readConfig();
	fresh.rotation.items.push({
		srcPath,
		mime,
		thumb
	});
	if (!await writeConfig(fresh)) return {
		ok: false,
		error: "config write failed"
	};
	return {
		ok: true,
		index: fresh.rotation.items.length - 1,
		items: fresh.rotation.items
	};
}
async function handleRotationRemove(payload) {
	const idx = payload?.index;
	if (typeof idx !== "number" || !isFinite(idx)) return {
		ok: false,
		error: "invalid index"
	};
	const cfg = await readConfig();
	const i = Math.floor(idx);
	if (i < 0 || i >= cfg.rotation.items.length) return {
		ok: false,
		error: "not found"
	};
	const [removed] = cfg.rotation.items.splice(i, 1);
	cfg.rotation.current = Math.max(0, Math.min(cfg.rotation.current >= i ? cfg.rotation.current - 1 : cfg.rotation.current, Math.max(0, cfg.rotation.items.length - 1)));
	if (removed?.file !== void 0) try {
		await rm(dshHomePath(DATA_DIR, ROTATION_DIR, removed.file), { force: true });
	} catch {}
	if (!await writeConfig(cfg)) return {
		ok: false,
		error: "config write failed"
	};
	return {
		ok: true,
		items: cfg.rotation.items
	};
}
/** Record the wallpaper that is IN the slot right now. Used by the paths that
*  hand the bytes to `rename`/`copyFile` rather than holding a Buffer (the raw
*  upload, the URL download): read the promoted file back and archive a copy.
*  A file already at the cap is still only a few hundred KB, and reading it
*  here keeps the recording logic in one place. */
async function recordImageHistoryFromSlot(thumb, origin) {
	try {
		return await recordImageHistory(await readFile(wallpaperPath()), thumb, origin);
	} catch (e) {
		console.warn("dsh-any-background: failed to archive the wallpaper for the recent strip", e);
		return [];
	}
}
/** History floor: the copies live beside the pool but are owned by the
*  "recently used" strip, so they get their own directory and their own sweep. */
const HISTORY_DIR = "history";
const historyDir = () => dshHomePath(DATA_DIR, HISTORY_DIR);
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
let historyWriteChain = Promise.resolve();
function withHistoryLock(fn) {
	const run = historyWriteChain.then(fn, fn);
	historyWriteChain = run.catch(() => void 0);
	return run;
}
async function ensureHistoryDir() {
	try {
		await mkdir(historyDir(), { recursive: true });
	} catch {}
}
/** Record an IMAGE wallpaper in the recent strip: write a full copy into
*  `history/` (a few hundred KB) so the entry survives the original being
*  moved or deleted, then push it to the front. The caller passes the bytes it
*  just stored, and a thumbnail it already rendered.
*
*  Read-modify-write on the FRESHEST config, exactly like `handleRotationAdd`:
*  a slider save landing inside this window must not be clobbered. */
async function recordImageHistory(buf, thumb, origin) {
	if (buf.length === 0) return [];
	return withHistoryLock(async () => {
		try {
			await ensureHistoryDir();
			const fresh = await readConfig();
			const key = origin === void 0 ? null : historyIdentity({
				kind: "image",
				thumb: "",
				file: "probe",
				origin,
				at: 0
			});
			const prev = key === null ? void 0 : fresh.wallpaperHistory.find((e) => historyIdentity(e) === key);
			const prevFile = prev?.file !== void 0 && existsSync(dshHomePath(DATA_DIR, HISTORY_DIR, prev.file)) ? prev.file : null;
			let file;
			if (prevFile !== null) file = prevFile;
			else {
				file = `h-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}.${imageExtFor(sniffImageMime(buf))}`;
				await writeFile(dshHomePath(DATA_DIR, HISTORY_DIR, file), buf);
			}
			const next = normalizeHistory([{
				kind: "image",
				thumb: sanitizeThumb(thumb) || (prev?.thumb ?? ""),
				file,
				origin,
				at: Date.now()
			}, ...fresh.wallpaperHistory]);
			await sweepHistoryFiles(new Set(next.map((e) => e.file).filter((f) => typeof f === "string")));
			if (!await writeConfig({
				...fresh,
				wallpaperHistory: next
			})) {
				try {
					await rm(dshHomePath(DATA_DIR, HISTORY_DIR, file), { force: true });
				} catch {}
				return fresh.wallpaperHistory;
			}
			return next;
		} catch (e) {
			try {
				return (await readConfig()).wallpaperHistory;
			} catch {
				return [];
			}
		}
	});
}
/** A path arrives percent-encoded in a header. `decodeURIComponent` throws on a
*  malformed sequence, so fall back to the raw value: a bad path then fails the
*  "not absolute" check instead of turning into a 500. */
function decodeHeaderPath(raw) {
	try {
		return decodeURIComponent(raw);
	} catch {
		return raw;
	}
}
/** Record a VIDEO wallpaper by POINTER only. `srcPath` comes from the desktop
*  shell (`window.__DSH_HOST_PATHS__.pathFor`); a browser cannot produce one,
*  so the web build simply records nothing. No bytes are copied: a video is
*  routinely 100 MB+. */
async function recordVideoHistory(srcPath, thumb, mime) {
	if (!isAbsolute(srcPath)) return [];
	return withHistoryLock(async () => {
		try {
			const fresh = await readConfig();
			const next = normalizeHistory([{
				kind: "video",
				thumb: sanitizeThumb(thumb),
				srcPath,
				mime: mime !== null && mime.startsWith("video/") ? mime : void 0,
				at: Date.now()
			}, ...fresh.wallpaperHistory.filter((e) => !(e.kind === "video" && e.srcPath === srcPath))]);
			await sweepHistoryFiles(new Set(next.map((e) => e.file).filter((f) => typeof f === "string")));
			return await writeConfig({
				...fresh,
				wallpaperHistory: next
			}) ? next : fresh.wallpaperHistory;
		} catch (e) {
			console.warn("dsh-any-background: failed to record video history", e);
			try {
				return (await readConfig()).wallpaperHistory;
			} catch {
				return [];
			}
		}
	});
}
/** Write a committed framing into the live config slot for its media type. */
async function setFraming(kind, st) {
	return withHistoryLock(async () => {
		try {
			const fresh = await readConfig();
			return await writeConfig(kind === "video" ? {
				...fresh,
				videoBgState: st
			} : {
				...fresh,
				bgState: st
			});
		} catch {
			return false;
		}
	});
}
/** Apply a stored framing to the config WITHOUT touching history. */
async function adoptFraming(kind, st) {
	await setFraming(kind, normalizeBgState(st));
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
async function stampFraming(kind, st) {
	const clean = normalizeBgState(st);
	return withHistoryLock(async () => {
		try {
			const fresh = await readConfig();
			const list = fresh.wallpaperHistory;
			let idx = -1;
			if (kind === "image") idx = list.findIndex((e) => e.kind === "image");
			else idx = list.findIndex((e) => e.kind === "video");
			if (idx < 0) return list;
			const next = list.slice();
			next[idx] = {
				...next[idx],
				bgState: clean
			};
			await writeConfig({
				...fresh,
				wallpaperHistory: next
			});
			return next;
		} catch {
			return [];
		}
	});
}
/** Drop `history/` copies no entry points at any more. Best effort: a file the
*  sweep cannot remove is only wasted space, never a correctness problem. */
async function sweepHistoryFiles(keep) {
	try {
		for (const name of await readdir(historyDir())) {
			if (keep.has(name)) continue;
			try {
				await rm(dshHomePath(DATA_DIR, HISTORY_DIR, name), { force: true });
			} catch {}
		}
	} catch {}
}
/** Is a video entry's original still there? The pointer is an absolute path
*  OUTSIDE the plugin's store, so the answer changes without the plugin doing
*  anything: a moved file, an unmounted volume, an evicted iCloud placeholder.
*  `access` follows symlinks, so this reports the truth for a link too. */
async function historySourceAlive(srcPath) {
	try {
		return (await stat(srcPath)).isFile();
	} catch {
		return false;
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
async function handleHistoryRemove(payload) {
	const idx = payload?.index;
	if (typeof idx !== "number" || !isFinite(idx)) return {
		ok: false,
		error: "invalid index"
	};
	return withHistoryLock(async () => {
		try {
			const fresh = await readConfig();
			const i = Math.floor(idx);
			const entry = fresh.wallpaperHistory[i];
			if (entry === void 0) return {
				ok: false,
				error: "not found"
			};
			const next = fresh.wallpaperHistory.filter((_, n) => n !== i);
			if (!await writeConfig({
				...fresh,
				wallpaperHistory: next
			})) return {
				ok: false,
				error: "write failed"
			};
			if (entry.kind === "image") {
				const file = safeHistoryFile(entry.file);
				if (file !== null) try {
					await rm(dshHomePath(DATA_DIR, HISTORY_DIR, file), { force: true });
				} catch {}
			}
			return {
				ok: true,
				history: next
			};
		} catch (e) {
			console.warn("dsh-any-background: failed to remove a history entry", e);
			return {
				ok: false,
				error: "write failed"
			};
		}
	});
}
/**
* Move a strip entry to the front: the list is ordered by last USE, so clicking
* a thumbnail has to re-stamp it, not just install the file. `at` is what the
* ordering derives from, so it is bumped alongside the position.
*
* Takes the index rather than an identity because the caller already resolved
* the entry it activated.
*/
async function touchHistory(index) {
	return withHistoryLock(async () => {
		try {
			const fresh = await readConfig();
			const list = fresh.wallpaperHistory;
			const entry = list[index];
			if (entry === void 0) return list;
			const next = [{
				...entry,
				at: Date.now()
			}, ...list.filter((_, i) => i !== index)];
			return await writeConfig({
				...fresh,
				wallpaperHistory: next
			}) ? next : list;
		} catch (e) {
			console.warn("dsh-any-background: failed to reorder the recent strip", e);
			try {
				return (await readConfig()).wallpaperHistory;
			} catch {
				return [];
			}
		}
	});
}
async function handleHistorySet(payload) {
	const idx = payload?.index;
	if (typeof idx !== "number" || !isFinite(idx)) return {
		ok: false,
		error: "invalid index"
	};
	const cfg = await readConfig();
	const i = Math.floor(idx);
	const entry = cfg.wallpaperHistory[i];
	if (entry === void 0) return {
		ok: false,
		error: "not found"
	};
	try {
		if (entry.kind === "image") {
			const file = safeHistoryFile(entry.file);
			if (file === null) return {
				ok: false,
				error: "not found"
			};
			await copyFile(dshHomePath(DATA_DIR, HISTORY_DIR, file), wallpaperPath());
			await clearVideoSlot();
			const history = await touchHistory(i);
			const applied = history.find((e) => e.kind === "image" && e.file === entry.file)?.bgState ?? DEFAULT_CONFIG.bgState;
			await adoptFraming("image", applied);
			return {
				ok: true,
				wallpaperUrl: WALLPAPER_ROUTE,
				history,
				bgState: applied
			};
		}
		const srcPath = entry.srcPath;
		if (srcPath === void 0) return {
			ok: false,
			error: "not found"
		};
		if (await installVideoFromPath(srcPath, entry.mime ?? null) === null) return {
			ok: false,
			error: "source missing"
		};
		const history = await touchHistory(i);
		const applied = history.find((e) => e.kind === "video" && e.srcPath === srcPath)?.bgState ?? DEFAULT_CONFIG.bgState;
		await adoptFraming("video", applied);
		return {
			ok: true,
			videoUrl: VIDEO_ROUTE,
			videoKey: srcPath,
			history,
			bgState: applied
		};
	} catch (e) {
		const code = typeof e === "object" && e !== null ? e.code : void 0;
		console.error("dsh-any-background: failed to activate a history wallpaper", e);
		return {
			ok: false,
			error: code === "ENOENT" ? "source missing" : "write failed"
		};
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
async function installVideoFromPath(srcPath, declaredMime) {
	if (!await historySourceAlive(srcPath)) return null;
	const mime = declaredMime ?? videoMimeFromName(srcPath) ?? "video/mp4";
	await ensureDir();
	const target = videoPathFor(mime);
	for (const name of VIDEO_CANDIDATES) {
		const p = dshHomePath(DATA_DIR, name);
		if (p !== target) await rm(p, { force: true });
	}
	await rm(target, { force: true });
	await copyFile(srcPath, target);
	await writeConfig({
		...await readConfig(),
		videoMime: mime
	});
	await setVideoKey(srcPath);
	return mime;
}
/** Best-effort MIME for a video pointer, from its extension alone. Only used
*  when the entry did not record one. */
function videoMimeFromName(p) {
	const m = /\.([A-Za-z0-9]+)$/.exec(p);
	if (m === null) return null;
	switch (m[1].toLowerCase()) {
		case "mp4": return "video/mp4";
		case "webm": return "video/webm";
		case "ogv":
		case "ogg": return "video/ogg";
		case "mov": return "video/quicktime";
		case "mkv": return "video/x-matroska";
		default: return null;
	}
}
/** Liveness of every history entry, index-aligned with the stored list: image
*  entries live in `history/` (true unless the sweep or a manual delete removed
*  the copy), video entries live wherever the user keeps them. */
async function historyLiveness() {
	const cfg = await readConfig();
	const alive = [];
	const missing = [];
	for (let i = 0; i < cfg.wallpaperHistory.length; i++) {
		const e = cfg.wallpaperHistory[i];
		let ok;
		if (e.kind === "image") {
			const file = safeHistoryFile(e.file);
			ok = file !== null && await exists(dshHomePath(DATA_DIR, HISTORY_DIR, file));
		} else ok = e.srcPath !== void 0 && await historySourceAlive(e.srcPath);
		alive.push(ok);
		if (!ok) missing.push(i);
	}
	return {
		alive,
		missing
	};
}
/** Retire the stored video so an image wallpaper owns the foreground again. */
async function clearVideoSlot() {
	for (const name of VIDEO_CANDIDATES) await rm(dshHomePath(DATA_DIR, name), { force: true });
	await setVideoKey(null);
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
function rotationOrigin(item) {
	if (item.srcPath !== void 0) return item.srcPath;
	return item.file !== void 0 ? dshHomePath(DATA_DIR, ROTATION_DIR, item.file) : null;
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
async function applyPoolItem(item) {
	if (item.srcPath !== void 0) try {
		const mime = await installVideoFromPath(item.srcPath, item.mime ?? null);
		if (mime === null) return { error: "source missing" };
		return {
			kind: "video",
			mime,
			videoKey: item.srcPath
		};
	} catch (e) {
		return { error: typeof e === "object" && e !== null && e.code === "ENOENT" ? "source missing" : "write failed" };
	}
	if (item.file === void 0) return { error: "not found" };
	try {
		await clearVideoSlot();
		await copyFile(dshHomePath(DATA_DIR, ROTATION_DIR, item.file), wallpaperPath());
		return { kind: "image" };
	} catch (e) {
		return { error: typeof e === "object" && e !== null && e.code === "ENOENT" ? "file missing" : "write failed" };
	}
}
async function handleRotationSet(payload) {
	const idx = payload?.index;
	if (typeof idx !== "number" || !isFinite(idx)) return {
		ok: false,
		error: "invalid index"
	};
	const cfg = await readConfig();
	const i = Math.floor(idx);
	const item = cfg.rotation.items[i];
	if (item === void 0) return {
		ok: false,
		error: "not found"
	};
	const applied = await applyPoolItem(item);
	if ("error" in applied) {
		console.error("dsh-any-background: failed to activate a rotation item:", applied.error);
		return {
			ok: false,
			error: applied.error
		};
	}
	try {
		const fresh = await readConfig();
		if (fresh.rotation.items[i] !== void 0) {
			if (!await writeConfig({
				...fresh,
				rotation: {
					...fresh.rotation,
					current: i,
					lastRotate: fresh.rotation.lastRotate ?? (/* @__PURE__ */ new Date()).toISOString()
				}
			})) console.warn("dsh-any-background: rotation cursor did not persist (the client save will catch up)");
		}
	} catch {}
	let history = [];
	try {
		if (applied.kind === "video" && item.srcPath !== void 0) history = await recordVideoHistory(item.srcPath, item.thumb, applied.mime ?? null);
		else history = await recordImageHistoryFromSlot(item.thumb, rotationOrigin(item) ?? void 0);
	} catch {}
	if (applied.kind === "video") return {
		ok: true,
		videoUrl: VIDEO_ROUTE,
		videoKey: applied.videoKey ?? null,
		history
	};
	return {
		ok: true,
		wallpaperUrl: WALLPAPER_ROUTE,
		history
	};
}
/** Replace the whole rotation pool from an imported theme (v3 export): each
*  entry's bytes are written under the name the exported config's metadata
*  already points at, files the imported pool does not reference are dropped,
*  and the config's item list is rebuilt. Wholesale replacement matches import
*  semantics — the rotation state lands exactly as it left the source machine
*  (a v2 export could not carry pool bytes, so its entries pointed at files
*  that never travelled and every activation failed with 'file missing'). */
async function handleRotationRestore(payload) {
	const raw = payload?.items;
	if (!Array.isArray(raw)) return {
		ok: false,
		error: "invalid payload"
	};
	const entries = [];
	for (const it of raw.slice(0, MAX_ROTATION_ITEMS)) {
		const e = it ?? {};
		const file = safeRotationFile(e.file);
		if (file === null) return {
			ok: false,
			error: "invalid file name"
		};
		if (entries.some((x) => x.file === file)) continue;
		const buf = decodeImageDataUrl(e.dataUrl);
		if (buf === null) return {
			ok: false,
			error: "invalid image"
		};
		entries.push({
			file,
			thumb: sanitizeThumb(e.thumb),
			buf
		});
	}
	await ensureDir();
	await ensureRotationDir();
	if (await exists(rotationDir())) {
		for (const name of await readdir(rotationDir())) if (!entries.some((x) => x.file === name)) await rm(dshHomePath(DATA_DIR, ROTATION_DIR, name), { force: true });
	}
	try {
		for (const e of entries) await writeFile(dshHomePath(DATA_DIR, ROTATION_DIR, e.file), e.buf);
	} catch (err) {
		console.error("dsh-any-background: failed to restore the rotation pool", err);
		return {
			ok: false,
			error: "write failed"
		};
	}
	const items = entries.map((e) => ({
		file: e.file,
		thumb: e.thumb
	}));
	const fresh = await readConfig();
	if (!await writeConfig({
		...fresh,
		rotation: {
			...fresh.rotation,
			current: Math.min(fresh.rotation.current, Math.max(0, items.length - 1)),
			items
		}
	})) return {
		ok: false,
		error: "config write failed"
	};
	return {
		ok: true,
		items
	};
}
async function videoUrl() {
	return await findVideoFile() ? VIDEO_ROUTE : null;
}
/** Guess a video MIME from the URL's path extension (fallback for servers that
*  send no precise Content-Type). */
function videoMimeFromUrl(u) {
	const p = u.pathname.toLowerCase();
	if (/\.(mp4|m4v)$/.test(p)) return "video/mp4";
	if (/\.webm$/.test(p)) return "video/webm";
	if (/\.(ogg|ogv)$/.test(p)) return "video/ogg";
	if (/\.(mov|qt)$/.test(p)) return "video/quicktime";
	if (/\.(mkv|mk3d|mka)$/.test(p)) return "video/x-matroska";
	return null;
}
/** Download a background video from a network URL and store it in the video
*  slot (streamed to a temp file — never buffered whole), then record the MIME
*  in the config so findVideoFile/serve resolve immediately. */
async function writeVideoFromUrl(url) {
	if (url === null) return {
		ok: false,
		error: "invalid url"
	};
	let u;
	try {
		u = new URL(url);
	} catch {
		return {
			ok: false,
			error: "invalid url"
		};
	}
	if (u.protocol !== "http:" && u.protocol !== "https:") return {
		ok: false,
		error: "unsupported scheme"
	};
	let res;
	try {
		const ctl = new AbortController();
		const timer = setTimeout(() => ctl.abort(), VIDEO_FETCH_TIMEOUT);
		try {
			res = await fetch(url, {
				redirect: "follow",
				signal: ctl.signal
			});
		} finally {
			clearTimeout(timer);
		}
	} catch (e) {
		return {
			ok: false,
			error: e instanceof Error && e.name === "AbortError" ? "timeout" : "network error"
		};
	}
	if (!res.ok) return {
		ok: false,
		error: `http ${res.status}`
	};
	let mime = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
	if (mime === "" || mime === "application/octet-stream" || mime === "binary/octet-stream") mime = videoMimeFromUrl(u) ?? "video/mp4";
	if (!mime.startsWith("video/")) return {
		ok: false,
		error: "not a video"
	};
	const declared = Number(res.headers.get("content-length") ?? "");
	if (Number.isFinite(declared) && declared > VIDEO_FETCH_MAX) return {
		ok: false,
		error: "too large"
	};
	await ensureDir();
	const tmp = dshHomePath(DATA_DIR, VIDEO_DOWNLOAD_TMP);
	const target = videoPathFor(mime);
	try {
		if (res.body === null) return {
			ok: false,
			error: "empty response"
		};
		const out = createWriteStream(tmp);
		let received = 0;
		let failed = false;
		const nodeStream = Readable.fromWeb(res.body);
		let idle = null;
		const clearIdle = () => {
			if (idle !== null) {
				clearTimeout(idle);
				idle = null;
			}
		};
		const pokeIdle = () => {
			clearIdle();
			idle = setTimeout(() => {
				nodeStream.destroy();
				fail();
			}, VIDEO_FETCH_IDLE_TIMEOUT);
		};
		const fail = () => {
			if (failed) return;
			failed = true;
			clearIdle();
			out.destroy();
			rmWhenClosed(out, tmp);
		};
		nodeStream.on("data", (chunk) => {
			pokeIdle();
			received += chunk.byteLength;
			if (received > VIDEO_FETCH_MAX) {
				nodeStream.destroy();
				fail();
			}
		});
		nodeStream.on("end", clearIdle);
		nodeStream.on("aborted", fail);
		nodeStream.on("error", fail);
		out.on("error", fail);
		pokeIdle();
		await new Promise((resolve, reject) => {
			nodeStream.pipe(out);
			out.on("finish", () => resolve());
			out.on("close", () => {
				if (failed) reject(/* @__PURE__ */ new Error("download failed"));
			});
			nodeStream.on("error", () => reject(/* @__PURE__ */ new Error("download failed")));
		});
		if (failed) return {
			ok: false,
			error: "read failed"
		};
		for (const name of VIDEO_CANDIDATES) {
			const p = dshHomePath(DATA_DIR, name);
			if (p !== target) await rm(p, { force: true });
		}
		await rm(target, { force: true });
		await rename(tmp, target);
		const cfg = await readConfig();
		if (cfg.videoMime !== mime) {
			cfg.videoMime = mime;
			await writeConfig(cfg);
		}
		await setVideoKey(null);
		return {
			ok: true,
			mime
		};
	} catch (e) {
		console.error("dsh-any-background: failed to download the background video", e);
		rm(tmp, { force: true });
		return {
			ok: false,
			error: e instanceof Error && e.message === "download failed" ? "read failed" : "write failed"
		};
	}
}
/** Persist a video from a data URL (null removes every variant); only used
*  for removal and small legacy/import payloads. */
async function writeVideo(dataUrl) {
	await ensureDir();
	try {
		if (dataUrl === null) {
			for (const name of VIDEO_CANDIDATES) await rm(dshHomePath(DATA_DIR, name), { force: true });
			await setVideoKey(null);
			return true;
		}
		const m = /^data:(video\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
		if (!m) return false;
		const target = videoPathFor(m[1]);
		for (const name of VIDEO_CANDIDATES) {
			const p = dshHomePath(DATA_DIR, name);
			if (p !== target) await rm(p, { force: true });
		}
		await writeFile(target, Buffer.from(m[2], "base64"));
		return true;
	} catch (e) {
		console.error("dsh-any-background: failed to write the background video", e);
		return false;
	}
}
/** Drop a partial upload's temp file once its sink is really closed. Windows
*  refuses to unlink a file that still has an open handle, so removing it in the
*  same tick as `out.destroy()` silently fails and leaves the aborted transfer
*  on disk (up to the full limit) until some later upload overwrites it. */
function rmWhenClosed(out, tmp) {
	const drop = () => {
		rm(tmp, { force: true });
	};
	if (out.closed === true) drop();
	else out.once("close", drop);
}
/** Reject an oversized upload with a real status and tear the transfer down.
*  The bare req.destroy()+fail() path left the client holding a network error
*  with no way to tell "too large" from "connection died". The body is machine
*  readable (`error` + the enforced `limit`) so the panel can phrase the
*  refusal in the user's own language, with `message` kept for logs. */
function rejectOversizedUpload(req, res, fail, limit) {
	try {
		res.writeHead(413, { "Content-Type": "application/json" });
		res.end(JSON.stringify({
			ok: false,
			error: "too large",
			limit,
			message: `too large (limit ${limit})`
		}));
	} catch {}
	fail();
	try {
		req.destroy();
	} catch {}
}
/** Stream the stored video: correct MIME, no caching, Range answers so the
*  browser can seek (snapshot capture does). */
async function serveVideo(req, res) {
	if (req.method !== "GET" && req.method !== "HEAD") {
		res.writeHead(405, { "Content-Type": "application/json" });
		res.end(JSON.stringify({
			ok: false,
			error: "video route only serves GET/HEAD; uploads need the plugin upload route — restart the web server to load it"
		}));
		return;
	}
	try {
		const found = await findVideoFile();
		if (found === null) {
			res.writeHead(404);
			res.end("no background video stored");
			return;
		}
		const st = await stat(found.path);
		const baseHeaders = {
			"Content-Type": found.mime ?? "application/octet-stream",
			"Accept-Ranges": "bytes",
			"Cache-Control": "no-store"
		};
		const range = typeof req.headers.range === "string" ? req.headers.range.trim() : "";
		const m = /^bytes=(\d*)-(\d*)$/.exec(range);
		if (m !== null && (m[1] !== "" || m[2] !== "")) {
			let start;
			let end;
			if (m[1] === "") {
				const suffix = parseInt(m[2], 10);
				start = Math.max(0, st.size - suffix);
				end = st.size - 1;
			} else {
				start = parseInt(m[1], 10);
				end = m[2] !== "" ? Math.min(parseInt(m[2], 10), st.size - 1) : st.size - 1;
			}
			if (start >= st.size || start > end) {
				res.writeHead(416, { "Content-Range": `bytes */${st.size}` });
				res.end();
				return;
			}
			res.writeHead(206, {
				...baseHeaders,
				"Content-Range": `bytes ${start}-${end}/${st.size}`,
				"Content-Length": end - start + 1
			});
			if (req.method === "HEAD") {
				res.end();
				return;
			}
			createReadStream(found.path, {
				start,
				end
			}).pipe(res);
			return;
		}
		res.writeHead(200, {
			...baseHeaders,
			"Content-Length": st.size
		});
		if (req.method === "HEAD") {
			res.end();
			return;
		}
		createReadStream(found.path).pipe(res);
	} catch (e) {
		console.error("dsh-any-background: failed to serve the background video", e);
		try {
			res.writeHead(500);
			res.end();
		} catch {}
	}
}
/** Accept a raw video upload (POST): pipe the body into a temp file, then
*  rename it into the MIME-derived slot. Aborted transfers clean up. */
async function handleVideoUpload(req, res) {
	if (req.method !== "POST") {
		res.writeHead(405);
		res.end();
		return;
	}
	const mime = (typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : "").split(";")[0].trim();
	if (!mime.startsWith("video/")) {
		req.resume();
		res.writeHead(415, { "Content-Type": "application/json" });
		res.end(JSON.stringify({
			ok: false,
			error: "unsupported media type, expected video/*"
		}));
		return;
	}
	try {
		await ensureDir();
		const tmp = dshHomePath(DATA_DIR, VIDEO_UPLOAD_TMP);
		const target = videoPathFor(mime);
		const out = createWriteStream(tmp);
		let received = 0;
		let failed = false;
		const fail = () => {
			if (failed) return;
			failed = true;
			out.destroy();
			rmWhenClosed(out, tmp);
		};
		req.on("aborted", fail);
		req.on("error", fail);
		req.on("data", (chunk) => {
			if (failed) return;
			received += chunk.byteLength;
			if (received > VIDEO_UPLOAD_MAX) rejectOversizedUpload(req, res, fail, "2 GB");
		});
		out.on("error", () => {
			fail();
			try {
				res.writeHead(500);
				res.end();
			} catch {}
		});
		req.pipe(out);
		out.on("finish", async () => {
			if (failed) return;
			try {
				for (const name of VIDEO_CANDIDATES) {
					const p = dshHomePath(DATA_DIR, name);
					if (p !== target) await rm(p, { force: true });
				}
				await rm(target, { force: true });
				await rename(tmp, target);
				const cfg = await readConfig();
				if (cfg.videoMime !== mime) {
					cfg.videoMime = mime;
					await writeConfig(cfg);
				}
				const rawSrc = req.headers["x-dab-src-path"];
				const srcPath = typeof rawSrc === "string" ? decodeHeaderPath(rawSrc) : "";
				const thumb = typeof req.headers["x-dab-thumb"] === "string" ? req.headers["x-dab-thumb"] : "";
				let history = [];
				try {
					history = srcPath !== "" && isAbsolute(srcPath) ? await recordVideoHistory(srcPath, thumb, mime) : (await readConfig()).wallpaperHistory;
				} catch {}
				try {
					await setVideoKey(isAbsolute(srcPath) ? srcPath : null);
				} catch {}
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({
					ok: true,
					history
				}));
			} catch (e) {
				console.error("dsh-any-background: failed to finalize the uploaded video", e);
				rm(tmp, { force: true });
				try {
					res.writeHead(500);
					res.end();
				} catch {}
			}
		});
	} catch (e) {
		console.error("dsh-any-background: failed to accept the video upload", e);
		try {
			res.writeHead(500);
			res.end();
		} catch {}
	}
}
/** Stream the stored wallpaper: sniffed MIME, no caching (uploads and rotation
*  replace the file in place). */
async function serveWallpaper(req, res) {
	if (req.method !== "GET" && req.method !== "HEAD") {
		res.writeHead(405, { "Content-Type": "application/json" });
		res.end(JSON.stringify({
			ok: false,
			error: "wallpaper route only serves GET/HEAD"
		}));
		return;
	}
	try {
		const st = await stat(wallpaperPath());
		if (st.size === 0) {
			res.writeHead(404);
			res.end();
			return;
		}
		const head = await readHead(wallpaperPath(), 16);
		if (head === null) {
			res.writeHead(404);
			res.end("no wallpaper stored");
			return;
		}
		const mime = sniffImageMime(head);
		res.writeHead(200, {
			"Content-Type": mime,
			"Content-Length": st.size,
			"Cache-Control": "no-store"
		});
		if (req.method === "HEAD") {
			res.end();
			return;
		}
		createReadStream(wallpaperPath()).pipe(res);
	} catch {
		res.writeHead(404);
		res.end("no wallpaper stored");
	}
}
/** Accept a raw wallpaper upload (POST): pipe the body straight into the
*  wallpaper slot — no base64 inflation, original pixels preserved. */
async function handleWallpaperUpload(req, res) {
	if (req.method !== "POST") {
		res.writeHead(405);
		res.end();
		return;
	}
	if (!(typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : "").split(";")[0].trim().startsWith("image/")) {
		req.resume();
		res.writeHead(415, { "Content-Type": "application/json" });
		res.end(JSON.stringify({
			ok: false,
			error: "unsupported media type, expected image/*"
		}));
		return;
	}
	try {
		await ensureDir();
		const tmp = dshHomePath(DATA_DIR, UPLOAD_TMP);
		const out = createWriteStream(tmp);
		let received = 0;
		let failed = false;
		const fail = () => {
			if (failed) return;
			failed = true;
			out.destroy();
			rmWhenClosed(out, tmp);
		};
		req.on("aborted", fail);
		req.on("error", fail);
		out.on("error", () => {
			fail();
			try {
				res.writeHead(500);
				res.end();
			} catch {}
		});
		req.on("data", (chunk) => {
			if (failed) return;
			received += chunk.byteLength;
			if (received > WALLPAPER_UPLOAD_MAX) rejectOversizedUpload(req, res, fail, "100 MB");
		});
		req.pipe(out);
		out.on("finish", async () => {
			if (failed) return;
			try {
				if (received === 0) {
					fail();
					res.writeHead(400, { "Content-Type": "application/json" });
					res.end(JSON.stringify({
						ok: false,
						error: "empty upload"
					}));
					return;
				}
				const head = await readHead(tmp, 12);
				if (head === null || !isImageBytes(head)) {
					await rm(tmp, { force: true });
					res.writeHead(415, { "Content-Type": "application/json" });
					res.end(JSON.stringify({
						ok: false,
						error: "not an image"
					}));
					return;
				}
				await rm(wallpaperPath(), { force: true });
				await rename(tmp, wallpaperPath());
				const thumb = typeof req.headers["x-dab-thumb"] === "string" ? req.headers["x-dab-thumb"] : "";
				const rawOrigin = req.headers["x-dab-src-path"];
				const origin = typeof rawOrigin === "string" ? decodeHeaderPath(rawOrigin) : void 0;
				let history = [];
				try {
					history = await recordImageHistoryFromSlot(thumb, origin);
				} catch {}
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({
					ok: true,
					wallpaperUrl: WALLPAPER_ROUTE,
					history
				}));
			} catch (e) {
				console.error("dsh-any-background: failed to finalize the wallpaper upload", e);
				rm(tmp, { force: true });
				try {
					res.writeHead(500);
					res.end();
				} catch {}
			}
		});
	} catch (e) {
		console.error("dsh-any-background: failed to accept the wallpaper upload", e);
		try {
			res.writeHead(500);
			res.end();
		} catch {}
	}
}
/** Serve one rotation-pool image by its `?f=<name>` query. The name goes
*  through the same pattern fence the config sanitizer uses (bare file name
*  with a known image extension), so there is no path traversal; unfenced like
*  the other image serve routes (an <img> fetch carries no auth headers). */
async function serveRotationFile(req, res) {
	if (req.method !== "GET" && req.method !== "HEAD") {
		res.writeHead(405);
		res.end();
		return;
	}
	let name = null;
	try {
		name = safeRotationFile(new URL(req.url ?? "/", "http://localhost").searchParams.get("f"));
	} catch {
		name = null;
	}
	if (name === null) {
		res.writeHead(400);
		res.end("invalid file name");
		return;
	}
	try {
		const p = dshHomePath(DATA_DIR, ROTATION_DIR, name);
		const st = await stat(p);
		const head = await readHead(p, 12);
		if (head === null) throw new Error("unreadable");
		res.writeHead(200, {
			"Content-Type": sniffImageMime(head),
			"Content-Length": st.size,
			"Cache-Control": "no-store"
		});
		if (req.method === "HEAD") {
			res.end();
			return;
		}
		createReadStream(p).pipe(res);
	} catch {
		res.writeHead(404);
		res.end("no such rotation image");
	}
}
/** Stream the stored custom font: sniffed MIME, no caching (uploads replace
*  the file in place). Fonts need no Range support — the browser fetches once. */
async function serveFont(req, res) {
	if (req.method !== "GET" && req.method !== "HEAD") {
		res.writeHead(405, { "Content-Type": "application/json" });
		res.end(JSON.stringify({
			ok: false,
			error: "font route only serves GET/HEAD"
		}));
		return;
	}
	try {
		const found = await findFontFile();
		if (found === null) {
			res.writeHead(404);
			res.end("no custom font stored");
			return;
		}
		const st = await stat(found.path);
		res.writeHead(200, {
			"Content-Type": found.mime,
			"Content-Length": st.size,
			"Cache-Control": "no-store"
		});
		if (req.method === "HEAD") {
			res.end();
			return;
		}
		createReadStream(found.path).pipe(res);
	} catch (e) {
		console.error("dsh-any-background: failed to serve the custom font", e);
		try {
			res.writeHead(500);
			res.end();
		} catch {}
	}
}
/** Accept a raw font upload (POST): pipe the body into a temp file, sniff the
*  container format from its magic bytes (rejecting anything that is not a
*  recognizable font), then rename it into the format-derived slot and record
*  the MIME in the config so serve/find resolve immediately. */
async function handleFontUpload(req, res) {
	if (req.method !== "POST") {
		res.writeHead(405);
		res.end();
		return;
	}
	try {
		await ensureDir();
		const tmp = dshHomePath(DATA_DIR, FONT_UPLOAD_TMP);
		const out = createWriteStream(tmp);
		let received = 0;
		let failed = false;
		const fail = () => {
			if (failed) return;
			failed = true;
			out.destroy();
			rmWhenClosed(out, tmp);
		};
		req.on("aborted", fail);
		req.on("error", fail);
		out.on("error", () => {
			fail();
			try {
				res.writeHead(500);
				res.end();
			} catch {}
		});
		req.on("data", (chunk) => {
			if (failed) return;
			received += chunk.byteLength;
			if (received > FONT_UPLOAD_MAX) rejectOversizedUpload(req, res, fail, "100 MB");
		});
		req.pipe(out);
		out.on("finish", async () => {
			if (failed) return;
			try {
				if (received === 0) {
					fail();
					res.writeHead(400, { "Content-Type": "application/json" });
					res.end(JSON.stringify({
						ok: false,
						error: "empty upload"
					}));
					return;
				}
				const mime = sniffFontMime(await new Promise((resolve, reject) => {
					const chunks = [];
					const s = createReadStream(tmp, {
						start: 0,
						end: 15
					});
					s.on("data", (c) => chunks.push(c));
					s.on("end", () => resolve(Buffer.concat(chunks)));
					s.on("error", reject);
				}));
				if (mime === null) {
					fail();
					res.writeHead(415, { "Content-Type": "application/json" });
					res.end(JSON.stringify({
						ok: false,
						error: "not a font (expected ttf/otf/woff/woff2)"
					}));
					return;
				}
				const target = fontPathFor(mime);
				for (const name of FONT_CANDIDATES) {
					const p = dshHomePath(DATA_DIR, name);
					if (p !== target) await rm(p, { force: true });
				}
				await rm(target, { force: true });
				await rename(tmp, target);
				const cfg = await readConfig();
				if (cfg.fontMime !== mime) {
					cfg.fontMime = mime;
					await writeConfig(cfg);
				}
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({
					ok: true,
					fontUrl: FONT_ROUTE,
					mime
				}));
			} catch (e) {
				console.error("dsh-any-background: failed to finalize the font upload", e);
				rm(tmp, { force: true });
				try {
					res.writeHead(500);
					res.end();
				} catch {}
			}
		});
	} catch (e) {
		console.error("dsh-any-background: failed to accept the font upload", e);
		try {
			res.writeHead(500);
			res.end();
		} catch {}
	}
}
/** Remove every stored font variant and clear the recorded MIME. */
async function removeFontFile() {
	try {
		for (const name of FONT_CANDIDATES) await rm(dshHomePath(DATA_DIR, name), { force: true });
		await rm(dshHomePath(DATA_DIR, FONT_UPLOAD_TMP), { force: true });
		const cfg = await readConfig();
		if (cfg.fontMime !== null) {
			cfg.fontMime = null;
			await writeConfig(cfg);
		}
		return true;
	} catch (e) {
		console.error("dsh-any-background: failed to remove the custom font", e);
		return false;
	}
}
const NS = "dshAnyBackground";
const RPC_CHANNEL = "/dsh-any-background";
const RPC_BODY_MAX = 314572800;
/** Advance the rotation pool when its cadence is due: pick the next item,
*  copy it over the active wallpaper slot, and persist the rotation state.
*  Runs inside `read` so a reload restores the NEW wallpaper directly — the
*  old one never reaches the screen. The client's maybeRotate stays as a
*  fallback and skips when this already advanced (the `rotated` flag).
*  The due/next math is the SHARED implementation (`src/shared/rotation.ts`)
*  so both halves can never disagree on a day/week boundary. */
async function advanceRotationIfDue() {
	const rot = (await readConfig()).rotation;
	if (!rotationDue(rot)) return false;
	const now = /* @__PURE__ */ new Date();
	const idx = pickNextRotationIndex(rot);
	const item = rot.items[idx];
	if (item === void 0) return false;
	const applied = await applyPoolItem(item);
	if ("error" in applied) {
		console.error("dsh-any-background: failed to advance the rotation pool:", applied.error);
		return false;
	}
	if (!await writeConfig({
		...await readConfig(),
		rotation: {
			...rot,
			current: idx,
			lastRotate: now.toISOString()
		}
	})) return false;
	return true;
}
/** Dispatch one decoded RPC method to the matching persistence routine and
*  return the wire `result` half of the server-response envelope. */
async function handleRpcMethod(endpoint, payload, hostInfo) {
	const method = endpoint.slice(`${NS}/`.length);
	try {
		switch (method) {
			case "read": {
				const rotated = await advanceRotationIfDue();
				const config = await readConfig();
				if (config.backgroundType === "video" && config.videoKey === null && config.videoMime !== null) {
					const newest = config.wallpaperHistory.find((e) => e.kind === "video" && typeof e.srcPath === "string");
					if (newest?.srcPath !== void 0) {
						config.videoKey = newest.srcPath;
						try {
							await writeConfig({ ...config });
						} catch {}
					}
				}
				const firstRun = !await exists(configPath());
				const [wpServeUrl, vidServeUrl, fntServeUrl, host] = await Promise.all([
					wallpaperServeUrl(),
					videoUrl(),
					fontUrl(),
					hostInfo
				]);
				return {
					ok: true,
					value: {
						config,
						wallpaperUrl: wpServeUrl,
						videoUrl: vidServeUrl,
						fontUrl: fntServeUrl,
						rotated,
						firstRun,
						host
					}
				};
			}
			case "writeConfig": {
				const incoming = payload?.config ?? {};
				return {
					ok: true,
					value: await withHistoryLock(async () => {
						const disk = await readConfig();
						return writeConfig({
							...incoming,
							wallpaperHistory: disk.wallpaperHistory
						});
					})
				};
			}
			case "setWallpaper": {
				const p = payload;
				const t = typeof p?.thumb === "string" ? p.thumb : "";
				return {
					ok: true,
					value: await writeWallpaper(p?.dataUrl ?? null, t)
				};
			}
			case "setVideo": return {
				ok: true,
				value: await writeVideo(payload?.dataUrl ?? null)
			};
			case "setWallpaperUrl": {
				const p = payload;
				const t = typeof p?.thumb === "string" ? p.thumb : "";
				return {
					ok: true,
					value: await writeWallpaperFromUrl(p?.url ?? null, t)
				};
			}
			case "setVideoUrl": return {
				ok: true,
				value: await writeVideoFromUrl(payload?.url ?? null)
			};
			case "rotationAdd": return {
				ok: true,
				value: await handleRotationAdd(payload)
			};
			case "rotationAddVideo": return {
				ok: true,
				value: await handleRotationAddVideo(payload)
			};
			case "rotationRemove": return {
				ok: true,
				value: await handleRotationRemove(payload)
			};
			case "rotationSet": return {
				ok: true,
				value: await handleRotationSet(payload)
			};
			case "historySet": return {
				ok: true,
				value: await handleHistorySet(payload)
			};
			case "historyAlive": return {
				ok: true,
				value: await historyLiveness()
			};
			case "historyRemove": return {
				ok: true,
				value: await handleHistoryRemove(payload)
			};
			case "framingSet": {
				const p = payload;
				const kind = p?.kind === "video" ? "video" : "image";
				const st = normalizeBgState(p?.bgState ?? {});
				await setFraming(kind, st);
				return {
					ok: true,
					value: {
						ok: true,
						history: await stampFraming(kind, st)
					}
				};
			}
			case "historyList": return {
				ok: true,
				value: await withHistoryLock(async () => (await readConfig()).wallpaperHistory)
			};
			case "rotationRestore": return {
				ok: true,
				value: await handleRotationRestore(payload)
			};
			case "removeFont": return {
				ok: true,
				value: await removeFontFile()
			};
			default: return {
				ok: false,
				error: {
					code: "dsh-any-background/bad-request",
					message: `unknown endpoint ${endpoint}`,
					details: { issues: [] }
				}
			};
		}
	} catch (e) {
		return {
			ok: false,
			error: {
				code: "dsh-any-background/internal",
				message: e instanceof Error ? e.message : String(e),
				details: {}
			}
		};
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
function readInstallAnchor(ctx) {
	return new Promise((resolve) => {
		let settled = false;
		const done = (v) => {
			if (!settled) {
				settled = true;
				resolve(v);
			}
		};
		try {
			ctx.inject(["profileContext"], (scoped) => {
				try {
					const pc = scoped?.profileContext;
					done(pc !== null && typeof pc === "object" ? pc.installAnchor : void 0);
				} catch {
					done(void 0);
				}
			});
		} catch {
			done(void 0);
		}
		setTimeout(() => done(void 0), 150);
	});
}
const KEEP_CORRUPT_ARCHIVES = 3;
const ORPHAN_GRACE_MS = 6e5;
async function sweepDataDir() {
	try {
		const entries = await readdir(dataDir());
		for (const name of entries) if (name === UPLOAD_TMP || name === VIDEO_UPLOAD_TMP || name === FONT_UPLOAD_TMP || name === VIDEO_DOWNLOAD_TMP) await rm(dshHomePath(DATA_DIR, name), { force: true });
		const corrupts = [];
		for (const name of entries) {
			if (!/^theme-config\.json\.corrupt-\d+$/.test(name)) continue;
			try {
				const st = await stat(dshHomePath(DATA_DIR, name));
				corrupts.push({
					name,
					mtime: st.mtimeMs
				});
			} catch {}
		}
		corrupts.sort((a, b) => b.mtime - a.mtime);
		for (const c of corrupts.slice(KEEP_CORRUPT_ARCHIVES)) await rm(dshHomePath(DATA_DIR, c.name), { force: true });
		if (await exists(rotationDir())) {
			const referenced = new Set((await readConfig()).rotation.items.map((it) => it.file));
			const now = Date.now();
			for (const name of await readdir(rotationDir())) {
				if (referenced.has(name)) continue;
				const p = dshHomePath(DATA_DIR, ROTATION_DIR, name);
				try {
					if (now - (await stat(p)).mtimeMs < ORPHAN_GRACE_MS) continue;
				} catch {
					continue;
				}
				await rm(p, { force: true });
			}
		}
	} catch {}
}
function apply(ctx) {
	sweepDataDir();
	const hostInfo = resolveHostInfo(readInstallAnchor(ctx)).catch((e) => {
		console.warn("dsh-any-background: host release detection failed, falling back to DOM probing", e);
		return UNKNOWN_HOST_INFO;
	});
	ctx.inject(["connection", "webServer"], (webCtx) => {
		webCtx.effect(() => webCtx.webServer.register({
			kind: "prefix",
			path: RPC_CHANNEL,
			handler: async (req, res) => {
				const rejection = webCtx.connection.requestRejection(req);
				if (rejection !== void 0) {
					res.writeHead(rejection);
					res.end(rejection === 401 ? "unauthorized" : "forbidden");
					return;
				}
				if (req.method !== "POST") {
					res.writeHead(405, { "Content-Type": "application/json" });
					res.end(JSON.stringify({
						ok: false,
						error: {
							code: "dsh-any-background/bad-request",
							message: "expected POST",
							details: {}
						}
					}));
					return;
				}
				const declaredLen = Number(req.headers["content-length"] ?? "");
				if (Number.isFinite(declaredLen) && declaredLen > RPC_BODY_MAX) {
					res.writeHead(413, {
						"Content-Type": "application/json",
						connection: "close"
					});
					res.end(JSON.stringify({
						ok: false,
						error: {
							code: "dsh-any-background/too-large",
							message: `body exceeds ${RPC_BODY_MAX} bytes; uploads must use the binary routes`,
							details: {}
						}
					}));
					return;
				}
				const pathname = new URL(req.url ?? "/", "http://dsh.internal").pathname;
				const endpoint = pathname.startsWith(`${RPC_CHANNEL}/`) ? pathname.slice(20) : void 0;
				if (endpoint === void 0 || endpoint.length === 0) {
					res.writeHead(404);
					res.end();
					return;
				}
				const chunks = [];
				let received = 0;
				for await (const chunk of req) {
					const buf = chunk;
					received += buf.byteLength;
					if (received > RPC_BODY_MAX) {
						res.writeHead(413, { connection: "close" });
						res.end();
						req.destroy();
						return;
					}
					chunks.push(buf);
				}
				let env;
				try {
					env = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
				} catch {
					res.writeHead(400, { "Content-Type": "application/json" });
					res.end(JSON.stringify({
						ok: false,
						error: {
							code: "dsh-any-background/bad-request",
							message: "body is not JSON",
							details: {}
						}
					}));
					return;
				}
				if (env === null || typeof env !== "object" || env.type !== "client-request" || typeof env.rpcId !== "string" || typeof env.method !== "string") {
					res.writeHead(400, { "Content-Type": "application/json" });
					res.end(JSON.stringify({
						ok: false,
						error: {
							code: "dsh-any-background/bad-request",
							message: "invalid client-request envelope",
							details: {}
						}
					}));
					return;
				}
				if (env.method !== endpoint) {
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end(JSON.stringify({
						type: "server-response",
						rpcId: env.rpcId,
						result: {
							ok: false,
							error: {
								code: "dsh-any-background/bad-request",
								message: `method ${env.method} does not match endpoint ${endpoint}`,
								details: { issues: [] }
							}
						}
					}));
					return;
				}
				const result = await handleRpcMethod(endpoint, env.payload, hostInfo);
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({
					type: "server-response",
					rpcId: env.rpcId,
					result
				}));
			}
		}), "dsh-any-background: rpc channel");
		const fenceUpload = (handler) => (req, res) => {
			const rejection = webCtx.connection.requestRejection(req);
			if (rejection !== void 0) {
				res.writeHead(rejection);
				res.end(rejection === 401 ? "unauthorized" : "forbidden");
				return;
			}
			handler(req, res);
		};
		webCtx.effect(() => webCtx.webServer.register({
			kind: "prefix",
			path: VIDEO_ROUTE,
			handler: serveVideo
		}), "dsh-any-background: video route");
		webCtx.effect(() => webCtx.webServer.register({
			kind: "exact",
			path: UPLOAD_ROUTE,
			handler: fenceUpload(handleVideoUpload)
		}), "dsh-any-background: upload route");
		webCtx.effect(() => webCtx.webServer.register({
			kind: "prefix",
			path: WALLPAPER_ROUTE,
			handler: serveWallpaper
		}), "dsh-any-background: wallpaper route");
		webCtx.effect(() => webCtx.webServer.register({
			kind: "exact",
			path: WALLPAPER_UPLOAD_ROUTE,
			handler: fenceUpload(handleWallpaperUpload)
		}), "dsh-any-background: wallpaper upload route");
		webCtx.effect(() => webCtx.webServer.register({
			kind: "prefix",
			path: ROTATION_FILE_ROUTE,
			handler: serveRotationFile
		}), "dsh-any-background: rotation file route");
		webCtx.effect(() => webCtx.webServer.register({
			kind: "prefix",
			path: FONT_ROUTE,
			handler: serveFont
		}), "dsh-any-background: font route");
		webCtx.effect(() => webCtx.webServer.register({
			kind: "exact",
			path: FONT_UPLOAD_ROUTE,
			handler: fenceUpload(handleFontUpload)
		}), "dsh-any-background: font upload route");
	});
}
//#endregion
export { DEFAULT_CONFIG, apply, inject, name };
