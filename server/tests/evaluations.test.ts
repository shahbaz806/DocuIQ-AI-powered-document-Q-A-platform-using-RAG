import { describe, it, expect, vi, afterEach } from 'vitest'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { signToken } from '../src/auth/jwt.js'
import { cleanupExpiredDemoUploads } from '../src/documents/cleanup.js'
import { ChunkModel } from '../src/models/Chunk.js'
import { ConversationModel } from '../src/models/Conversation.js'
import { DocumentModel } from '../src/models/Document.js'
import { DocumentComparisonModel } from '../src/models/DocumentComparison.js'
import { EvalDatasetModel } from '../src/models/EvalDataset.js'
import { EvalRunModel } from '../src/models/EvalRun.js'
import { QueryLogModel } from '../src/models/QueryLog.js'
import { ReportModel } from '../src/models/Report.js'
import {
  aggregateEvalMetrics,
  calculateCitationCorrectness,
  calculateHeuristicGroundedness,
  calculatePrecisionAtK,
  calculateRecallAtK,
  compareEvalRuns,
  computeDatasetSnapshotHash,
  EVAL_STALE_PROCESSING_MS,
  MAX_EVAL_PROMPT_CHARS,
  runEvaluation,
  scoreWithLlmJudge,
} from '../src/rag/evaluator.js'
import { computeChunksFingerprint } from '../src/rag/summarizer.js'
import type { LlmProvider, RetrievedChunk } from '../src/rag/types.js'

const app = createApp()
const userId = '507f1f77bcf86cd799439011'
const token = signToken({ userId, role: 'user' })
const demoTokenA = signToken({ userId, role: 'user', demoSessionId: 'session-a' })

const doc1 = '507f1f77bcf86cd799439021'
const doc2 = '507f1f77bcf86cd799439022'
const chunk1 = '507f1f77bcf86cd799439031'
const chunk2 = '507f1f77bcf86cd799439032'
const datasetId = '507f1f77bcf86cd799439051'
const runId = '507f1f77bcf86cd799439061'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('metric formulas and null semantics (F08)', () => {
  it('calculates Recall@K and Precision@K accurately and returns null without ground truth', () => {
    expect(calculateRecallAtK([chunk1, chunk2], [])).toBeNull()
    expect(calculatePrecisionAtK([chunk1, chunk2], [], 5)).toBeNull()
    expect(calculateRecallAtK([chunk1, 'other'], [chunk1, chunk2])).toBe(0.5)
    expect(calculatePrecisionAtK([chunk1, 'other'], [chunk1, chunk2], 4)).toBe(0.25)
  })

  it('returns 0 (NEVER 100%) for zero citations when ground truth exists, and null without ground truth', () => {
    expect(calculateCitationCorrectness([], [], [])).toBeNull()
    expect(calculateCitationCorrectness([], [chunk1], [doc1])).toBe(0)
    expect(calculateCitationCorrectness([], [], [doc1])).toBe(0)
    expect(
      calculateCitationCorrectness(
        [
          { documentId: doc1, filename: 'a.pdf', chunkId: chunk1, snippet: 's' },
          { documentId: doc2, filename: 'b.pdf', chunkId: chunk2, snippet: 's' },
        ],
        [chunk1],
        [doc1],
      ),
    ).toBe(0.5)
  })

  it('computes heuristic groundedness and respects judge prompt character limit', async () => {
    const chunks: RetrievedChunk[] = [
      { chunkId: chunk1, documentId: doc1, filename: 'a.pdf', content: 'Warranty period is 24 months for robotics.', score: 0.9 },
    ]
    const hScore = calculateHeuristicGroundedness('The robotics warranty period is 24 months.', chunks)
    expect(hScore).toBeGreaterThan(0.8)

    let capturedPrompt = ''
    const llm: LlmProvider = {
      generate: vi.fn().mockImplementation(async (prompt: string) => {
        capturedPrompt = prompt
        return JSON.stringify({ score: 0.9, rationale: 'Supported by excerpt.' })
      }),
    }
    const bigChunks: RetrievedChunk[] = [
      { chunkId: chunk1, documentId: doc1, filename: 'big.pdf', content: 'X'.repeat(150_000), score: 0.9 },
    ]
    const judged = await scoreWithLlmJudge('Warranty?', 'Supported.', bigChunks, llm)
    expect(judged.score).toBe(0.9)
    expect(capturedPrompt.length).toBeLessThanOrEqual(MAX_EVAL_PROMPT_CHARS)
  })

  it('excludes failed items from successful-stage latency averages', () => {
    const metrics = aggregateEvalMetrics(
      2,
      [
        {
          itemId: 'i1',
          question: 'q1',
          status: 'ok',
          error: null,
          retrievedChunkIds: [chunk1],
          expectedChunkIds: [chunk1],
          expectedDocumentIds: [doc1],
          recallAtK: 1,
          precisionAtK: 0.2,
          citationCorrectness: 1,
          groundedness: 0.8,
          groundednessMethod: 'heuristic',
          groundednessError: null,
          groundednessRationale: null,
          retrievalLatencyMs: 200,
          generationLatencyMs: null,
          totalLatencyMs: 200,
          grounded: null,
          answerPreview: null,
          sourceCount: 0,
        },
        {
          itemId: 'i2',
          question: 'q2',
          status: 'failed',
          error: 'timeout',
          retrievedChunkIds: [],
          expectedChunkIds: [],
          expectedDocumentIds: [],
          recallAtK: null,
          precisionAtK: null,
          citationCorrectness: null,
          groundedness: null,
          groundednessMethod: 'heuristic',
          groundednessError: null,
          groundednessRationale: null,
          retrievalLatencyMs: 9999,
          generationLatencyMs: 9999,
          totalLatencyMs: 9999,
          grounded: null,
          answerPreview: null,
          sourceCount: 0,
        },
      ],
      'heuristic',
    )
    expect(metrics.completedItems).toBe(1)
    expect(metrics.failedItems).toBe(1)
    expect(metrics.avgRetrievalLatencyMs).toBe(200)
    expect(metrics.avgGenerationLatencyMs).toBeNull()
  })
})

