import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it, expect, vi, afterEach } from 'vitest'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { signToken } from '../src/auth/jwt.js'
import { cleanupExpiredDemoUploads } from '../src/documents/cleanup.js'
import { ChunkModel } from '../src/models/Chunk.js'
import { ConversationModel } from '../src/models/Conversation.js'
import { DocumentModel } from '../src/models/Document.js'
import { DocumentComparisonModel } from '../src/models/DocumentComparison.js'
import { QueryLogModel } from '../src/models/QueryLog.js'
import { ReportModel } from '../src/models/Report.js'
import { EvalDatasetModel } from '../src/models/EvalDataset.js'
import { EvalRunModel } from '../src/models/EvalRun.js'
import {
  allocateDocumentBudgets,
  generateReport,
  generateReportOutput,
  groundReportOutput,
  MAX_TOTAL_REPORT_CHARS,
  parseReportJson,
  REPORT_STALE_PROCESSING_MS,
  type ReportChunkRecord,
} from '../src/rag/reportGenerator.js'
import { computeChunksFingerprint } from '../src/rag/summarizer.js'
import type { LlmProvider } from '../src/rag/types.js'

const app = createApp()
const userId = '507f1f77bcf86cd799439011'
const token = signToken({ userId, role: 'user' })
const demoTokenA = signToken({ userId, role: 'user', demoSessionId: 'session-a' })

