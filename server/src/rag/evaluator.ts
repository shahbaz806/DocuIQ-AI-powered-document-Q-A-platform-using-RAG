import { createHash } from 'node:crypto'
import { z } from 'zod'
import { ChunkModel } from '../models/Chunk.js'
import { DocumentModel } from '../models/Document.js'
import { EvalRunModel, type GroundednessMethod } from '../models/EvalRun.js'
import { answerQuestion } from './answer.js'
import { tokenizeQuery } from './keywordSearch.js'
import { getLlmProvider, isRateLimitError } from './provider.js'
import { retrieve } from './retriever.js'
import { computeChunksFingerprint } from './summarizer.js'
import type { LlmProvider, RerankStrategy, RetrievalMode, RetrievedChunk, SourceRef } from './types.js'

export const MAX_EVAL_ITEMS = 20
export const MAX_EVAL_PROMPT_CHARS = 120_000
export const MAX_EVAL_ANSWER_PREVIEW = 600
export const MAX_RUN_DURATION_MS = 10 * 60 * 1000
export const EVAL_STALE_PROCESSING_MS = 10 * 60 * 1000

const JudgeOutputSchema = z.object({
  score: z.number().min(0).max(1),
  rationale: z.string().trim().max(400).optional().default(''),
})

export type SnapshotItem = {
  itemId: string
  question: string
  expectedAnswer?: string | null
  expectedDocumentIds: string[]
  expectedChunkIds: string[]
}

export function computeDatasetSnapshotHash(
  name: string,
  version: number,
  corpusDocumentIds: string[],
  items: SnapshotItem[],
): string {
  const canonical = {
    name: name.trim(),
    version,
    corpusDocumentIds: [...corpusDocumentIds].sort(),
    items: [...items]
      .sort((a, b) => a.itemId.localeCompare(b.itemId))
      .map((item) => ({
        itemId: item.itemId,
        question: item.question.trim(),
        expectedAnswer: item.expectedAnswer?.trim() ?? null,
        expectedDocumentIds: [...item.expectedDocumentIds].sort(),
        expectedChunkIds: [...item.expectedChunkIds].sort(),
      })),
  }
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}

export function calculateRecallAtK(
  retrievedChunkIds: string[],
  expectedChunkIds: string[],
): number | null {
  if (expectedChunkIds.length === 0) return null
  const retrievedSet = new Set(retrievedChunkIds)
  let hits = 0
  for (const id of new Set(expectedChunkIds)) {
    if (retrievedSet.has(id)) hits += 1
  }
  return Number((hits / new Set(expectedChunkIds).size).toFixed(4))
}

export function calculatePrecisionAtK(
  retrievedChunkIds: string[],
  expectedChunkIds: string[],
  k: number,
): number | null {
  if (expectedChunkIds.length === 0 || k <= 0) return null
  const expectedSet = new Set(expectedChunkIds)
  let hits = 0
  for (const id of new Set(retrievedChunkIds.slice(0, k))) {
    if (expectedSet.has(id)) hits += 1
  }
  return Number((hits / k).toFixed(4))
}

/**
 * Citation correctness:
 * - Missing ground truth (no expectedChunkIds and no expectedDocumentIds) -> null.
 * - Ground truth present but 0 returned citations -> 0 (NEVER 100%).
 * - Otherwise: fraction of returned citations matching expected chunkIds (if given)
 *   or expected documentIds.
 */
export function calculateCitationCorrectness(
  sources: SourceRef[],
  expectedChunkIds: string[],
  expectedDocumentIds: string[],
): number | null {
  const hasChunkTruth = expectedChunkIds.length > 0
  const hasDocTruth = expectedDocumentIds.length > 0
  if (!hasChunkTruth && !hasDocTruth) return null
  if (sources.length === 0) return 0

  const expectedChunks = new Set(expectedChunkIds)
  const expectedDocs = new Set(expectedDocumentIds)
  let matches = 0
  for (const src of sources) {
    if (hasChunkTruth ? expectedChunks.has(src.chunkId) : expectedDocs.has(src.documentId)) {
      matches += 1
    }
  }
  return Number((matches / sources.length).toFixed(4))
}

