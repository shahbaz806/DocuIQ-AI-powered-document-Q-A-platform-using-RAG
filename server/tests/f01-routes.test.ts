import { describe, it, expect } from 'vitest'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { signToken } from '../src/auth/jwt.js'

const app = createApp()
const token = signToken({ userId: '507f1f77bcf86cd799439011', role: 'user' })

describe('F01 route validation', () => {
  it('returns 400 for invalid document ObjectIds on preview, status, and delete', async () => {
    const previewRes = await request(app)
      .get('/api/documents/not-an-object-id/preview')
      .set('Authorization', `Bearer ${token}`)
    expect(previewRes.status).toBe(400)

    const statusRes = await request(app)
      .get('/api/documents/not-an-object-id/status')
      .set('Authorization', `Bearer ${token}`)
    expect(statusRes.status).toBe(400)

    const deleteRes = await request(app)
      .delete('/api/documents/not-an-object-id')
      .set('Authorization', `Bearer ${token}`)
    expect(deleteRes.status).toBe(400)
  })

  it('returns 400 for invalid chunkId query param on document preview', async () => {
    const res = await request(app)
      .get('/api/documents/507f1f77bcf86cd799439011/preview?chunkId=bad-id')
      .set('Authorization', `Bearer ${token}`)
    expect(res.status).toBe(400)
  })

  it('returns 400 for invalid conversation ObjectIds on get, delete, and chat', async () => {
    const getRes = await request(app)
      .get('/api/conversations/not-an-object-id')
      .set('Authorization', `Bearer ${token}`)
    expect(getRes.status).toBe(400)

    const deleteRes = await request(app)
      .delete('/api/conversations/not-an-object-id')
      .set('Authorization', `Bearer ${token}`)
    expect(deleteRes.status).toBe(400)

    const chatRes = await request(app)
      .post('/api/conversations/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ question: 'Hello?', conversationId: 'not-an-object-id' })
    expect(chatRes.status).toBe(400)
  })
})
