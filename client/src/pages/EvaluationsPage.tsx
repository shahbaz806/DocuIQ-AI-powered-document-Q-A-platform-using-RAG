import { useCallback, useEffect, useState } from 'react'
import { api, ApiError } from '../api/client'
import type { DocumentSummary } from '../components/DocumentRow'
import { IconAlert, IconTrash } from '../components/Icon'
import { useToast } from '../components/Toast'

type EvalItem = {
  itemId?: string
  question: string
  expectedAnswer: string | null
  expectedDocumentIds: string[]
  expectedChunkIds: string[]
}

type EvalDataset = {
  id: string
  name: string
  description: string
  corpusDocumentIds: string[]
  version: number
  itemCount: number
  items: EvalItem[]
  createdAt: string
}

type EvalMetrics = {
  totalItems: number
  completedItems: number
  failedItems: number
  avgRecallAtK: number | null
  avgPrecisionAtK: number | null
  avgCitationCorrectness: number | null
  avgGroundedness: number | null
  groundednessMethod: 'heuristic' | 'llm_judge' | 'none'
  avgRetrievalLatencyMs: number | null
  avgGenerationLatencyMs: number | null
  avgTotalLatencyMs: number | null
}

type EvalRunSummary = {
  id: string
  datasetId: string | null
  datasetName: string
  datasetVersion: number
  snapshotHash: string
  config: {
    mode: 'hybrid' | 'vector' | 'keyword'
    topK: number
    rerank: 'heuristic' | 'llm' | 'none'
    groundednessMethod: 'heuristic' | 'llm_judge' | 'none'
    runAnswerGeneration: boolean
    corpusDocumentIds: string[]
  }
  status: 'processing' | 'ready' | 'error'
  error: string | null
  metrics: EvalMetrics
  createdAt: string
}

type EvalResultItem = {
  itemId: string
  question: string
  status: 'ok' | 'failed'
  error: string | null
  recallAtK: number | null
  precisionAtK: number | null
  citationCorrectness: number | null
  groundedness: number | null
  groundednessMethod: 'heuristic' | 'llm_judge' | 'none'
  groundednessError: string | null
  groundednessRationale: string | null
  retrievalLatencyMs: number | null
  generationLatencyMs: number | null
  totalLatencyMs: number | null
  answerPreview: string | null
  sourceCount: number
}

type EvalRunDetail = EvalRunSummary & {
  stale: boolean
  documentStatuses: Array<{ documentId: string; filename: string; status: 'current' | 'modified' | 'deleted' }>
  results: EvalResultItem[]
}

type RunComparisonResponse = {
  left: EvalRunSummary
  right: EvalRunSummary
  comparison: {
    sameSnapshot: boolean
    sameCorpus: boolean
    retrievalCompatible: boolean
    citationCompatible: boolean
    groundednessCompatible: boolean
    generationLatencyCompatible: boolean
    deltas: {
      avgRecallAtK: number | null
      avgPrecisionAtK: number | null
      avgCitationCorrectness: number | null
      avgGroundedness: number | null
      avgRetrievalLatencyMs: number | null
      avgGenerationLatencyMs: number | null
    }
  }
}

const MAX_EVAL_ITEMS = 20

function formatMetric(value: number | null | undefined, emptyLabel = 'N/A'): string {
  if (typeof value !== 'number') return emptyLabel
  return `${(value * 100).toFixed(1)}%`
}

function formatLatency(value: number | null | undefined): string {
  if (typeof value !== 'number') return 'N/A'
  if (value < 1000) return `${value} ms`
  return `${(value / 1000).toFixed(2)} s`
}

function formatDelta(value: number | null | undefined, isMs = false): string {
  if (typeof value !== 'number') return 'N/A'
  const sign = value > 0 ? '+' : ''
  return isMs ? `${sign}${value} ms` : `${sign}${(value * 100).toFixed(1)}%`
}

function groundednessLabel(method: 'heuristic' | 'llm_judge' | 'none'): string {
  if (method === 'heuristic') return 'Estimated (heuristic token overlap — not factual verification)'
  if (method === 'llm_judge') return 'Estimated (LLM-as-judge — not human-verified truth)'
  return 'Disabled'
}