/**
 * Lightweight token-overlap heuristic groundedness estimator.
 * Clearly labeled as an estimated heuristic — NOT factual verification.
 */
export function calculateHeuristicGroundedness(
  answer: string,
  chunks: RetrievedChunk[],
): number | null {
  if (!answer.trim() || chunks.length === 0) return null
  const answerTokens = tokenizeQuery(answer)
  if (answerTokens.length === 0) return null
  const evidenceText = chunks.map((c) => c.content.toLowerCase()).join('\n')
  let supported = 0
  for (const token of answerTokens) {
    if (evidenceText.includes(token)) supported += 1
  }
  return Number((supported / answerTokens.length).toFixed(4))
}

function buildJudgePrompt(question: string, answer: string, chunks: RetrievedChunk[]): string {
  const header = [
    'Evaluate whether the assistant answer is grounded in the provided excerpts.',
    'Score 1.0 if every claim is supported by the excerpts, 0.0 if unsupported/contradicted.',
    'Return ONLY valid JSON: { "score": 0.0..1.0, "rationale": "short reason" }',
    '',
    `Question: ${question}`,
    `Answer: ${answer.slice(0, MAX_EVAL_ANSWER_PREVIEW)}`,
    '',
    'Excerpts:',
  ].join('\n')

  const remaining = Math.max(0, MAX_EVAL_PROMPT_CHARS - header.length - 1)
  const joinedExcerpts = chunks
    .map((c, i) => `[Excerpt ${i + 1}: ${c.filename}]\n${c.content}`)
    .join('\n\n')
    .slice(0, remaining)

  return `${header}\n${joinedExcerpts}`.slice(0, MAX_EVAL_PROMPT_CHARS)
}

export async function scoreWithLlmJudge(
  question: string,
  answer: string,
  chunks: RetrievedChunk[],
  llm: LlmProvider = getLlmProvider(),
): Promise<{ score: number; rationale: string }> {
  const prompt = buildJudgePrompt(question, answer, chunks)
  const raw = await llm.generate(prompt, { maxTokens: 256 })
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim()
  const parsed = JudgeOutputSchema.parse(JSON.parse(cleaned))
  return { score: Number(parsed.score.toFixed(4)), rationale: parsed.rationale }
}

function avgOrNull(values: Array<number | null | undefined>): number | null {
  const nums = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
  if (nums.length === 0) return null
  return Number((nums.reduce((s, n) => s + n, 0) / nums.length).toFixed(4))
}

function avgLatencyOrNull(values: Array<number | null | undefined>): number | null {
  const nums = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
  if (nums.length === 0) return null
  return Math.round(nums.reduce((s, n) => s + n, 0) / nums.length)
}

export type EvalItemResult = {
  itemId: string
  question: string
  status: 'ok' | 'failed'
  error: string | null
  retrievedChunkIds: string[]
  expectedChunkIds: string[]
  expectedDocumentIds: string[]
  recallAtK: number | null
  precisionAtK: number | null
  citationCorrectness: number | null
  groundedness: number | null
  groundednessMethod: GroundednessMethod
  groundednessError: string | null
  groundednessRationale: string | null
  retrievalLatencyMs: number | null
  generationLatencyMs: number | null
  totalLatencyMs: number | null
  grounded: boolean | null
  answerPreview: string | null
  sourceCount: number
}

