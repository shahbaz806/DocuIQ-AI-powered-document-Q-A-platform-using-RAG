import { useState } from 'react'

export type SourceRef = {
  documentId: string
  filename: string
  chunkId: string
  snippet: string
  pageNumber?: number | null
  pageEnd?: number | null
  position?: number | null
}

function formatPageLabel(source: SourceRef): string {
  if (typeof source.pageNumber !== 'number') return 'Page unavailable'
  if (typeof source.pageEnd === 'number' && source.pageEnd !== source.pageNumber) {
    return `p. ${source.pageNumber}–${source.pageEnd}`
  }
  return `p. ${source.pageNumber}`
}

/**
 * Citation chips styled as index tabs: a numbered marker plus filename, in
 * the same "tab" language as the document panel's own sections. Clicking one
 * reveals the exact passage the answer drew from, highlighted the way a
 * reader would mark up a source document by hand. A click-to-expand
 * disclosure (not a hover tooltip) so the same interaction works with touch.
 */
export function SourceChips({
  sources,
  onOpenSource,
}: {
  sources: SourceRef[]
  onOpenSource?: (source: SourceRef) => void
}) {
  const [openId, setOpenId] = useState<string | null>(null)

  if (sources.length === 0) return null

  return (
    <div className="sources">
      <div className="source-chips">
        {sources.map((s, i) => (
          <button
            key={s.chunkId}
            className={`source-chip${openId === s.chunkId ? ' open' : ''}`}
            aria-expanded={openId === s.chunkId}
            onClick={() => setOpenId(openId === s.chunkId ? null : s.chunkId)}
          >
            <span className="source-chip-index">{i + 1}</span>
            <span className="source-chip-name">{s.filename}</span>
            {typeof s.pageNumber === 'number' && (
              <span className="source-chip-page">{formatPageLabel(s)}</span>
            )}
          </button>
        ))}
      </div>
      {sources.map(
        (s) =>
          openId === s.chunkId && (
            <blockquote className="source-excerpt" key={s.chunkId}>
              <mark>{s.snippet}</mark>
              <div className="source-excerpt-footer">
                <cite>
                  {s.filename} · {formatPageLabel(s)}
                </cite>
                {onOpenSource && (
                  <button
                    type="button"
                    className="source-view-button"
                    onClick={() => onOpenSource(s)}
                  >
                    View in document
                  </button>
                )}
              </div>
            </blockquote>
          ),
      )}
    </div>
  )
}
