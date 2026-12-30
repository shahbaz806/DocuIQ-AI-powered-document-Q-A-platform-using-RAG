import { Schema, model, InferSchemaType } from 'mongoose'
import type { Timestamps } from './User.js'

const evalItemSchema = new Schema({
  itemId: { type: String, required: true },
  question: { type: String, required: true, trim: true, maxlength: 500 },
  expectedAnswer: { type: String, default: null, maxlength: 2000 },
  expectedDocumentIds: { type: [Schema.Types.ObjectId], ref: 'Document', default: [] },
  expectedChunkIds: { type: [Schema.Types.ObjectId], ref: 'Chunk', default: [] },
}, { _id: false })

const evalDatasetSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  demoSessionId: { type: String, default: null },
  scopeKey: { type: String, required: true },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  description: { type: String, default: '', maxlength: 500 },
  corpusDocumentIds: { type: [Schema.Types.ObjectId], ref: 'Document', default: [] },
  version: { type: Number, default: 1, required: true },
  items: { type: [evalItemSchema], default: [] },
}, { timestamps: true })

evalDatasetSchema.index({ userId: 1, demoSessionId: 1, createdAt: -1 })
evalDatasetSchema.index({ demoSessionId: 1, createdAt: 1 })
evalDatasetSchema.index({ scopeKey: 1, createdAt: -1 })

export type EvalDatasetDoc = InferSchemaType<typeof evalDatasetSchema> & Timestamps
export const EvalDatasetModel = model('EvalDataset', evalDatasetSchema)
