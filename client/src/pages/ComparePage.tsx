import { useCallback, useEffect, useState } from 'react'
import { api, ApiError } from '../api/client'
import { DocumentPreview } from '../components/DocumentPreview'
import type { DocumentSummary } from '../components/DocumentRow'
import { IconAlert, IconTrash } from '../components/Icon'
import type { SourceRef } from '../components/SourceChips'
import { useToast } from '../components/Toast'

type ComparisonSummary = {
  id: string
  leftDocumentId: string
  rightDocumentId: string
  leftFilename: string
  rightFilename: string
  focus: string | null
  status: 'processing' | 'ready' | 'stale' | 'error'
  error: string | null
  generatedAt: string | null
  createdAt: string
}

type ImportantChange = {
  title: string
  category: 'date' | 'number' | 'policy' | 'condition' | 'scope' | 'other'
  description: string
  impact: string
  leftEvidence: SourceRef[]
  rightEvidence: SourceRef[]
}

type AddedItem = { item: string; description: string; rightEvidence: SourceRef[] }
type RemovedItem = { item: string; description: string; leftEvidence: SourceRef[] }
type ModifiedItem = {
  topic: string
  leftValue: string
  rightValue: string
  summary: string
  leftEvidence: SourceRef[]
  rightEvidence: SourceRef[]
}

type ComparisonDetail = ComparisonSummary & {
  stale: boolean
  documentStatus: {
    left: 'current' | 'modified' | 'deleted'
    right: 'current' | 'modified' | 'deleted'
  }
  overview: string
  importantChanges: ImportantChange[]
  added: AddedItem[]
  removed: RemovedItem[]
  modified: ModifiedItem[]
  supportingEvidence: SourceRef[]
  limitations: string[]
}

function CitationPills({
  label,
  citations,
  onOpen,
}: {
  label: string
  citations: SourceRef[]
  onOpen: (source: SourceRef) => void
}) {
  if (citations.length === 0) return null
  return (
    <div className="compare-citations">
      <span className="compare-citation-label">{label}:</span>
      {citations.map((c, idx) => (
        <button
          key={`${c.chunkId}-${idx}`}
          type="button"
          className="source-chip compare-citation-chip"
          onClick={() => onOpen(c)}
          title={`View passage in ${c.filename}`}
        >
          <span className="source-chip-name">{c.filename}</span>
          {typeof c.pageNumber === 'number' && (
            <span className="source-chip-page">
              p. {c.pageNumber}
              {c.pageEnd && c.pageEnd !== c.pageNumber ? `–${c.pageEnd}` : ''}
            </span>
          )}
        </button>
      ))}
    </div>
  )
}