describe('metric-specific historical run comparison (F08)', () => {
  const baseRun = (overrides: any = {}) => ({
    datasetSnapshot: { snapshotHash: 'hash-1' },
    config: {
      mode: 'vector',
      topK: 5,
      rerank: 'heuristic',
      groundednessMethod: 'heuristic',
      runAnswerGeneration: true,
      corpusDocumentIds: [doc1, doc2],
      ...(overrides.config ?? {}),
    },
    metrics: {
      avgRecallAtK: 0.6,
      avgPrecisionAtK: 0.4,
      avgCitationCorrectness: 0.7,
      avgGroundedness: 0.8,
      avgRetrievalLatencyMs: 300,
      avgGenerationLatencyMs: 1200,
      ...(overrides.metrics ?? {}),
    },
    ...(overrides.datasetSnapshot ? { datasetSnapshot: overrides.datasetSnapshot } : {}),
  })

  it('permits retrieval-mode comparison (vector vs hybrid) when snapshot, corpus, topK, and rerank match', () => {
    const a = baseRun({ config: { mode: 'vector' }, metrics: { avgRecallAtK: 0.6, avgRetrievalLatencyMs: 300 } })
    const b = baseRun({ config: { mode: 'hybrid' }, metrics: { avgRecallAtK: 0.8, avgRetrievalLatencyMs: 350 } })
    const cmp = compareEvalRuns(a, b)
    expect(cmp.retrievalCompatible).toBe(true)
    expect(cmp.groundednessCompatible).toBe(true)
    expect(cmp.deltas.avgRecallAtK).toBe(0.2)
    expect(cmp.deltas.avgRetrievalLatencyMs).toBe(50)
  })

  it('marks groundedness delta null when groundedness methods differ while keeping retrieval compatible', () => {
    const a = baseRun({ config: { groundednessMethod: 'heuristic' } })
    const b = baseRun({ config: { groundednessMethod: 'llm_judge' } })
    const cmp = compareEvalRuns(a, b)
    expect(cmp.retrievalCompatible).toBe(true)
    expect(cmp.groundednessCompatible).toBe(false)
    expect(cmp.deltas.avgGroundedness).toBeNull()
  })

  it('marks retrieval incompatible when snapshotHash or corpus differs', () => {
    const a = baseRun()
    const b = baseRun({ datasetSnapshot: { snapshotHash: 'hash-2' } })
    const cmp = compareEvalRuns(a, b)
    expect(cmp.retrievalCompatible).toBe(false)
    expect(cmp.deltas.avgRecallAtK).toBeNull()
  })
})

