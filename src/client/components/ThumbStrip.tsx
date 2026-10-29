import type { ReactNode } from 'react'
import { PhotoIcon, VideoIcon, XIcon } from './icons'

export interface ThumbItem {
  /** Stable identity for React's key. Callers must supply something that does
   *  not change when the list is reordered (`at` is re-stamped on use, so it is
   *  NOT a good key on its own). */
  key: string
  thumb: string
  kind?: 'image' | 'video'
  /** Ring highlight: the item currently in effect. */
  current?: boolean
  /** Greyed out and non-clickable (e.g. the original file went away). */
  dead?: boolean
  /** Why it cannot be used / what it is, shown as the tile's tooltip. */
  title?: string
}

/**
 * The thumbnail strip shared by the recent-history row and the rotation pool.
 *
 * Both strips are the same control: a clickable tile that installs that
 * wallpaper, plus a remove badge in its top-right corner. They used to be two
 * hand-written copies that drifted (the history row had no remove badge at all),
 * so the markup lives here once.
 *
 * A tile cannot be a single <button> containing the remove button — nesting
 * buttons is invalid HTML and the inner one stops receiving clicks. Hence the
 * pick button and the remove badge are SIBLINGS, with the badge painted on top.
 */
export function ThumbStrip({ items, busy, onPick, onRemove, removeTitle, trailing }: {
  items: ThumbItem[]
  /** Disables both actions while a change is in flight. */
  busy?: boolean
  onPick: (index: number) => void
  /** Omit to render no remove badge (e.g. a read-only strip). */
  onRemove?: (index: number) => void
  /** Localised tooltip for the remove badge. */
  removeTitle?: string
  /** Extra node after the last tile (the rotation pool's "add" button). */
  trailing?: ReactNode
}) {
  return (
    <div className="dab-thumbstrip">
      {items.map((it, i) => (
        <div key={it.key}
          className={`dab-thumb${it.current ? ' is-current' : ''}${it.dead ? ' is-dead' : ''}`}>
          <button type="button" className="dab-thumb-pick" title={it.title}
            disabled={busy || it.dead === true} onClick={() => onPick(i)}>
            {it.thumb
              ? <img src={it.thumb} alt="" draggable={false} />
              : it.kind === 'video'
                ? <span className="dab-hist-video"><VideoIcon size={16} /></span>
                : <PhotoIcon size={15} />}
          </button>
          {it.kind === 'video' ? <span className="dab-hist-kind"><VideoIcon size={9} /></span> : null}
          {onRemove !== undefined
            ? <button type="button" className="dab-thumb-x" title={removeTitle}
                disabled={busy} onClick={() => onRemove(i)}>
                <XIcon size={10} />
              </button>
            : null}
        </div>
      ))}
      {trailing}
    </div>
  )
}
