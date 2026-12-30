import { useCallback, useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { api, ApiError } from '../api/client'
import { DocumentPreview } from '../components/DocumentPreview'
import type { DocumentSummary } from '../components/DocumentRow'
import { IconAlert, IconTrash } from '../components/Icon'
import type { SourceRef } from '../components/SourceChips'
import { useToast } from '../components/Toast'

type ReportTemplate = 'executive' | 'analysis' | 'compliance' | 'custom'

type ReportSummary = {
  id: string
  title: string
  template: ReportTemplate
  focus: string | null
  documentIds: string[]
  documentCount: number
  status: 'processing' | 'ready' | 'stale' | 'error'
  error: string | null
  generatedAt: string | null
  createdAt: string
}

type ReportFinding = { finding: string; detail: string; citations: SourceRef[] }
type ReportObservation = { observation: string; detail: string; citations: SourceRef[] }
type ReportSection = { heading: string; content: string; citations: SourceRef[] }

type ReportDetail = ReportSummary & {
  stale: boolean
  documentStatuses: Array<{ documentId: string; filename: string; status: 'current' | 'modified' | 'deleted' }>
  executiveSummary: string
  keyFindings: ReportFinding[]
  observations: ReportObservation[]
  sections: ReportSection[]
  sources: SourceRef[]
  limitations: string[]
}

const MAX_REPORT_DOCUMENTS = 5

function formatCitationPage(c: SourceRef): string {
  if (typeof c.pageNumber !== 'number') return 'Page unavailable'
  if (typeof c.pageEnd === 'number' && c.pageEnd !== c.pageNumber) {
    return `p. ${c.pageNumber}–${c.pageEnd}`
  }
  return `p. ${c.pageNumber}`
}

function ReportCitations({
  citations,
  onOpen,
  printable = false,
}: {
  citations: SourceRef[]
  onOpen?: (source: SourceRef) => void
  printable?: boolean
}) {
  if (citations.length === 0) return null
  if (printable) {
    return (
      <p className="report-print-citations">
        Sources: {citations.map((c) => `${c.filename} (${formatCitationPage(c)})`).join('; ')}
      </p>
    )
  }
  return (
    <div className="compare-citations">
      {citations.map((c, idx) => (
        <button
          key={`${c.chunkId}-${idx}`}
          type="button"
          className="source-chip compare-citation-chip"
          onClick={() => onOpen?.(c)}
          title={`View passage in ${c.filename}`}
        >
          <span className="source-chip-name">{c.filename}</span>
          {typeof c.pageNumber === 'number' && (
            <span className="source-chip-page">{formatCitationPage(c)}</span>
          )}
        </button>
      ))}
    </div>
  )
}

function ReportContentBody({
  report,
  onOpenSource,
  printable = false,
}: {
  report: ReportDetail
  onOpenSource?: (source: SourceRef) => void
  printable?: boolean
}) {
  return (
    <div className={printable ? 'report-print-body' : 'compare-results'}>
      <section className={printable ? 'report-section' : 'summary-card report-section'}>
        <span className="section-label">Executive summary</span>
        <h2 className={printable ? 'report-print-heading' : 'compare-pair-heading'}>{report.title}</h2>
        <p className="summary-detailed">{report.executiveSummary}</p>
      </section>

      <section className={printable ? 'report-section' : 'summary-card report-section'}>
        <h3 className="report-print-heading">Key findings</h3>
        {report.keyFindings.length === 0 ? (
          <p className="muted">No verified key findings identified.</p>
        ) : (
          <div className="compare-list">
            {report.keyFindings.map((item, idx) => (
              <article key={idx} className="compare-item report-finding-card">
                <h4>{item.finding}</h4>
                <p>{item.detail}</p>
                <ReportCitations citations={item.citations} onOpen={onOpenSource} printable={printable} />
              </article>
            ))}
          </div>
        )}
      </section>

      <section className={printable ? 'report-section' : 'summary-card report-section'}>
        <h3 className="report-print-heading">Important observations</h3>
        {report.observations.length === 0 ? (
          <p className="muted">No verified observations identified.</p>
        ) : (
          <div className="compare-list">
            {report.observations.map((item, idx) => (
              <article key={idx} className="compare-item report-observation-card">
                <h4>{item.observation}</h4>
                <p>{item.detail}</p>
                <ReportCitations citations={item.citations} onOpen={onOpenSource} printable={printable} />
              </article>
            ))}
          </div>
        )}
      </section>

      {report.sections.length > 0 && (
        <section className={printable ? 'report-section' : 'summary-card report-section'}>
          <h3 className="report-print-heading">Detailed sections</h3>
          <div className="compare-list">
            {report.sections.map((section, idx) => (
              <article key={idx} className="report-detailed-section">
                <h4 className="report-print-heading">{section.heading}</h4>
                <p className="summary-detailed">{section.content}</p>
                <ReportCitations citations={section.citations} onOpen={onOpenSource} printable={printable} />
              </article>
            ))}
          </div>
        </section>
      )}

      {report.sources.length > 0 && (
        <section className={printable ? 'report-section' : 'summary-card report-section'}>
          <h3 className="report-print-heading">Source references ({report.sources.length})</h3>
          <ReportCitations citations={report.sources} onOpen={onOpenSource} printable={printable} />
        </section>
      )}

      {report.limitations.length > 0 && (
        <section className={printable ? 'report-section' : 'summary-card report-section'}>
          <h3 className="report-print-heading">Limitations &amp; notes</h3>
          <ul className="summary-list">
            {report.limitations.map((lim, idx) => (
              <li key={idx}>{lim}</li>
            ))}
          </ul>
        </section>
      )}
    </div>
  )
}

export function ReportsPage() {
  const { notify } = useToast()
  const [documents, setDocuments] = useState<DocumentSummary[] | null>(null)
  const [history, setHistory] = useState<ReportSummary[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [activeDetail, setActiveDetail] = useState<ReportDetail | null>(null)
  const [title, setTitle] = useState('')
  const [template, setTemplate] = useState<ReportTemplate>('executive')
  const [focus, setFocus] = useState('')
  const [selectedDocIds, setSelectedDocIds] = useState<string[]>([])
  const [submitting, setSubmitting] = useState(false)
  const [loadingHistory, setLoadingHistory] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [citationSource, setCitationSource] = useState<SourceRef | null>(null)
  const [printingReport, setPrintingReport] = useState<ReportDetail | null>(null)

  const readyDocs = (documents ?? []).filter((d) => d.status === 'ready')

  const loadHistory = useCallback(async () => {
    try {
      const list = (await api.get('/api/reports')) as ReportSummary[]
      setHistory(list)
    } catch {
      setError('Could not load report history.')
    } finally {
      setLoadingHistory(false)
    }
  }, [])

  const loadDetail = useCallback(async (id: string) => {
    try {
      const detail = (await api.get(`/api/reports/${id}`)) as ReportDetail
      setActiveDetail(detail)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load report.')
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

  useEffect(() => {
    if (!printingReport) return
    const handleAfterPrint = () => {
      setPrintingReport(null)
    }
    window.addEventListener('afterprint', handleAfterPrint)
    const raf = window.requestAnimationFrame(() => {
      window.print()
    })
    return () => {
      window.cancelAnimationFrame(raf)
      window.removeEventListener('afterprint', handleAfterPrint)
    }
  }, [printingReport])

  function toggleDoc(docId: string) {
    setSelectedDocIds((prev) => {
      if (prev.includes(docId)) return prev.filter((id) => id !== docId)
      if (prev.length >= MAX_REPORT_DOCUMENTS) return prev
      return [...prev, docId]
    })
  }

  async function handleGenerate(e: React.FormEvent) {
    e.preventDefault()
    if (!title.trim()) {
      setError('Please enter a report title.')
      return
    }
    if (selectedDocIds.length === 0) {
      setError('Please select at least one ready document.')
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      const created = (await api.post('/api/reports', {
        title: title.trim(),
        template,
        focus: focus.trim() || undefined,
        documentIds: selectedDocIds,
      })) as ReportSummary
      setActiveId(created.id)
      await loadHistory()
      await loadDetail(created.id)
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 429)) {
        setError(err instanceof Error ? err.message : 'Could not start report generation.')
      }
    } finally {
      setSubmitting(false)
    }
  }

  async function handleRetry(id: string) {
    setSubmitting(true)
    setError(null)
    try {
      await api.post(`/api/reports/${id}/retry`, {})
      await loadDetail(id)
      await loadHistory()
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 429)) {
        setError(err instanceof Error ? err.message : 'Could not retry report generation.')
      }
    } finally {
      setSubmitting(false)
    }
  }

  async function handleDelete(id: string) {
    if (!confirm('Delete this report?')) return
    try {
      await api.del(`/api/reports/${id}`)
      if (activeId === id) {
        setActiveId(null)
        setActiveDetail(null)
      }
      await loadHistory()
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not delete report.')
    }
  }

  const hasDeletedSource = activeDetail?.documentStatuses.some((s) => s.status === 'deleted') ?? false
  const hasModifiedSource = activeDetail?.documentStatuses.some((s) => s.status === 'modified') ?? false

  return (
    <div className="compare-shell reports-shell">
      <aside className="compare-sidebar">
        <div className="sidebar-heading">
          <span className="section-label">Report history</span>
          <span className="sidebar-count">{history.length} saved</span>
        </div>

        {loadingHistory ? (
          <div className="conversation-skeleton" aria-hidden="true">
            <span className="skeleton skeleton-line" />
            <span className="skeleton skeleton-line" />
          </div>
        ) : history.length === 0 ? (
          <p className="muted compare-history-empty">No reports yet. Generate one from your documents.</p>
        ) : (
          <ul className="compare-history-list">
            {history.map((item) => (
              <li key={item.id} className="compare-history-row">
                <button
                  type="button"
                  className={`compare-history-item${activeId === item.id ? ' active' : ''}`}
                  onClick={() => setActiveId(item.id)}
                >
                  <span className="compare-history-title">{item.title}</span>
                  <span className={`compare-status-badge status-${item.status === 'ready' ? 'ready' : item.status === 'processing' ? 'processing' : 'error'}`}>
                    {item.status} · {item.template}
                  </span>
                </button>
                <button
                  type="button"
                  className="icon-button"
                  aria-label={`Delete report ${item.title}`}
                  onClick={() => handleDelete(item.id)}
                >
                  <IconTrash />
                </button>
              </li>
            ))}
          </ul>
        )}
      </aside>

      <section className="compare-main">
        <header className="page-header compare-header reports-header">
          <div>
            <span className="section-label">Structured intelligence</span>
            <h1>AI Report Generator</h1>
            <p className="muted">
              Generate grounded reports from 1 to {MAX_REPORT_DOCUMENTS} ready documents with verifiable citations.
            </p>
          </div>
          {activeDetail?.status === 'ready' && (
            <button
              type="button"
              className="summary-action-btn summary-action-primary no-print"
              onClick={() => setPrintingReport(activeDetail)}
            >
              Export PDF
            </button>
          )}
        </header>

        <form className="report-builder" onSubmit={handleGenerate}>
          <div className="report-builder-row">
            <label>
              <span>Report title</span>
              <input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g., Q4 Policy Compliance Review"
                maxLength={140}
                required
              />
            </label>
            <label>
              <span>Template</span>
              <select
                value={template}
                onChange={(e) => setTemplate(e.target.value as ReportTemplate)}
              >
                <option value="executive">Executive Summary</option>
                <option value="analysis">Analytical Report</option>
                <option value="compliance">Compliance Review</option>
                <option value="custom">Custom Focus</option>
              </select>
            </label>
            <label>
              <span>Focus (optional)</span>
              <input
                value={focus}
                onChange={(e) => setFocus(e.target.value)}
                placeholder="e.g., deadlines, risk areas, warranty"
                maxLength={240}
              />
            </label>
          </div>

          <div className="report-doc-picker">
            <span className="selected-docs-label">
              Select source documents ({selectedDocIds.length} of {MAX_REPORT_DOCUMENTS})
            </span>
            {readyDocs.length === 0 ? (
              <p className="muted">Upload and process at least one document before generating a report.</p>
            ) : (
              <div className="report-doc-grid">
                {readyDocs.map((doc) => {
                  const checked = selectedDocIds.includes(doc.id)
                  const disabled = !checked && selectedDocIds.length >= MAX_REPORT_DOCUMENTS
                  return (
                    <label
                      key={doc.id}
                      className={`report-doc-option${checked ? ' selected' : ''}${disabled ? ' disabled' : ''}`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={disabled}
                        onChange={() => toggleDoc(doc.id)}
                      />
                      <span title={doc.filename}>{doc.filename}</span>
                    </label>
                  )
                })}
              </div>
            )}
          </div>

          <div className="report-builder-actions">
            <button
              type="submit"
              className="summary-action-btn summary-action-primary"
              disabled={submitting || !title.trim() || selectedDocIds.length === 0}
            >
              {submitting ? 'Starting…' : 'Generate report'}
            </button>
          </div>
        </form>

        {error && (
          <p className="field-error" role="alert">
            <IconAlert />
            {error}
          </p>
        )}

        {activeDetail?.status === 'processing' && (
          <div className="summary-processing-state" role="status">
            <span className="status-dot" aria-hidden="true" />
            <div>
              <strong>Generating “{activeDetail.title}”…</strong>
              <p className="muted">Synthesizing grounded findings and verifying source citations.</p>
            </div>
          </div>
        )}

        {activeDetail?.status === 'error' && (
          <div className="summary-error-state">
            <p className="field-error preview-error" role="alert">
              <IconAlert />
              {activeDetail.error ?? 'Report generation failed.'}
            </p>
            <button
              type="button"
              className="summary-action-btn summary-action-primary"
              disabled={submitting}
              onClick={() => handleRetry(activeDetail.id)}
            >
              Retry report
            </button>
          </div>
        )}

        {activeDetail?.status === 'stale' && (
          <div className="summary-stale-state">
            <p className="preview-warning" role="alert">
              <IconAlert />
              {hasDeletedSource
                ? 'One or more source documents were deleted. This historical report is no longer current.'
                : hasModifiedSource
                  ? 'One or more source documents changed after this report was generated. Regenerate to update.'
                  : 'This report is outdated.'}
            </p>
            {!hasDeletedSource && (
              <button
                type="button"
                className="summary-action-btn summary-action-primary"
                disabled={submitting}
                onClick={() => handleRetry(activeDetail.id)}
              >
                Regenerate report
              </button>
            )}
          </div>
        )}

        {activeDetail?.status === 'ready' && (
          <ReportContentBody report={activeDetail} onOpenSource={setCitationSource} />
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

      {printingReport &&
        createPortal(
          <div className="report-print-root" aria-hidden="true">
            <header className="report-print-header">
              <h1>{printingReport.title}</h1>
              <p>
                Template: {printingReport.template} · Documents: {printingReport.documentCount}
                {printingReport.generatedAt
                  ? ` · Generated ${new Date(printingReport.generatedAt).toLocaleString()}`
                  : ''}
              </p>
            </header>
            <ReportContentBody report={printingReport} printable />
          </div>,
          document.body,
        )}
    </div>
  )
}