export function ComparePage() {
  const { notify } = useToast()
  const [documents, setDocuments] = useState<DocumentSummary[] | null>(null)
  const [history, setHistory] = useState<ComparisonSummary[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [activeDetail, setActiveDetail] = useState<ComparisonDetail | null>(null)
  const [leftId, setLeftId] = useState('')
  const [rightId, setRightId] = useState('')
  const [focus, setFocus] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [loadingHistory, setLoadingHistory] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [citationSource, setCitationSource] = useState<SourceRef | null>(null)

  const readyDocs = (documents ?? []).filter((d) => d.status === 'ready')

  const loadHistory = useCallback(async () => {
    try {
      const list = (await api.get('/api/comparisons')) as ComparisonSummary[]
      setHistory(list)
    } catch {
      setError('Could not load comparison history.')
    } finally {
      setLoadingHistory(false)
    }
  }, [])

  const loadDetail = useCallback(async (id: string) => {
    try {
      const detail = (await api.get(`/api/comparisons/${id}`)) as ComparisonDetail
      setActiveDetail(detail)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load comparison.')
    }
  }, [])

  useEffect(() => {
    api
      .get('/api/documents')
      .then((docs: DocumentSummary[]) => setDocuments(docs))
      .catch(() => setError('Could not load your documents.'))
    void loadHistory()
  }, [loadHistory])

  useEffect(() => {
    if (!activeId) return
    void loadDetail(activeId)
  }, [activeId, loadDetail])

  useEffect(() => {
    if (activeDetail?.status !== 'processing' || !activeId) return
    const timer = window.setInterval(() => {
      void loadDetail(activeId)
      void loadHistory()
    }, 2000)
    return () => window.clearInterval(timer)
  }, [activeDetail?.status, activeId, loadDetail, loadHistory])

  async function startComparison(e: React.FormEvent) {
    e.preventDefault()
    if (!leftId || !rightId || leftId === rightId) {
      setError('Please select two different ready documents.')
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      const created = (await api.post('/api/comparisons', {
        leftDocumentId: leftId,
        rightDocumentId: rightId,
        focus: focus.trim() || undefined,
      })) as ComparisonSummary
      setActiveId(created.id)
      await loadHistory()
      await loadDetail(created.id)
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 429)) {
        setError(err instanceof Error ? err.message : 'Could not start comparison.')
      }
    } finally {
      setSubmitting(false)
    }
  }

  async function retryComparison(id: string) {
    setSubmitting(true)
    setError(null)
    try {
      await api.post(`/api/comparisons/${id}/retry`, {})
      await loadDetail(id)
      await loadHistory()
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 429)) {
        setError(err instanceof Error ? err.message : 'Could not retry comparison.')
      }
    } finally {
      setSubmitting(false)
    }
  }

  async function deleteComparison(id: string) {
    if (!confirm('Delete this comparison?')) return
    try {
      await api.del(`/api/comparisons/${id}`)
      if (activeId === id) {
        setActiveId(null)
        setActiveDetail(null)
      }
      await loadHistory()
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not delete comparison.')
    }
  }

  const deletedDocWarning =
    activeDetail?.documentStatus.left === 'deleted' || activeDetail?.documentStatus.right === 'deleted'
  const modifiedDocWarning =
    !deletedDocWarning &&
    (activeDetail?.documentStatus.left === 'modified' || activeDetail?.documentStatus.right === 'modified')

  return (
    <div className="compare-shell">
      <aside className="compare-sidebar">
        <div className="sidebar-heading">
          <span className="section-label">Comparison history</span>
          <span className="sidebar-count">{history.length} saved</span>
        </div>

        {loadingHistory ? (
          <div className="conversation-skeleton" aria-hidden="true">
            <span className="skeleton skeleton-line" />
            <span className="skeleton skeleton-line" />
          </div>
        ) : history.length === 0 ? (
          <p className="muted compare-history-empty">No comparisons yet. Select two documents to begin.</p>
        ) : (
          <ul className="compare-history-list">
            {history.map((item) => (
              <li key={item.id} className="compare-history-row">
                <button
                  type="button"
                  className={`compare-history-item${activeId === item.id ? ' active' : ''}`}
                  onClick={() => setActiveId(item.id)}
                >
                  <span className="compare-history-title">
                    {item.leftFilename} vs {item.rightFilename}
                  </span>
                  <span className={`compare-status-badge status-${item.status === 'ready' ? 'ready' : item.status === 'processing' ? 'processing' : 'error'}`}>
                    {item.status}
                  </span>
                </button>
                <button
                  type="button"
                  className="icon-button"
                  aria-label={`Delete comparison ${item.leftFilename} vs ${item.rightFilename}`}
                  onClick={() => deleteComparison(item.id)}
                >
                  <IconTrash />
                </button>
              </li>
            ))}
          </ul>
        )}
      </aside>

      <section className="compare-main">
        <header className="page-header compare-header">
          <div>
            <span className="section-label">Side-by-side evidence</span>
            <h1>Compare documents</h1>
          </div>
          <p className="muted">
            Select two ready documents to identify added, removed, and modified information with verified citations.
          </p>
        </header>

        <form className="compare-form" onSubmit={startComparison}>
          <label>
            <span>Document A (Baseline)</span>
            <select value={leftId} onChange={(e) => setLeftId(e.target.value)} required>
              <option value="">Select baseline document…</option>
              {readyDocs.map((d) => (
                <option key={d.id} value={d.id} disabled={d.id === rightId}>
                  {d.filename}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span>Document B (Comparison)</span>
            <select value={rightId} onChange={(e) => setRightId(e.target.value)} required>
              <option value="">Select document to compare…</option>
              {readyDocs.map((d) => (
                <option key={d.id} value={d.id} disabled={d.id === leftId}>
                  {d.filename}
                </option>
              ))}
            </select>
          </label>
          <label className="compare-focus-field">
            <span>Focus (optional)</span>
            <input
              value={focus}
              onChange={(e) => setFocus(e.target.value)}
              placeholder="e.g., dates, pricing, warranty terms"
              maxLength={240}
            />
          </label>
          <button
            type="submit"
            className="summary-action-btn summary-action-primary compare-submit"
            disabled={submitting || readyDocs.length < 2 || !leftId || !rightId || leftId === rightId}
          >
            {submitting ? 'Starting…' : 'Compare'}
          </button>
        </form>

        {error && (
          <p className="field-error" role="alert">
            <IconAlert />
            {error}
          </p>
        )}

        {documents !== null && readyDocs.length < 2 && (
          <p className="muted compare-note">Upload or prepare at least two ready documents to run a comparison.</p>
        )}

        {activeDetail?.status === 'processing' && (
          <div className="summary-processing-state" role="status">
            <span className="status-dot" aria-hidden="true" />
            <div>
              <strong>Comparing {activeDetail.leftFilename} and {activeDetail.rightFilename}…</strong>
              <p className="muted">Extracting verifiable differences and validating citations from both documents.</p>
            </div>
          </div>
        )}

        {activeDetail?.status === 'error' && (
          <div className="summary-error-state">
            <p className="field-error preview-error" role="alert">
              <IconAlert />
              {activeDetail.error ?? 'Document comparison failed.'}
            </p>
            <button
              type="button"
              className="summary-action-btn summary-action-primary"
              disabled={submitting}
              onClick={() => retryComparison(activeDetail.id)}
            >
              Retry comparison
            </button>
          </div>
        )}

        {activeDetail?.status === 'stale' && (
          <div className="summary-stale-state">
            <p className="preview-warning" role="alert">
              <IconAlert />
              {deletedDocWarning
                ? 'One or both documents used in this comparison have been deleted. This historical comparison is no longer current.'
                : modifiedDocWarning
                  ? 'One or both documents changed after this comparison was generated. Retry to update.'
                  : 'This comparison is outdated.'}
            </p>
            {!deletedDocWarning && (
              <button
                type="button"
                className="summary-action-btn summary-action-primary"
                disabled={submitting}
                onClick={() => retryComparison(activeDetail.id)}
              >
                Regenerate comparison
              </button>
            )}
          </div>
        )}

        {activeDetail?.status === 'ready' && (
          <div className="compare-results">
            <section className="summary-card">
              <span className="section-label">1. Comparison overview</span>
              <h2 className="compare-pair-heading">
                {activeDetail.leftFilename} vs {activeDetail.rightFilename}
              </h2>
              <p>{activeDetail.overview}</p>
            </section>

            <section className="summary-card">
              <span className="section-label">2. Important changes</span>
              {activeDetail.importantChanges.length === 0 ? (
                <p className="muted">No major verified changes identified.</p>
              ) : (
                <div className="compare-list">
                  {activeDetail.importantChanges.map((change, idx) => (
                    <article key={idx} className="compare-item">
                      <div className="compare-item-head">
                        <h3>{change.title}</h3>
                        <span className="compare-category">{change.category}</span>
                      </div>
                      <p>{change.description}</p>
                      <p className="compare-impact"><strong>Impact:</strong> {change.impact}</p>
                      <CitationPills label="Doc A" citations={change.leftEvidence} onOpen={setCitationSource} />
                      <CitationPills label="Doc B" citations={change.rightEvidence} onOpen={setCitationSource} />
                    </article>
                  ))}
                </div>
              )}
            </section>

            <div className="compare-two-col">
              <section className="summary-card">
                <span className="section-label">3. Added (in {activeDetail.rightFilename})</span>
                {activeDetail.added.length === 0 ? (
                  <p className="muted">No verified additions identified.</p>
                ) : (
                  <div className="compare-list">
                    {activeDetail.added.map((a, idx) => (
                      <article key={idx} className="compare-item compare-item-added">
                        <h3>{a.item}</h3>
                        <p>{a.description}</p>
                        <CitationPills label="Doc B" citations={a.rightEvidence} onOpen={setCitationSource} />
                      </article>
                    ))}
                  </div>
                )}
              </section>

              <section className="summary-card">
                <span className="section-label">4. Removed (from {activeDetail.leftFilename})</span>
                {activeDetail.removed.length === 0 ? (
                  <p className="muted">No verified removals identified.</p>
                ) : (
                  <div className="compare-list">
                    {activeDetail.removed.map((r, idx) => (
                      <article key={idx} className="compare-item compare-item-removed">
                        <h3>{r.item}</h3>
                        <p>{r.description}</p>
                        <CitationPills label="Doc A" citations={r.leftEvidence} onOpen={setCitationSource} />
                      </article>
                    ))}
                  </div>
                )}
              </section>
            </div>

            <section className="summary-card">
              <span className="section-label">5. Modified information</span>
              {activeDetail.modified.length === 0 ? (
                <p className="muted">No verified modifications identified.</p>
              ) : (
                <div className="compare-list">
                  {activeDetail.modified.map((m, idx) => (
                    <article key={idx} className="compare-item">
                      <h3>{m.topic}</h3>
                      <div className="compare-diff-grid">
                        <div className="compare-diff-cell">
                          <span className="compare-diff-label">Doc A: {activeDetail.leftFilename}</span>
                          <p>{m.leftValue}</p>
                          <CitationPills label="Evidence" citations={m.leftEvidence} onOpen={setCitationSource} />
                        </div>
                        <div className="compare-diff-cell">
                          <span className="compare-diff-label">Doc B: {activeDetail.rightFilename}</span>
                          <p>{m.rightValue}</p>
                          <CitationPills label="Evidence" citations={m.rightEvidence} onOpen={setCitationSource} />
                        </div>
                      </div>
                      <p className="compare-diff-summary">{m.summary}</p>
                    </article>
                  ))}
                </div>
              )}
            </section>

            <section className="summary-card">
              <span className="section-label">6. Supporting evidence ({activeDetail.supportingEvidence.length})</span>
              <CitationPills label="Sources" citations={activeDetail.supportingEvidence} onOpen={setCitationSource} />
            </section>

            <section className="summary-card">
              <span className="section-label">7. Limitations &amp; uncertain findings</span>
              {activeDetail.limitations.length === 0 ? (
                <p className="muted">No limitations reported.</p>
              ) : (
                <ul className="summary-list">
                  {activeDetail.limitations.map((lim, idx) => (
                    <li key={idx}>{lim}</li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        )}
      </section>

      {citationSource && (
        <DocumentPreview
          doc={{ id: citationSource.documentId, filename: citationSource.filename }}
          highlightTarget={{
            chunkId: citationSource.chunkId,
            pageNumber: citationSource.pageNumber,
            snippet: citationSource.snippet,
          }}
          onClose={() => setCitationSource(null)}
        />
      )}
    </div>
  )
}
