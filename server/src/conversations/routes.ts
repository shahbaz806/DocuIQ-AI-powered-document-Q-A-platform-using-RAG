import { Router, type Request, type Response, type NextFunction } from 'express'
import { Types } from 'mongoose'
import { z } from 'zod'
import { ConversationModel } from '../models/Conversation.js'
import { DocumentModel } from '../models/Document.js'
import { MessageModel } from '../models/Message.js'
import { QueryLogModel, type QueryOutcome, type QueryRetrievalMode } from '../models/QueryLog.js'
import { requireAuth } from '../auth/middleware.js'
import { answerQuestion } from '../rag/answer.js'
import { isRateLimitError } from '../rag/provider.js'
import { chatRateLimiter } from '../config/rateLimit.js'
import { buildDocumentScope, buildRetrievalScope, isDemoSession } from '../documents/scope.js'
import { buildConversationScope } from './scope.js'

export const conversationsRouter = Router()
export const MAX_SELECTED_DOCUMENTS = 5

const retrievalOptionsSchema = z.object({
  mode: z.enum(['hybrid', 'vector', 'keyword']).optional(),
  topK: z.number().int().min(1).max(12).optional(),
  rerank: z.enum(['heuristic', 'llm', 'none']).optional(),
})

const chatRequestSchema = z.object({
  question: z.string().trim().min(1, 'Please enter a question.'),
  conversationId: z.string().nullable().optional(),
  documentIds: z.array(z.string()).optional(),
  retrieval: retrievalOptionsSchema.optional(),
})

function titleFrom(question: string): string {
  return question.length > 60 ? `${question.slice(0, 60)}...` : question
}

conversationsRouter.get('/', requireAuth, async (req, res) => {
  const list = await ConversationModel.find(buildConversationScope(req.user) as any)
    .sort({ updatedAt: -1 })
    .lean()
  res.json(list.map((c) => ({
    id: String(c._id),
    title: c.title,
    updatedAt: c.updatedAt,
    selectedDocumentIds: Array.isArray((c as any).selectedDocumentIds)
      ? (c as any).selectedDocumentIds.map((id: unknown) => String(id))
      : [],
  })))
})

conversationsRouter.get('/:id', requireAuth, async (req, res) => {
  if (!Types.ObjectId.isValid(String(req.params.id))) {
    return res.status(400).json({ error: 'Invalid conversation ID.' })
  }
  const convo = await ConversationModel.findOne({
    _id: req.params.id,
    ...buildConversationScope(req.user),
  }).lean()
  if (!convo) return res.status(404).json({ error: 'Conversation not found.' })

  const messages = await MessageModel.find({ conversationId: convo._id })
    .sort({ createdAt: 1 })
    .lean()

  res.json({
    id: String(convo._id),
    title: convo.title,
    selectedDocumentIds: Array.isArray((convo as any).selectedDocumentIds)
      ? (convo as any).selectedDocumentIds.map((id: unknown) => String(id))
      : [],
    messages: messages.map((m) => ({
      id: String(m._id),
      role: m.role,
      content: m.content,
      sources: (m.sources ?? []).map((s: any) => ({
        documentId: String(s.documentId),
        filename: s.filename,
        chunkId: String(s.chunkId),
        snippet: s.snippet,
        pageNumber: s.pageNumber ?? null,
        pageEnd: s.pageEnd ?? null,
        position: s.position ?? null,
      })),
      createdAt: m.createdAt,
    })),
  })
})

function chatTelemetryMiddleware(req: Request, res: Response, next: NextFunction) {
  const startedAt = Date.now()
  let recorded = false

  res.once('finish', () => {
    if (recorded || !req.user) return
    const meta = res.locals.chatTelemetry as
      | { outcome?: 'grounded' | 'ungrounded'; retrievalMode?: QueryRetrievalMode; sourceCount?: number; documentFilterCount?: number }
      | undefined

    let outcome: QueryOutcome | null = null
    if (res.statusCode === 429) {
      outcome = 'rate_limited'
    } else if (res.statusCode >= 500) {
      outcome = 'error'
    } else if (res.statusCode >= 200 && res.statusCode < 300 && meta?.outcome) {
      outcome = meta.outcome
    }

    if (!outcome) return
    recorded = true

    const user = req.user
    const scopeKey = isDemoSession(user) ? user.demoSessionId : user.userId
    const latencyMs = Math.max(0, Date.now() - startedAt)

    void QueryLogModel.create({
      userId: user.userId,
      demoSessionId: isDemoSession(user) ? user.demoSessionId : null,
      scopeKey,
      outcome,
      retrievalMode: meta?.retrievalMode ?? 'not_run',
      latencyMs,
      sourceCount: meta?.sourceCount ?? 0,
      documentFilterCount: meta?.documentFilterCount ?? 0,
    }).catch(() => {
      // Telemetry failures must never disrupt chat responses.
    })
  })

  next()
}

