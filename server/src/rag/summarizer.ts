import { createHash } from 'node:crypto'
import { z } from 'zod'
import { ChunkModel } from '../models/Chunk.js'
import { DocumentModel } from '../models/Document.js'
import { DocumentSummaryModel } from '../models/DocumentSummary.js'
import { getLlmProvider, isRateLimitError } from './provider.js'
import type { LlmProvider } from './types.js'

export const STALE_PROCESSING_MS = 5 * 60 * 1000
const DEFAULT_MAX_BATCH_CHARS = 12_000

export const SummaryOutputSchema = z.object({
  shortSummary: z.string().trim().min(1),
  detailedSummary: z.string().trim().min(1),
  keyPoints: z.array(z.string().trim().min(1)).default([]),
  importantDates: z
    .array(
      z.object({
        date: z.string().trim().min(1),
        context: z.string().trim().min(1),
      }),
    )
    .default([]),
  entities: z
    .array(
      z.object({
        name: z.string().trim().min(1),
        type: z.string().trim().min(1),
      }),
    )
    .default([]),
  terms: z
    .array(
      z.object({
        term: z.string().trim().min(1),
        definition: z.string().trim().min(1),
      }),
    )
    .default([]),
})

export type StructuredSummary = z.infer<typeof SummaryOutputSchema>

/**
 * Incrementally hash normalized chunk content in stable position order so
 * large documents never require concatenating the entire text in memory.
 */
export function computeChunksFingerprint(
  chunks: Array<{ position: number; content: string }>,
): string {
  const ordered = [...chunks].sort((a, b) => a.position - b.position)
  const hash = createHash('sha256')
  for (const chunk of ordered) {
    const normalized = chunk.content.replace(/\r\n?/g, '\n').trim()
    hash.update(`${chunk.position}:`)
    hash.update(normalized)
    hash.update('\0')
  }
  return hash.digest('hex')
}

export function groupChunksIntoBatches<T extends { content: string }>(
  chunks: T[],
  maxBatchChars = DEFAULT_MAX_BATCH_CHARS,
): T[][] {
  if (chunks.length === 0) return []
  const batches: T[][] = []
  let current: T[] = []
  let currentChars = 0

  for (const chunk of chunks) {
    const len = chunk.content.length
    if (current.length > 0 && currentChars + len > maxBatchChars) {
      batches.push(current)
      current = []
      currentChars = 0
    }
    current.push(chunk)
    currentChars += len
  }

  if (current.length > 0) batches.push(current)
  return batches
}

export function parseSummaryJson(raw: string): StructuredSummary {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim()

  const parsedJson = JSON.parse(cleaned) as unknown
  return SummaryOutputSchema.parse(parsedJson)
}

function buildExtractionPrompt(filename: string, text: string, partLabel?: string): string {
  const scopeDesc = partLabel ? `${filename} (${partLabel})` : filename
  return [
    `You are analyzing "${scopeDesc}" to produce a strictly source-grounded structured summary.`,
    '',
    'Rules you must follow:',
    '1. Use ONLY facts explicitly stated in the excerpt below. Never invent dates, names, entities, or definitions.',
    '2. If a category (importantDates, entities, terms, keyPoints) has no explicit evidence in the excerpt, return [] for that array.',
    '3. Keep shortSummary to 2-3 concise sentences and detailedSummary to 1-3 clear paragraphs grounded in the text.',
    '4. Return ONLY valid JSON matching this exact schema (no markdown fences, no commentary):',
    '{',
    '  "shortSummary": "string",',
    '  "detailedSummary": "string",',
    '  "keyPoints": ["string"],',
    '  "importantDates": [{ "date": "string", "context": "string" }],',
    '  "entities": [{ "name": "string", "type": "string" }],',
    '  "terms": [{ "term": "string", "definition": "string" }]',
    '}',
    '',
    'Document excerpt:',
    text,
  ].join('\n')
}

