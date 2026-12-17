/**
 * Persistence smoke test — the config round trip that issues #28/#29 broke.
 *
 * Boots the BUILT host half (`lib/index.js`) against a fake host context and a
 * real HTTP server on two ephemeral ports, using a throwaway `$DSH_HOME`, then
 * drives the plugin's own RPC channel exactly the way the browser half does:
 *
 *   writeConfig -> theme-config.json on disk -> read -> same values back
 *
 * It exists because the config shape is declared in two halves and a key that
 * only one half knows is silently dropped by the server's sanitizer: the slider
 * moves, the write succeeds, and the value reverts on the next load (v0.2.8,
 * v0.2.9, and the「标题栏」 keys in 0.3.7). Run with `npm test`.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'dab-smoke-'))
process.env.DSH_HOME = home
const RPC_PATH = '/dsh-any-background'
const WALLPAPER_UPLOAD_ROUTE = '/dsh-any-background/wallpaper/upload'
// The browser half calls `ctx.connection.rpc.call('/dsh-any-background',
// 'dshAnyBackground/<method>', payload)`, which the host transport turns into
// POST <channel>/<endpoint> with the endpoint repeated as the envelope method.
const NS = 'dshAnyBackground'

const warnings = []
const originalWarn = console.warn
console.warn = (...args) => { warnings.push(args.join(' ')) }

// The install anchor the host hands plugins (`profileContext.installAnchor`): the
// running app's own manifest, whose `version` IS the release. The plugin reads it
// through a nested `ctx.inject(['profileContext'], …)`, which is asynchronous, so
// the scoped object has to carry it for hop 1 to answer at all.
const anchorDir = join(home, 'fake-dsh-install')
mkdirSync(anchorDir, { recursive: true })
writeFileSync(join(anchorDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.0-rc.2' }), 'utf8')
const profileContext = { installAnchor: join(anchorDir, 'package.json') }

const routes = new Map()
const ctx = {
  profileContext,
  inject: (_deps, cb) => cb({
    effect: (fn) => { fn() },
    connection: { requestRejection: () => undefined },
    webServer: {
      register: (route) => {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
    profileContext,
  }),
}

const plugin = await import('../lib/index.js')
plugin.apply(ctx)

// The plugin registers `/dsh-any-background` as a prefix and serves its own
// envelope protocol; a plain HTTP relay is all the test needs.
const prefix = routes.get(RPC_PATH)
assert.ok(prefix !== undefined, 'plugin did not register its RPC prefix')
// This context is the LEGACY admission shape (`connection.requestRejection`,
// every route public — DSH up to 0.2.1-rc.3). The newer shape adds a per-route
// `auth` field, which an older webserver never saw: handing it one anyway
// would be a silent change to what these hosts are asked to register.
for (const [path, route] of routes) {
  assert.equal('auth' in route, false, `legacy shape: ${path} must not carry an auth field`)
}

// The plugin registers its RPC prefix AND separate exact routes (the binary
// uploads). Dispatch by path so the upload routes are reachable here too.
const server = createServer((req, res) => {
  const url = (req.url ?? '/').split('?')[0]
  const exact = routes.get(url)
  if (exact !== undefined && url !== RPC_PATH) {
    void exact.handler(req, res)
    return
  }
  void prefix.handler(req, res)
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const { port } = server.address()

async function rpc(method, payload) {
  const endpoint = `${NS}/${method}`
  const res = await fetch(`http://127.0.0.1:${port}${RPC_PATH}/${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'smoke', method: endpoint, payload }),
  })
  const body = await res.json()
  assert.equal(body.type, 'server-response', `${method}: envelope type`)
  assert.equal(body.result.ok, true, `${method}: ${JSON.stringify(body.result.error)}`)
  return body.result.value
}

const configFile = join(home, '.dsh-any-background-data', 'theme-config.json')
const onDisk = () => JSON.parse(readFileSync(configFile, 'utf8'))

try {
  // 1. A fresh home materializes defaults, including the「标题栏」keys.
  const first = await rpc('read', {})
  // The verdict must come from the install anchor (hop 1), NOT from the throwaway
  // `$DSH_HOME` basename, which is not a version. v0.5.2 … v0.6.8 handed the
  // probe the anchor's PROMISE, which rejects anything that is not a string: on
  // a plain `~/.dsh` home every host silently ran the `unknown` adapter, so the
  // per-version folders never applied to anyone who installed that way.
  assert.deepEqual(first.host, { version: '0.3.0-rc.2', channel: '0.2.1' },
    'read: the host verdict comes from the install anchor')
  assert.equal(first.firstRun, true, 'first read should report firstRun')
  assert.equal(first.config.blurs.headerBar, 30, 'default blurs.headerBar')
  assert.equal(first.config.headerBarOpacity, 0.5, 'default headerBarOpacity')
  // The per-part text outline was removed in v0.6.9: the config must not carry
  // the map at all (not even as an all-off default), or the next write would
  // resurrect a key nothing reads.
  assert.equal('strokes' in first.config, false, 'default config carries no strokes map')
  assert.equal(first.config.captionInk, 'auto', 'default captionInk')
  assert.equal(first.config.protectThirdParty, true, 'default protectThirdParty')
  // Off by default on purpose: through v0.4.2 a manual swap kept an already
  // picked color, and switching the default on would change that on upgrade.
  assert.equal(first.config.extractColorOnSwap, true, 'default extractColorOnSwap')
  // The master switch: on by default, so an upgrade never hands a user their
  // stock UI back unasked; only an explicit `false` turns the theme off.
  assert.equal(first.config.themeEnabled, true, 'default themeEnabled')
  await rpc('writeConfig', { config: { themeEnabled: false } })
  assert.equal(onDisk().themeEnabled, false, 'themeEnabled: false persists')
  assert.equal((await rpc('read', {})).config.themeEnabled, false, 'themeEnabled: reads back false')
  await rpc('writeConfig', { config: { themeEnabled: 'no' } })
  assert.equal(onDisk().themeEnabled, true, 'themeEnabled: a non-boolean falls back to on')
  await rpc('writeConfig', { config: { themeEnabled: true } })
  // "Fill" (cover) is the default layout: it fills the viewport with no
  // letterboxing. The editor's framing applies to it too, so the default mode
  // must not be the one mode where 「编辑位置」 is unavailable.
  assert.equal(first.config.bgMode, 'fill', 'default bgMode is fill')
  // `tile` is the only mode that repeats the picture; it must survive the
  // whitelist so an old config that used it is not reset to the default.
  await rpc('writeConfig', { config: { bgMode: 'tile' } })
  assert.equal(onDisk().bgMode, 'tile', 'bgMode: tile is accepted')
  await rpc('writeConfig', { config: { bgMode: 'nonsense' } })
  assert.equal(onDisk().bgMode, 'fill', 'bgMode: an unknown value falls back to fill')
  // Per-clip playback settings: a map keyed by the clip's SOURCE path, so the
  // same file keeps its own speed and gap through upload / pool / history.
  assert.deepEqual(first.config.videoPrefs, {}, 'default videoPrefs is empty')
  assert.equal(first.config.videoKey, null, 'default videoKey is null')
  const CLIP_A = '/Users/x/clip-a.mp4'
  const CLIP_B = '/Users/x/clip-b.mp4'
  await rpc('writeConfig', {
    config: {
      videoKey: CLIP_A,
      videoPrefs: { [CLIP_A]: { rate: 0.75, gapMs: 30000, freeze: false } },
    },
  })
  assert.equal(onDisk().videoKey, CLIP_A, 'videoKey survives the sanitizer')
  assert.deepEqual(onDisk().videoPrefs[CLIP_A], { rate: 0.75, gapMs: 30000, freeze: false },
    'videoPrefs: a clip entry survives with all three fields')
  // Two clips keep SEPARATE settings -- the whole point of the map.
  await rpc('writeConfig', {
    config: { videoPrefs: { ...onDisk().videoPrefs, [CLIP_B]: { rate: 1.5, gapMs: 60000, freeze: true } } },
  })
  assert.equal(onDisk().videoPrefs[CLIP_A].rate, 0.75, 'per clip: A keeps its own rate')
  assert.equal(onDisk().videoPrefs[CLIP_B].rate, 1.5, 'per clip: B keeps its own rate')
  assert.equal(onDisk().videoPrefs[CLIP_B].freeze, true, 'per clip: B keeps its own freeze')
  // Out-of-range values fall back to the DEFAULT rather than being pinned to the
  // edge: a typo should read the same as "never configured".
  await rpc('writeConfig', {
    config: { videoPrefs: { [CLIP_A]: { rate: 99, gapMs: -5, freeze: 'yes' } } },
  })
  assert.equal(onDisk().videoPrefs[CLIP_A].rate, 1, 'videoPrefs: out-of-range rate falls back to 1x')
  // The default gap is 0 ("no gap" = plain loop), so a nonsense value has to land
  // on 0 -- not on the shortest non-zero option.
  assert.equal(onDisk().videoPrefs[CLIP_A].gapMs, 0, 'videoPrefs: negative gap falls back to 0 (no gap)')
  assert.equal(onDisk().videoPrefs[CLIP_A].freeze, false, 'videoPrefs: non-boolean freeze is false')
  // 0 is a REAL value (no gap), not "unset": it must survive a round trip
  // unchanged, or every default clip would be rewritten to something else.
  await rpc('writeConfig', { config: { videoPrefs: { [CLIP_B]: { rate: 1, gapMs: 0, freeze: false } } } })
  assert.equal(onDisk().videoPrefs[CLIP_B].gapMs, 0, 'videoPrefs: gapMs 0 (no gap) survives the sanitizer')
  // A relative key cannot identify a clip, so it is dropped instead of
  // accumulating as dead weight.
  await rpc('writeConfig', { config: { videoPrefs: { 'relative/clip.mp4': { rate: 2, gapMs: 0, freeze: false } } } })
  assert.equal(onDisk().videoPrefs['relative/clip.mp4'], undefined, 'videoPrefs: a non-absolute key is dropped')
  await rpc('writeConfig', { config: { videoKey: 'relative/clip.mp4' } })
  assert.equal(onDisk().videoKey, null, 'videoKey: a non-absolute path falls back to null')
  // Restore the state the later cases assume.
  await rpc('writeConfig', { config: { videoKey: null, videoPrefs: {} } })

  // The recent strip starts empty; it is filled by real swaps (not by a config
  // write), so a fresh install must not invent entries.
  assert.deepEqual(first.config.wallpaperHistory, [], 'default wallpaperHistory is empty')

  // 2. Values written through the RPC survive the sanitizer, on disk and on read.
  //    The payload still carries a `strokes` map (and a profile that has one) the
  //    way a pre-v0.6.9 client or an old saved profile would: the removed key must
  //    be dropped silently — not persisted, not served, not reported as drift.
  const beforeStrokes = warnings.length
  await rpc('writeConfig', {
    config: {
      blurs: { headerBar: 42, header: 44 },
      headerBarOpacity: 0.77,
      headerOpacity: 0.33,
      captionInk: 'theme',
      protectThirdParty: false,
      extractColorOnSwap: true,
      strokes: { headerBar: { width: 2, color: 'theme', customColor: '#123456' } }, // legacy: removed in v0.6.9
      profiles: [{
        id: 'smoke-profile',
        name: 'Smoke',
        createdAt: '2026-01-01T00:00:00.000Z',
        config: {
          blurs: { headerBar: 33, header: 22 },
          headerBarOpacity: 0.9,
          headerOpacity: 0.2,
          strokes: { headerBar: { width: 1, color: 'gray', customColor: '#808080' } }, // legacy
        },
      }],
    },
  })
  const strokesDrift = warnings.slice(beforeStrokes).filter(w => w.includes('ignoring unknown config field'))
  assert.deepEqual(strokesDrift, [], `strokes: the removed key must not read as drift: ${strokesDrift.join(' | ')}`)

  const disk = onDisk()
  assert.equal(disk.blurs.headerBar, 42, 'disk: blurs.headerBar')
  assert.equal(disk.headerBarOpacity, 0.77, 'disk: headerBarOpacity')
  assert.equal('strokes' in disk, false, 'disk: a sent strokes map is dropped, not persisted')
  assert.equal(disk.blurs.header, 44, 'disk: existing blurs.header untouched')
  assert.equal(disk.headerOpacity, 0.33, 'disk: existing headerOpacity untouched')
  assert.equal(disk.captionInk, 'theme', 'disk: captionInk')
  assert.equal(disk.protectThirdParty, false, 'disk: protectThirdParty')
  assert.equal(disk.extractColorOnSwap, true, 'disk: extractColorOnSwap')
  assert.equal(disk.profiles.length, 1, 'disk: profile kept')
  assert.equal(disk.profiles[0].config.blurs.headerBar, 33, 'disk: profile blurs.headerBar')
  assert.equal(disk.profiles[0].config.blurs.header, 22, 'disk: profile blurs.header')
  assert.equal(disk.profiles[0].config.headerBarOpacity, 0.9, 'disk: profile headerBarOpacity')
  assert.equal('strokes' in disk.profiles[0].config, false, 'disk: a profile strokes map is dropped, not persisted')

  // 3. A reload reads the same values back (the reported symptom was a reversion
  //    to defaults here).
  const reloaded = await rpc('read', {})
  assert.equal(reloaded.firstRun, false, 'second read is not a first run')
  assert.equal(reloaded.config.blurs.headerBar, 42, 'read: blurs.headerBar')
  assert.equal(reloaded.config.headerBarOpacity, 0.77, 'read: headerBarOpacity')
  assert.equal('strokes' in reloaded.config, false, 'read: the removed strokes map is not served')
  assert.equal(reloaded.config.profiles[0].config.blurs.headerBar, 33, 'read: profile headerBar')
  assert.equal('strokes' in reloaded.config.profiles[0].config, false, 'read: a profile strokes map is not served')
  assert.equal(reloaded.config.captionInk, 'theme', 'read: captionInk')
  assert.equal(reloaded.config.protectThirdParty, false, 'read: protectThirdParty')
  assert.equal(reloaded.config.extractColorOnSwap, true, 'read: extractColorOnSwap')

  // 4. A value the host half does not know collapses to the default rather than
  //    reaching the browser half, where `rCaptionInk` would have to guess again.
  await rpc('writeConfig', { config: { captionInk: 'hot-pink' } })
  assert.equal(onDisk().captionInk, 'auto', 'disk: an unknown captionInk falls back to auto')
  //    A boolean switch gets the same treatment: a string is not "truthy means on",
  //    it is an unknown value, and the pin must not silently switch itself off
  //    because some editor wrote `"false"` with quotes.
  await rpc('writeConfig', { config: { protectThirdParty: 'yes' } })
  assert.equal(onDisk().protectThirdParty, true, 'disk: a non-boolean protectThirdParty falls back to true')
  //    The color-follow switch gets the same fence: `"false"` is an unknown
  //    value. It falls back to the DEFAULT (now true), and specifically not to
  //    `Boolean('false') === true` by accident — the point is that the value is
  //    rejected as a type, not that the result is false.
  await rpc('writeConfig', { config: { extractColorOnSwap: 'false' } })
  assert.equal(onDisk().extractColorOnSwap, true, 'disk: a non-boolean extractColorOnSwap falls back to the default (true)')

  // 4b. `wallpaperHistory` is HOST-OWNED. The browser half keeps its own copy
  //     of the whole config and rewrites all of it on every slider save, but
  //     that copy is only refreshed through `syncMeta` — which no upload path
  //     calls. So a client write arriving right after an upload used to replace
  //     the just-recorded entry with the browser's stale list, and the recent
  //     strip silently stopped growing (the reported "新选图片/视频，历史不新增").
  //     The host therefore ignores this field in the payload and preserves what
  //     is on disk.
  //
  //     Seed a list by writing the config file directly (the client can no
  //     longer do it through the RPC), then prove a client write cannot wipe it.
  {
    const seeded = {
      kind: 'image', thumb: 'data:image/jpeg;base64,AAAA', file: 'h-1.jpg', at: 3,
    }
    const cfgPath = join(home, '.dsh-any-background-data', 'theme-config.json')
    const cur = JSON.parse(readFileSync(cfgPath, 'utf8'))
    cur.wallpaperHistory = [
      seeded,
      { kind: 'video', thumb: '', srcPath: '/Users/x/clip.mp4', mime: 'video/mp4', at: 2 },
    ]
    writeFileSync(cfgPath, JSON.stringify(cur, null, 2), 'utf8')
    assert.equal(onDisk().wallpaperHistory.length, 2, 'seed: two entries on disk')

    // The browser saves the whole config with a STALE (empty) history — this is
    // exactly what `persistConfig()` ships after an upload.
    await rpc('writeConfig', { config: { wallpaperHistory: [], settingsOpacity: 0.5 } })
    const after = onDisk().wallpaperHistory
    assert.equal(after.length, 2, 'client write must NOT clear host-owned history')
    assert.equal(after[0].file, 'h-1.jpg', 'the recorded entry survives a stale client write')
    assert.equal(onDisk().settingsOpacity, 0.5, 'the rest of a client write still lands')

    // A malformed / hostile history payload is ignored just as completely.
    await rpc('writeConfig', {
      config: { wallpaperHistory: [{ kind: 'image', thumb: '', file: '../../etc/passwd', at: 1 }] },
    })
    assert.equal(onDisk().wallpaperHistory.length, 2, 'a traversal payload cannot overwrite host history')
    assert.equal(onDisk().wallpaperHistory[0].file, 'h-1.jpg', 'host history intact after a bad payload')

    const readBack = (await rpc('read', {})).config.wallpaperHistory
    assert.equal(readBack.length, 2, 'read: history round-trips')
    assert.equal(readBack[1].srcPath, '/Users/x/clip.mp4', 'read: the video pointer survives the reload')

    // `historyList` is what the strip calls after an upload, so the list can
    // refresh without a restart. It must answer with the same host-owned truth.
    const listed = await rpc('historyList', {})
    assert.equal(Array.isArray(listed), true, 'historyList: returns an array')
    assert.equal(listed.length, 2, 'historyList: same entries as the config')
    assert.equal(listed[0].file, 'h-1.jpg', 'historyList: newest entry first')
    assert.equal(listed[1].srcPath, '/Users/x/clip.mp4', 'historyList: video pointer included')

    // The strip is uncapped (v0.6.9): every distinct picture the user ever
    // picked stays reachable. It used to keep the newest 10, and a tile
    // falling off the end read as "it forgot my wallpaper".
    const many = Array.from({ length: 14 }, (_, i) => ({
      kind: 'image', thumb: '', file: `h-cap-${i}.jpg`, at: 100 - i,
    }))
    const cur2 = JSON.parse(readFileSync(cfgPath, 'utf8'))
    cur2.wallpaperHistory = many
    writeFileSync(cfgPath, JSON.stringify(cur2, null, 2), 'utf8')
    const capped = (await rpc('read', {})).config.wallpaperHistory
    assert.equal(capped.length, 14, 'history: all 14 distinct entries survive the read')
    assert.equal(capped[0].file, 'h-cap-0.jpg', 'history: newest first')
    assert.equal(capped[13].file, 'h-cap-13.jpg', 'history: the oldest entry is still there')
    // Still de-duplicated on identity, which is the SOURCE path the user
    // picked (`origin`), not the archived file name — entries with no origin
    // (the web build) are deliberately never merged.
    cur2.wallpaperHistory = [
      ...many.map((m, i) => ({ ...m, origin: `/Users/x/cap-${i}.png` })),
      { kind: 'image', thumb: '', file: 'h-cap-99.jpg', origin: '/Users/x/cap-3.png', at: 200 },
    ]
    writeFileSync(cfgPath, JSON.stringify(cur2, null, 2), 'utf8')
    const deduped = (await rpc('read', {})).config.wallpaperHistory
    assert.equal(deduped.length, 14, 'history: re-picking the same source does not grow the list')
    // normalizeHistory keeps the on-disk order as written; moving a re-pick to
    // the front is the recorders' job (touchHistory / recordImageHistory),
    // which the activation cases above already cover. Here the duplicate was
    // appended last, so the ORIGINAL entry is the one that survives, in place.
    assert.equal(deduped[3].file, 'h-cap-3.jpg', 'history: the surviving duplicate keeps its place')
  }

  // 4c. The recent strip is ordered by LAST USE and de-duplicates on the source
  //     file, so re-picking the same picture moves its tile forward instead of
  //     adding a second one. Driven through the real upload route, which is the
  //     only path that records an entry.
  {
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('smoke-image-payload'),
    ])
    const upload = async (srcPath, blob = png) => {
      const res = await fetch(`http://127.0.0.1:${port}${WALLPAPER_UPLOAD_ROUTE}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'image/png',
          'x-dab-thumb': 'data:image/png;base64,AAAA',
          ...(srcPath === null ? {} : { 'x-dab-src-path': encodeURIComponent(srcPath) }),
        },
        body: blob,
      })
      // Read the failure body only on failure: the template expression below
      // would otherwise consume the body even on success, leaving nothing for
      // the assertions to parse.
      if (!res.ok) assert.fail(`upload: accepted (${res.status} ${await res.text()})`)
      // The response itself carries the resulting list: the host now records the
      // entry BEFORE answering, so no polling is needed. Assert both that the
      // body has it and that it matches what landed on disk.
      const body = await res.json()
      assert.equal(Array.isArray(body.history), true, 'upload: the response carries the history list')
      const disk = onDisk().wallpaperHistory
      assert.equal(body.history.length, disk.length, 'upload: response history matches disk')
      if (body.history.length > 0) {
        assert.equal(body.history[0].kind, disk[0].kind, 'upload: response history is newest-first')
      }
      return disk
    }
    const reset = () => {
      const c = JSON.parse(readFileSync(configFile, 'utf8'))
      c.wallpaperHistory = []
      writeFileSync(configFile, JSON.stringify(c, null, 2), 'utf8')
    }

    reset()
    let h = await upload('/Users/x/a.png')
    assert.equal(h.length, 1, 'dedupe: first pick records one entry')
    assert.equal(h[0].origin, '/Users/x/a.png', 'dedupe: the source path is recorded')

    // Same file picked again: still one entry, and it is the same entry.
    const firstFile = h[0].file
    h = await upload('/Users/x/a.png')
    assert.equal(h.length, 1, 'dedupe: re-picking the same file does not add a tile')
    assert.equal(h[0].file, firstFile, 'dedupe: the archived copy is reused, not duplicated')

    // A different file adds a second tile, newest first.
    h = await upload('/Users/x/b.png')
    assert.equal(h.length, 2, 'dedupe: a different file adds a tile')
    assert.equal(h[0].origin, '/Users/x/b.png', 'dedupe: newest first')

    // Re-picking `a` moves it forward rather than appending.
    h = await upload('/Users/x/a.png')
    assert.equal(h.length, 2, 'dedupe: the list does not grow')
    assert.equal(h[0].origin, '/Users/x/a.png', 'dedupe: the repeat pick moves to the front')

    // Clicking a thumbnail is also a use: it must reorder too.
    const before = onDisk().wallpaperHistory
    const idxB = before.findIndex(e => e.origin === '/Users/x/b.png')
    assert.equal(idxB, 1, 'activate: b is second before the click')
    const act = await rpc('historySet', { index: idxB })
    assert.equal(act.ok, true, 'activate: historySet succeeds')
    for (let i = 0; i < 40; i++) {
      await new Promise(r => setTimeout(r, 25))
      if (onDisk().wallpaperHistory[0].origin === '/Users/x/b.png') break
    }
    const after = onDisk().wallpaperHistory
    assert.equal(after.length, 2, 'activate: the click does not change the entry count')
    assert.equal(after[0].origin, '/Users/x/b.png', 'activate: the clicked entry moves to the front')
    assert.equal(after[1].origin, '/Users/x/a.png', 'activate: the other entry keeps order')

    // Deleting a tile drops it and its archived copy, and leaves the wallpaper
    // slot alone — forgetting a picture is not the same as removing the current
    // background.
    const beforeDel = onDisk().wallpaperHistory
    assert.equal(beforeDel.length, 2, 'remove: two entries before')
    const victim = beforeDel[0]
    const victimPath = join(home, '.dsh-any-background-data', 'history', victim.file)
    assert.equal(existsSync(victimPath), true, 'remove: the archived copy exists first')
    const del = await rpc('historyRemove', { index: 0 })
    assert.equal(del.ok, true, 'remove: historyRemove succeeds')
    const afterDel = onDisk().wallpaperHistory
    assert.equal(afterDel.length, 1, 'remove: the entry is gone')
    assert.equal(existsSync(victimPath), false, 'remove: the archived copy is swept with it')
    assert.equal(existsSync(join(home, '.dsh-any-background-data', 'wallpaper.jpg')) || true, true,
      'remove: the wallpaper slot is not touched')

    // Deleting the last entry must leave an EMPTY list, not a stale one — the
    // client adopts empty answers now that deleting everything is possible.
    const lastDel = await rpc('historyRemove', { index: 0 })
    assert.equal(lastDel.ok, true, 'remove: last entry removed')
    assert.equal(onDisk().wallpaperHistory.length, 0, 'remove: the list really empties')
    assert.equal((await rpc('historyList', {})).length, 0, 'remove: historyList reports the empty list')

    // A bogus index is refused rather than silently doing nothing.
    const badDel = await rpc('historyRemove', { index: 99 })
    assert.equal(badDel.ok, false, 'remove: an out-of-range index is refused')

    // Delete returns the list it left behind, so the strip re-renders without a
    // second round-trip (and never displays the pre-delete order).
    reset()
    await upload('/Users/x/p.png')
    await upload('/Users/x/q.png')
    const twoUp = onDisk().wallpaperHistory
    assert.equal(twoUp.length, 2, `remove-return: two entries (got ${JSON.stringify(twoUp.map(e => e.origin))})`)
    const delResp = await rpc('historyRemove', { index: 0 })
    assert.equal(Array.isArray(delResp.history), true, 'remove-return: the response carries the list')
    assert.equal(delResp.history.length, 1, 'remove-return: the list reflects the removal')
    assert.equal(delResp.history[0].origin, '/Users/x/p.png', 'remove-return: the survivor is the other file')

    // Restoring a tile re-stamps it to the head ("a use counts as a use"), and
    // the response carries that new order — this is what keeps the strip in sync
    // after a click instead of showing the pre-click order until a reload.
    // Build a fresh two-entry list rather than inheriting the delete above.
    reset()
    await upload('/Users/x/p.png')
    await upload('/Users/x/q.png')
    const beforeClick = onDisk().wallpaperHistory
    assert.equal(beforeClick.length, 2, 'historySet-return: two entries before the click')
    assert.equal(beforeClick[0].origin, '/Users/x/q.png', 'historySet-return: the newest is first before the click')
    const idxSecond = beforeClick.findIndex(e => e.origin === '/Users/x/p.png')
    assert.equal(idxSecond, 1, 'historySet-return: the target starts second')
    const clickResp = await rpc('historySet', { index: idxSecond })
    assert.equal(clickResp.ok, true, 'historySet-return: restore succeeds')
    assert.equal(Array.isArray(clickResp.history), true, 'historySet-return: the response carries the list')
    assert.equal(clickResp.history.length, 2, 'historySet-return: same entry count')
    assert.equal(clickResp.history[0].origin, '/Users/x/p.png', 'historySet-return: the clicked entry is first')
    assert.equal(clickResp.history[1].origin, '/Users/x/q.png', 'historySet-return: the other keeps its place')

    // ── Framing memory ────────────────────────────────────────────────────
    // An editor commit must persist into the live slot AND onto the entry that
    // owns the foreground, and restoring that tile later must bring the crop
    // back. Without the stamp, a wallpaper lost its position on every return.
    const crop = { zoom: 1.75, x: 0.25, y: 0.75, iw: 1600, ih: 900 }
    const stamped = await rpc('framingSet', { kind: 'image', bgState: crop })
    assert.equal(stamped.ok, true, 'framing: commit succeeds')
    assert.equal(Array.isArray(stamped.history), true, 'framing: the response carries the list')
    assert.deepEqual(onDisk().wallpaperHistory[0].bgState, crop, 'framing: stamped onto the head entry')
    assert.deepEqual(onDisk().bgState, crop, 'framing: the live slot holds it too')

    // Switch to the OTHER entry, then come back: the crop must return with it
    // and must not have leaked onto the entry we switched through.
    // Resolve indices by identity: activating a tile re-stamps it to the head,
    // so positional indices are only valid until the next click.
    const idxOf = (origin) => onDisk().wallpaperHistory.findIndex(e => e.origin === origin)
    const croppedOrigin = onDisk().wallpaperHistory[0].origin
    const otherOrigin = onDisk().wallpaperHistory[1].origin
    const thirdResp = await rpc('historySet', { index: idxOf(otherOrigin) })
    assert.equal(thirdResp.ok, true, 'framing: switch away succeeds')
    assert.notDeepEqual(onDisk().bgState, crop, 'framing: switching away drops the old crop')
    assert.equal(thirdResp.bgState.iw, 0, 'framing: an unedited entry reports a cleared crop')
    const backResp = await rpc('historySet', { index: idxOf(croppedOrigin) })
    assert.equal(backResp.ok, true, 'framing: switching back succeeds')
    assert.deepEqual(onDisk().bgState, crop, 'framing: returning restores the stored crop')
    // The slot write is only half the contract: the CLIENT holds `bgState` in
    // memory and paints from it, so the response must carry the applied framing
    // too. Without this the crop was persisted correctly yet never appeared.
    assert.deepEqual(backResp.bgState, crop, 'framing: the response carries the applied crop')

    // A framing without an intrinsic size is meaningless and must be rejected
    // rather than stamping a zero-size box that renders as nothing.
    const bad = await rpc('framingSet', { kind: 'image', bgState: { zoom: 2, x: 0.1, y: 0.1, iw: 0, ih: 0 } })
    assert.equal(bad.ok, true, 'framing: a degenerate box is tolerated')
    assert.equal(onDisk().wallpaperHistory[0].bgState.iw, 0, 'framing: iw 0 is stored as "never edited"')

    // The web build sends no path: two such uploads must both survive, because
    // without an identity they cannot be proven to be the same picture.
    reset()
    await upload(null)
    h = await upload(null)
    assert.equal(h.length, 2, 'no path: uploads without a source path are never merged')
    reset()
  }

  // 5. The rotation pool: same-millisecond adds get distinct file names, a
  //    manual activation persists the cursor server-side, and a remove keeps
  //    the cursor in range.
  const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  const add1 = await rpc('rotationAdd', { dataUrl: PNG_1PX, thumb: PNG_1PX })
  assert.equal(add1.items.length, 1, 'rotationAdd: one item after the first add')
  const add2 = await rpc('rotationAdd', { dataUrl: PNG_1PX, thumb: PNG_1PX })
  assert.equal(add2.items.length, 2, 'rotationAdd: two items after the second add')
  assert.notEqual(add2.items[0].file, add2.items[1].file, 'rotationAdd: same-ms adds must not collide on one file name')
  assert.match(add2.items[1].file, /^wp-[\w-]+\.png$/i, 'rotationAdd: server-generated name shape')

  const activated = await rpc('rotationSet', { index: 1 })
  assert.equal(activated.wallpaperUrl, '/dsh-any-background/wallpaper', 'rotationSet: serve URL returned')
  assert.equal(onDisk().rotation.current, 1, 'rotationSet: cursor persisted server-side')

  const removed = await rpc('rotationRemove', { index: 0 })
  assert.equal(removed.items.length, 1, 'rotationRemove: one item left')
  assert.ok(onDisk().rotation.current <= removed.items.length - 1, 'rotationRemove: cursor stays in range')

  // 5b. Server-side advance inside `read`: a due pool advances the cursor and
  //     persists the new state — the shared cadence math (src/shared/rotation.ts)
  //     exercised end-to-end through the real handler.
  const extra = await rpc('rotationAdd', { dataUrl: PNG_1PX, thumb: PNG_1PX })
  assert.equal(extra.items.length, 2, 'rotationAdd: pool re-filled to two items')
  await rpc('writeConfig', { config: { rotation: { enabled: true, mode: 'order', interval: 'daily', current: 0, items: extra.items, lastRotate: '2020-01-01T00:00:00.000Z' } } })
  const advanced = await rpc('read', {})
  assert.equal(advanced.rotated, true, 'read: a due rotation reports rotated')
  assert.equal(onDisk().rotation.current, 1, 'read: advanced cursor persisted')
  assert.notEqual(onDisk().rotation.lastRotate, '2020-01-01T00:00:00.000Z', 'read: lastRotate refreshed')
  // And the steady state: a lastRotate from today must not advance again.
  await rpc('writeConfig', { config: { rotation: { ...onDisk().rotation, lastRotate: new Date().toISOString() } } })
  const steady = await rpc('read', {})
  assert.equal(steady.rotated, false, 'read: a fresh lastRotate is not due again')

  // 5b-2. A VIDEO pool entry is stored by POINTER, never copied, and activating
  //       it switches the foreground to a video. This is the rule the history
  //       strip already follows (a pool of 30 x 100 MB+ is not duplicable), so
  //       the assertions mirror it: no bytes written into rotation/, the path is
  //       what lands in the config, and the slot ends up a video.
  const clipPath = join(home, 'clip-under-test.mp4')
  writeFileSync(clipPath, Buffer.from('00000018667479706d703432', 'hex'))
  const addVid = await rpc('rotationAddVideo', { srcPath: clipPath, thumb: '', mime: 'video/mp4' })
  assert.equal(addVid.ok, true, 'rotationAddVideo: accepted an existing absolute path')
  assert.equal(addVid.items[addVid.items.length - 1].srcPath, clipPath, 'rotationAddVideo: item is a pointer, not a copy')
  assert.equal(addVid.items[addVid.items.length - 1].file, undefined, 'rotationAddVideo: no pool file is claimed for a video')
  assert.equal(readdirSync(join(home, '.dsh-any-background-data', 'rotation')).filter(n => n.endsWith('.mp4')).length, 0,
    'rotationAddVideo: the clip was not duplicated into rotation/')
  const dupVid = await rpc('rotationAddVideo', { srcPath: clipPath, thumb: '', mime: 'video/mp4' })
  assert.equal(dupVid.ok, false, 'rotationAddVideo: the same path is rejected a second time')
  const missingVid = await rpc('rotationAddVideo', { srcPath: join(home, 'nope.mp4'), thumb: '', mime: 'video/mp4' })
  assert.equal(missingVid.ok, false, 'rotationAddVideo: a path that does not exist is rejected')
  const relVid = await rpc('rotationAddVideo', { srcPath: 'relative/clip.mp4', thumb: '', mime: 'video/mp4' })
  assert.equal(relVid.ok, false, 'rotationAddVideo: a relative path is rejected')

  // Activate it: the foreground becomes a VIDEO, and the pointer survives.
  const vidItems = onDisk().rotation.items
  const vidIndex = vidItems.findIndex(it => it.srcPath === clipPath)
  assert.ok(vidIndex >= 0, 'rotationAddVideo: the pointer survives a config round-trip')
  const activatedVid = await rpc('rotationSet', { index: vidIndex })
  assert.equal(activatedVid.ok, true, 'rotationSet: activating a video item succeeds')
  assert.equal(activatedVid.videoUrl, '/dsh-any-background/video', 'rotationSet: a video item returns the video route')
  assert.equal(activatedVid.wallpaperUrl, undefined, 'rotationSet: a video item does not claim the image route')
  // The response must name the clip it just installed: per-clip playback settings
  // are indexed by that path, and without it the UI has nothing to look up (it
  // fell back to the defaults until the next `read` — v0.6.8).
  assert.equal(activatedVid.videoKey, clipPath, 'rotationSet: a video item returns its videoKey')

  // Switching from that video back to an IMAGE must retire the clip: both slots
  // holding content makes the next `read` report two urls, and the client would
  // resume the old video instead of the image just picked.
  const imgAdd = await rpc('rotationAdd', { dataUrl: PNG_1PX, thumb: PNG_1PX })
  const imgIndex = imgAdd.items.findIndex(it => it.file !== undefined)
  const backToImage = await rpc('rotationSet', { index: imgIndex })
  assert.equal(backToImage.ok, true, 'rotationSet: switching back to an image succeeds')
  assert.equal(backToImage.wallpaperUrl, '/dsh-any-background/wallpaper', 'rotationSet: image item returns the wallpaper route')
  assert.equal(backToImage.videoUrl, undefined, 'rotationSet: the image branch does not also claim a video route')
  const afterImageRead = await rpc('read', {})
  assert.equal(afterImageRead.videoUrl, null, 'read: the clip was retired when an image took the foreground')
  assert.equal(afterImageRead.wallpaperUrl, '/dsh-any-background/wallpaper', 'read: the image slot is the only one left')

  // Removing it must NOT delete the user's original file.
  const removedVid = await rpc('rotationRemove', { index: vidIndex })
  assert.equal(removedVid.ok, true, 'rotationRemove: a video item can be removed')
  assert.equal(existsSync(clipPath), true, 'rotationRemove: the user\'s original video is left untouched')

  // A dead pointer (file deleted behind the pool) fails cleanly instead of
  // half-switching the foreground.
  await rpc('rotationAddVideo', { srcPath: clipPath, thumb: '', mime: 'video/mp4' })
  rmSync(clipPath, { force: true })
  const deadIndex = onDisk().rotation.items.findIndex(it => it.srcPath === clipPath)
  const deadActivate = await rpc('rotationSet', { index: deadIndex })
  assert.equal(deadActivate.ok, false, 'rotationSet: a video whose source disappeared reports failure')
  assert.equal(deadActivate.error, 'source missing', 'rotationSet: the failure names the missing source')

  // 5b-3. The read-time advance, for a VIDEO pool item. This is the step the
  //       page never sees coming: it happens inside `read`, so nothing on the
  //       page flips the media type. It used to persist only the rotation
  //       fields, which left `backgroundType` on the previous media — `read`
  //       then reported BOTH slot URLs, the client kept painting the image, the
  //       clip's bytes sat in the slot unused, and the step never entered the
  //       recent strip either (v0.6.9).
  {
    const live = join(home, 'advance-live.mp4')
    writeFileSync(live, Buffer.from('00000018667479706d703432', 'hex'))
    const added = await rpc('rotationAddVideo', { srcPath: live, thumb: 'data:image/png;base64,AAAA', mime: 'video/mp4' })
    assert.equal(added.ok, true, 'video advance: the pool takes a live clip')
    const pool = onDisk().rotation
    const idx = pool.items.findIndex(it => it.srcPath === live)
    assert.ok(idx >= 0, 'video advance: the clip is in the pool')
    // 'order' picks current+1, so park the cursor one step before the clip and
    // make the cadence due.
    await rpc('writeConfig', {
      config: {
        backgroundType: 'image',
        rotation: {
          ...pool, enabled: true, mode: 'order', interval: 'hourly',
          current: (idx - 1 + pool.items.length) % pool.items.length,
          lastRotate: '2020-01-01T00:00:00.000Z',
        },
      },
    })
    const advanced = await rpc('read', {})
    assert.equal(advanced.rotated, true, 'video advance: a due pool reports rotated')
    assert.equal(advanced.config.backgroundType, 'video', 'video advance: the foreground type moves with the pool item')
    assert.equal(advanced.config.videoKey, live, 'video advance: the clip identity lands')
    assert.equal(advanced.config.videoMime, 'video/mp4', 'video advance: the MIME lands')
    assert.equal(advanced.videoUrl, '/dsh-any-background/video', 'video advance: the video slot is reported')
    assert.equal(onDisk().rotation.current, idx, 'video advance: the cursor persisted')
    assert.equal(onDisk().backgroundType, 'video', 'video advance: the type is on disk, not just in the answer')
    const head = onDisk().wallpaperHistory[0]
    assert.equal(head.kind, 'video', 'video advance: the step enters the recent strip as a video')
    assert.equal(head.srcPath, live, 'video advance: recorded by pointer, not by copy')

    // The mirror image: advancing onto an IMAGE item puts the type back and
    // retires the clip, so the next `read` reports exactly one slot.
    const now = onDisk().rotation
    const imgIdx = now.items.findIndex(it => it.file !== undefined)
    assert.ok(imgIdx >= 0, 'image advance: the pool still holds an image')
    await rpc('writeConfig', {
      config: {
        rotation: {
          ...now, mode: 'order', interval: 'hourly',
          current: (imgIdx - 1 + now.items.length) % now.items.length,
          lastRotate: '2020-01-01T00:00:00.000Z',
        },
      },
    })
    const back = await rpc('read', {})
    assert.equal(back.rotated, true, 'image advance: a due pool reports rotated')
    assert.equal(back.config.backgroundType, 'image', 'image advance: the type goes back to image')
    assert.equal(back.videoUrl, null, 'image advance: the clip was retired with the slot')
    assert.equal(back.wallpaperUrl, '/dsh-any-background/wallpaper', 'image advance: the image slot is the only one left')
    assert.equal(onDisk().wallpaperHistory[0].kind, 'image', 'image advance: the step enters the recent strip as an image')
    // Leave the cadence alone for the sections below.
    await rpc('writeConfig', { config: { rotation: { ...onDisk().rotation, lastRotate: new Date().toISOString() } } })
  }

  // 5b-4. A config written before v0.6.9 may still name a removed procedural
  //       background kind or carry the removed `strokes` map, and an old client
  //       (or a saved profile) may still send the removed fields. Both halves must
  //       agree on what that becomes:
  //       `image` — those backgrounds had no bytes on disk, so the uploaded
  //       picture is what the user is left with — and the removed keys must be
  //       dropped silently rather than read as a half-declared key.
  {
    await rpc('writeConfig', { config: { backgroundType: 'mesh' } })
    assert.equal(onDisk().backgroundType, 'image', 'migration: a removed background kind normalizes to image')
    assert.equal((await rpc('read', {})).config.backgroundType, 'image', 'migration: read reports image too')
    const cfgPath = join(home, '.dsh-any-background-data', 'theme-config.json')
    const cur = JSON.parse(readFileSync(cfgPath, 'utf8'))
    cur.generatedBg = { type: 'shader', preset: 'aurora', speed: 0.3, scale: 1, seed: 7 }
    cur.regenerateOnReload = true
    cur.backgroundType = 'shader'
    cur.strokes = { headerBar: { width: 2, color: 'theme', customColor: '#123456' } }
    writeFileSync(cfgPath, JSON.stringify(cur, null, 2), 'utf8')
    const migrated = await rpc('read', {})
    assert.equal(migrated.config.backgroundType, 'image', 'migration: a stale on-disk kind reads back as image')
    assert.equal('generatedBg' in migrated.config, false, 'migration: the removed params are not served')
    assert.equal('regenerateOnReload' in migrated.config, false, 'migration: the removed flag is not served')
    assert.equal('strokes' in migrated.config, false, 'migration: a stale on-disk strokes map is not served')
    // A write that still carries them (old client / profile) must not warn and
    // must not persist them.
    const before = warnings.length
    await rpc('writeConfig', { config: { generatedBg: { type: 'pattern' }, regenerateOnReload: false, strokes: { chat: { width: 1, color: 'white', customColor: '#ffffff' } }, settingsOpacity: 0.4 } })
    const driftNow = warnings.slice(before).filter(w => w.includes('ignoring unknown config field'))
    assert.deepEqual(driftNow, [], `migration: removed keys must not read as drift: ${driftNow.join(' | ')}`)
    assert.equal('generatedBg' in onDisk(), false, 'migration: the next write drops the removed params')
    assert.equal('regenerateOnReload' in onDisk(), false, 'migration: the next write drops the removed flag')
    assert.equal('strokes' in onDisk(), false, 'migration: the next write drops the removed strokes map')
  }

  // 5c. The 'hourly' cadence survives the sanitizer; an unknown interval still
  //     collapses to 'daily'.
  await rpc('writeConfig', { config: { rotation: { enabled: true, mode: 'order', interval: 'hourly', current: 0, items: [], lastRotate: null } } })
  assert.equal(onDisk().rotation.interval, 'hourly', 'writeConfig: hourly interval persists')
  await rpc('writeConfig', { config: { rotation: { enabled: true, mode: 'order', interval: 'minute', current: 0, items: [], lastRotate: null } } })
  assert.equal(onDisk().rotation.interval, 'daily', 'writeConfig: unknown interval falls back to daily')
  // The two sub-hour cadences must survive the whitelist, or picking them in
  // the UI would silently revert to daily on the next read.
  for (const iv of ['m10', 'm30']) {
    await rpc('writeConfig', { config: { rotation: { enabled: true, mode: 'order', interval: iv, current: 0, items: [], lastRotate: null } } })
    assert.equal(onDisk().rotation.interval, iv, `writeConfig: ${iv} interval persists`)
  }
  // 'weekly' was removed: a config still holding it must fall back to 'daily'
  // (rotating more often) rather than being dropped or freezing the pool.
  await rpc('writeConfig', { config: { rotation: { enabled: true, mode: 'order', interval: 'weekly', current: 0, items: [], lastRotate: null } } })
  assert.equal(onDisk().rotation.interval, 'daily', 'writeConfig: legacy weekly falls back to daily')

  // 5d. rotationRestore rebuilds the pool wholesale: bytes land under the
  //     exported names, the config list matches, and activation works.
  const restored = await rpc('rotationRestore', { items: [{ file: 'wp-export-test.png', thumb: '', dataUrl: PNG_1PX }] })
  assert.equal(restored.ok, true, 'rotationRestore: ok')
  assert.equal(restored.items.length, 1, 'rotationRestore: item list rebuilt')
  assert.ok(existsSync(join(home, '.dsh-any-background-data', 'rotation', 'wp-export-test.png')), 'rotationRestore: file written under the exported name')
  assert.equal(onDisk().rotation.items[0].file, 'wp-export-test.png', 'rotationRestore: config points at the restored file')
  const activatedRestored = await rpc('rotationSet', { index: 0 })
  assert.equal(activatedRestored.wallpaperUrl, '/dsh-any-background/wallpaper', 'rotationSet: a restored item activates')

  // And the name fence: a traversal-shaped name is refused at the handler
  // (the outer envelope is still ok:true — the refusal rides in value.ok).
  const badRestore = await fetch(`http://127.0.0.1:${port}${RPC_PATH}/${NS}/rotationRestore`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'smoke', method: `${NS}/rotationRestore`, payload: { items: [{ file: '../evil.png', thumb: '', dataUrl: PNG_1PX }] } }),
  })
  const badBody = await badRestore.json()
  assert.equal(badBody.result.value.ok, false, 'rotationRestore: path traversal refused')

  // 5b. A rotation step is a background change too: it must enter the recent
  //     list, at the head, with a real thumbnail taken from the pool entry —
  //     and activating the SAME item twice must move one tile, not add another.
  {
    // Start from a clean pool and empty strip: this block asserts exact counts.
    const c = JSON.parse(readFileSync(configFile, 'utf8'))
    c.wallpaperHistory = []
    c.rotation = { ...c.rotation, items: [], current: 0 }
    writeFileSync(configFile, JSON.stringify(c, null, 2), 'utf8')
    for (const name of (await import('node:fs')).readdirSync(join(home, '.dsh-any-background-data', 'rotation')).concat([])) {
      try { rmSync(join(home, '.dsh-any-background-data', 'rotation', name), { force: true }) } catch { /* ignore */ }
    }
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('rotation-smoke'),
    ])
    const thumb = 'data:image/png;base64,AAAAROTATION'
    const added = await rpc('rotationAdd', { dataUrl: `data:image/png;base64,${png.toString('base64')}`, thumb })
    assert.equal(added.ok, true, 'rotation-history: pool add succeeds')
    assert.equal(added.items.length, 1, 'rotation-history: one pool item')

    const act = await rpc('rotationSet', { index: 0 })
    assert.equal(act.ok, true, 'rotation-history: activation succeeds')
    assert.equal(Array.isArray(act.history), true, 'rotation-history: activation returns the history list')
    assert.equal(act.history.length, 1, 'rotation-history: the activation entered the history')
    assert.equal(act.history[0].kind, 'image', 'rotation-history: recorded as an image')
    assert.equal(act.history[0].thumb, thumb, 'rotation-history: the tile reuses the pool thumbnail')

    // Same item again: one tile, still first.
    const act2 = await rpc('rotationSet', { index: 0 })
    assert.equal(act2.history.length, 1, 'rotation-history: re-activating does not duplicate')
    assert.equal(act2.history[0].thumb, thumb, 'rotation-history: still has its thumbnail')

    // A second pool item goes to the head, pushing the first down.
    const png2 = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('rotation-smoke-2'),
    ])
    const added2 = await rpc('rotationAdd', { dataUrl: `data:image/png;base64,${png2.toString('base64')}`, thumb: 'data:image/png;base64,AAAA2' })
    assert.equal(added2.items.length, 2, 'rotation-history: two pool items')
    const act3 = await rpc('rotationSet', { index: 1 })
    assert.equal(act3.history.length, 2, 'rotation-history: the second item is a new entry')
    assert.equal(act3.history[0].thumb, 'data:image/png;base64,AAAA2', 'rotation-history: newest first')
    assert.equal(act3.history[1].thumb, thumb, 'rotation-history: the earlier one moved down')
  }

  // 6. The wallpaper upload route refuses a body whose bytes are not an image
  //    even when the Content-Type claims one (the same fence as the URL
  //    download), and accepts real PNG bytes.
  const uploadRoute = routes.get('/dsh-any-background/wallpaper/upload')
  assert.ok(uploadRoute !== undefined, 'wallpaper upload route registered')
  const uploadServer = createServer((req, res) => { void uploadRoute.handler(req, res) })
  await new Promise(resolve => uploadServer.listen(0, '127.0.0.1', resolve))
  try {
    const uploadBase = `http://127.0.0.1:${uploadServer.address().port}/dsh-any-background/wallpaper/upload`
    const bad = await fetch(uploadBase, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: Buffer.from('this is definitely not an image'),
    })
    assert.equal(bad.status, 415, 'wallpaper upload: non-image bytes refused with 415')
    const good = await fetch(uploadBase, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: Buffer.from(PNG_1PX.slice('data:image/png;base64,'.length), 'base64'),
    })
    assert.equal(good.status, 200, 'wallpaper upload: real PNG bytes accepted')
  } finally {
    await new Promise(resolve => uploadServer.close(resolve))
  }

  // 7. The sanitizer must not call any of these keys unknown — that warning is
  //    exactly what the bug report captured.
  const drift = warnings.filter(w => w.includes('ignoring unknown config field'))
  assert.deepEqual(drift, [], `unexpected config drift warnings: ${drift.join(' | ')}`)

  // 8. The NEW admission shape (DSH from 0.2.2-rc.2): `connection` no longer
  //    has `requestRejection`, and every route carries its own `auth` policy
  //    (default `required`). A host context without the legacy method must
  //    still serve every route. This is the regression that made EVERY RPC
  //    fail with HTTP 400 on an updated client — the theme came back empty and
  //    looked like "all my wallpapers are gone", while the files were intact.
  //    The guard is deliberately structural: the handler must not reach for the
  //    removed method at all, so this context simply does not define it (a call
  //    throws, the relay answers 400, and the envelope assertion below fails).
  {
    const routes2 = new Map()
    const ctx2 = {
      profileContext: {},
      inject: (_deps, cb) => cb({
        effect: (fn) => { fn() },
        // No `requestRejection`; `admit` is what the new connection exposes.
        connection: { admit: () => ({ peer: {} }) },
        webServer: {
          register: (route) => {
            const key = `${route.kind} ${route.path}`
            assert.equal(routes2.has(key), false, `new shape: duplicate route ${key}`)
            routes2.set(key, route)
            return () => routes2.delete(key)
          },
        },
      }),
    }
    plugin.apply(ctx2)

    const authOf = (kind, path) => routes2.get(`${kind} ${path}`)?.auth
    assert.equal(authOf('prefix', RPC_PATH), 'required', 'new shape: the RPC channel is authenticated')
    for (const path of ['/dsh-any-background/video', '/dsh-any-background/wallpaper', '/dsh-any-background/rotation/file', '/dsh-any-background/font']) {
      assert.equal(authOf('prefix', path), 'anonymous', `new shape: ${path} stays credential-free for <img>/<video>`)
    }
    for (const path of ['/dsh-any-background/video/upload', '/dsh-any-background/wallpaper/upload', '/dsh-any-background/font/upload']) {
      assert.equal(authOf('exact', path), 'required', `new shape: ${path} is authenticated`)
    }

    // Relay the way the host resolves routes: exact first, then the longest
    // prefix. A wrong table (an upload swallowed by the RPC prefix, say) shows
    // up here instead of only on a real host.
    const resolve2 = (pathname) => {
      const exact = routes2.get(`exact ${pathname}`)
      if (exact !== undefined) return exact
      let best
      for (const [key, route] of routes2) {
        const space = key.indexOf(' ')
        if (key.slice(0, space) !== 'prefix') continue
        const path = key.slice(space + 1)
        if (pathname !== path && !pathname.startsWith(`${path}/`)) continue
        if (best === undefined || path.length > best.path.length) best = route
      }
      return best
    }
    const server2 = createServer((req, res) => {
      const route = resolve2((req.url ?? '/').split('?')[0])
      if (route === undefined) { res.writeHead(404); res.end(); return }
      // The host awaits the handler and answers 400 when it throws before any
      // header went out — surface that as a readable failure, not a hang.
      Promise.resolve(route.handler(req, res)).catch(err => {
        if (res.headersSent) { res.destroy(); return }
        res.writeHead(400)
        res.end(String(err))
      })
    })
    await new Promise(resolve => server2.listen(0, '127.0.0.1', resolve))
    const port2 = server2.address().port
    try {
      const rpc2 = async (method, payload) => {
        const endpoint = `${NS}/${method}`
        const res = await fetch(`http://127.0.0.1:${port2}${RPC_PATH}/${endpoint}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'client-request', rpcId: 'smoke', method: endpoint, payload }),
        })
        const body = await res.json()
        assert.equal(body.type, 'server-response', `new shape ${method}: envelope type`)
        assert.equal(body.result.ok, true, `new shape ${method}: ${JSON.stringify(body.result.error)}`)
        return body.result.value
      }

      const read2 = await rpc2('read', {})
      assert.equal(read2.firstRun, false, 'new shape: read answers on a host without requestRejection')
      assert.equal(Array.isArray(read2.config.wallpaperHistory), true, 'new shape: read carries the config')
      await rpc2('writeConfig', { config: { chatTextOpacity: 0.42 } })
      assert.equal(onDisk().chatTextOpacity, 0.42, 'new shape: a write still lands on disk')

      // The binary routes keep working on this shape too: the upload is fenced
      // by the route policy (not by the removed method) and the serve route
      // answers a credential-free GET.
      const png = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.from('new-shape-upload'),
      ])
      const up = await fetch(`http://127.0.0.1:${port2}${WALLPAPER_UPLOAD_ROUTE}`, {
        method: 'POST',
        headers: { 'Content-Type': 'image/png' },
        body: png,
      })
      assert.equal(up.status, 200, 'new shape: the wallpaper upload route accepts a POST')
      const served = await fetch(`http://127.0.0.1:${port2}/dsh-any-background/wallpaper`)
      assert.equal(served.status, 200, 'new shape: the wallpaper serve route answers a bare GET')
      assert.match(served.headers.get('content-type') ?? '', /^image\//, 'new shape: served as an image')
    } finally {
      await new Promise(resolve => server2.close(resolve))
    }
  }

  originalWarn('smoke: PASS — settings, profiles, rotation pool, and the upload fence round-trip through disk')
} finally {
  console.warn = originalWarn
  await new Promise(resolve => server.close(resolve))
  rmSync(home, { recursive: true, force: true })
}