describe('runEvaluation safeguards (F08)', () => {
  it('uses only the frozen corpus, preserves retrieval metrics when llm_judge fails, and never writes QueryLog/Conversation', async () => {
    const fp1 = computeChunksFingerprint([{ position: 0, content: 'Warranty is 24 months.' }])
    const retrieveSpy = vi.fn().mockResolvedValue([
      { chunkId: chunk1, documentId: doc1, filename: 'a.pdf', content: 'Warranty is 24 months.', score: 0.9 },
    ])
    const llm: LlmProvider = {
      generate: vi
        .fn()
        .mockResolvedValueOnce('The warranty is 24 months.')
        .mockRejectedValueOnce(Object.assign(new Error('rate limited'), { status: 429 })),
    }
    const queryLogSpy = vi.spyOn(QueryLogModel, 'create')
    const convoSpy = vi.spyOn(ConversationModel, 'create')

    vi.spyOn(EvalRunModel, 'findOne').mockReturnValueOnce({
      lean: async () => ({
        _id: runId,
        generationId: 'gen-1',
        config: {
          mode: 'hybrid',
          topK: 5,
          rerank: 'heuristic',
          groundednessMethod: 'llm_judge',
          runAnswerGeneration: true,
          corpusDocumentIds: [doc1],
        },
        documentSnapshots: [{ documentId: doc1, filename: 'a.pdf', fingerprint: fp1 }],
        datasetSnapshot: {
          name: 'Bench',
          version: 1,
          snapshotHash: 'h',
          corpusDocumentIds: [doc1],
          items: [
            { itemId: 'i1', question: 'Warranty?', expectedDocumentIds: [doc1], expectedChunkIds: [chunk1] },
          ],
        },
      }),
    } as any)
    vi.spyOn(DocumentModel, 'find').mockReturnValueOnce({
      select: () => ({ lean: async () => [{ _id: doc1, status: 'ready', scopeKey: userId }] }),
    } as any)
    vi.spyOn(ChunkModel, 'find').mockReturnValueOnce({
      sort: () => ({ select: () => ({ lean: async () => [{ position: 0, content: 'Warranty is 24 months.' }] }) }),
    } as any)

    const updateCalls: any[] = []
    vi.spyOn(EvalRunModel, 'findOneAndUpdate').mockImplementation((async (filter: any, update: any) => {
      updateCalls.push({ filter, update })
      return { _id: runId } as any
    }) as any)

    await runEvaluation(runId, 'gen-1', [userId], {
      retrieveFn: retrieveSpy,
      llm,
      verifyCitationsFn: async (sources) => sources,
    })

    expect(retrieveSpy).toHaveBeenCalledWith(
      'Warranty?',
      expect.objectContaining({ documentIds: [doc1] }),
    )
    expect(queryLogSpy).not.toHaveBeenCalled()
    expect(convoSpy).not.toHaveBeenCalled()
    const finalCall = updateCalls[updateCalls.length - 1]
    expect(finalCall.filter).toEqual({ _id: runId, generationId: 'gen-1', status: 'processing' })
    expect(finalCall.update.status).toBe('ready')
    expect(finalCall.update.metrics.avgRecallAtK).toBe(1)
    expect(finalCall.update.results[0].groundedness).toBeNull()
    expect(finalCall.update.results[0].groundednessError).toMatch(/rate limited/i)
  })
})

