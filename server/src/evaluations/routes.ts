import { randomUUID } from 'node:crypto'
import { Router } from 'express'
import { Types } from 'mongoose'
import { z } from 'zod'
import { requireAuth } from '../auth/middleware.js'
import { evalRateLimiter } from '../config/rateLimit.js'
import { buildConversationScope } from '../conversations/scope.js'
import { buildDocumentScope, buildRetrievalScope, isDemoSession } from '../documents/scope.js'
import { ChunkModel } from '../models/Chunk.js'
import { DocumentModel } from '../models/Document.js'
import { EvalDatasetModel } from '../models/EvalDataset.js'
import { EvalRunModel } from '../models/EvalRun.js'
import {
  compareEvalRuns,
  computeDatasetSnapshotHash,
  EVAL_STALE_PROCESSING_MS,
  MAX_EVAL_ITEMS,
  runEvaluation,
  type SnapshotItem,
} from '../rag/evaluator.js'
import { computeChunksFingerprint } from '../rag/summarizer.js'

export const evaluationsRouter = Router()

const evalItemInputSchema = z.object({
  itemId: z.string().trim().min(1).max(64).optional(),
  question: z.string().trim().min(1, 'Question is required.').max(500),
  expectedAnswer: z.string().trim().max(2000).nullable().optional(),
  expectedDocumentIds: z.array(z.string().trim().min(1)).optional().default([]),
  expectedChunkIds: z.array(z.string().trim().min(1)).optional().default([]),
})

const datasetBodySchema = z.object({
  name: z.string().trim().min(1, 'Dataset name is required.').max(120),
  description: z.string().trim().max(500).optional().default(''),
  corpusDocumentIds: z.array(z.string().trim().min(1)).max(20).optional().default([]),
  items: z.array(evalItemInputSchema).max(MAX_EVAL_ITEMS).optional().default([]),
})

const createRunSchema = z.object({
  datasetId: z.string().trim().min(1),
  mode: z.enum(['hybrid', 'vector', 'keyword']).optional().default('hybrid'),
  topK: z.number().int().min(1).max(12).optional().default(5),
  rerank: z.enum(['heuristic', 'llm', 'none']).optional().default('heuristic'),
  groundednessMethod: z.enum(['heuristic', 'llm_judge', 'none']).optional().default('heuristic'),
  runAnswerGeneration: z.boolean().optional().default(true),
})

async function validateDatasetItems(
  rawItems: z.infer<typeof evalItemInputSchema>[],
  corpusDocIds: string[],
  user: Express.Request['user'],
  scopeKeys: string[],
): Promise<{ ok: true; items: SnapshotItem[] } | { ok: false; status: number; error: string }> {
  const docScope = buildDocumentScope(user)
  const corpusSet = corpusDocIds.length > 0 ? new Set(corpusDocIds) : null

  const normalized: SnapshotItem[] = []
  const allExpectedDocIds = new Set<string>()
  const allExpectedChunkIds = new Set<string>()

  for (const item of rawItems) {
    const expDocIds = Array.from(new Set(item.expectedDocumentIds))
    const expChunkIds = Array.from(new Set(item.expectedChunkIds))

    if (expDocIds.some((id) => !Types.ObjectId.isValid(id)) || expChunkIds.some((id) => !Types.ObjectId.isValid(id))) {
      return { ok: false, status: 400, error: 'Invalid expected document or chunk ID.' }
    }
    if (expChunkIds.length > 0 && expDocIds.length === 0) {
      return {
        ok: false,
        status: 400,
        error: 'expectedDocumentIds are required when specifying expectedChunkIds.',
      }
    }
    if (corpusSet && expDocIds.some((id) => !corpusSet.has(id))) {
      return {
        ok: false,
        status: 400,
        error: 'Every expected document must belong to the evaluation corpus.',
      }
    }

    expDocIds.forEach((id) => allExpectedDocIds.add(id))
    expChunkIds.forEach((id) => allExpectedChunkIds.add(id))

    normalized.push({
      itemId: item.itemId || randomUUID(),
      question: item.question,
      expectedAnswer: item.expectedAnswer ?? null,
      expectedDocumentIds: expDocIds,
      expectedChunkIds: expChunkIds,
    })
  }

  if (allExpectedDocIds.size > 0) {
    const foundDocs = await DocumentModel.find({
      _id: { $in: Array.from(allExpectedDocIds) },
      ...docScope,
    } as any)
      .select({ _id: 1, status: 1 })
      .lean()

    if (foundDocs.length !== allExpectedDocIds.size) {
      return { ok: false, status: 404, error: 'One or more expected documents were not found.' }
    }
    if (foundDocs.some((d) => d.status !== 'ready')) {
      return { ok: false, status: 409, error: 'All expected documents must be ready.' }
    }
  }

  if (allExpectedChunkIds.size > 0) {
    const foundChunks = await ChunkModel.find({
      _id: { $in: Array.from(allExpectedChunkIds) },
      scopeKey: { $in: scopeKeys },
    } as any)
      .select({ _id: 1, documentId: 1 })
      .lean()

    const chunkDocMap = new Map(foundChunks.map((c) => [String(c._id), String(c.documentId)]))
    for (const item of normalized) {
      const allowedDocs = new Set(item.expectedDocumentIds)
      for (const chunkId of item.expectedChunkIds) {
        const chunkDocId = chunkDocMap.get(chunkId)
        if (!chunkDocId) {
          return { ok: false, status: 404, error: 'One or more expected chunks were not found.' }
        }
        if (!allowedDocs.has(chunkDocId)) {
          return {
            ok: false,
            status: 400,
            error: 'Each expected chunk must belong to one of its declared expectedDocumentIds.',
          }
        }
      }
    }
  }

  return { ok: true, items: normalized }
}

