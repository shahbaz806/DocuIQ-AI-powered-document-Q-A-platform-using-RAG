import { randomUUID } from 'node:crypto'
import { Router } from 'express'
import { Types } from 'mongoose'
import { z } from 'zod'
import { requireAuth } from '../auth/middleware.js'
import { comparisonRateLimiter } from '../config/rateLimit.js'
import { buildConversationScope } from '../conversations/scope.js'
import { buildDocumentScope, buildRetrievalScope, isDemoSession } from '../documents/scope.js'
import { ChunkModel } from '../models/Chunk.js'
import { DocumentModel } from '../models/Document.js'
import { DocumentComparisonModel } from '../models/DocumentComparison.js'
import {
  COMPARISON_STALE_PROCESSING_MS,
  generateDocumentComparison,
} from '../rag/comparator.js'
import { computeChunksFingerprint } from '../rag/summarizer.js'

export const comparisonsRouter = Router()

const createComparisonSchema = z.object({
  leftDocumentId: z.string().trim().min(1),
  rightDocumentId: z.string().trim().min(1),
  focus: z.string().trim().max(240).optional(),
})

function formatCitation(c: any) {
  return {
    documentId: String(c.documentId),
    filename: c.filename,
    chunkId: String(c.chunkId),
    snippet: c.snippet,
    pageNumber: c.pageNumber ?? null,
    pageEnd: c.pageEnd ?? null,
    position: c.position ?? null,
  }
}

function formatComparisonSummary(c: any) {
  return {
    id: String(c._id),
    leftDocumentId: String(c.leftDocumentId),
    rightDocumentId: String(c.rightDocumentId),
    leftFilename: c.leftFilename,
    rightFilename: c.rightFilename,
    focus: c.focus ?? null,
    status: c.status,
    error: c.error ?? null,
    generatedAt: c.generatedAt ?? null,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  }
}

function formatComparisonDetail(c: any, opts: { stale: boolean; leftState: string; rightState: string }) {
  const effectiveStatus = c.status === 'ready' && opts.stale ? 'stale' : c.status
  return {
    ...formatComparisonSummary(c),
    status: effectiveStatus,
    stale: opts.stale,
    documentStatus: {
      left: opts.leftState,
      right: opts.rightState,
    },
    overview: c.overview ?? '',
    importantChanges: (c.importantChanges ?? []).map((item: any) => ({
      title: item.title,
      category: item.category ?? 'other',
      description: item.description,
      impact: item.impact,
      leftEvidence: (item.leftEvidence ?? []).map(formatCitation),
      rightEvidence: (item.rightEvidence ?? []).map(formatCitation),
    })),
    added: (c.added ?? []).map((item: any) => ({
      item: item.item,
      description: item.description,
      rightEvidence: (item.rightEvidence ?? []).map(formatCitation),
    })),
    removed: (c.removed ?? []).map((item: any) => ({
      item: item.item,
      description: item.description,
      leftEvidence: (item.leftEvidence ?? []).map(formatCitation),
    })),
    modified: (c.modified ?? []).map((item: any) => ({
      topic: item.topic,
      leftValue: item.leftValue,
      rightValue: item.rightValue,
      summary: item.summary,
      leftEvidence: (item.leftEvidence ?? []).map(formatCitation),
      rightEvidence: (item.rightEvidence ?? []).map(formatCitation),
    })),
    supportingEvidence: (c.supportingEvidence ?? []).map(formatCitation),
    limitations: c.limitations ?? [],
  }
}

