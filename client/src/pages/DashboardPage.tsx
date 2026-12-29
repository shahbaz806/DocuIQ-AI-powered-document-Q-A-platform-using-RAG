import { useCallback, useEffect, useState } from 'react'
import { api } from '../api/client'
import { DocumentPreview } from '../components/DocumentPreview'
import { DocumentRow, type DocumentSummary } from '../components/DocumentRow'
import { DocumentSummaryModal } from '../components/DocumentSummaryModal'
import { IconAlert } from '../components/Icon'

type StatusCounts = { total: number; ready: number; processing: number; error: number }

type DashboardData = {
  period: { days: number | null; label: string; cutoff: string | null }
  inventory: StatusCounts
  documentsInPeriod: StatusCounts
  conversations: { total: number }
  questions: { total: number }
  queryStats: {
    totalLogged: number
    avgLatencyMs: number | null
    grounded: number
    ungrounded: number
    rateLimited: number
    errors: number
    successRate: number | null
  }
  topics: Array<{ term: string; count: number }>
  topCitedDocuments: Array<{ documentId: string; filename: string; citationCount: number }>
  unavailableCitationsCount: number
  recentActivity: Array<{
    type: 'document' | 'conversation' | 'summary' | 'comparison'
    id: string
    title: string
    status: string
    timestamp: string
  }>
  documents: {
    items: Array<DocumentSummary & { mimeType: string }>
    total: number
    page: number
    limit: number
    totalPages: number
  }
}

function formatLatency(ms: number | null): string {
  if (ms === null) return '—'
  if (ms < 1000) return `${ms} ms`
  return `${(ms / 1000).toFixed(2)} s`
}

function formatPercent(rate: number | null): string {
  if (rate === null) return '—'
  return `${Math.round(rate * 100)}%`
}