function formatDataset(d: any) {
  return {
    id: String(d._id),
    name: d.name,
    description: d.description ?? '',
    corpusDocumentIds: (d.corpusDocumentIds ?? []).map((id: unknown) => String(id)),
    version: d.version ?? 1,
    itemCount: (d.items ?? []).length,
    items: (d.items ?? []).map((item: any) => ({
      itemId: item.itemId,
      question: item.question,
      expectedAnswer: item.expectedAnswer ?? null,
      expectedDocumentIds: (item.expectedDocumentIds ?? []).map((id: unknown) => String(id)),
      expectedChunkIds: (item.expectedChunkIds ?? []).map((id: unknown) => String(id)),
    })),
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
  }
}

function formatRunSummary(r: any) {
  return {
    id: String(r._id),
    datasetId: r.datasetId ? String(r.datasetId) : null,
    datasetName: r.datasetSnapshot?.name ?? 'Deleted dataset',
    datasetVersion: r.datasetSnapshot?.version ?? 1,
    snapshotHash: r.datasetSnapshot?.snapshotHash ?? '',
    config: {
      mode: r.config.mode,
      topK: r.config.topK,
      rerank: r.config.rerank,
      groundednessMethod: r.config.groundednessMethod,
      runAnswerGeneration: r.config.runAnswerGeneration,
      corpusDocumentIds: (r.config.corpusDocumentIds ?? []).map((id: unknown) => String(id)),
    },
    status: r.status,
    error: r.error ?? null,
    metrics: r.metrics ?? {},
    completedAt: r.completedAt ?? null,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  }
}

async function evaluateRunFreshness(run: any, user: Express.Request['user']) {
  const snapshots: Array<{ documentId: unknown; filename: string; fingerprint: string }> =
    run.documentSnapshots ?? []
  const documentStatuses: Array<{ documentId: string; filename: string; status: 'current' | 'modified' | 'deleted' }> = []
  let stale = false

  for (const snap of snapshots) {
    const docId = String(snap.documentId)
    const doc = await DocumentModel.findOne({ _id: docId, ...buildDocumentScope(user) } as any)
      .select({ _id: 1, scopeKey: 1, status: 1 })
      .lean()
    if (!doc) {
      documentStatuses.push({ documentId: docId, filename: snap.filename, status: 'deleted' })
      stale = true
      continue
    }
    if (doc.status !== 'ready') {
      documentStatuses.push({ documentId: docId, filename: snap.filename, status: 'modified' })
      stale = true
      continue
    }
    const chunks = await ChunkModel.find({ documentId: doc._id, scopeKey: doc.scopeKey } as any)
      .sort({ position: 1 })
      .select({ position: 1, content: 1, _id: 0 })
      .lean() as Array<{ position: number; content: string }>
    if (computeChunksFingerprint(chunks) !== snap.fingerprint) {
      documentStatuses.push({ documentId: docId, filename: snap.filename, status: 'modified' })
      stale = true
    } else {
      documentStatuses.push({ documentId: docId, filename: snap.filename, status: 'current' })
    }
  }

  return { stale, documentStatuses }
}

