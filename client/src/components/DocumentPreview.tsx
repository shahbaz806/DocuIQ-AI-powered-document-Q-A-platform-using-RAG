import { useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api/client'
import { IconAlert, IconClose, IconFile } from './Icon'

type PreviewChunk = {
  chunkId: string
  position: number
  pageNumber: number | null
  pageEnd: number | null
  content: string
}

type PreviewData = {
  filename: string
  text: string
  truncated: boolean
  hasPageNumbers?: boolean
  targetChunkFound?: boolean
  chunks?: PreviewChunk[]
}

export type HighlightTarget = {
  chunkId?: string
  pageNumber?: number | null
  snippet?: string
}

function renderHighlightedChunk(content: string, snippet?: string) {
  const cleanSnippet = snippet?.endsWith('...') ? snippet.slice(0, -3) : snippet
  if (!cleanSnippet || cleanSnippet.length < 12) {
    return <mark className="preview-highlight-chunk">{content}</mark>
  }

  const idx = content.indexOf(cleanSnippet)
  if (idx === -1) {
    return <mark className="preview-highlight-chunk">{content}</mark>
  }

  return (
    <mark className="preview-highlight-chunk">
      {content.slice(0, idx)}
      <mark className="preview-highlight-exact">{content.slice(idx, idx + cleanSnippet.length)}</mark>
      {content.slice(idx + cleanSnippet.length)}
    </mark>
  )
}

export function DocumentPreview({
  doc,
  highlightTarget,
  onClose,
}: {
  doc: { id: string; filename: string }
  highlightTarget?: HighlightTarget | null
  onClose: () => void
}) {
  const [preview, setPreview] = useState<PreviewData | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [activePage, setActivePage] = useState<number | null>(highlightTarget?.pageNumber ?? null)
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const previousOverflow = document.body.style.overflow
    const previouslyFocused = document.activeElement as HTMLElement | null
    document.body.style.overflow = 'hidden'
    closeButtonRef.current?.focus()

    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') onClose()
    }

    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.body.style.overflow = previousOverflow
      document.removeEventListener('keydown', closeOnEscape)
      previouslyFocused?.focus()
    }
  }, [onClose])

  useEffect(() => {
    let active = true
    setLoading(true)
    setError(null)
    setPreview(null)

    const query = highlightTarget?.chunkId
      ? `?chunkId=${encodeURIComponent(highlightTarget.chunkId)}`
      : ''

    api
      .get(`/api/documents/${doc.id}/preview${query}`)
      .then((data: PreviewData) => {
        if (active) setPreview(data)
      })
      .catch((reason) => {
        if (active) setError(reason instanceof Error ? reason.message : 'Could not load the document preview.')
      })
      .finally(() => {
        if (active) setLoading(false)
      })

    return () => {
      active = false
    }
  }, [doc.id, highlightTarget?.chunkId])

  useEffect(() => {
    if (!preview || !highlightTarget?.chunkId) return
    const target = bodyRef.current?.querySelector(`[data-chunk-id="${CSS.escape(highlightTarget.chunkId)}"]`)
    if (target instanceof HTMLElement) {
      target.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
  }, [preview, highlightTarget?.chunkId])

  const pages = useMemo(() => {
    if (!preview?.chunks) return []
    const unique = new Set<number>()
    for (const chunk of preview.chunks) {
      if (typeof chunk.pageNumber === 'number') unique.add(chunk.pageNumber)
    }
    return Array.from(unique).sort((a, b) => a - b)
  }, [preview])

  function jumpToPage(page: number) {
    setActivePage(page)
    const target = bodyRef.current?.querySelector(`[data-page-number="${page}"]`)
    if (target instanceof HTMLElement) {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
  }

  return (
    <div className="preview-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <section className="preview-dialog" role="dialog" aria-modal="true" aria-labelledby="preview-title">
        <header className="preview-header">
          <div className="preview-title-wrap">
            <span className="preview-file-mark" aria-hidden="true"><IconFile /></span>
            <div>
              <span className="section-label">
                {highlightTarget?.chunkId ? 'Evidence viewer' : 'Document preview'}
              </span>
              <h2 id="preview-title" title={doc.filename}>{doc.filename}</h2>
            </div>
          </div>
          <button
            ref={closeButtonRef}
            className="icon-button preview-close"
            onClick={onClose}
            aria-label="Close document preview"
          >
            <IconClose />
          </button>
        </header>

        {pages.length > 0 && (
          <div className="preview-page-bar" aria-label="Extracted page sections">
            <span className="preview-page-label">Extracted pages</span>
            <div className="preview-page-pills">
              {pages.map((page) => (
                <button
                  key={page}
                  type="button"
                  className={`preview-page-pill${activePage === page ? ' active' : ''}`}
                  onClick={() => jumpToPage(page)}
                >
                  {page}
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="preview-body" ref={bodyRef}>
          {loading && <p className="preview-loading">Preparing the readable text…</p>}
          {error && (
            <p className="field-error preview-error" role="alert">
              <IconAlert />
              {error}
            </p>
          )}
          {preview && highlightTarget?.chunkId && preview.targetChunkFound === false && (
            <p className="preview-warning" role="alert">
              <IconAlert />
              The cited passage could not be located in this document.
            </p>
          )}
          {preview && (
            <>
              <p className="preview-note">
                Showing extracted text used to answer questions from this document.
                {preview.hasPageNumbers === false ? ' Page numbers are unavailable for this file format.' : ''}
              </p>
              {preview.chunks && preview.chunks.length > 0 ? (
                <div className="preview-chunks">
                  {preview.chunks.map((chunk, idx) => {
                    const prevPage = idx > 0 ? preview.chunks![idx - 1].pageNumber : null
                    const showPageHeader =
                      typeof chunk.pageNumber === 'number' && chunk.pageNumber !== prevPage
                    const isTarget = highlightTarget?.chunkId === chunk.chunkId

                    return (
                      <div
                        key={chunk.chunkId}
                        data-chunk-id={chunk.chunkId}
                        data-page-number={chunk.pageNumber ?? undefined}
                        className={`preview-chunk${isTarget ? ' preview-chunk-active' : ''}`}
                      >
                        {showPageHeader && (
                          <div className="preview-page-divider">
                            Extracted text · Page {chunk.pageNumber}
                          </div>
                        )}
                        <pre className="preview-text">
                          {isTarget
                            ? renderHighlightedChunk(chunk.content, highlightTarget?.snippet)
                            : chunk.content}
                        </pre>
                      </div>
                    )
                  })}
                </div>
              ) : (
                <pre className="preview-text">{preview.text || 'No readable text was found in this document.'}</pre>
              )}
              {preview.truncated && (
                <p className="preview-truncated">
                  This preview window is capped at 300,000 characters
                  {highlightTarget?.chunkId && preview.targetChunkFound ? ' around the cited passage.' : '.'}
                </p>
              )}
            </>
          )}
        </div>
      </section>
    </div>
  )
}
