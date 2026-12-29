export const EMBEDDING_DIMENSIONS = 768

export interface EmbeddingProvider {
  embed(texts: string[]): Promise<number[][]>
  embedOne(text: string): Promise<number[]>
}

export interface LlmProvider {
  generate(prompt: string, opts?: { maxTokens?: number }): Promise<string>
}

export type RetrievedChunk = {
  chunkId: string
  documentId: string
  filename: string
  content: string
  score: number
  pageNumber?: number | null
  pageEnd?: number | null
  position?: number | null
}

export type SourceRef = {
  documentId: string
  filename: string
  chunkId: string
  snippet: string
  pageNumber?: number | null
  pageEnd?: number | null
  position?: number | null
}

export type RetrievalMode = 'hybrid' | 'vector' | 'keyword'
export type RerankStrategy = 'heuristic' | 'llm' | 'none'

export type RetrievalOptions = {
  mode?: RetrievalMode
  topK?: number
  rerank?: RerankStrategy
}

export type AnswerResult = {
  answer: string
  sources: SourceRef[]
  grounded: boolean
}