function buildReducePrompt(filename: string, partials: StructuredSummary[]): string {
  return [
    `You are combining partial summaries of "${filename}" into one cohesive, strictly source-grounded summary.`,
    '',
    'Rules you must follow:',
    '1. Synthesize ONLY the facts present in the partial summaries below. Do not add outside knowledge or invent details.',
    '2. Deduplicate overlapping keyPoints, importantDates, entities, and terms.',
    '3. If a category has no entries across the partials, return [] for that array.',
    '4. Return ONLY valid JSON matching the exact schema:',
    '{',
    '  "shortSummary": "string",',
    '  "detailedSummary": "string",',
    '  "keyPoints": ["string"],',
    '  "importantDates": [{ "date": "string", "context": "string" }],',
    '  "entities": [{ "name": "string", "type": "string" }],',
    '  "terms": [{ "term": "string", "definition": "string" }]',
    '}',
    '',
    'Partial summaries JSON:',
    JSON.stringify(partials),
  ].join('\n')
}

export async function summarizeChunks(
  chunks: Array<{ position: number; content: string }>,
  filename: string,
  llm: LlmProvider = getLlmProvider(),
  opts: { maxBatchChars?: number } = {},
): Promise<StructuredSummary> {
  const ordered = [...chunks].sort((a, b) => a.position - b.position)
  const batches = groupChunksIntoBatches(ordered, opts.maxBatchChars ?? DEFAULT_MAX_BATCH_CHARS)

  if (batches.length === 0) {
    throw new Error('No readable content found to summarize.')
  }

  if (batches.length === 1) {
    const text = batches[0].map((c) => c.content).join('\n\n')
    const raw = await llm.generate(buildExtractionPrompt(filename, text), { maxTokens: 2048 })
    return parseSummaryJson(raw)
  }

  const partials: StructuredSummary[] = []
  for (let i = 0; i < batches.length; i += 1) {
    const text = batches[i].map((c) => c.content).join('\n\n')
    const raw = await llm.generate(
      buildExtractionPrompt(filename, text, `part ${i + 1} of ${batches.length}`),
      { maxTokens: 1536 },
    )
    partials.push(parseSummaryJson(raw))
  }

  const reducedRaw = await llm.generate(buildReducePrompt(filename, partials), { maxTokens: 2048 })
  return parseSummaryJson(reducedRaw)
}

export async function generateDocumentSummary(
  documentId: string,
  scopeKey: string,
  generationId: string,
  deps: { llm?: LlmProvider; maxBatchChars?: number } = {},
): Promise<void> {
  try {
    const doc = await DocumentModel.findOne({ _id: documentId, scopeKey })
      .select({ _id: 1, filename: 1, status: 1 })
      .lean()
    if (!doc || doc.status !== 'ready') {
      await DocumentSummaryModel.deleteOne({ documentId, generationId })
      return
    }

    const chunks = await ChunkModel.find({ documentId, scopeKey })
      .sort({ position: 1 })
      .select({ position: 1, content: 1, _id: 0 })
      .lean()

    if (chunks.length === 0) {
      await DocumentSummaryModel.findOneAndUpdate(
        { documentId, generationId },
        { status: 'error', error: 'No readable chunks were found for this document.' },
      )
      return
    }

    const sourceFingerprint = computeChunksFingerprint(chunks)
    const summary = await summarizeChunks(chunks, doc.filename, deps.llm, {
      maxBatchChars: deps.maxBatchChars,
    })

    await DocumentSummaryModel.findOneAndUpdate(
      { documentId, generationId },
      {
        status: 'ready',
        error: null,
        sourceChunkCount: chunks.length,
        sourceFingerprint,
        shortSummary: summary.shortSummary,
        detailedSummary: summary.detailedSummary,
        keyPoints: summary.keyPoints,
        importantDates: summary.importantDates,
        entities: summary.entities,
        terms: summary.terms,
        generatedAt: new Date(),
      },
    )
  } catch (err) {
    const message = isRateLimitError(err)
      ? 'The assistant is busy right now. Please try again in a moment.'
      : err instanceof z.ZodError || err instanceof SyntaxError
        ? 'Could not structure the summary. Please try again.'
        : 'Summary generation failed. Please try again.'

    await DocumentSummaryModel.findOneAndUpdate(
      { documentId, generationId },
      { status: 'error', error: message },
    ).catch(() => {
      // Best effort if document/summary was deleted mid-generation.
    })
  }
}

export async function recoverInterruptedSummaries(): Promise<number> {
  const result = await DocumentSummaryModel.updateMany(
    { status: 'processing' },
    {
      $set: {
        status: 'error',
        error: 'Summary generation was interrupted by a server restart. Please retry.',
      },
    },
  )
  return result.modifiedCount ?? 0
}
