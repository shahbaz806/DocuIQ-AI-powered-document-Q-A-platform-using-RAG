import { z } from 'zod'
import { tokenizeQuery } from './keywordSearch.js'
import { getLlmProvider } from './provider.js'
import type { LlmProvider, RerankStrategy, RetrievedChunk } from './types.js'

const LlmRerankSchema = z.object({
  rankedIds: z.array(z.string()),
})

/**
 * Lightweight, deterministic heuristic reranker suitable for low-RAM hosts:
 * rewards exact query phrase matches and higher query-token coverage while
 * preserving the underlying fusion/vector rank order as a base signal.
 */
export function heuristicRerank(
  question: string,
  candidates: RetrievedChunk[],
): RetrievedChunk[] {
  if (candidates.length <= 1) return candidates

  const normalizedQuery = question.toLowerCase().trim()
  const tokens = tokenizeQuery(question)
  const maxBaseScore = Math.max(...candidates.map((c) => c.score), 0) || 1

  return [...candidates]
    .map((chunk) => {
      const lower = chunk.content.toLowerCase()
      const baseNorm = chunk.score / maxBaseScore
      const coverage = tokens.length > 0
        ? tokens.filter((t) => lower.includes(t)).length / tokens.length
        : 0
      const phraseBonus = normalizedQuery.length >= 4 && lower.includes(normalizedQuery) ? 0.35 : 0
      const combined = baseNorm * 0.6 + coverage * 0.4 + phraseBonus
      return { ...chunk, score: combined }
    })
    .sort((a, b) => b.score - a.score)
}

function buildLlmRerankPrompt(question: string, candidates: RetrievedChunk[]): string {
  const items = candidates.map((c) => ({
    id: c.chunkId,
    filename: c.filename,
    excerpt: c.content.slice(0, 400),
  }))

  return [
    'Rank the following document excerpts by relevance to the user question.',
    'Rules:',
    '1. Only include IDs from the provided candidates.',
    '2. Do not invent IDs or explanations.',
    '3. Return ONLY valid JSON matching: { "rankedIds": ["id1", "id2"] }',
    '',
    `Question: ${question}`,
    '',
    `Candidates: ${JSON.stringify(items)}`,
  ].join('\n')
}

export async function llmRerank(
  question: string,
  candidates: RetrievedChunk[],
  llm: LlmProvider = getLlmProvider(),
): Promise<RetrievedChunk[]> {
  if (candidates.length <= 1) return candidates

  const validById = new Map(candidates.map((c) => [c.chunkId, c]))
  const raw = await llm.generate(buildLlmRerankPrompt(question, candidates), { maxTokens: 512 })
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim()

  const parsed = LlmRerankSchema.parse(JSON.parse(cleaned))

  const ordered: RetrievedChunk[] = []
  const seen = new Set<string>()
  for (const id of parsed.rankedIds) {
    if (seen.has(id)) continue
    const match = validById.get(id)
    if (!match) continue // Never allow invented or out-of-candidate IDs.
    seen.add(id)
    ordered.push(match)
  }

  // Append any unranked valid candidates in deterministic heuristic order.
  const remaining = candidates.filter((c) => !seen.has(c.chunkId))
  return [...ordered, ...remaining]
}

export async function rerankChunks(
  question: string,
  candidates: RetrievedChunk[],
  opts: { strategy?: RerankStrategy; llm?: LlmProvider } = {},
): Promise<RetrievedChunk[]> {
  const strategy = opts.strategy ?? 'heuristic'
  if (strategy === 'none' || candidates.length <= 1) return candidates
  if (strategy === 'heuristic') return heuristicRerank(question, candidates)

  try {
    return await llmRerank(question, candidates, opts.llm)
  } catch (err) {
    console.warn(
      '[rag] LLM reranking failed; falling back to heuristic order:',
      err instanceof Error ? err.message : String(err),
    )
    return heuristicRerank(question, candidates)
  }
}
