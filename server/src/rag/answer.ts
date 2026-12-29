import { Types } from 'mongoose'
import { ChunkModel } from '../models/Chunk.js'
import { retrieve } from './retriever.js'
import { getLlmProvider } from './provider.js'
import { buildGroundedPrompt, isNoContextResponse, NO_CONTEXT_RESPONSE } from './prompt.js'
import type { AnswerResult, LlmProvider, RetrievalOptions, RetrievedChunk, SourceRef } from './types.js'

const SNIPPET_LENGTH = 200

function toSources(chunks: RetrievedChunk[]): SourceRef[] {
  const seen = new Set<string>()
  const sources: SourceRef[] = []

  for (const c of chunks) {
    if (seen.has(c.chunkId)) continue
    seen.add(c.chunkId)
    sources.push({
      documentId: c.documentId,
      filename: c.filename,
      chunkId: c.chunkId,
      snippet: c.content.length > SNIPPET_LENGTH
        ? `${c.content.slice(0, SNIPPET_LENGTH)}...`
        : c.content,
      pageNumber: c.pageNumber ?? null,
      pageEnd: c.pageEnd ?? null,
      position: c.position ?? null,
    })
  }

  return sources
}

export class CitationVerificationError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message)
    this.name = 'CitationVerificationError'
    if (cause !== undefined) this.cause = cause
  }
}

export async function verifyCitationsInDb(
  sources: SourceRef[],
  scopeKeys: string[],
  allowedDocumentIds?: string[],
): Promise<SourceRef[]> {
  if (sources.length === 0 || scopeKeys.length === 0) return []

  const allowedSet = allowedDocumentIds && allowedDocumentIds.length > 0
    ? new Set(allowedDocumentIds)
    : null

  const validSources = sources.filter(
    (s) =>
      Types.ObjectId.isValid(s.chunkId) &&
      Types.ObjectId.isValid(s.documentId) &&
      (!allowedSet || allowedSet.has(s.documentId)),
  )
  if (validSources.length === 0) return []

  let dbChunks: Array<{
    _id: unknown
    documentId: unknown
    pageNumber?: number | null
    pageEnd?: number | null
    position?: number | null
  }>

  try {
    dbChunks = await ChunkModel.find({
      _id: { $in: validSources.map((s) => s.chunkId) },
      scopeKey: { $in: scopeKeys },
    })
      .select({ _id: 1, documentId: 1, pageNumber: 1, pageEnd: 1, position: 1 })
      .lean()
  } catch (err) {
    throw new CitationVerificationError('Failed to verify citations against the database.', err)
  }

  const byId = new Map(dbChunks.map((c) => [String(c._id), c]))
  const verified: SourceRef[] = []

  for (const source of validSources) {
    const chunk = byId.get(source.chunkId)
    if (!chunk) continue
    if (String(chunk.documentId) !== source.documentId) continue
    if (allowedSet && !allowedSet.has(String(chunk.documentId))) continue

    verified.push({
      ...source,
      pageNumber: chunk.pageNumber ?? source.pageNumber ?? null,
      pageEnd: chunk.pageEnd ?? source.pageEnd ?? null,
      position: chunk.position ?? source.position ?? null,
    })
  }

  return verified
}

export type VerifyCitationsFn = (
  sources: SourceRef[],
  scopeKeys: string[],
  allowedDocumentIds?: string[],
) => Promise<SourceRef[]>

export async function answerQuestion(
  question: string,
  deps: {
    retrieveFn?: typeof retrieve
    llm?: LlmProvider
    k?: number
    scopeKeys?: string[]
    documentIds?: string[]
    retrieval?: RetrievalOptions
    verifyCitationsFn?: VerifyCitationsFn
  } = {},
): Promise<AnswerResult> {
  const retrieveFn = deps.retrieveFn ?? retrieve
  const chunks = await retrieveFn(question, {
    k: deps.retrieval?.topK ?? deps.k,
    mode: deps.retrieval?.mode,
    rerank: deps.retrieval?.rerank,
    scopeKeys: deps.scopeKeys,
    documentIds: deps.documentIds,
  })

  if (chunks.length === 0) {
    console.warn(`[rag] retrieved 0 chunks across ${deps.scopeKeys?.length ?? 0} scope(s)`)
    return { answer: NO_CONTEXT_RESPONSE, sources: [], grounded: false }
  }

  const llm = deps.llm ?? getLlmProvider()
  const answer = await llm.generate(
    buildGroundedPrompt(question, chunks, { multiDoc: (deps.documentIds?.length ?? 0) > 1 }),
  )

  if (isNoContextResponse(answer)) {
    console.warn(`[rag] model declined to answer from ${chunks.length} retrieved chunk(s)`)
    return { answer, sources: [], grounded: false }
  }

  const rawSources = toSources(chunks)
  const shouldVerify = Boolean(deps.verifyCitationsFn || !deps.retrieveFn)
  const verifyFn = deps.verifyCitationsFn ?? verifyCitationsInDb
  const sources = shouldVerify
    ? await verifyFn(rawSources, deps.scopeKeys ?? [], deps.documentIds)
    : rawSources

  if (sources.length === 0) {
    console.warn('[rag] citation verification returned 0 valid sources')
    return { answer: NO_CONTEXT_RESPONSE, sources: [], grounded: false }
  }

  return { answer, sources, grounded: true }
}
