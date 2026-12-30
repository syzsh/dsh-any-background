/**
 * Adapter for the DSH `0.4.0` patch line, verified at `0.4.0-rc.2`.
 *
 * A new MINOR line opened. Three of the four fields answer exactly like
 * `v0-2-1` — the token contract, the dockkit slide owner, the five header slot
 * keys and the plugin-manager anchors were re-read at this tag and the first
 * three held. The FOURTH field (`pluginPageRule`) is the one that moved: the
 * plugin-manager page was rebuilt from a grouped card list into a
 * navigation-rail + detail-pane workspace, and the bare `ul` the old frost rule
 * framed no longer exists. So this folder ships `pluginPageRule: ''` rather than
 * carrying a selector this host can never match (the `types.ts` contract for a
 * page shape that is gone).
 *
 * Re-read at `0.4.0-rc.2` from the installed package sources — the evidence:
 *   · `ui-theme/src/styles/design-platform.css` still declares, inside `body { }`
 *     / `body[data-ds-dark-theme] { }` blocks (never `:root`), every token this
 *     plugin writes: `--dsw-alias-bg-base` (L177/L332),
 *     `--dsw-specific-sidebar-fill` (L323/L477), `--dsw-alias-bg-layer-1/2/3`
 *     (L182-184/L337-339), `--dsw-specific-input-major` (L317/L471),
 *     `--dsw-specific-menu` still aliased TO `--dsw-menu-surface-fill`
 *     (L321/L475), `--dsw-menu-surface-fill` (L319/L473) and
 *     `--dsw-alias-menu-group-header-fill` (L320/L474, light
 *     `rgba(248,249,250,.94)` / dark `rgba(48,49,54,.94)`).
 *     `gradient-shadow-text.css:20` still declares `--dsw-menu-backdrop-filter:
 *     blur(40px) saturate(150%)` on `body` with no media query.
 *   · `ui-primitives/src/client/MenuSurface.module.css` is unchanged in shape:
 *     `.surface { isolation:isolate }` (L14-16) over `.material { z-index:-1;
 *     background:var(--dsw-menu-surface-fill);
 *     backdrop-filter:var(--dsw-menu-backdrop-filter) }` (L21-27), plus the macOS
 *     `.backing` (`z-index:-1; background:var(--dsw-alias-bg-base)`, L46-47).
 *     `MenuGroup.module.css:31-32` is still the only consumer of
 *     `--dsw-alias-menu-group-header-fill` (`.heading[data-stuck]`). So the menus
 *     answer with `LAYERED_MENU_SURFACE_WITH_GROUP_HEADER`, the same facts the
 *     `v0-2-1` folder checked.
 *   · `ui-sidebar-right/src/client/shell/SidebarRight.module.css` keeps the
 *     stationary frame (`overflow:clip` on the wrapper, L56) and
 *     `ui-dockkit/src/client/components/TabLayout.tsx` still emits
 *     `[data-dockkit-host]` (L94) / `[data-dockkit-empty]` (L163), so
 *     `promotion: ''` and `DOCKKIT_SLIDERS` stand. `SidebarRight.tsx:343` still
 *     stamps `[data-sidebar-right-panel]` (`push` | `fullscreen`). The native tab
 *     registry (`sidebarRightTabs`, `ui-sidebar-right/src/client/index.ts:187`)
 *     and the `sidebar.right.pane.tab` slot (contract/slots.ts:43) kept their
 *     shape, so `ownsSidebarGuideSurface: true` stands.
 *   · the five `conversation.session.header*` slot keys are all still declared
 *     (`ui-conversation/src/client/apply.ts:449-461`: the header plus `.lineage`,
 *     `.actions`, `.utilities`, `.corner`, and the portaled `.views.actions` the
 *     tagger's portaled arm claims).
 *
 * What moved at this tag, and why only `pluginPageRule` needs a new answer:
 *   · THE PLUGIN-MANAGER PAGE WAS REBUILT. `PluginManagerPage.tsx:2153` still
 *     emits `section[data-plugin-panel]`, but the grouped card list is gone:
 *     `[data-plugin-scope]` has ZERO occurrences in the package, and
 *     `[data-plugin-loading]` now marks only `PluginDetailSkeleton.tsx:15` (a
 *     detail placeholder whose children are `div`/`span`, no `ul`). The installed
 *     tab is now `MyPluginsWorkspace.tsx` — a sticky navigation rail
 *     (`.navigationShell` → `nav.navigation` → `.scrollList[data-plugin-scroll-list]`
 *     → `section.group[data-mine-group]` → transparent entry rows) beside a
 *     detail pane. None of those containers paints a surface of its own
 *     (`MyPluginsWorkspace.module.css` `.workspace`/`.navigationShell`/
 *     `.scrollList`/`.detailPane`/`.content` declare no background); the detail
 *     cards paint the layer tokens (`UnifiedPluginDetail.module.css:34/364`,
 *     `PluginManagerPage.module.css:1044/1149/1195`) and the page bar paints
 *     `--dsw-alias-bg-base` (`PluginManagerPage.module.css:114`). Those are
 *     tokens the plugin ALREADY owns (the card slider re-scopes the layer tokens
 *     body-wide, the main slider owns `--dsw-alias-bg-base`), so the page follows
 *     the sliders with no framing block. The old `PLUGIN_PAGE_FROST_RULE`
 *     targeted `[data-plugin-scope]>ul` / `[data-plugin-loading]>ul` — both
 *     absent — so it would be inert; this folder ships `''` instead of a dead
 *     selector.
 *   · the trajectory view root lost its `data-conversation-composer-overlay`
 *     attribute (upgrade guide `v0.4.0-alpha.2/conversation-scroll-marks`). That
 *     marker is NOT an adapter field — it lives in `wallpaper.ts`'s
 *     `TRAJECTORY_ROOT_SEL`, which now carries a dual arm (the old attribute plus
 *     the structural `_root`:has([data-trajectory-scroll]) box), so it is handled
 *     there, host-agnostically, and needs nothing from this folder.
 *   · the z-index ladder is unchanged from 0.3.0-rc.2 (portal menu 1100 /
 *     submenu 1101, in-place menu / Tooltip 100, modal 1000, dockkit float 60 /
 *     dock 10 / separator 11 / tab menu 70, AppFrame overlay 20 / handle 11 /
 *     leadingSeat 15 / drawer 70-71) — re-read in `Menu.module.css`,
 *     `Modal.module.css`, `dockkit.module.css`, `AppFrame.module.css`. The
 *     plugin's five z writes stay inside their bounds (§2-T).
 *   · the composer takeover cards kept their wrapper-marker + child-card shape
 *     (`ApprovalCard.tsx:66` `[data-approval-key]>div`,
 *     `QuestionComposer.tsx:623` `[data-question-key]>section`,
 *     `PlanReviewPanel.tsx:60` `[data-plan-review-key]>section`), each still
 *     painting `--dsw-specific-input-major` with no `position` on the card.
 *   · `connection.requestRejection` is gone (0 hits) and `connection.admit`
 *     exists (`dsh-client-connection/src/rpc.ts:229`); webServer routes keep the
 *     `auth: 'anonymous'|'required'|'deny'` policy (default `required`,
 *     `dsh-host-webserver/src/index.ts:90/776`). The plugin's startup probe
 *     already selects the new shape (§2-B), so nothing here changes.
 *   · `@deepseek-ai/dsh-client-store` is no longer a standalone npm package, but
 *     the shell's frozen module table still provides that exact id
 *     (`dsh-web-frontend/dist/assets/index-*.js`), so the client's
 *     `require('@deepseek-ai/dsh-client-store')` still resolves; the settings
 *     panel is not disabled.
 *
 * @module
 */
import {
  BASE_HEADER_SLOT_KEYS,
  DOCKKIT_SLIDERS,
  LAYERED_MENU_SURFACE_WITH_GROUP_HEADER,
  panelBlurRule,
} from '../shared'
import type { HostAdapter, HostInfo, PanelFragments } from '../types'

function panelFragments(): PanelFragments {
  return {
    promotion: '',
    blur: panelBlurRule(DOCKKIT_SLIDERS),
  }
}

export function createAdapter(host: HostInfo): HostAdapter {
  return {
    id: '0.4.0-rc.2',
    channel: '0.4.0',
    host,
    panelFragments,
    // The plugin-manager page no longer ships the bare grouped card list this
    // rule framed; its surfaces paint tokens the plugin already owns. See the
    // module comment for the re-read evidence.
    pluginPageRule: '',
    menus: LAYERED_MENU_SURFACE_WITH_GROUP_HEADER,
    surface: {
      ownsSidebarGuideSurface: true,
      headerSlotKeys: BASE_HEADER_SLOT_KEYS,
    },
  }
}
