import { Schema, model, InferSchemaType } from 'mongoose'
import type { Timestamps } from './User.js'

export type ReportStatus = 'processing' | 'ready' | 'error'
export type ReportTemplate = 'executive' | 'analysis' | 'compliance' | 'custom'

const citationSchema = new Schema({
  documentId: { type: Schema.Types.ObjectId, ref: 'Document', required: true },
  filename: { type: String, required: true },
  chunkId: { type: Schema.Types.ObjectId, ref: 'Chunk', required: true },
  snippet: { type: String, required: true },
  pageNumber: { type: Number, default: null },
  pageEnd: { type: Number, default: null },
  position: { type: Number, default: null },
}, { _id: false })

const documentSnapshotSchema = new Schema({
  documentId: { type: Schema.Types.ObjectId, ref: 'Document', required: true },
  filename: { type: String, required: true },
  fingerprint: { type: String, required: true },
}, { _id: false })

const findingSchema = new Schema({
  finding: { type: String, required: true },
  detail: { type: String, required: true },
  citations: { type: [citationSchema], default: [] },
}, { _id: false })

const observationSchema = new Schema({
  observation: { type: String, required: true },
  detail: { type: String, required: true },
  citations: { type: [citationSchema], default: [] },
}, { _id: false })

const sectionSchema = new Schema({
  heading: { type: String, required: true },
  content: { type: String, required: true },
  citations: { type: [citationSchema], default: [] },
}, { _id: false })

const reportSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  demoSessionId: { type: String, default: null },
  scopeKey: { type: String, required: true },
  requestHash: { type: String, required: true },
  title: { type: String, required: true, trim: true, maxlength: 140 },
  template: {
    type: String,
    enum: ['executive', 'analysis', 'compliance', 'custom'],
    default: 'executive',
    required: true,
  },
  focus: { type: String, default: null, maxlength: 240 },
  documentIds: { type: [Schema.Types.ObjectId], ref: 'Document', required: true },
  documentSnapshots: { type: [documentSnapshotSchema], default: [] },
  status: { type: String, enum: ['processing', 'ready', 'error'], default: 'processing', required: true },
  error: { type: String, default: null },
  generationId: { type: String, default: null },
  processingStartedAt: { type: Date, default: null },
  executiveSummary: { type: String, default: '' },
  keyFindings: { type: [findingSchema], default: [] },
  observations: { type: [observationSchema], default: [] },
  sections: { type: [sectionSchema], default: [] },
  sources: { type: [citationSchema], default: [] },
  limitations: { type: [String], default: [] },
  generatedAt: { type: Date, default: null },
}, { timestamps: true })

reportSchema.index({ userId: 1, demoSessionId: 1, createdAt: -1 })
reportSchema.index({ demoSessionId: 1, createdAt: 1 })
reportSchema.index({ scopeKey: 1, createdAt: -1 })
reportSchema.index(
  { userId: 1, demoSessionId: 1, requestHash: 1 },
  { unique: true, partialFilterExpression: { status: 'processing' } },
)

export type ReportDoc = InferSchemaType<typeof reportSchema> & Timestamps
export const ReportModel = model('Report', reportSchema)