const doc1 = '507f1f77bcf86cd799439021'
const doc2 = '507f1f77bcf86cd799439022'
const doc3 = '507f1f77bcf86cd799439023'
const doc4 = '507f1f77bcf86cd799439024'
const doc5 = '507f1f77bcf86cd799439025'
const doc6 = '507f1f77bcf86cd799439026'
const chunk1 = '507f1f77bcf86cd799439031'
const reportId = '507f1f77bcf86cd799439099'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('allocateDocumentBudgets fairness and strict limits (F07)', () => {
  it('allocates fairly across 5 documents so large early docs do not starve smaller later docs', () => {
    const result = allocateDocumentBudgets(
      [
        { id: doc1, filename: 'big-1.pdf', chunks: [{ _id: 'a1', documentId: doc1, content: 'A'.repeat(80_000), position: 0 }] },
        { id: doc2, filename: 'big-2.pdf', chunks: [{ _id: 'b1', documentId: doc2, content: 'B'.repeat(80_000), position: 0 }] },
        { id: doc3, filename: 'small-3.pdf', chunks: [{ _id: 'c1', documentId: doc3, content: 'C'.repeat(5_000), position: 0 }] },
        { id: doc4, filename: 'small-4.pdf', chunks: [{ _id: 'd1', documentId: doc4, content: 'D'.repeat(5_000), position: 0 }] },
        { id: doc5, filename: 'small-5.pdf', chunks: [{ _id: 'e1', documentId: doc5, content: 'E'.repeat(5_000), position: 0 }] },
      ],
      MAX_TOTAL_REPORT_CHARS,
    )

    expect(result.totalChars).toBeLessThanOrEqual(MAX_TOTAL_REPORT_CHARS)
    expect(result.allocatedDocs[2].chunks[0].content.length).toBe(5_000)
    expect(result.allocatedDocs[3].chunks[0].content.length).toBe(5_000)
    expect(result.allocatedDocs[4].chunks[0].content.length).toBe(5_000)
    expect(result.allocatedDocs[0].chunks[0].content.length).toBe(52_500)
    expect(result.allocatedDocs[1].chunks[0].content.length).toBe(52_500)
    expect(result.limitations.some((l) => l.includes('big-1.pdf'))).toBe(true)
    expect(result.limitations.some((l) => l.includes('big-2.pdf'))).toBe(true)
    expect(result.limitations.some((l) => l.includes('small-3.pdf'))).toBe(false)
  })

  it('truncates an oversized first chunk strictly within MAX_TOTAL_REPORT_CHARS and records a limitation', () => {
    const result = allocateDocumentBudgets(
      [
        {
          id: doc1,
          filename: 'oversized.pdf',
          chunks: [{ _id: 'o1', documentId: doc1, content: 'X'.repeat(150_000), position: 0 }],
        },
      ],
      MAX_TOTAL_REPORT_CHARS,
    )

    expect(result.totalChars).toBe(MAX_TOTAL_REPORT_CHARS)
    expect(result.allocatedDocs[0].chunks[0].content.length).toBe(MAX_TOTAL_REPORT_CHARS)
    expect(result.limitations.some((l) => /First chunk of "oversized\.pdf" was truncated/i.test(l))).toBe(true)
  })

  it('guarantees final LLM prompt length never exceeds MAX_TOTAL_REPORT_CHARS in single-batch and map-reduce paths', async () => {
    const capturedPrompts: string[] = []
    const llm: LlmProvider = {
      generate: vi.fn().mockImplementation(async (prompt: string) => {
        capturedPrompts.push(prompt)
        if (prompt.includes('Extract key verifiable facts')) {
          return JSON.stringify({
            facts: [{ topic: 'Topic', statement: 'S'.repeat(500), chunkId: chunk1 }],
          })
        }
        return JSON.stringify({
          executiveSummary: 'Bounded summary.',
          keyFindings: [],
          observations: [],
          sections: [],
          limitations: [],
        })
      }),
    }

    // Single-batch content right at cap + framing overhead -> must fall back and stay <= MAX_TOTAL_REPORT_CHARS
    const allocatedSingle = allocateDocumentBudgets(
      [{ id: doc1, filename: 'very-long-filename.pdf', chunks: [{ _id: chunk1, documentId: doc1, content: 'A'.repeat(119_900), position: 0 }] }],
      MAX_TOTAL_REPORT_CHARS,
    )
    await generateReportOutput('Title', 'executive', allocatedSingle.allocatedDocs, {
      llm,
      maxBatchChars: MAX_TOTAL_REPORT_CHARS,
      maxTotalPromptChars: MAX_TOTAL_REPORT_CHARS,
    })

    // Multi-batch with 5 docs where total content hits MAX_TOTAL_REPORT_CHARS
    const allocatedMulti = allocateDocumentBudgets(
      [
        { id: doc1, filename: 'd1.pdf', chunks: [{ _id: chunk1, documentId: doc1, content: 'A'.repeat(60_000), position: 0 }] },
        { id: doc2, filename: 'd2.pdf', chunks: [{ _id: 'c2', documentId: doc2, content: 'B'.repeat(60_000), position: 0 }] },
        { id: doc3, filename: 'd3.pdf', chunks: [{ _id: 'c3', documentId: doc3, content: 'C'.repeat(5_000), position: 0 }] },
      ],
      MAX_TOTAL_REPORT_CHARS,
    )
    await generateReportOutput('Multi Title', 'analysis', allocatedMulti.allocatedDocs, {
      llm,
      maxBatchChars: 12_000,
      maxTotalPromptChars: MAX_TOTAL_REPORT_CHARS,
    })

    expect(capturedPrompts.length).toBeGreaterThanOrEqual(3)
    for (const prompt of capturedPrompts) {
      expect(prompt.length).toBeLessThanOrEqual(MAX_TOTAL_REPORT_CHARS)
    }
  })
})

