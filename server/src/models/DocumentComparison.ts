import { Schema, model, InferSchemaType } from 'mongoose'
import type { Timestamps } from './User.js'

export type ComparisonStatus = 'processing' | 'ready' | 'error'

const citationSchema = new Schema({
  documentId: { type: Schema.Types.ObjectId, ref: 'Document', required: true },
  filename: { type: String, required: true },
  chunkId: { type: Schema.Types.ObjectId, ref: 'Chunk', required: true },
  snippet: { type: String, required: true },
  pageNumber: { type: Number, default: null },
  pageEnd: { type: Number, default: null },
  position: { type: Number, default: null },
}, { _id: false })

const importantChangeSchema = new Schema({
  title: { type: String, required: true },
  category: {
    type: String,
    enum: ['date', 'number', 'policy', 'condition', 'scope', 'other'],
    default: 'other',
  },
  description: { type: String, required: true },
  impact: { type: String, required: true },
  leftEvidence: { type: [citationSchema], default: [] },
  rightEvidence: { type: [citationSchema], default: [] },
}, { _id: false })

const addedItemSchema = new Schema({
  item: { type: String, required: true },
  description: { type: String, required: true },
  rightEvidence: { type: [citationSchema], default: [] },
}, { _id: false })

const removedItemSchema = new Schema({
  item: { type: String, required: true },
  description: { type: String, required: true },
  leftEvidence: { type: [citationSchema], default: [] },
}, { _id: false })

const modifiedItemSchema = new Schema({
  topic: { type: String, required: true },
  leftValue: { type: String, required: true },
  rightValue: { type: String, required: true },
  summary: { type: String, required: true },
  leftEvidence: { type: [citationSchema], default: [] },
  rightEvidence: { type: [citationSchema], default: [] },
}, { _id: false })

const documentComparisonSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  demoSessionId: { type: String, default: null, index: true },
  scopeKey: { type: String, required: true, index: true },
  leftDocumentId: { type: Schema.Types.ObjectId, ref: 'Document', required: true },
  rightDocumentId: { type: Schema.Types.ObjectId, ref: 'Document', required: true },
  leftFilename: { type: String, required: true },
  rightFilename: { type: String, required: true },
  leftFingerprint: { type: String, default: null },
  rightFingerprint: { type: String, default: null },
  focus: { type: String, default: null },
  status: { type: String, enum: ['processing', 'ready', 'error'], default: 'processing', required: true },
  error: { type: String, default: null },
  generationId: { type: String, default: null },
  processingStartedAt: { type: Date, default: null },
  overview: { type: String, default: '' },
  importantChanges: { type: [importantChangeSchema], default: [] },
  added: { type: [addedItemSchema], default: [] },
  removed: { type: [removedItemSchema], default: [] },
  modified: { type: [modifiedItemSchema], default: [] },
  supportingEvidence: { type: [citationSchema], default: [] },
  limitations: { type: [String], default: [] },
  generatedAt: { type: Date, default: null },
}, { timestamps: true })

export type DocumentComparisonDoc = InferSchemaType<typeof documentComparisonSchema> & Timestamps
export const DocumentComparisonModel = model('DocumentComparison', documentComparisonSchema)