function formatRelativeDate(iso: string): string {
  const date = new Date(iso)
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

export function DashboardPage() {
  const [data, setData] = useState<DashboardData | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [days, setDays] = useState<string>('30')
  const [search, setSearch] = useState('')
  const [appliedSearch, setAppliedSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState<'all' | 'ready' | 'processing' | 'error'>('all')
  const [typeFilter, setTypeFilter] = useState<'all' | 'pdf' | 'docx' | 'txt'>('all')
  const [page, setPage] = useState(1)
  const [previewDoc, setPreviewDoc] = useState<DocumentSummary | null>(null)
  const [summaryDoc, setSummaryDoc] = useState<DocumentSummary | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const params = new URLSearchParams()
      if (days !== 'all') params.set('days', days)
      if (appliedSearch) params.set('q', appliedSearch)
      if (statusFilter !== 'all') params.set('status', statusFilter)
      if (typeFilter !== 'all') params.set('type', typeFilter)
      params.set('page', String(page))
      params.set('limit', '10')

      const res = (await api.get(`/api/dashboard?${params.toString()}`)) as DashboardData
      setData(res)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load dashboard.')
    } finally {
      setLoading(false)
    }
  }, [days, appliedSearch, statusFilter, typeFilter, page])

  useEffect(() => {
    void load()
  }, [load])

  const maxCitation = Math.max(...(data?.topCitedDocuments.map((d) => d.citationCount) ?? [0]), 1)
  const maxOutcome = Math.max(data?.queryStats.totalLogged ?? 0, 1)

  const outcomeRows = data
    ? [
        { label: 'Grounded', value: data.queryStats.grounded, cls: 'bar-ready' },
        { label: 'No context', value: data.queryStats.ungrounded, cls: 'bar-muted' },
        { label: 'Rate limited', value: data.queryStats.rateLimited, cls: 'bar-warn' },
        { label: 'Error', value: data.queryStats.errors, cls: 'bar-error' },
      ]
    : []

  return (
    <div className="page dashboard-page">
      <header className="page-header dashboard-header">
        <div>
          <span className="section-label">Workspace overview</span>
          <h1>Document Intelligence Dashboard</h1>
          <p className="muted">
            Real-time statistics computed strictly from your authorized workspace records.
          </p>
        </div>
        <div className="dashboard-period-controls">
          <label className="dashboard-inline-label">
            <span>Period</span>
            <select
              value={days}
              onChange={(e) => {
                setDays(e.target.value)
                setPage(1)
              }}
            >
              <option value="7">Last 7 days</option>
              <option value="30">Last 30 days</option>
              <option value="90">Last 90 days</option>
              <option value="all">All time</option>
            </select>
          </label>
          <button type="button" className="summary-action-btn" onClick={() => void load()} disabled={loading}>
            Refresh
          </button>
        </div>
      </header>

      {error && (
        <div className="dashboard-error-banner" role="alert">
          <p className="field-error">
            <IconAlert />
            {error}
          </p>
          <button type="button" className="summary-action-btn" onClick={() => void load()}>
            Retry
          </button>
        </div>
      )}

      {loading && !data ? (
        <div className="dashboard-kpi-grid" aria-hidden="true">
          {Array.from({ length: 6 }).map((_, i) => (
            <div className="dashboard-kpi-card" key={i}>
              <span className="skeleton skeleton-line" />
              <span className="skeleton skeleton-line" />
            </div>
          ))}
        </div>
      ) : data && (
        <>
          <section className="dashboard-kpi-grid" aria-label="Workspace metrics">
            <article className="dashboard-kpi-card">
              <span className="dashboard-kpi-label">All-time documents</span>
              <strong className="dashboard-kpi-value">{data.inventory.total}</strong>
              <span className="dashboard-kpi-sub">
                {data.inventory.ready} ready · {data.inventory.processing} processing · {data.inventory.error} failed
              </span>
            </article>
            <article className="dashboard-kpi-card">
              <span className="dashboard-kpi-label">Uploaded ({data.period.label})</span>
              <strong className="dashboard-kpi-value">{data.documentsInPeriod.total}</strong>
              <span className="dashboard-kpi-sub">
                {data.documentsInPeriod.ready} ready · {data.documentsInPeriod.error} failed
              </span>
            </article>
            <article className="dashboard-kpi-card">
              <span className="dashboard-kpi-label">Questions ({data.period.label})</span>
              <strong className="dashboard-kpi-value">{data.questions.total}</strong>
              <span className="dashboard-kpi-sub">{data.conversations.total} conversations</span>
            </article>
            <article className="dashboard-kpi-card">
              <span className="dashboard-kpi-label">Avg query latency</span>
              <strong className="dashboard-kpi-value">{formatLatency(data.queryStats.avgLatencyMs)}</strong>
              <span className="dashboard-kpi-sub">
                {data.queryStats.totalLogged > 0
                  ? `${data.queryStats.totalLogged} logged queries`
                  : 'No query telemetry yet'}
              </span>
            </article>
            <article className="dashboard-kpi-card">
              <span className="dashboard-kpi-label">Grounded answer rate</span>
              <strong className="dashboard-kpi-value">{formatPercent(data.queryStats.successRate)}</strong>
              <span className="dashboard-kpi-sub">
                {data.queryStats.totalLogged > 0
                  ? `${data.queryStats.grounded} of ${data.queryStats.totalLogged} queries`
                  : 'Recorded after F06 queries'}
              </span>
            </article>
            <article className="dashboard-kpi-card">
              <span className="dashboard-kpi-label">Failed documents (All-time)</span>
              <strong className="dashboard-kpi-value">{data.inventory.error}</strong>
              <span className="dashboard-kpi-sub">Current workspace status</span>
            </article>
          </section>

          <div className="dashboard-two-col">
            <section className="summary-card">
              <span className="section-label">Query outcomes ({data.period.label})</span>
              {data.queryStats.totalLogged === 0 ? (
                <p className="muted dashboard-empty">No query telemetry recorded in this period yet.</p>
              ) : (
                <div className="dashboard-bars">
                  {outcomeRows.map((row) => (
                    <div key={row.label} className="dashboard-bar-row">
                      <span className="dashboard-bar-label">{row.label}</span>
                      <div className="dashboard-bar-track">
                        <div
                          className={`dashboard-bar-fill ${row.cls}`}
                          style={{ width: `${Math.round((row.value / maxOutcome) * 100)}%` }}
                        />
                      </div>
                      <span className="dashboard-bar-value">{row.value}</span>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="summary-card">
              <span className="section-label">Top cited documents ({data.period.label})</span>
              {data.topCitedDocuments.length === 0 ? (
                <p className="muted dashboard-empty">No citations recorded in this period yet.</p>
              ) : (
                <div className="dashboard-bars">
                  {data.topCitedDocuments.map((doc) => (
                    <div key={doc.documentId} className="dashboard-bar-row">
                      <span className="dashboard-bar-label" title={doc.filename}>{doc.filename}</span>
                      <div className="dashboard-bar-track">
                        <div
                          className="dashboard-bar-fill bar-accent"
                          style={{ width: `${Math.round((doc.citationCount / maxCitation) * 100)}%` }}
                        />
                      </div>
                      <span className="dashboard-bar-value">{doc.citationCount}</span>
                    </div>
                  ))}
                </div>
              )}
              {data.unavailableCitationsCount > 0 && (
                <p className="muted dashboard-footnote">
                  {data.unavailableCitationsCount} citation(s) reference unavailable documents.
                </p>
              )}
            </section>
          </div>

          <div className="dashboard-two-col">
            <section className="summary-card">
              <span className="section-label">Frequently discussed topics ({data.period.label})</span>
              <p className="muted dashboard-subnote">Based on frequent keywords in your questions.</p>
              {data.topics.length === 0 ? (
                <p className="muted dashboard-empty">Ask questions in chat to see recurring topics.</p>
              ) : (
                <div className="dashboard-topic-list">
                  {data.topics.map((t) => (
                    <span key={t.term} className="dashboard-topic-pill">
                      <span>{t.term}</span>
                      <strong>{t.count}</strong>
                    </span>
                  ))}
                </div>
              )}
            </section>

            <section className="summary-card">
              <span className="section-label">Recent activity ({data.period.label})</span>
              {data.recentActivity.length === 0 ? (
                <p className="muted dashboard-empty">No activity recorded in this period.</p>
              ) : (
                <ul className="dashboard-activity-list">
                  {data.recentActivity.map((item) => (
                    <li key={`${item.type}-${item.id}`} className="dashboard-activity-row">
                      <span className="dashboard-activity-type">{item.type}</span>
                      <span className="dashboard-activity-title" title={item.title}>{item.title}</span>
                      <span className="dashboard-activity-time">{formatRelativeDate(item.timestamp)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>

          <section className="summary-card">
            <div className="dashboard-docs-head">
              <div>
                <span className="section-label">Workspace documents ({data.period.label})</span>
                <p className="muted dashboard-subnote">
                  {data.documents.total} matching document{data.documents.total === 1 ? '' : 's'}.
                </p>
              </div>
              <form
                className="dashboard-filters"
                onSubmit={(e) => {
                  e.preventDefault()
                  setAppliedSearch(search.trim())
                  setPage(1)
                }}
              >
                <input
                  type="search"
                  placeholder="Search filename…"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  aria-label="Search documents by filename"
                />
                <select
                  value={statusFilter}
                  onChange={(e) => {
                    setStatusFilter(e.target.value as 'all' | 'ready' | 'processing' | 'error')
                    setPage(1)
                  }}
                  aria-label="Filter by status"
                >
                  <option value="all">All statuses</option>
                  <option value="ready">Ready</option>
                  <option value="processing">Processing</option>
                  <option value="error">Failed</option>
                </select>
                <select
                  value={typeFilter}
                  onChange={(e) => {
                    setTypeFilter(e.target.value as 'all' | 'pdf' | 'docx' | 'txt')
                    setPage(1)
                  }}
                  aria-label="Filter by file type"
                >
                  <option value="all">All types</option>
                  <option value="pdf">PDF</option>
                  <option value="docx">DOCX</option>
                  <option value="txt">TXT</option>
                </select>
                <button type="submit" className="summary-action-btn">Apply</button>
              </form>
            </div>

            {data.documents.items.length === 0 ? (
              <p className="muted dashboard-empty">No documents match the current filters.</p>
            ) : (
              <div className="doc-list">
                {data.documents.items.map((doc) => (
                  <DocumentRow
                    key={doc.id}
                    doc={doc}
                    onPreview={setPreviewDoc}
                    onSummary={setSummaryDoc}
                  />
                ))}
              </div>
            )}

            {data.documents.totalPages > 1 && (
              <div className="dashboard-pagination">
                <button
                  type="button"
                  className="summary-action-btn"
                  disabled={page <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  Previous
                </button>
                <span className="muted">
                  Page {data.documents.page} of {data.documents.totalPages}
                </span>
                <button
                  type="button"
                  className="summary-action-btn"
                  disabled={page >= data.documents.totalPages}
                  onClick={() => setPage((p) => p + 1)}
                >
                  Next
                </button>
              </div>
            )}
          </section>
        </>
      )}

      {previewDoc && <DocumentPreview doc={previewDoc} onClose={() => setPreviewDoc(null)} />}
      {summaryDoc && <DocumentSummaryModal key={summaryDoc.id} doc={summaryDoc} onClose={() => setSummaryDoc(null)} />}
    </div>
  )
}