export function aggregateEvalMetrics(
  totalItems: number,
  results: EvalItemResult[],
  groundednessMethod: GroundednessMethod,
) {
  const okResults = results.filter((r) => r.status === 'ok')
  const failedItems = results.filter((r) => r.status === 'failed').length
  return {
    totalItems,
    completedItems: okResults.length,
    failedItems,
    avgRecallAtK: avgOrNull(okResults.map((r) => r.recallAtK)),
    avgPrecisionAtK: avgOrNull(okResults.map((r) => r.precisionAtK)),
    avgCitationCorrectness: avgOrNull(okResults.map((r) => r.citationCorrectness)),
    avgGroundedness: avgOrNull(okResults.map((r) => r.groundedness)),
    groundednessMethod,
    avgRetrievalLatencyMs: avgLatencyOrNull(okResults.map((r) => r.retrievalLatencyMs)),
    avgGenerationLatencyMs: avgLatencyOrNull(okResults.map((r) => r.generationLatencyMs)),
    avgTotalLatencyMs: avgLatencyOrNull(okResults.map((r) => r.totalLatencyMs)),
  }
}

export type RunComparisonResult = {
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

function sameSortedIds(a: string[], b: string[]): boolean {
  const sa = [...a].sort()
  const sb = [...b].sort()
  if (sa.length !== sb.length) return false
  return sa.every((v, i) => v === sb[i])
}

function diffOrNull(a: number | null | undefined, b: number | null | undefined, round = false): number | null {
  if (typeof a !== 'number' || typeof b !== 'number') return null
  const diff = b - a
  return round ? Math.round(diff) : Number(diff.toFixed(4))
}

export function compareEvalRuns(runA: any, runB: any): RunComparisonResult {
  const sameSnapshot = runA.datasetSnapshot.snapshotHash === runB.datasetSnapshot.snapshotHash
  const sameCorpus = sameSortedIds(
    (runA.config.corpusDocumentIds ?? []).map(String),
    (runB.config.corpusDocumentIds ?? []).map(String),
  )
  const sameTopK = runA.config.topK === runB.config.topK
  const sameRerank = runA.config.rerank === runB.config.rerank
  const bothGenerated = Boolean(runA.config.runAnswerGeneration && runB.config.runAnswerGeneration)
  const sameJudge = runA.config.groundednessMethod === runB.config.groundednessMethod

  // Permits comparing vector vs keyword vs hybrid when snapshot, corpus, topK, and rerank match.
  const retrievalCompatible = sameSnapshot && sameCorpus && sameTopK && sameRerank
  const citationCompatible = retrievalCompatible && bothGenerated
  const groundednessCompatible = citationCompatible && sameJudge
  const generationLatencyCompatible = sameSnapshot && sameCorpus && bothGenerated

  return {
    sameSnapshot,
    sameCorpus,
    retrievalCompatible,
    citationCompatible,
    groundednessCompatible,
    generationLatencyCompatible,
    deltas: {
      avgRecallAtK: retrievalCompatible ? diffOrNull(runA.metrics.avgRecallAtK, runB.metrics.avgRecallAtK) : null,
      avgPrecisionAtK: retrievalCompatible ? diffOrNull(runA.metrics.avgPrecisionAtK, runB.metrics.avgPrecisionAtK) : null,
      avgCitationCorrectness: citationCompatible
        ? diffOrNull(runA.metrics.avgCitationCorrectness, runB.metrics.avgCitationCorrectness)
        : null,
      avgGroundedness: groundednessCompatible
        ? diffOrNull(runA.metrics.avgGroundedness, runB.metrics.avgGroundedness)
        : null,
      avgRetrievalLatencyMs: retrievalCompatible
        ? diffOrNull(runA.metrics.avgRetrievalLatencyMs, runB.metrics.avgRetrievalLatencyMs, true)
        : null,
      avgGenerationLatencyMs: generationLatencyCompatible
        ? diffOrNull(runA.metrics.avgGenerationLatencyMs, runB.metrics.avgGenerationLatencyMs, true)
        : null,
    },
  }
}

export async function runEvaluation(
  runId: string,
  generationId: string,
  scopeKeys: string[],
  deps: {
    retrieveFn?: typeof retrieve
    llm?: LlmProvider
    verifyCitationsFn?: (sources: SourceRef[], scopeKeys: string[], allowedDocumentIds?: string[]) => Promise<SourceRef[]>
    maxRunDurationMs?: number
  } = {},
): Promise<void> {
  const activeFilter = { _id: runId, generationId, status: 'processing' as const }
  const runStart = Date.now()
  const maxDurationMs = deps.maxRunDurationMs ?? MAX_RUN_DURATION_MS

  try {
    const run = await EvalRunModel.findOne(activeFilter).lean()
    if (!run) return

    const frozenCorpusIds: string[] = (run.config.corpusDocumentIds ?? []).map((id: unknown) => String(id))
    if (frozenCorpusIds.length === 0) {
      await EvalRunModel.findOneAndUpdate(activeFilter, {
        status: 'error',
        generationId: null,
        error: 'Evaluation run has an empty frozen corpus.',
      })
      return
    }

    // Verify frozen corpus docs still exist, are ready, and match snapshot fingerprints.
    const docs = await DocumentModel.find({
      _id: { $in: frozenCorpusIds },
      scopeKey: { $in: scopeKeys },
    } as any)
      .select({ _id: 1, status: 1, scopeKey: 1 })
      .lean()

    if (docs.length !== frozenCorpusIds.length || docs.some((d) => d.status !== 'ready')) {
      await EvalRunModel.findOneAndUpdate(activeFilter, {
        status: 'error',
        generationId: null,
        error: 'One or more frozen corpus documents are no longer available or ready.',
      })
      return
    }

    const snapById = new Map(
      (run.documentSnapshots ?? []).map((s: any) => [String(s.documentId), s.fingerprint]),
    )
    for (const doc of docs) {
      const expectedFp = snapById.get(String(doc._id))
      if (!expectedFp) continue
      const chunks = await ChunkModel.find({ documentId: doc._id, scopeKey: doc.scopeKey })
        .sort({ position: 1 })
        .select({ position: 1, content: 1, _id: 0 })
        .lean()
      if (computeChunksFingerprint(chunks) !== expectedFp) {
        await EvalRunModel.findOneAndUpdate(activeFilter, {
          status: 'error',
          generationId: null,
          error: 'One or more corpus documents changed after this run was created.',
        })
        return
      }
    }

    const items = run.datasetSnapshot.items ?? []
    const mode = run.config.mode as RetrievalMode
    const topK = run.config.topK
    const rerank = run.config.rerank as RerankStrategy
    const runAnswerGeneration = Boolean(run.config.runAnswerGeneration)
    const groundednessMethod: GroundednessMethod = runAnswerGeneration
      ? (run.config.groundednessMethod as GroundednessMethod)
      : 'none'

    const retrieveFn = deps.retrieveFn ?? retrieve
    const llm = deps.llm ?? getLlmProvider()
    const results: EvalItemResult[] = []

    for (const item of items) {
      if (Date.now() - runStart > maxDurationMs) {
        await EvalRunModel.findOneAndUpdate(activeFilter, {
          status: 'error',
          generationId: null,
          error: 'Evaluation run exceeded the 10-minute duration limit. Partial results were saved.',
          results,
          metrics: aggregateEvalMetrics(items.length, results, groundednessMethod),
        })
        return
      }

      const expectedChunkIds = (item.expectedChunkIds ?? []).map((id: unknown) => String(id))
      const expectedDocIds = (item.expectedDocumentIds ?? []).map((id: unknown) => String(id))

      const itemResult: EvalItemResult = {
        itemId: item.itemId,
        question: item.question,
        status: 'ok',
        error: null,
        retrievedChunkIds: [],
        expectedChunkIds,
        expectedDocumentIds: expectedDocIds,
        recallAtK: null,
        precisionAtK: null,
        citationCorrectness: null,
        groundedness: null,
        groundednessMethod,
        groundednessError: null,
        groundednessRationale: null,
        retrievalLatencyMs: null,
        generationLatencyMs: null,
        totalLatencyMs: null,
        grounded: null,
        answerPreview: null,
        sourceCount: 0,
      }

      try {
        // Stage 1: Retrieval (always uses the frozen corpus).
        const t0 = Date.now()
        const retrievedChunks = await retrieveFn(item.question, {
          k: topK,
          mode,
          rerank,
          scopeKeys,
          documentIds: frozenCorpusIds,
        })
        const retrievalLatencyMs = Math.max(0, Date.now() - t0)
        const retrievedChunkIds = retrievedChunks.map((c) => c.chunkId)

        itemResult.retrievedChunkIds = retrievedChunkIds
        itemResult.retrievalLatencyMs = retrievalLatencyMs
        itemResult.recallAtK = calculateRecallAtK(retrievedChunkIds, expectedChunkIds)
        itemResult.precisionAtK = calculatePrecisionAtK(retrievedChunkIds, expectedChunkIds, topK)

        if (!runAnswerGeneration) {
          itemResult.totalLatencyMs = retrievalLatencyMs
        } else {
          // Stage 2: Generation reuses already-retrieved chunks so generationLatencyMs
          // never includes retrievalLatencyMs.
          const t1 = Date.now()
          const answerResult = await answerQuestion(item.question, {
            retrieveFn: async () => retrievedChunks,
            llm,
            scopeKeys,
            documentIds: frozenCorpusIds,
            verifyCitationsFn: deps.verifyCitationsFn,
          })
          const generationLatencyMs = Math.max(0, Date.now() - t1)

          itemResult.generationLatencyMs = generationLatencyMs
          itemResult.totalLatencyMs = retrievalLatencyMs + generationLatencyMs
          itemResult.grounded = answerResult.grounded
          itemResult.answerPreview = answerResult.answer.slice(0, MAX_EVAL_ANSWER_PREVIEW)
          itemResult.sourceCount = answerResult.sources.length
          itemResult.citationCorrectness = calculateCitationCorrectness(
            answerResult.sources,
            expectedChunkIds,
            expectedDocIds,
          )

          if (groundednessMethod === 'heuristic') {
            itemResult.groundedness = calculateHeuristicGroundedness(answerResult.answer, retrievedChunks)
          } else if (groundednessMethod === 'llm_judge') {
            try {
              const judged = await scoreWithLlmJudge(item.question, answerResult.answer, retrievedChunks, llm)
              itemResult.groundedness = judged.score
              itemResult.groundednessRationale = judged.rationale
            } catch (judgeErr) {
              // Judge failure must NOT discard retrieval metrics or fail the whole item.
              itemResult.groundedness = null
              itemResult.groundednessError = isRateLimitError(judgeErr)
                ? 'LLM judge was rate limited.'
                : 'LLM judge could not evaluate groundedness.'
            }
          }
        }
      } catch (itemErr) {
        itemResult.status = 'failed'
        itemResult.error = isRateLimitError(itemErr)
          ? 'Provider rate limit reached.'
          : 'Evaluation item failed.'
      }

      results.push(itemResult)

      // Persist partial results incrementally guarded by activeFilter.
      const updated = await EvalRunModel.findOneAndUpdate(activeFilter, {
        results,
        metrics: aggregateEvalMetrics(items.length, results, groundednessMethod),
      })
      if (!updated) return // Run was invalidated, timed out, or deleted mid-flight.
    }

    await EvalRunModel.findOneAndUpdate(activeFilter, {
      status: 'ready',
      generationId: null,
      error: null,
      results,
      metrics: aggregateEvalMetrics(items.length, results, groundednessMethod),
      completedAt: new Date(),
    })
  } catch {
    await EvalRunModel.findOneAndUpdate(activeFilter, {
      status: 'error',
      generationId: null,
      error: 'Evaluation run failed unexpectedly. Please retry.',
    }).catch(() => {
      // Best effort if run was deleted mid-flight.
    })
  }
}

export async function recoverInterruptedEvalRuns(): Promise<number> {
  const result = await EvalRunModel.updateMany(
    { status: 'processing' },
    {
      $set: {
        status: 'error',
        generationId: null,
        error: 'Evaluation run was interrupted by a server restart. Please retry.',
      },
    },
  )
  return result.modifiedCount ?? 0
}