async function evaluateDocumentFreshness(
  comp: any,
  user: Express.Request['user'],
): Promise<{ stale: boolean; leftState: 'current' | 'modified' | 'deleted'; rightState: 'current' | 'modified' | 'deleted' }> {
  const [leftDoc, rightDoc] = await Promise.all([
    DocumentModel.findOne({ _id: comp.leftDocumentId, ...buildDocumentScope(user) } as any)
      .select({ _id: 1, scopeKey: 1, status: 1 })
      .lean(),
    DocumentModel.findOne({ _id: comp.rightDocumentId, ...buildDocumentScope(user) } as any)
      .select({ _id: 1, scopeKey: 1, status: 1 })
      .lean(),
  ])

  let leftState: 'current' | 'modified' | 'deleted' = 'current'
  if (!leftDoc) {
    leftState = 'deleted'
  } else if (leftDoc.status !== 'ready') {
    leftState = 'modified'
  } else {
    const leftChunks = await ChunkModel.find({ documentId: leftDoc._id, scopeKey: leftDoc.scopeKey })
      .sort({ position: 1 })
      .select({ position: 1, content: 1, _id: 0 })
      .lean()
    if (computeChunksFingerprint(leftChunks) !== comp.leftFingerprint) {
      leftState = 'modified'
    }
  }

  let rightState: 'current' | 'modified' | 'deleted' = 'current'
  if (!rightDoc) {
    rightState = 'deleted'
  } else if (rightDoc.status !== 'ready') {
    rightState = 'modified'
  } else {
    const rightChunks = await ChunkModel.find({ documentId: rightDoc._id, scopeKey: rightDoc.scopeKey })
      .sort({ position: 1 })
      .select({ position: 1, content: 1, _id: 0 })
      .lean()
    if (computeChunksFingerprint(rightChunks) !== comp.rightFingerprint) {
      rightState = 'modified'
    }
  }

  return {
    stale: leftState !== 'current' || rightState !== 'current',
    leftState,
    rightState,
  }
}

comparisonsRouter.get('/', requireAuth, async (req, res) => {
  const list = await DocumentComparisonModel.find(buildConversationScope(req.user) as any)
    .sort({ createdAt: -1 })
    .lean()
  res.json(list.map(formatComparisonSummary))
})

comparisonsRouter.get('/:id', requireAuth, async (req, res) => {
  if (!Types.ObjectId.isValid(String(req.params.id))) {
    return res.status(400).json({ error: 'Invalid comparison ID.' })
  }

  const comp = await DocumentComparisonModel.findOne({
    _id: req.params.id,
    ...buildConversationScope(req.user),
  } as any).lean()
  if (!comp) return res.status(404).json({ error: 'Comparison not found.' })

  if (comp.status === 'processing') {
    const startedAt = comp.processingStartedAt ? new Date(comp.processingStartedAt).getTime() : 0
    if (Date.now() - startedAt > COMPARISON_STALE_PROCESSING_MS) {
      const recovered = await DocumentComparisonModel.findOneAndUpdate(
        { _id: comp._id, status: 'processing', generationId: comp.generationId },
        { $set: { status: 'error', error: 'Document comparison timed out. Please retry.' } },
        { new: true },
      ).lean()
      if (recovered && recovered.status === 'error') {
        return res.json(formatComparisonDetail(recovered, { stale: false, leftState: 'current', rightState: 'current' }))
      }
    }
    return res.json(formatComparisonDetail(comp, { stale: false, leftState: 'current', rightState: 'current' }))
  }

  if (comp.status !== 'ready') {
    return res.json(formatComparisonDetail(comp, { stale: false, leftState: 'current', rightState: 'current' }))
  }

  const freshness = await evaluateDocumentFreshness(comp, req.user)
  res.json(formatComparisonDetail(comp, freshness))
})