// --- Datasets ---

evaluationsRouter.get('/datasets', requireAuth, async (req, res) => {
  const list = await EvalDatasetModel.find(buildConversationScope(req.user) as any)
    .sort({ createdAt: -1 })
    .lean()
  res.json(list.map(formatDataset))
})

evaluationsRouter.get('/datasets/:id', requireAuth, async (req, res) => {
  if (!Types.ObjectId.isValid(String(req.params.id))) {
    return res.status(400).json({ error: 'Invalid dataset ID.' })
  }
  const dataset = await EvalDatasetModel.findOne({
    _id: req.params.id,
    ...buildConversationScope(req.user),
  } as any).lean()
  if (!dataset) return res.status(404).json({ error: 'Dataset not found.' })
  res.json(formatDataset(dataset))
})

evaluationsRouter.post('/datasets', requireAuth, async (req, res) => {
  const parsed = datasetBodySchema.safeParse(req.body ?? {})
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid dataset body.' })
  }

  const { name, description, corpusDocumentIds, items } = parsed.data
  if (corpusDocumentIds.some((id) => !Types.ObjectId.isValid(id))) {
    return res.status(400).json({ error: 'Invalid corpus document ID.' })
  }
  const uniqueCorpus = Array.from(new Set(corpusDocumentIds)).sort()

  if (uniqueCorpus.length > 0) {
    const corpusDocs = await DocumentModel.find({
      _id: { $in: uniqueCorpus },
      ...buildDocumentScope(req.user),
    } as any)
      .select({ _id: 1, status: 1 })
      .lean()
    if (corpusDocs.length !== uniqueCorpus.length) {
      return res.status(404).json({ error: 'One or more corpus documents were not found.' })
    }
    if (corpusDocs.some((d) => d.status !== 'ready')) {
      return res.status(409).json({ error: 'All corpus documents must be ready.' })
    }
  }

  const validation = await validateDatasetItems(items, uniqueCorpus, req.user, buildRetrievalScope(req.user))
  if (!validation.ok) return res.status(validation.status).json({ error: validation.error })

  const user = req.user!
  const dataset = await EvalDatasetModel.create({
    userId: user.userId,
    demoSessionId: isDemoSession(user) ? user.demoSessionId : null,
    scopeKey: isDemoSession(user) ? user.demoSessionId : user.userId,
    name,
    description,
    corpusDocumentIds: uniqueCorpus,
    version: 1,
    items: validation.items,
  })

  res.status(201).json(formatDataset(dataset))
})

evaluationsRouter.put('/datasets/:id', requireAuth, async (req, res) => {
  if (!Types.ObjectId.isValid(String(req.params.id))) {
    return res.status(400).json({ error: 'Invalid dataset ID.' })
  }
  const parsed = datasetBodySchema.safeParse(req.body ?? {})
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid dataset body.' })
  }

  const { name, description, corpusDocumentIds, items } = parsed.data
  if (corpusDocumentIds.some((id) => !Types.ObjectId.isValid(id))) {
    return res.status(400).json({ error: 'Invalid corpus document ID.' })
  }
  const uniqueCorpus = Array.from(new Set(corpusDocumentIds)).sort()

  const validation = await validateDatasetItems(items, uniqueCorpus, req.user, buildRetrievalScope(req.user))
  if (!validation.ok) return res.status(validation.status).json({ error: validation.error })

  const updated = await EvalDatasetModel.findOneAndUpdate(
    { _id: req.params.id, ...buildConversationScope(req.user) } as any,
    {
      $set: { name, description, corpusDocumentIds: uniqueCorpus, items: validation.items },
      $inc: { version: 1 },
    },
    { new: true },
  ).lean()

  if (!updated) return res.status(404).json({ error: 'Dataset not found.' })
  res.json(formatDataset(updated))
})

evaluationsRouter.delete('/datasets/:id', requireAuth, async (req, res) => {
  if (!Types.ObjectId.isValid(String(req.params.id))) {
    return res.status(400).json({ error: 'Invalid dataset ID.' })
  }
  const convoScope = buildConversationScope(req.user)
  const deleted = await EvalDatasetModel.findOneAndDelete({
    _id: req.params.id,
    ...convoScope,
  } as any).lean()
  if (!deleted) return res.status(404).json({ error: 'Dataset not found.' })

  // Preserve historical EvalRun records and snapshots; only detach datasetId safely.
  await EvalRunModel.updateMany(
    { datasetId: deleted._id, ...convoScope } as any,
    { $set: { datasetId: null } },
  )

  res.json({ ok: true })
})