describe('report output validation & DB-only citation grounding (F07)', () => {
  it('enforces Zod limits (max 12 findings, max 8 sections) and rejects malformed JSON', () => {
    expect(() => parseReportJson('not json')).toThrow()
    const tooManyFindings = Array.from({ length: 13 }, (_, i) => ({
      finding: `F${i}`,
      detail: 'd',
      chunkIds: [chunk1],
    }))
    expect(() =>
      parseReportJson(
        JSON.stringify({ executiveSummary: 'Exec', keyFindings: tooManyFindings, observations: [], sections: [], limitations: [] }),
      ),
    ).toThrow()

    const tooManySections = Array.from({ length: 9 }, (_, i) => ({
      heading: `S${i}`,
      content: 'c',
      chunkIds: [],
    }))
    expect(() =>
      parseReportJson(
        JSON.stringify({ executiveSummary: 'Exec', keyFindings: [], observations: [], sections: tooManySections, limitations: [] }),
      ),
    ).toThrow()
  })

  it('hydrates citations exclusively from DB records and omits unverified findings/observations', () => {
    const verified = new Map<string, ReportChunkRecord>([
      [chunk1, { _id: chunk1, documentId: doc1, content: 'Verified contract text.', position: 2, pageNumber: 5, pageEnd: 6 }],
    ])
    const filenames = new Map([[doc1, 'verified-contract.pdf']])

    const grounded = groundReportOutput(
      {
        executiveSummary: 'Executive summary.',
        keyFindings: [
          { finding: 'Valid finding', detail: 'Supported.', chunkIds: [chunk1] },
          { finding: 'Fake finding', detail: 'No valid chunk.', chunkIds: ['invented-id'] },
        ],
        observations: [
          { observation: 'Fake obs', detail: 'Missing citation.', chunkIds: [] },
        ],
        sections: [{ heading: 'Overview', content: 'Section content.', chunkIds: [chunk1, 'bad'] }],
        limitations: [],
      },
      verified,
      filenames,
    )

    expect(grounded.keyFindings).toHaveLength(1)
    expect(grounded.keyFindings[0].citations[0]).toMatchObject({
      documentId: doc1,
      filename: 'verified-contract.pdf',
      chunkId: chunk1,
      pageNumber: 5,
      pageEnd: 6,
      position: 2,
    })
    expect(grounded.observations).toHaveLength(0)
    expect(grounded.sections[0].citations).toHaveLength(1)
    expect(grounded.sources).toHaveLength(1)
    expect(grounded.limitations.length).toBeGreaterThanOrEqual(2)
  })

  it('uses bounded sequential map-reduce when input exceeds maxBatchChars', async () => {
    const llm: LlmProvider = {
      generate: vi
        .fn()
        .mockResolvedValueOnce(JSON.stringify({ facts: [{ topic: 'Term', statement: '2 years', chunkId: chunk1 }] }))
        .mockResolvedValueOnce(JSON.stringify({ facts: [{ topic: 'Fee', statement: '$500', chunkId: chunk1 }] }))
        .mockResolvedValueOnce(JSON.stringify({
          executiveSummary: 'Combined summary.',
          keyFindings: [],
          observations: [],
          sections: [],
          limitations: [],
        })),
    }

    const result = await generateReportOutput(
      'Large Report',
      'analysis',
      [
        {
          id: doc1,
          filename: 'large.pdf',
          chunks: [
            { _id: chunk1, documentId: doc1, content: 'A'.repeat(120), position: 0 },
            { _id: 'c2', documentId: doc1, content: 'B'.repeat(120), position: 1 },
          ],
        },
      ],
      { llm, maxBatchChars: 150 },
    )

    expect(llm.generate).toHaveBeenCalledTimes(3)
    expect(result.executiveSummary).toBe('Combined summary.')
  })
})

