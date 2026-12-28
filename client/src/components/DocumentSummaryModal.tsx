import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { api, ApiError } from '../api/client'
import { IconAlert, IconClose, IconFile } from './Icon'

type SummaryDate = { date: string; context: string }
type SummaryEntity = { name: string; type: string }
type SummaryTerm = { term: string; definition: string }

type SummaryData = {
  shortSummary: string
  detailedSummary: string
  keyPoints: string[]
  importantDates: SummaryDate[]
  entities: SummaryEntity[]
  terms: SummaryTerm[]
  sourceChunkCount: number
  generatedAt: string | null
}

type SummaryResponse = {
  documentId: string
  filename: string
  status: 'not_generated' | 'processing' | 'ready' | 'stale' | 'error'
  stale: boolean
  error: string | null
  summary: SummaryData | null
}

export function DocumentSummaryModal({
  doc,
  onClose,
}: {
  doc: { id: string; filename: string }
  onClose: () => void
}) {
  const [data, setData] = useState<SummaryResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [requestError, setRequestError] = useState<string | null>(null)
  const closeButtonRef = useRef<HTMLButtonElement>(null)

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

  const fetchSummary = useCallback(async () => {
    try {
      const res = (await api.get(`/api/documents/${doc.id}/summary`)) as SummaryResponse
      setData(res)
      setRequestError(null)
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 429)) {
        setRequestError(err instanceof Error ? err.message : 'Could not load document summary.')
      }
    } finally {
      setLoading(false)
    }
  }, [doc.id])

  useEffect(() => {
    void fetchSummary()
  }, [fetchSummary])

  useEffect(() => {
    if (data?.status !== 'processing') return
    const timer = window.setInterval(() => {
      void fetchSummary()
    }, 2000)
    return () => window.clearInterval(timer)
  }, [data?.status, fetchSummary])

  async function triggerGenerate(regenerate = false) {
    setSubmitting(true)
    setRequestError(null)
    try {
      const res = (await api.post(`/api/documents/${doc.id}/summary`, { regenerate })) as SummaryResponse
      setData(res)
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 429)) {
        setRequestError(err instanceof Error ? err.message : 'Could not start summary generation.')
      }
    } finally {
      setSubmitting(false)
    }
  }

  return createPortal(
    <div
      className="preview-backdrop summary-backdrop"
      role="presentation"
      onMouseDown={(event) => event.target === event.currentTarget && onClose()}
    >
      <section
        className="preview-dialog summary-dialog summary-print-root"
        role="dialog"
        aria-modal="true"
        aria-labelledby="summary-title"
      >
        <header className="preview-header">
          <div className="preview-title-wrap">
            <span className="preview-file-mark" aria-hidden="true"><IconFile /></span>
            <div>
              <span className="section-label">Document summary</span>
              <h2 id="summary-title" title={doc.filename}>{doc.filename}</h2>
            </div>
          </div>
          <div className="summary-header-actions no-print">
            {data?.status === 'ready' && (
              <>
                <button
                  type="button"
                  className="summary-action-btn"
                  disabled={submitting}
                  onClick={() => triggerGenerate(true)}
                >
                  Regenerate
                </button>
                <button
                  type="button"
                  className="summary-action-btn summary-action-primary"
                  onClick={() => window.print()}
                >
                  Export PDF
                </button>
              </>
            )}
            <button
              ref={closeButtonRef}
              className="icon-button preview-close"
              onClick={onClose}
              aria-label="Close document summary"
            >
              <IconClose />
            </button>
          </div>
        </header>

        <div className="preview-body summary-body">
          {loading && (
            <div className="summary-skeleton" aria-hidden="true">
              <span className="skeleton skeleton-line" />
              <span className="skeleton skeleton-line" />
              <span className="skeleton skeleton-line" />
            </div>
          )}

          {requestError && (
            <p className="field-error preview-error" role="alert">
              <IconAlert />
              {requestError}
            </p>
          )}

          {!loading && data?.status === 'not_generated' && (
            <div className="summary-empty-state">
              <h3>No summary generated yet</h3>
              <p className="muted">
                Generate a structured, source-grounded summary with key points, dates, entities, and terms.
              </p>
              <button
                type="button"
                className="summary-action-btn summary-action-primary"
                disabled={submitting}
                onClick={() => triggerGenerate(false)}
              >
                {submitting ? 'Starting…' : 'Generate summary'}
              </button>
            </div>
          )}

          {!loading && data?.status === 'processing' && (
            <div className="summary-processing-state" role="status">
              <span className="status-dot" aria-hidden="true" />
              <div>
                <strong>Generating structured summary…</strong>
                <p className="muted">Reading document chunks and extracting grounded facts. This may take a moment for large files.</p>
              </div>
            </div>
          )}

          {!loading && data?.status === 'error' && (
            <div className="summary-error-state">
              <p className="field-error preview-error" role="alert">
                <IconAlert />
                {data.error ?? 'Summary generation failed.'}
              </p>
              <button
                type="button"
                className="summary-action-btn summary-action-primary"
                disabled={submitting}
                onClick={() => triggerGenerate(true)}
              >
                {submitting ? 'Retrying…' : 'Retry'}
              </button>
            </div>
          )}

          {!loading && data?.status === 'stale' && (
            <div className="summary-stale-state">
              <p className="preview-warning" role="alert">
                <IconAlert />
                This document has changed since its summary was generated. Regenerate to view an up-to-date summary.
              </p>
              <button
                type="button"
                className="summary-action-btn summary-action-primary"
                disabled={submitting}
                onClick={() => triggerGenerate(true)}
              >
                {submitting ? 'Regenerating…' : 'Regenerate summary'}
              </button>
            </div>
          )}

          {!loading && data?.status === 'ready' && data.summary && (
            <div className="summary-sections">
              <section className="summary-group">
                <span className="section-label">Document overview (synthesized from source)</span>
                <div className="summary-card">
                  <h3>Short summary</h3>
                  <p>{data.summary.shortSummary}</p>
                </div>
                <div className="summary-card">
                  <h3>Detailed summary</h3>
                  <p className="summary-detailed">{data.summary.detailedSummary}</p>
                </div>
              </section>

              <section className="summary-group">
                <span className="section-label">Source-extracted facts</span>
                <div className="summary-card">
                  <h3>Key points</h3>
                  {data.summary.keyPoints.length === 0 ? (
                    <p className="muted">None identified in this document.</p>
                  ) : (
                    <ul className="summary-list">
                      {data.summary.keyPoints.map((point, idx) => (
                        <li key={idx}>{point}</li>
                      ))}
                    </ul>
                  )}
                </div>

                <div className="summary-grid">
                  <div className="summary-card">
                    <h3>Important dates</h3>
                    {data.summary.importantDates.length === 0 ? (
                      <p className="muted">None identified in this document.</p>
                    ) : (
                      <ul className="summary-kv-list">
                        {data.summary.importantDates.map((item, idx) => (
                          <li key={idx}>
                            <strong>{item.date}</strong>
                            <span>{item.context}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>

                  <div className="summary-card">
                    <h3>Names &amp; entities</h3>
                    {data.summary.entities.length === 0 ? (
                      <p className="muted">None identified in this document.</p>
                    ) : (
                      <ul className="summary-kv-list">
                        {data.summary.entities.map((entity, idx) => (
                          <li key={idx}>
                            <strong>{entity.name}</strong>
                            <span className="summary-entity-type">{entity.type}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>

                <div className="summary-card">
                  <h3>Definitions &amp; terms</h3>
                  {data.summary.terms.length === 0 ? (
                    <p className="muted">None identified in this document.</p>
                  ) : (
                    <dl className="summary-terms-list">
                      {data.summary.terms.map((item, idx) => (
                        <div key={idx} className="summary-term-row">
                          <dt>{item.term}</dt>
                          <dd>{item.definition}</dd>
                        </div>
                      ))}
                    </dl>
                  )}
                </div>
              </section>
            </div>
          )}
        </div>
      </section>
    </div>,
    document.body,
  )
}