// --- Runs ---

evaluationsRouter.get('/runs', requireAuth, async (req, res) => {
  const filter: Record<string, unknown> = { ...buildConversationScope(req.user) }
  if (typeof req.query.datasetId === 'string' && req.query.datasetId.trim()) {
    if (!Types.ObjectId.isValid(req.query.datasetId.trim())) {
      return res.status(400).json({ error: 'Invalid datasetId filter.' })
    }
    filter.datasetId = req.query.datasetId.trim()
  }
  const list = await EvalRunModel.find(filter as any).sort({ createdAt: -1 }).lean()
  res.json(list.map(formatRunSummary))
})

evaluationsRouter.get('/runs/compare', requireAuth, async (req, res) => {
  const leftId = typeof req.query.leftId === 'string' ? req.query.leftId.trim() : ''
  const rightId = typeof req.query.rightId === 'string' ? req.query.rightId.trim() : ''
  if (!Types.ObjectId.isValid(leftId) || !Types.ObjectId.isValid(rightId)) {
    return res.status(400).json({ error: 'Valid leftId and rightId query parameters are required.' })
  }
  const convoScope = buildConversationScope(req.user)
  const [left, right] = await Promise.all([
    EvalRunModel.findOne({ _id: leftId, ...convoScope } as any).lean(),
    EvalRunModel.findOne({ _id: rightId, ...convoScope } as any).lean(),
  ])
  if (!left || !right) return res.status(404).json({ error: 'One or both evaluation runs were not found.' })

  res.json({
    left: formatRunSummary(left),
    right: formatRunSummary(right),
    comparison: compareEvalRuns(left, right),
  })
})

evaluationsRouter.get('/runs/:id', requireAuth, async (req, res) => {
  if (!Types.ObjectId.isValid(String(req.params.id))) {
    return res.status(400).json({ error: 'Invalid evaluation run ID.' })
  }
  const run = await EvalRunModel.findOne({
    _id: req.params.id,
    ...buildConversationScope(req.user),
  } as any).lean()
  if (!run) return res.status(404).json({ error: 'Evaluation run not found.' })

  if (run.status === 'processing') {
    const startedAt = run.processingStartedAt ? new Date(run.processingStartedAt).getTime() : 0
    if (Date.now() - startedAt > EVAL_STALE_PROCESSING_MS) {
      const recovered = await EvalRunModel.findOneAndUpdate(
        { _id: run._id, status: 'processing', generationId: run.generationId },
        {
          $set: {
            status: 'error',
            generationId: null,
            error: 'Evaluation run timed out. Partial results were preserved.',
          },
        },
        { new: true },
      ).lean()
      if (recovered && recovered.status === 'error') {
        return res.json({
          ...formatRunSummary(recovered),
          stale: false,
          documentStatuses: [],
          results: recovered.results ?? [],
        })
      }
    }
    return res.json({
      ...formatRunSummary(run),
      stale: false,
      documentStatuses: [],
      results: run.results ?? [],
    })
  }

  const freshness = run.status === 'ready'
    ? await evaluateRunFreshness(run, req.user)
    : { stale: false, documentStatuses: [] }

  res.json({
    ...formatRunSummary(run),
    stale: freshness.stale,
    documentStatuses: freshness.documentStatuses,
    results: run.results ?? [],
  })
})