describe('generateReport expired job and fingerprint guards (F07)', () => {
  it('requires generationId and status=processing and cannot overwrite after timeout/invalidation', async () => {
    // When report has been timed out or rotated, findOne(activeFilter) returns null.
    const findSpy = vi.spyOn(ReportModel, 'findOne').mockReturnValueOnce({ lean: async () => null } as any)
    const updateSpy = vi.spyOn(ReportModel, 'findOneAndUpdate')

    await generateReport(reportId, 'gen-expired', [userId])

    expect(findSpy).toHaveBeenCalledWith({ _id: reportId, generationId: 'gen-expired', status: 'processing' })
    expect(updateSpy).not.toHaveBeenCalled()
  })

  it('refuses to persist as ready if a source document changes mid-generation', async () => {
    vi.spyOn(ReportModel, 'findOne').mockReturnValueOnce({
      lean: async () => ({
        _id: reportId,
        title: 'Report',
        template: 'executive',
        focus: null,
        documentIds: [doc1],
      }),
    } as any)
    vi.spyOn(DocumentModel, 'find').mockReturnValueOnce({
      select: () => ({
        lean: async () => [{ _id: doc1, filename: 'a.pdf', status: 'ready', scopeKey: userId }],
      }),
    } as any)
    vi.spyOn(ChunkModel, 'find')
      .mockReturnValueOnce({ sort: () => ({ select: () => ({ lean: async () => [{ _id: chunk1, documentId: doc1, content: 'Old text', position: 0 }] }) }) } as any)
      .mockReturnValueOnce({ sort: () => ({ select: () => ({ lean: async () => [{ position: 0, content: 'New text' }] }) }) } as any)

    const updateSpy = vi.spyOn(ReportModel, 'findOneAndUpdate').mockResolvedValueOnce(null as any)
    const llm: LlmProvider = {
      generate: vi.fn().mockResolvedValue(JSON.stringify({
        executiveSummary: 'Exec',
        keyFindings: [],
        observations: [],
        sections: [],
        limitations: [],
      })),
    }

    await generateReport(reportId, 'gen-1', [userId], { llm })

    expect(updateSpy).toHaveBeenCalledWith(
      { _id: reportId, generationId: 'gen-1', status: 'processing' },
      expect.objectContaining({
        status: 'error',
        generationId: null,
        error: expect.stringMatching(/changed while the report was generating/i),
      }),
    )
  })
})