conversationsRouter.post('/chat', requireAuth, chatTelemetryMiddleware, chatRateLimiter, async (req, res) => {
  const parsed = chatRequestSchema.safeParse(req.body ?? {})
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return res.status(400).json({ error: issue?.message ?? 'Invalid request body.' })
  }

  const { question, conversationId, documentIds, retrieval } = parsed.data
  if (conversationId && !Types.ObjectId.isValid(conversationId)) {
    return res.status(400).json({ error: 'Invalid conversation ID.' })
  }

  let selectedDocumentIds: string[] = []
  if (documentIds !== undefined) {
    if (documentIds.some((id) => !Types.ObjectId.isValid(id))) {
      return res.status(400).json({ error: 'One or more document IDs are invalid.' })
    }
    selectedDocumentIds = Array.from(new Set(documentIds))
    if (selectedDocumentIds.length > MAX_SELECTED_DOCUMENTS) {
      return res.status(400).json({
        error: `You can select up to ${MAX_SELECTED_DOCUMENTS} documents at a time.`,
      })
    }
  }

  if (selectedDocumentIds.length > 0) {
    const docs = await DocumentModel.find({
      _id: { $in: selectedDocumentIds },
      ...buildDocumentScope(req.user),
    } as any)
      .select({ _id: 1, status: 1 })
      .lean()

    if (docs.length !== selectedDocumentIds.length) {
      return res.status(404).json({ error: 'One or more selected documents were not found.' })
    }
    if (docs.some((d) => d.status !== 'ready')) {
      return res.status(409).json({
        error: 'One or more selected documents are still processing or unavailable.',
      })
    }
  }

  // Resolve an existing conversation up front, but do not create one yet.
  // Nothing is persisted until we have a successful answer, so a failed or
  // rate-limited generation never leaves an orphan conversation or a lone
  // user message with no reply.
  const existing = conversationId
    ? await ConversationModel.findOne({ _id: conversationId, ...buildConversationScope(req.user) } as any)
    : null

  if (conversationId && !existing) {
    return res.status(404).json({ error: 'Conversation not found.' })
  }

  const effectiveRetrievalMode: QueryRetrievalMode = retrieval?.mode ?? 'hybrid'
  res.locals.chatTelemetry = {
    retrievalMode: effectiveRetrievalMode,
    documentFilterCount: selectedDocumentIds.length,
    sourceCount: 0,
  }

  let result
  try {
    const answerOpts: Parameters<typeof answerQuestion>[1] = {
      scopeKeys: buildRetrievalScope(req.user),
      documentIds: selectedDocumentIds.length > 0 ? selectedDocumentIds : undefined,
    }
    if (retrieval) answerOpts.retrieval = retrieval
    result = await answerQuestion(question, answerOpts)
  } catch (err) {
    // Retries are already exhausted inside the provider, so reaching here means
    // the free tier is genuinely saturated rather than momentarily busy.
    const rateLimited = isRateLimitError(err)
    return res.status(rateLimited ? 429 : 500).json({
      error: rateLimited
        ? 'The assistant is busy right now. Please try again in a moment.'
        : 'The assistant could not answer that. Please try again.',
    })
  }

  const convo =
    existing ??
    (await ConversationModel.create({
      userId: req.user!.userId,
      demoSessionId: isDemoSession(req.user) ? req.user.demoSessionId : null,
      isDemoExample: false,
      title: titleFrom(question),
      selectedDocumentIds,
    }))

  await MessageModel.create({
    conversationId: convo._id,
    role: 'user',
    content: question,
  })

  const assistantMessage = await MessageModel.create({
    conversationId: convo._id,
    role: 'assistant',
    content: result.answer,
    sources: result.sources.map((s) => ({
      documentId: s.documentId,
      filename: s.filename,
      chunkId: s.chunkId,
      snippet: s.snippet,
      pageNumber: s.pageNumber ?? null,
      pageEnd: s.pageEnd ?? null,
      position: s.position ?? null,
    })),
  })

  const convoUpdate: Record<string, unknown> = { updatedAt: new Date() }
  if (existing && documentIds !== undefined) {
    convoUpdate.selectedDocumentIds = selectedDocumentIds
  }
  await ConversationModel.findByIdAndUpdate(convo._id, convoUpdate)

  const persistedSelected = documentIds !== undefined
    ? selectedDocumentIds
    : Array.isArray((convo as any).selectedDocumentIds)
      ? (convo as any).selectedDocumentIds.map((id: unknown) => String(id))
      : []

  res.locals.chatTelemetry = {
    outcome: result.grounded ? 'grounded' : 'ungrounded',
    retrievalMode: effectiveRetrievalMode,
    sourceCount: result.sources.length,
    documentFilterCount: selectedDocumentIds.length,
  }

  res.json({
    conversationId: String(convo._id),
    selectedDocumentIds: persistedSelected,
    message: {
      id: String(assistantMessage._id),
      role: 'assistant',
      content: result.answer,
      sources: result.sources,
    },
    grounded: result.grounded,
  })
})

conversationsRouter.delete('/:id', requireAuth, async (req, res) => {
  if (!Types.ObjectId.isValid(String(req.params.id))) {
    return res.status(400).json({ error: 'Invalid conversation ID.' })
  }
  const convo = await ConversationModel.findOne({ _id: req.params.id, ...buildConversationScope(req.user) } as any)
  if (!convo) return res.status(404).json({ error: 'Conversation not found.' })

  await MessageModel.deleteMany({ conversationId: convo._id })
  await convo.deleteOne()
  res.json({ ok: true })
})