describe('evaluations API routes, corpus freeze, deletion & cleanup (F08)', () => {
  it('rejects expectedChunkIds without expectedDocumentIds and chunk-to-document mismatches', async () => {
    const missingDocs = await request(app)
      .post('/api/evaluations/datasets')
      .set('Authorization', `Bearer ${token}`)
      .send({
        name: 'Bad DS',
        items: [{ question: 'Q?', expectedChunkIds: [chunk1] }],
      })
    expect(missingDocs.status).toBe(400)

    vi.spyOn(DocumentModel, 'find').mockReturnValueOnce({
      select: () => ({ lean: async () => [{ _id: doc1, status: 'ready' }] }),
    } as any)
    vi.spyOn(ChunkModel, 'find').mockReturnValueOnce({
      select: () => ({ lean: async () => [{ _id: chunk1, documentId: doc2 }] }),
    } as any)
    const mismatch = await request(app)
      .post('/api/evaluations/datasets')
      .set('Authorization', `Bearer ${token}`)
      .send({
        name: 'Mismatch DS',
        items: [{ question: 'Q?', expectedDocumentIds: [doc1], expectedChunkIds: [chunk1] }],
      })
    expect(mismatch.status).toBe(400)
  })

  it('freezes empty corpusDocumentIds to currently accessible ready docs at run creation', async () => {
    vi.spyOn(EvalDatasetModel, 'findOne').mockReturnValueOnce({
      lean: async () => ({
        _id: datasetId,
        name: 'Open Corpus',
        version: 2,
        corpusDocumentIds: [],
        items: [{ itemId: 'i1', question: 'Q?', expectedDocumentIds: [doc1], expectedChunkIds: [] }],
      }),
    } as any)
    vi.spyOn(DocumentModel, 'find')
      .mockReturnValueOnce({
        select: () => ({
          lean: async () => [
            { _id: doc2, filename: 'b.pdf', status: 'ready', scopeKey: userId },
            { _id: doc1, filename: 'a.pdf', status: 'ready', scopeKey: userId },
          ],
        }),
      } as any)
      .mockReturnValueOnce({
        select: () => ({ lean: async () => [{ _id: doc1, status: 'ready' }] }),
      } as any)
    vi.spyOn(ChunkModel, 'find')
      .mockReturnValueOnce({ sort: () => ({ select: () => ({ lean: async () => [{ position: 0, content: 'B' }] }) }) } as any)
      .mockReturnValueOnce({ sort: () => ({ select: () => ({ lean: async () => [{ position: 0, content: 'A' }] }) }) } as any)

    const createSpy = vi.spyOn(EvalRunModel, 'create').mockImplementationOnce(async (payload: any) => ({
      _id: runId,
      ...payload,
      createdAt: new Date(),
      updatedAt: new Date(),
    }))
    // Prevent background run from hitting Mongo in unit test
    vi.spyOn(EvalRunModel, 'findOne').mockReturnValueOnce({ lean: async () => null } as any)

    const res = await request(app)
      .post('/api/evaluations/runs')
      .set('Authorization', `Bearer ${token}`)
      .send({ datasetId, mode: 'hybrid', topK: 5 })

    expect(res.status).toBe(202)
    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({ corpusDocumentIds: [doc1, doc2] }),
        datasetSnapshot: expect.objectContaining({
          corpusDocumentIds: [doc1, doc2],
          snapshotHash: computeDatasetSnapshotHash('Open Corpus', 2, [doc1, doc2], [
            { itemId: 'i1', question: 'Q?', expectedAnswer: null, expectedDocumentIds: [doc1], expectedChunkIds: [] },
          ]),
        }),
      }),
    )
  })

  it('detaches datasetId safely on dataset deletion without touching historical snapshots', async () => {
    vi.spyOn(EvalDatasetModel, 'findOneAndDelete').mockReturnValueOnce({
      lean: async () => ({ _id: datasetId }),
    } as any)
    const detachSpy = vi.spyOn(EvalRunModel, 'updateMany').mockResolvedValueOnce({ modifiedCount: 2 } as any)

    const res = await request(app)
      .delete(`/api/evaluations/datasets/${datasetId}`)
      .set('Authorization', `Bearer ${demoTokenA}`)

    expect(res.status).toBe(200)
    expect(detachSpy).toHaveBeenCalledWith(
      { datasetId, userId, demoSessionId: 'session-a' },
      { $set: { datasetId: null } },
    )
  })

  it('recovers timed-out processing runs on GET and invalidates generationId', async () => {
    vi.spyOn(EvalRunModel, 'findOne').mockReturnValueOnce({
      lean: async () => ({
        _id: runId,
        datasetId,
        datasetSnapshot: { name: 'Bench', version: 1, snapshotHash: 'h' },
        config: { mode: 'hybrid', topK: 5, rerank: 'heuristic', groundednessMethod: 'heuristic', runAnswerGeneration: true, corpusDocumentIds: [doc1] },
        status: 'processing',
        generationId: 'gen-stale',
        processingStartedAt: new Date(Date.now() - EVAL_STALE_PROCESSING_MS - 5000),
        results: [],
      }),
    } as any)
    const recoverSpy = vi.spyOn(EvalRunModel, 'findOneAndUpdate').mockReturnValueOnce({
      lean: async () => ({
        _id: runId,
        datasetId,
        datasetSnapshot: { name: 'Bench', version: 1, snapshotHash: 'h' },
        config: { mode: 'hybrid', topK: 5, rerank: 'heuristic', groundednessMethod: 'heuristic', runAnswerGeneration: true, corpusDocumentIds: [doc1] },
        status: 'error',
        error: 'Evaluation run timed out. Partial results were preserved.',
        results: [],
      }),
    } as any)

    const res = await request(app)
      .get(`/api/evaluations/runs/${runId}`)
      .set('Authorization', `Bearer ${token}`)

    expect(res.status).toBe(200)
    expect(res.body.status).toBe('error')
    expect(recoverSpy).toHaveBeenCalledWith(
      { _id: runId, status: 'processing', generationId: 'gen-stale' },
      { $set: expect.objectContaining({ status: 'error', generationId: null }) },
      { new: true },
    )
  })

  it('cleans up expired demo eval datasets and runs during cleanupExpiredDemoUploads', async () => {
    vi.spyOn(DocumentModel, 'find').mockReturnValueOnce({ select: () => ({ lean: async () => [] }) } as any)
    vi.spyOn(ConversationModel, 'find').mockReturnValueOnce({ select: () => ({ lean: async () => [] }) } as any)
    vi.spyOn(DocumentComparisonModel, 'deleteMany').mockResolvedValueOnce({ deletedCount: 0 } as any)
    vi.spyOn(QueryLogModel, 'deleteMany').mockResolvedValueOnce({ deletedCount: 0 } as any)
    vi.spyOn(ReportModel, 'deleteMany').mockResolvedValueOnce({ deletedCount: 0 } as any)
    const dsDeleteSpy = vi.spyOn(EvalDatasetModel, 'deleteMany').mockResolvedValueOnce({ deletedCount: 1 } as any)
    const runDeleteSpy = vi.spyOn(EvalRunModel, 'deleteMany').mockResolvedValueOnce({ deletedCount: 2 } as any)

    await cleanupExpiredDemoUploads(new Date())

    expect(dsDeleteSpy).toHaveBeenCalledWith(
      expect.objectContaining({ demoSessionId: { $exists: true, $nin: [null, ''] } }),
    )
    expect(runDeleteSpy).toHaveBeenCalledWith(
      expect.objectContaining({ demoSessionId: { $exists: true, $nin: [null, ''] } }),
    )
  })
})
