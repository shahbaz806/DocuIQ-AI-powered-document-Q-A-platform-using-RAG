import { Schema, model, InferSchemaType } from 'mongoose'
import type { Timestamps } from './User.js'

export type SummaryStatus = 'processing' | 'ready' | 'error'

const importantDateSchema = new Schema({
  date: { type: String, required: true },
  context: { type: String, required: true },
}, { _id: false })

const entitySchema = new Schema({
  name: { type: String, required: true },
  type: { type: String, required: true },
}, { _id: false })

const termSchema = new Schema({
  term: { type: String, required: true },
  definition: { type: String, required: true },
}, { _id: false })

const documentSummarySchema = new Schema({
  documentId: { type: Schema.Types.ObjectId, ref: 'Document', required: true, unique: true },
  uploadedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  demoSessionId: { type: String, default: null, index: true },
  scopeKey: { type: String, required: true, index: true },
  status: { type: String, enum: ['processing', 'ready', 'error'], default: 'processing', required: true },
  error: { type: String, default: null },
  generationId: { type: String, default: null },
  processingStartedAt: { type: Date, default: null },
  sourceChunkCount: { type: Number, default: 0 },
  sourceFingerprint: { type: String, default: null },
  shortSummary: { type: String, default: '' },
  detailedSummary: { type: String, default: '' },
  keyPoints: { type: [String], default: [] },
  importantDates: { type: [importantDateSchema], default: [] },
  entities: { type: [entitySchema], default: [] },
  terms: { type: [termSchema], default: [] },
  generatedAt: { type: Date, default: null },
}, { timestamps: true })

export type DocumentSummaryDoc = InferSchemaType<typeof documentSummarySchema> & Timestamps
export const DocumentSummaryModel = model('DocumentSummary', documentSummarySchema)