evaluationsRouter.post('/runs', requireAuth, evalRateLimiter, async (req, res) => {
  const parsed = createRunSchema.safeParse(req.body ?? {})
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid evaluation run request.' })
  }

  const { datasetId, mode, topK, rerank, groundednessMethod, runAnswerGeneration } = parsed.data
  if (!Types.ObjectId.isValid(datasetId)) {
    return res.status(400).json({ error: 'Invalid dataset ID.' })
  }

  const dataset = await EvalDatasetModel.findOne({
    _id: datasetId,
    ...buildConversationScope(req.user),
  } as any).lean()
  if (!dataset) return res.status(404).json({ error: 'Dataset not found.' })
  if (!dataset.items || dataset.items.length === 0) {
    return res.status(400).json({ error: 'Cannot run evaluation on an empty dataset.' })
  }

  const docScope = buildDocumentScope(req.user)
  const scopeKeys = buildRetrievalScope(req.user)

  // Freeze the resolved evaluation corpus ONCE at run creation.
  const declaredCorpus: string[] = (dataset.corpusDocumentIds ?? []).map((id: unknown) => String(id))
  let corpusDocs: Array<{ _id: unknown; filename: string; status: string; scopeKey: string }>

  if (declaredCorpus.length === 0) {
    corpusDocs = await DocumentModel.find({ ...docScope, status: 'ready' } as any)
      .select({ _id: 1, filename: 1, status: 1, scopeKey: 1 })
      .lean()
    if (corpusDocs.length === 0) {
      return res.status(400).json({ error: 'No ready documents are available to evaluate.' })
    }
  } else {
    corpusDocs = await DocumentModel.find({ _id: { $in: declaredCorpus }, ...docScope } as any)
      .select({ _id: 1, filename: 1, status: 1, scopeKey: 1 })
      .lean()
    if (corpusDocs.length !== declaredCorpus.length) {
      return res.status(404).json({ error: 'One or more corpus documents were not found.' })
    }
    if (corpusDocs.some((d) => d.status !== 'ready')) {
      return res.status(409).json({ error: 'All corpus documents must be ready.' })
    }
  }

  const resolvedCorpusDocumentIds = corpusDocs.map((d) => String(d._id)).sort()
  const rawItems = dataset.items.map((item: any) => ({
    itemId: item.itemId,
    question: item.question,
    expectedAnswer: item.expectedAnswer ?? null,
    expectedDocumentIds: (item.expectedDocumentIds ?? []).map((id: unknown) => String(id)),
    expectedChunkIds: (item.expectedChunkIds ?? []).map((id: unknown) => String(id)),
  }))

  const validation = await validateDatasetItems(rawItems, resolvedCorpusDocumentIds, req.user, scopeKeys)
  if (!validation.ok) return res.status(validation.status).json({ error: validation.error })

  // Capture fingerprints for every frozen corpus document.
  const documentSnapshots = []
  for (const doc of corpusDocs) {
    const chunks = await ChunkModel.find({ documentId: doc._id, scopeKey: doc.scopeKey } as any)
      .sort({ position: 1 })
      .select({ position: 1, content: 1, _id: 0 })
      .lean() as Array<{ position: number; content: string }>
    documentSnapshots.push({
      documentId: doc._id,
      filename: doc.filename,
      fingerprint: computeChunksFingerprint(chunks),
    })
  }

  const effectiveGroundedness = runAnswerGeneration ? groundednessMethod : 'none'
  const snapshotHash = computeDatasetSnapshotHash(
    dataset.name,
    dataset.version,
    resolvedCorpusDocumentIds,
    validation.items,
  )

  const user = req.user!
  const generationId = randomUUID()
  const run = await EvalRunModel.create({
    userId: user.userId,
    demoSessionId: isDemoSession(user) ? user.demoSessionId : null,
    scopeKey: isDemoSession(user) ? user.demoSessionId : user.userId,
    datasetId: dataset._id,
    datasetSnapshot: {
      name: dataset.name,
      version: dataset.version,
      snapshotHash,
      corpusDocumentIds: resolvedCorpusDocumentIds,
      items: validation.items,
    },
    documentSnapshots,
    config: {
      mode,
      topK,
      rerank,
      groundednessMethod: effectiveGroundedness,
      runAnswerGeneration,
      corpusDocumentIds: resolvedCorpusDocumentIds,
    },
    status: 'processing',
    error: null,
    generationId,
    processingStartedAt: new Date(),
    metrics: {
      totalItems: validation.items.length,
      completedItems: 0,
      failedItems: 0,
      groundednessMethod: effectiveGroundedness,
    },
    results: [],
  })

  void runEvaluation(String(run._id), generationId, scopeKeys)

  res.status(202).json(formatRunSummary(run))
})

evaluationsRouter.delete('/runs/:id', requireAuth, async (req, res) => {
  if (!Types.ObjectId.isValid(String(req.params.id))) {
    return res.status(400).json({ error: 'Invalid evaluation run ID.' })
  }
  const run = await EvalRunModel.findOne({
    _id: req.params.id,
    ...buildConversationScope(req.user),
  } as any)
  if (!run) return res.status(404).json({ error: 'Evaluation run not found.' })

  await run.deleteOne()
  res.json({ ok: true })
})
