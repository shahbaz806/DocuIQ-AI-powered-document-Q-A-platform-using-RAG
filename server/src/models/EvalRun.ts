import { Schema, model, InferSchemaType } from 'mongoose'
import type { Timestamps } from './User.js'

export type EvalRunStatus = 'processing' | 'ready' | 'error'
export type EvalItemStatus = 'ok' | 'failed'
export type GroundednessMethod = 'heuristic' | 'llm_judge' | 'none'

const snapshotItemSchema = new Schema({
  itemId: { type: String, required: true },
  question: { type: String, required: true },
  expectedAnswer: { type: String, default: null },
  expectedDocumentIds: { type: [Schema.Types.ObjectId], ref: 'Document', default: [] },
  expectedChunkIds: { type: [Schema.Types.ObjectId], ref: 'Chunk', default: [] },
}, { _id: false })

const datasetSnapshotSchema = new Schema({
  name: { type: String, required: true },
  version: { type: Number, required: true },
  snapshotHash: { type: String, required: true },
  corpusDocumentIds: { type: [Schema.Types.ObjectId], ref: 'Document', default: [] },
  items: { type: [snapshotItemSchema], default: [] },
}, { _id: false })

const documentSnapshotSchema = new Schema({
  documentId: { type: Schema.Types.ObjectId, ref: 'Document', required: true },
  filename: { type: String, required: true },
  fingerprint: { type: String, required: true },
}, { _id: false })

const evalConfigSchema = new Schema({
  mode: { type: String, enum: ['hybrid', 'vector', 'keyword'], required: true },
  topK: { type: Number, required: true, min: 1, max: 12 },
  rerank: { type: String, enum: ['heuristic', 'llm', 'none'], required: true },
  groundednessMethod: { type: String, enum: ['heuristic', 'llm_judge', 'none'], required: true },
  runAnswerGeneration: { type: Boolean, required: true },
  corpusDocumentIds: { type: [Schema.Types.ObjectId], ref: 'Document', default: [] },
}, { _id: false })

const evalMetricsSchema = new Schema({
  totalItems: { type: Number, default: 0 },
  completedItems: { type: Number, default: 0 },
  failedItems: { type: Number, default: 0 },
  avgRecallAtK: { type: Number, default: null },
  avgPrecisionAtK: { type: Number, default: null },
  avgCitationCorrectness: { type: Number, default: null },
  avgGroundedness: { type: Number, default: null },
  groundednessMethod: { type: String, enum: ['heuristic', 'llm_judge', 'none'], default: 'none' },
  avgRetrievalLatencyMs: { type: Number, default: null },
  avgGenerationLatencyMs: { type: Number, default: null },
  avgTotalLatencyMs: { type: Number, default: null },
}, { _id: false })

const evalResultSchema = new Schema({
  itemId: { type: String, required: true },
  question: { type: String, required: true },
  status: { type: String, enum: ['ok', 'failed'], required: true },
  error: { type: String, default: null },
  retrievedChunkIds: { type: [String], default: [] },
  expectedChunkIds: { type: [String], default: [] },
  expectedDocumentIds: { type: [String], default: [] },
  recallAtK: { type: Number, default: null },
  precisionAtK: { type: Number, default: null },
  citationCorrectness: { type: Number, default: null },
  groundedness: { type: Number, default: null },
  groundednessMethod: { type: String, enum: ['heuristic', 'llm_judge', 'none'], default: 'none' },
  groundednessError: { type: String, default: null },
  groundednessRationale: { type: String, default: null },
  retrievalLatencyMs: { type: Number, default: null },
  generationLatencyMs: { type: Number, default: null },
  totalLatencyMs: { type: Number, default: null },
  grounded: { type: Boolean, default: null },
  answerPreview: { type: String, default: null },
  sourceCount: { type: Number, default: 0 },
}, { _id: false })

const evalRunSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  demoSessionId: { type: String, default: null },
  scopeKey: { type: String, required: true },
  datasetId: { type: Schema.Types.ObjectId, ref: 'EvalDataset', default: null },
  datasetSnapshot: { type: datasetSnapshotSchema, required: true },
  documentSnapshots: { type: [documentSnapshotSchema], default: [] },
  config: { type: evalConfigSchema, required: true },
  status: { type: String, enum: ['processing', 'ready', 'error'], default: 'processing', required: true },
  error: { type: String, default: null },
  generationId: { type: String, default: null },
  processingStartedAt: { type: Date, default: null },
  metrics: { type: evalMetricsSchema, default: () => ({}) },
  results: { type: [evalResultSchema], default: [] },
  completedAt: { type: Date, default: null },
}, { timestamps: true })

evalRunSchema.index({ userId: 1, demoSessionId: 1, createdAt: -1 })
evalRunSchema.index({ datasetId: 1, createdAt: -1 })
evalRunSchema.index({ demoSessionId: 1, createdAt: 1 })

export type EvalRunDoc = InferSchemaType<typeof evalRunSchema> & Timestamps
export const EvalRunModel = model('EvalRun', evalRunSchema)