describe('reports API routes, locking, stale & cleanup (F07)', () => {
  it('returns 400 on >5 documents or invalid IDs, 404 on out-of-scope docs, and 409 on non-ready docs', async () => {
    const tooMany = await request(app)
      .post('/api/reports')
      .set('Authorization', `Bearer ${token}`)
      .send({ title: 'T', documentIds: [doc1, doc2, doc3, doc4, doc5, doc6] })
    expect(tooMany.status).toBe(400)

    const badId = await request(app)
      .post('/api/reports')
      .set('Authorization', `Bearer ${token}`)
      .send({ title: 'T', documentIds: ['not-an-id'] })
    expect(badId.status).toBe(400)

    vi.spyOn(DocumentModel, 'find').mockReturnValueOnce({
      select: () => ({ lean: async () => [{ _id: doc1, filename: 'a.pdf', status: 'ready' }] }),
    } as any)
    const outOfScope = await request(app)
      .post('/api/reports')
      .set('Authorization', `Bearer ${demoTokenA}`)
      .send({ title: 'Secret', documentIds: [doc1, doc2] })
    expect(outOfScope.status).toBe(404)

    vi.spyOn(DocumentModel, 'find').mockReturnValueOnce({
      select: () => ({ lean: async () => [{ _id: doc1, filename: 'a.pdf', status: 'processing' }] }),
    } as any)
    const notReady = await request(app)
      .post('/api/reports')
      .set('Authorization', `Bearer ${token}`)
      .send({ title: 'T', documentIds: [doc1] })
    expect(notReady.status).toBe(409)
  })

  it('expires stale processing report before creating a new identical POST request', async () => {
    vi.spyOn(DocumentModel, 'find').mockReturnValueOnce({
      select: () => ({ lean: async () => [{ _id: doc1, filename: 'a.pdf', status: 'ready' }] }),
    } as any)
    const expireSpy = vi.spyOn(ReportModel, 'updateMany').mockResolvedValueOnce({ modifiedCount: 1 } as any)
    vi.spyOn(ReportModel, 'findOne').mockReturnValueOnce({ lean: async () => null } as any)
    vi.spyOn(ReportModel, 'create').mockResolvedValueOnce({
      _id: reportId,
      title: 'Q4 Review',
      template: 'executive',
      documentIds: [doc1],
      status: 'processing',
      generationId: 'gen-fresh',
      createdAt: new Date(),
      updatedAt: new Date(),
    } as any)

    const res = await request(app)
      .post('/api/reports')
      .set('Authorization', `Bearer ${token}`)
      .send({ title: 'Q4 Review', template: 'executive', documentIds: [doc1] })

    expect(res.status).toBe(202)
    expect(expireSpy).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'processing' }),
      expect.objectContaining({ $set: expect.objectContaining({ status: 'error', generationId: null }) }),
    )
  })

  it('handles E11000 conflict by returning 202 for genuinely active processing report', async () => {
    vi.spyOn(DocumentModel, 'find').mockReturnValueOnce({
      select: () => ({ lean: async () => [{ _id: doc1, filename: 'a.pdf', status: 'ready' }] }),
    } as any)
    vi.spyOn(ReportModel, 'updateMany').mockResolvedValueOnce({ modifiedCount: 0 } as any)
    vi.spyOn(ReportModel, 'findOne')
      .mockReturnValueOnce({ lean: async () => null } as any)
      .mockReturnValueOnce({
        lean: async () => ({
          _id: reportId,
          title: 'Concurrent',
          template: 'executive',
          documentIds: [doc1],
          status: 'processing',
          generationId: 'gen-active',
          processingStartedAt: new Date(),
        }),
      } as any)
    vi.spyOn(ReportModel, 'create').mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 11000 }))

    const res = await request(app)
      .post('/api/reports')
      .set('Authorization', `Bearer ${token}`)
      .send({ title: 'Concurrent', template: 'executive', documentIds: [doc1] })

    expect(res.status).toBe(202)
    expect(res.body.id).toBe(reportId)
    expect(res.body.status).toBe('processing')
  })

  it('reports stale and deleted document statuses on GET /api/reports/:id', async () => {
    const doc1Fp = computeChunksFingerprint([{ position: 0, content: 'Same doc' }])
    vi.spyOn(ReportModel, 'findOne').mockReturnValueOnce({
      lean: async () => ({
        _id: reportId,
        title: 'Status Report',
        template: 'compliance',
        documentIds: [doc1, doc2],
        documentSnapshots: [
          { documentId: doc1, filename: 'a.pdf', fingerprint: doc1Fp },
          { documentId: doc2, filename: 'deleted-b.pdf', fingerprint: 'old-fp' },
        ],
        status: 'ready',
        executiveSummary: 'Summary',
        keyFindings: [],
        observations: [],
        sections: [],
        sources: [],
        limitations: [],
      }),
    } as any)
    vi.spyOn(DocumentModel, 'findOne')
      .mockReturnValueOnce({ select: () => ({ lean: async () => ({ _id: doc1, scopeKey: userId, status: 'ready' }) }) } as any)
      .mockReturnValueOnce({ select: () => ({ lean: async () => null }) } as any)
    vi.spyOn(ChunkModel, 'find').mockReturnValueOnce({
      sort: () => ({ select: () => ({ lean: async () => [{ position: 0, content: 'Same doc' }] }) }),
    } as any)

    const res = await request(app)
      .get(`/api/reports/${reportId}`)
      .set('Authorization', `Bearer ${token}`)

    expect(res.status).toBe(200)
    expect(res.body.status).toBe('stale')
    expect(res.body.stale).toBe(true)
    expect(res.body.documentStatuses).toEqual([
      { documentId: doc1, filename: 'a.pdf', status: 'current' },
      { documentId: doc2, filename: 'deleted-b.pdf', status: 'deleted' },
    ])
  })

  it('recovers timed-out processing report on GET and rotates generationId to null', async () => {
    vi.spyOn(ReportModel, 'findOne').mockReturnValueOnce({
      lean: async () => ({
        _id: reportId,
        title: 'Timed out',
        template: 'executive',
        documentIds: [doc1],
        status: 'processing',
        generationId: 'gen-stale',
        processingStartedAt: new Date(Date.now() - REPORT_STALE_PROCESSING_MS - 5000),
      }),
    } as any)
    const recoverSpy = vi.spyOn(ReportModel, 'findOneAndUpdate').mockReturnValueOnce({
      lean: async () => ({
        _id: reportId,
        title: 'Timed out',
        template: 'executive',
        documentIds: [doc1],
        status: 'error',
        error: 'Report generation timed out. Please retry.',
      }),
    } as any)

    const res = await request(app)
      .get(`/api/reports/${reportId}`)
      .set('Authorization', `Bearer ${token}`)

    expect(res.status).toBe(200)
    expect(res.body.status).toBe('error')
    expect(recoverSpy).toHaveBeenCalledWith(
      { _id: reportId, status: 'processing', generationId: 'gen-stale' },
      { $set: expect.objectContaining({ status: 'error', generationId: null }) },
      { new: true },
    )
  })

  it('uses compare-and-set locking on POST /api/reports/:id/retry', async () => {
    vi.spyOn(ReportModel, 'findOne').mockReturnValueOnce({
      lean: async () => ({ _id: reportId, title: 'Retry Me', template: 'executive', documentIds: [doc1], status: 'processing' }),
    } as any)
    vi.spyOn(DocumentModel, 'find').mockReturnValueOnce({
      select: () => ({ lean: async () => [{ _id: doc1, filename: 'a.pdf', status: 'ready' }] }),
    } as any)
    vi.spyOn(ReportModel, 'findOneAndUpdate').mockResolvedValueOnce(null as any)

    const res = await request(app)
      .post(`/api/reports/${reportId}/retry`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Forwarded-For', '10.0.0.7')
      .send({})

    expect(res.status).toBe(202)
    expect(res.body.status).toBe('processing')
  })

  it('deletes expired demo reports during cleanupExpiredDemoUploads', async () => {
    vi.spyOn(DocumentModel, 'find').mockReturnValueOnce({ select: () => ({ lean: async () => [] }) } as any)
    vi.spyOn(ConversationModel, 'find').mockReturnValueOnce({ select: () => ({ lean: async () => [] }) } as any)
    vi.spyOn(DocumentComparisonModel, 'deleteMany').mockResolvedValueOnce({ deletedCount: 0 } as any)
    vi.spyOn(QueryLogModel, 'deleteMany').mockResolvedValueOnce({ deletedCount: 0 } as any)
    const reportDeleteSpy = vi.spyOn(ReportModel, 'deleteMany').mockResolvedValueOnce({ deletedCount: 3 } as any)
    vi.spyOn(EvalDatasetModel, 'deleteMany').mockResolvedValueOnce({ deletedCount: 0 } as any)
    vi.spyOn(EvalRunModel, 'deleteMany').mockResolvedValueOnce({ deletedCount: 0 } as any)

    await cleanupExpiredDemoUploads(new Date())

    expect(reportDeleteSpy).toHaveBeenCalledWith(
      expect.objectContaining({ demoSessionId: { $exists: true, $nin: [null, ''] } }),
    )
  })

  it('uses safe print pagination rules (no break-inside: avoid on report root or sections)', () => {
    const css = readFileSync(resolve('d:/docuchat-main/client/src/styles.css'), 'utf8')
    expect(css).toContain('.report-print-root { display: block !important;')
    expect(css).toContain('break-inside: auto; page-break-inside: auto;')
    expect(css).toContain('.report-finding-card, .report-observation-card { break-inside: avoid;')
  })
})
