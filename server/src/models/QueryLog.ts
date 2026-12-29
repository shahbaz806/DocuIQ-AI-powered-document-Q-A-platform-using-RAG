import { Schema, model, InferSchemaType } from 'mongoose'
import type { Timestamps } from './User.js'

export type QueryOutcome = 'grounded' | 'ungrounded' | 'rate_limited' | 'error'
export type QueryRetrievalMode = 'hybrid' | 'vector' | 'keyword' | 'not_run'

const queryLogSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  demoSessionId: { type: String, default: null },
  scopeKey: { type: String, required: true },
  outcome: {
    type: String,
    enum: ['grounded', 'ungrounded', 'rate_limited', 'error'],
    required: true,
  },
  retrievalMode: {
    type: String,
    enum: ['hybrid', 'vector', 'keyword', 'not_run'],
    default: 'not_run',
    required: true,
  },
  latencyMs: { type: Number, required: true, min: 0 },
  sourceCount: { type: Number, default: 0, min: 0 },
  documentFilterCount: { type: Number, default: 0, min: 0 },
}, { timestamps: true })

queryLogSchema.index({ userId: 1, demoSessionId: 1, createdAt: -1 })
queryLogSchema.index({ demoSessionId: 1, createdAt: 1 })
queryLogSchema.index({ scopeKey: 1, createdAt: -1 })

export type QueryLogDoc = InferSchemaType<typeof queryLogSchema> & Timestamps
export const QueryLogModel = model('QueryLog', queryLogSchema)