export function EvaluationsPage() {
  const { notify } = useToast()
  const [tab, setTab] = useState<'datasets' | 'run' | 'results'>('datasets')
  const [documents, setDocuments] = useState<DocumentSummary[]>([])
  const [datasets, setDatasets] = useState<EvalDataset[]>([])
  const [runs, setRuns] = useState<EvalRunSummary[]>([])
  const [activeRun, setActiveRun] = useState<EvalRunDetail | null>(null)
  const [compareLeftId, setCompareLeftId] = useState('')
  const [compareRightId, setCompareRightId] = useState('')
  const [comparison, setComparison] = useState<RunComparisonResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  // Dataset builder state
  const [dsName, setDsName] = useState('')
  const [dsDesc, setDsDesc] = useState('')
  const [dsCorpusIds, setDsCorpusIds] = useState<string[]>([])
  const [newQuestion, setNewQuestion] = useState('')
  const [newExpectedAnswer, setNewExpectedAnswer] = useState('')
  const [newExpectedDocIds, setNewExpectedDocIds] = useState<string[]>([])
  const [newExpectedChunkIds, setNewExpectedChunkIds] = useState('')
  const [draftItems, setDraftItems] = useState<EvalItem[]>([])

  // Run launcher state
  const [runDatasetId, setRunDatasetId] = useState('')
  const [runMode, setRunMode] = useState<'hybrid' | 'vector' | 'keyword'>('hybrid')
  const [runTopK, setRunTopK] = useState(5)
  const [runRerank, setRunRerank] = useState<'heuristic' | 'llm' | 'none'>('heuristic')
  const [runJudge, setRunJudge] = useState<'heuristic' | 'llm_judge' | 'none'>('heuristic')
  const [runAnswerGen, setRunAnswerGen] = useState(true)

  const readyDocs = documents.filter((d) => d.status === 'ready')

  const refreshAll = useCallback(async () => {
    try {
      const [docs, dsList, runList] = await Promise.all([
        api.get('/api/documents') as Promise<DocumentSummary[]>,
        api.get('/api/evaluations/datasets') as Promise<EvalDataset[]>,
        api.get('/api/evaluations/runs') as Promise<EvalRunSummary[]>,
      ])
      setDocuments(docs)
      setDatasets(dsList)
      setRuns(runList)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load evaluations data.')
    }
  }, [])

  const loadRunDetail = useCallback(async (id: string) => {
    try {
      const detail = (await api.get(`/api/evaluations/runs/${id}`)) as EvalRunDetail
      setActiveRun(detail)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load evaluation run.')
    }
  }, [])

  useEffect(() => {
    void refreshAll()
  }, [refreshAll])

  useEffect(() => {
    if (activeRun?.status !== 'processing') return
    const timer = window.setInterval(() => {
      void loadRunDetail(activeRun.id)
      void refreshAll()
    }, 2000)
    return () => window.clearInterval(timer)
  }, [activeRun?.status, activeRun?.id, loadRunDetail, refreshAll])

  function addDraftItem() {
    const q = newQuestion.trim()
    if (!q) return
    if (draftItems.length >= MAX_EVAL_ITEMS) {
      setError(`Maximum ${MAX_EVAL_ITEMS} questions per dataset.`)
      return
    }
    const chunkIds = newExpectedChunkIds
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean)
    if (chunkIds.length > 0 && newExpectedDocIds.length === 0) {
      setError('Select at least one expected document when providing expected chunk IDs.')
      return
    }
    setDraftItems((prev) => [
      ...prev,
      {
        question: q,
        expectedAnswer: newExpectedAnswer.trim() || null,
        expectedDocumentIds: newExpectedDocIds,
        expectedChunkIds: chunkIds,
      },
    ])
    setNewQuestion('')
    setNewExpectedAnswer('')
    setNewExpectedDocIds([])
    setNewExpectedChunkIds('')
    setError(null)
  }

  async function createDataset(e: React.FormEvent) {
    e.preventDefault()
    if (!dsName.trim()) {
      setError('Dataset name is required.')
      return
    }
    setBusy(true)
    setError(null)
    try {
      const created = (await api.post('/api/evaluations/datasets', {
        name: dsName.trim(),
        description: dsDesc.trim(),
        corpusDocumentIds: dsCorpusIds,
        items: draftItems,
      })) as EvalDataset
      setDsName('')
      setDsDesc('')
      setDsCorpusIds([])
      setDraftItems([])
      setRunDatasetId(created.id)
      await refreshAll()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create dataset.')
    } finally {
      setBusy(false)
    }
  }

  async function deleteDataset(id: string) {
    if (!confirm('Delete this dataset? Historical evaluation runs will be preserved.')) return
    try {
      await api.del(`/api/evaluations/datasets/${id}`)
      if (runDatasetId === id) setRunDatasetId('')
      await refreshAll()
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not delete dataset.')
    }
  }

  async function launchRun(e: React.FormEvent) {
    e.preventDefault()
    if (!runDatasetId) {
      setError('Please select a dataset.')
      return
    }
    setBusy(true)
    setError(null)
    try {
      const created = (await api.post('/api/evaluations/runs', {
        datasetId: runDatasetId,
        mode: runMode,
        topK: runTopK,
        rerank: runRerank,
        groundednessMethod: runAnswerGen ? runJudge : 'none',
        runAnswerGeneration: runAnswerGen,
      })) as EvalRunSummary
      await refreshAll()
      await loadRunDetail(created.id)
      setTab('results')
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 429)) {
        setError(err instanceof Error ? err.message : 'Could not start evaluation run.')
      }
    } finally {
      setBusy(false)
    }
  }

  async function deleteRun(id: string) {
    if (!confirm('Delete this evaluation run?')) return
    try {
      await api.del(`/api/evaluations/runs/${id}`)
      if (activeRun?.id === id) setActiveRun(null)
      await refreshAll()
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not delete evaluation run.')
    }
  }

  async function runCompare() {
    if (!compareLeftId || !compareRightId || compareLeftId === compareRightId) {
      setError('Select two different runs to compare.')
      return
    }
    setError(null)
    try {
      const res = (await api.get(
        `/api/evaluations/runs/compare?leftId=${encodeURIComponent(compareLeftId)}&rightId=${encodeURIComponent(compareRightId)}`,
      )) as RunComparisonResponse
      setComparison(res)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not compare runs.')
    }
  }

  function toggleId(list: string[], id: string, setter: (next: string[]) => void) {
    setter(list.includes(id) ? list.filter((x) => x !== id) : [...list, id])
  }

  return (
    <div className="page eval-page">
      <header className="page-header dashboard-header">
        <div>
          <span className="section-label">Quality measurement</span>
          <h1>RAG Evaluation Dashboard</h1>
          <p className="muted">
            Evaluate retrieval and answer quality using isolated, immutable dataset snapshots. Zero chat traffic pollution.
          </p>
        </div>
        <div className="eval-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'datasets'}
            className={`summary-action-btn${tab === 'datasets' ? ' summary-action-primary' : ''}`}
            onClick={() => setTab('datasets')}
          >
            Datasets ({datasets.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'run'}
            className={`summary-action-btn${tab === 'run' ? ' summary-action-primary' : ''}`}
            onClick={() => setTab('run')}
          >
            Run Evaluation
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'results'}
            className={`summary-action-btn${tab === 'results' ? ' summary-action-primary' : ''}`}
            onClick={() => setTab('results')}
          >
            Results &amp; Compare ({runs.length})
          </button>
        </div>
      </header>

      {error && (
        <p className="field-error preview-error" role="alert">
          <IconAlert />
          {error}
        </p>
      )}

      {tab === 'datasets' && (
        <div className="eval-grid">
          <section className="summary-card">
            <span className="section-label">Create evaluation dataset</span>
            <form className="eval-form" onSubmit={createDataset}>
              <label>
                <span>Dataset name</span>
                <input value={dsName} onChange={(e) => setDsName(e.target.value)} maxLength={120} required placeholder="e.g., Policy QA Benchmark v1" />
              </label>
              <label>
                <span>Description</span>
                <input value={dsDesc} onChange={(e) => setDsDesc(e.target.value)} maxLength={500} placeholder="Optional notes" />
              </label>
              <div>
                <span className="selected-docs-label">Corpus documents (leave empty to snapshot all ready docs at run time)</span>
                <div className="report-doc-grid">
                  {readyDocs.map((doc) => (
                    <label key={doc.id} className={`report-doc-option${dsCorpusIds.includes(doc.id) ? ' selected' : ''}`}>
                      <input type="checkbox" checked={dsCorpusIds.includes(doc.id)} onChange={() => toggleId(dsCorpusIds, doc.id, setDsCorpusIds)} />
                      <span>{doc.filename}</span>
                    </label>
                  ))}
                </div>
              </div>

              <div className="eval-item-builder">
                <span className="section-label">Add question ({draftItems.length}/{MAX_EVAL_ITEMS})</span>
                <input value={newQuestion} onChange={(e) => setNewQuestion(e.target.value)} placeholder="Evaluation question…" maxLength={500} />
                <input value={newExpectedAnswer} onChange={(e) => setNewExpectedAnswer(e.target.value)} placeholder="Expected answer (optional)" maxLength={2000} />
                <div className="report-doc-grid">
                  {readyDocs.map((doc) => (
                    <label key={doc.id} className={`report-doc-option${newExpectedDocIds.includes(doc.id) ? ' selected' : ''}`}>
                      <input type="checkbox" checked={newExpectedDocIds.includes(doc.id)} onChange={() => toggleId(newExpectedDocIds, doc.id, setNewExpectedDocIds)} />
                      <span>Expected: {doc.filename}</span>
                    </label>
                  ))}
                </div>
                <input value={newExpectedChunkIds} onChange={(e) => setNewExpectedChunkIds(e.target.value)} placeholder="Expected chunk IDs (optional, comma-separated)" />
                <button type="button" className="summary-action-btn" onClick={addDraftItem}>Add question</button>
              </div>

              {draftItems.length > 0 && (
                <ul className="summary-list">
                  {draftItems.map((it, idx) => (
                    <li key={idx}>
                      {it.question}{' '}
                      <button type="button" className="selected-docs-clear" onClick={() => setDraftItems((p) => p.filter((_, i) => i !== idx))}>
                        remove
                      </button>
                    </li>
                  ))}
                </ul>
              )}

              <button type="submit" className="summary-action-btn summary-action-primary" disabled={busy || !dsName.trim()}>
                Save dataset
              </button>
            </form>
          </section>

          <section className="summary-card">
            <span className="section-label">Saved datasets</span>
            {datasets.length === 0 ? (
              <p className="muted dashboard-empty">No evaluation datasets yet.</p>
            ) : (
              <ul className="compare-history-list">
                {datasets.map((ds) => (
                  <li key={ds.id} className="compare-history-row">
                    <div className="compare-history-item">
                      <span className="compare-history-title">{ds.name} (v{ds.version})</span>
                      <span className="compare-status-badge">{ds.itemCount} questions · {ds.corpusDocumentIds.length || 'all'} corpus docs</span>
                    </div>
                    <button type="button" className="icon-button" aria-label={`Delete dataset ${ds.name}`} onClick={() => deleteDataset(ds.id)}>
                      <IconTrash />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}

      {tab === 'run' && (
        <section className="summary-card">
          <span className="section-label">Launch evaluation run</span>
          <form className="eval-form" onSubmit={launchRun}>
            <div className="report-builder-row">
              <label>
                <span>Dataset</span>
                <select value={runDatasetId} onChange={(e) => setRunDatasetId(e.target.value)} required>
                  <option value="">Select dataset…</option>
                  {datasets.map((ds) => (
                    <option key={ds.id} value={ds.id}>{ds.name} (v{ds.version}, {ds.itemCount} items)</option>
                  ))}
                </select>
              </label>
              <label>
                <span>Retrieval mode</span>
                <select value={runMode} onChange={(e) => setRunMode(e.target.value as 'hybrid' | 'vector' | 'keyword')}>
                  <option value="hybrid">Hybrid</option>
                  <option value="vector">Vector only</option>
                  <option value="keyword">Keyword only</option>
                </select>
              </label>
              <label>
                <span>Top-K</span>
                <select value={runTopK} onChange={(e) => setRunTopK(Number(e.target.value))}>
                  {[3, 5, 8, 10, 12].map((k) => <option key={k} value={k}>{k} chunks</option>)}
                </select>
              </label>
              <label>
                <span>Reranking</span>
                <select value={runRerank} onChange={(e) => setRunRerank(e.target.value as 'heuristic' | 'llm' | 'none')}>
                  <option value="heuristic">Heuristic</option>
                  <option value="llm">LLM</option>
                  <option value="none">None</option>
                </select>
              </label>
              <label>
                <span>Groundedness method</span>
                <select value={runJudge} onChange={(e) => setRunJudge(e.target.value as 'heuristic' | 'llm_judge' | 'none')} disabled={!runAnswerGen}>
                  <option value="heuristic">Heuristic (estimated, free)</option>
                  <option value="llm_judge">LLM-as-judge (estimated)</option>
                  <option value="none">None</option>
                </select>
              </label>
              <label className="eval-checkbox-label">
                <input type="checkbox" checked={runAnswerGen} onChange={(e) => setRunAnswerGen(e.target.checked)} />
                <span>Run answer generation (uncheck for retrieval-only)</span>
              </label>
            </div>
            <button type="submit" className="summary-action-btn summary-action-primary" disabled={busy || !runDatasetId}>
              {busy ? 'Starting…' : 'Start evaluation run'}
            </button>
          </form>
        </section>
      )}

      {tab === 'results' && (
        <div className="eval-results-layout">
          <section className="summary-card">
            <span className="section-label">Historical run comparison</span>
            <div className="dashboard-filters">
              <select value={compareLeftId} onChange={(e) => setCompareLeftId(e.target.value)}>
                <option value="">Baseline run…</option>
                {runs.map((r) => <option key={r.id} value={r.id}>{r.datasetName} v{r.datasetVersion} · {r.config.mode} K={r.config.topK}</option>)}
              </select>
              <select value={compareRightId} onChange={(e) => setCompareRightId(e.target.value)}>
                <option value="">Candidate run…</option>
                {runs.map((r) => <option key={r.id} value={r.id}>{r.datasetName} v{r.datasetVersion} · {r.config.mode} K={r.config.topK}</option>)}
              </select>
              <button type="button" className="summary-action-btn" onClick={runCompare} disabled={!compareLeftId || !compareRightId}>
                Compare
              </button>
            </div>
            {comparison && (
              <div className="eval-compare-grid">
                <div className="dashboard-kpi-card">
                  <span className="dashboard-kpi-label">Recall@K delta</span>
                  <strong>{comparison.comparison.retrievalCompatible ? formatDelta(comparison.comparison.deltas.avgRecallAtK) : 'N/A'}</strong>
                  <span className="dashboard-kpi-sub">{comparison.comparison.retrievalCompatible ? 'Compatible retrieval config' : 'Incompatible snapshot/corpus/K/rerank'}</span>
                </div>
                <div className="dashboard-kpi-card">
                  <span className="dashboard-kpi-label">Precision@K delta</span>
                  <strong>{comparison.comparison.retrievalCompatible ? formatDelta(comparison.comparison.deltas.avgPrecisionAtK) : 'N/A'}</strong>
                </div>
                <div className="dashboard-kpi-card">
                  <span className="dashboard-kpi-label">Citation correctness delta</span>
                  <strong>{comparison.comparison.citationCompatible ? formatDelta(comparison.comparison.deltas.avgCitationCorrectness) : 'N/A'}</strong>
                </div>
                <div className="dashboard-kpi-card">
                  <span className="dashboard-kpi-label">Groundedness delta</span>
                  <strong>{comparison.comparison.groundednessCompatible ? formatDelta(comparison.comparison.deltas.avgGroundedness) : 'N/A'}</strong>
                  <span className="dashboard-kpi-sub">{comparison.comparison.groundednessCompatible ? 'Same evaluation method' : 'Different groundedness method'}</span>
                </div>
                <div className="dashboard-kpi-card">
                  <span className="dashboard-kpi-label">Retrieval latency delta</span>
                  <strong>{comparison.comparison.retrievalCompatible ? formatDelta(comparison.comparison.deltas.avgRetrievalLatencyMs, true) : 'N/A'}</strong>
                </div>
                <div className="dashboard-kpi-card">
                  <span className="dashboard-kpi-label">Generation latency delta</span>
                  <strong>{comparison.comparison.generationLatencyCompatible ? formatDelta(comparison.comparison.deltas.avgGenerationLatencyMs, true) : 'N/A'}</strong>
                </div>
              </div>
            )}
          </section>

          <div className="eval-grid">
            <section className="summary-card">
              <span className="section-label">Evaluation runs</span>
              {runs.length === 0 ? (
                <p className="muted dashboard-empty">No evaluation runs yet.</p>
              ) : (
                <ul className="compare-history-list">
                  {runs.map((r) => (
                    <li key={r.id} className="compare-history-row">
                      <button
                        type="button"
                        className={`compare-history-item${activeRun?.id === r.id ? ' active' : ''}`}
                        onClick={() => void loadRunDetail(r.id)}
                      >
                        <span className="compare-history-title">{r.datasetName} (v{r.datasetVersion})</span>
                        <span className="compare-status-badge">
                          {r.status} · {r.config.mode} · K={r.config.topK} · {r.metrics.completedItems}/{r.metrics.totalItems} ok
                        </span>
                      </button>
                      <button type="button" className="icon-button" aria-label={`Delete run ${r.id}`} onClick={() => deleteRun(r.id)}>
                        <IconTrash />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className="summary-card">
              {!activeRun ? (
                <p className="muted dashboard-empty">Select a run to view detailed metrics and per-question results.</p>
              ) : (
                <div className="compare-results">
                  <div className="eval-run-head">
                    <h2>{activeRun.datasetName} (v{activeRun.datasetVersion})</h2>
                    <span className="compare-status-badge">{activeRun.status} · {activeRun.config.mode} · K={activeRun.config.topK} · {activeRun.config.rerank}</span>
                  </div>
                  {activeRun.stale && (
                    <p className="preview-warning" role="alert">
                      <IconAlert />
                      One or more corpus documents changed or were deleted since this run snapshot was taken.
                    </p>
                  )}
                  {activeRun.error && <p className="field-error" role="alert">{activeRun.error}</p>}
                  <p className="muted dashboard-subnote">Groundedness method: {groundednessLabel(activeRun.config.groundednessMethod)}</p>

                  <div className="dashboard-kpi-grid">
                    <div className="dashboard-kpi-card"><span className="dashboard-kpi-label">Recall@K</span><strong>{formatMetric(activeRun.metrics.avgRecallAtK, 'No labelled chunks')}</strong></div>
                    <div className="dashboard-kpi-card"><span className="dashboard-kpi-label">Precision@K</span><strong>{formatMetric(activeRun.metrics.avgPrecisionAtK, 'No labelled chunks')}</strong></div>
                    <div className="dashboard-kpi-card"><span className="dashboard-kpi-label">Citation correctness</span><strong>{formatMetric(activeRun.metrics.avgCitationCorrectness, 'No ground truth')}</strong></div>
                    <div className="dashboard-kpi-card"><span className="dashboard-kpi-label">Groundedness</span><strong>{formatMetric(activeRun.metrics.avgGroundedness)}</strong></div>
                    <div className="dashboard-kpi-card"><span className="dashboard-kpi-label">Retrieval latency</span><strong>{formatLatency(activeRun.metrics.avgRetrievalLatencyMs)}</strong></div>
                    <div className="dashboard-kpi-card"><span className="dashboard-kpi-label">Generation latency</span><strong>{formatLatency(activeRun.metrics.avgGenerationLatencyMs)}</strong></div>
                    <div className="dashboard-kpi-card"><span className="dashboard-kpi-label">Failed items</span><strong>{activeRun.metrics.failedItems}</strong></div>
                  </div>

                  <div className="eval-table-wrap">
                    <table className="eval-table">
                      <thead>
                        <tr>
                          <th>Question</th>
                          <th>Status</th>
                          <th>Recall@K</th>
                          <th>Precision@K</th>
                          <th>Citations</th>
                          <th>Groundedness</th>
                          <th>Latency (R / G)</th>
                        </tr>
                      </thead>
                      <tbody>
                        {activeRun.results.map((item) => (
                          <tr key={item.itemId}>
                            <td>
                              {item.question}
                              {item.error && <div className="field-error">{item.error}</div>}
                              {item.groundednessError && <div className="muted">{item.groundednessError}</div>}
                            </td>
                            <td>{item.status}</td>
                            <td>{formatMetric(item.recallAtK)}</td>
                            <td>{formatMetric(item.precisionAtK)}</td>
                            <td>{formatMetric(item.citationCorrectness)}</td>
                            <td>{formatMetric(item.groundedness)}</td>
                            <td>{formatLatency(item.retrievalLatencyMs)} / {formatLatency(item.generationLatencyMs)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </section>
          </div>
        </div>
      )}
    </div>
  )
}