comparisonsRouter.post('/', requireAuth, comparisonRateLimiter, async (req, res) => {
  const parsed = createComparisonSchema.safeParse(req.body ?? {})
  if (!parsed.success) {
    return res.status(400).json({ error: 'Please select two documents to compare.' })
  }

  const { leftDocumentId, rightDocumentId, focus } = parsed.data
  if (!Types.ObjectId.isValid(leftDocumentId) || !Types.ObjectId.isValid(rightDocumentId)) {
    return res.status(400).json({ error: 'One or more document IDs are invalid.' })
  }
  if (leftDocumentId === rightDocumentId) {
    return res.status(400).json({ error: 'Please select two different documents to compare.' })
  }

  const scope = buildDocumentScope(req.user)
  const [leftDoc, rightDoc] = await Promise.all([
    DocumentModel.findOne({ _id: leftDocumentId, ...scope } as any).select({ _id: 1, filename: 1, status: 1 }).lean(),
    DocumentModel.findOne({ _id: rightDocumentId, ...scope } as any).select({ _id: 1, filename: 1, status: 1 }).lean(),
  ])

  if (!leftDoc || !rightDoc) {
    return res.status(404).json({ error: 'One or more selected documents were not found.' })
  }
  if (leftDoc.status !== 'ready' || rightDoc.status !== 'ready') {
    return res.status(409).json({ error: 'Both documents must finish processing before comparison.' })
  }

  const user = req.user!
  const generationId = randomUUID()
  const now = new Date()
  const scopeKey = isDemoSession(user) ? user.demoSessionId : user.userId

  const comp = await DocumentComparisonModel.create({
    userId: user.userId,
    demoSessionId: isDemoSession(user) ? user.demoSessionId : null,
    scopeKey,
    leftDocumentId: leftDoc._id,
    rightDocumentId: rightDoc._id,
    leftFilename: leftDoc.filename,
    rightFilename: rightDoc.filename,
    focus: focus || null,
    status: 'processing',
    error: null,
    generationId,
    processingStartedAt: now,
  })

  void generateDocumentComparison(String(comp._id), generationId, buildRetrievalScope(user))

  res.status(202).json(formatComparisonSummary(comp))
})

comparisonsRouter.post('/:id/retry', requireAuth, comparisonRateLimiter, async (req, res) => {
  if (!Types.ObjectId.isValid(String(req.params.id))) {
    return res.status(400).json({ error: 'Invalid comparison ID.' })
  }

  const existing = await DocumentComparisonModel.findOne({
    _id: req.params.id,
    ...buildConversationScope(req.user),
  } as any).lean()
  if (!existing) return res.status(404).json({ error: 'Comparison not found.' })

  const scope = buildDocumentScope(req.user)
  const [leftDoc, rightDoc] = await Promise.all([
    DocumentModel.findOne({ _id: existing.leftDocumentId, ...scope } as any).select({ _id: 1, filename: 1, status: 1 }).lean(),
    DocumentModel.findOne({ _id: existing.rightDocumentId, ...scope } as any).select({ _id: 1, filename: 1, status: 1 }).lean(),
  ])

  if (!leftDoc || !rightDoc) {
    return res.status(404).json({ error: 'One or both documents are no longer available.' })
  }
  if (leftDoc.status !== 'ready' || rightDoc.status !== 'ready') {
    return res.status(409).json({ error: 'Both documents must finish processing before comparison.' })
  }

  const generationId = randomUUID()
  const now = new Date()
  const staleCutoff = new Date(now.getTime() - COMPARISON_STALE_PROCESSING_MS)

  const locked = await DocumentComparisonModel.findOneAndUpdate(
    {
      _id: existing._id,
      ...buildConversationScope(req.user),
      $or: [
        { status: { $ne: 'processing' } },
        { processingStartedAt: { $lt: staleCutoff } },
        { processingStartedAt: null },
      ],
    } as any,
    {
      $set: {
        status: 'processing',
        error: null,
        generationId,
        processingStartedAt: now,
        leftFilename: leftDoc.filename,
        rightFilename: rightDoc.filename,
      },
    },
    { new: true },
  )

  if (!locked) {
    return res.status(202).json(formatComparisonSummary(existing))
  }

  void generateDocumentComparison(String(locked._id), generationId, buildRetrievalScope(req.user))

  res.status(202).json(formatComparisonSummary(locked))
})

comparisonsRouter.delete('/:id', requireAuth, async (req, res) => {
  if (!Types.ObjectId.isValid(String(req.params.id))) {
    return res.status(400).json({ error: 'Invalid comparison ID.' })
  }
  const comp = await DocumentComparisonModel.findOne({
    _id: req.params.id,
    ...buildConversationScope(req.user),
  } as any)
  if (!comp) return res.status(404).json({ error: 'Comparison not found.' })

  await comp.deleteOne()
  res.json({ ok: true })
})
