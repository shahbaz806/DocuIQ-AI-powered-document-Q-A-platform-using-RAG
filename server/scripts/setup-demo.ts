
import 'dotenv/config'
import bcrypt from 'bcryptjs'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { connectDb, disconnectDb } from '../src/db/connect.js'
import { UserModel } from '../src/models/User.js'
import { BootstrapModel, ADMIN_CLAIM_ID } from '../src/models/Bootstrap.js'
import { DocumentModel } from '../src/models/Document.js'
import { ChunkModel } from '../src/models/Chunk.js'
import { ingestDocument } from '../src/documents/ingest.js'
import { DEMO_SEED_SCOPE_KEY } from '../src/documents/scope.js'
import { generateDemoConversationFixtures } from '../src/demo/fixtures.js'

async function main() {
  await connectDb()

  try {
    // 1. Create admin only if missing
    let admin = await UserModel.findOne({
      email: 'admin@docuchat.app',
    })

    if (!admin) {
      const password = process.env.SEED_ADMIN_PASSWORD

      if (!password) {
        throw new Error('SEED_ADMIN_PASSWORD missing')
      }

      admin = await UserModel.create({
        email: 'admin@docuchat.app',
        passwordHash: await bcrypt.hash(password, 10),
        role: 'admin',
      })

      console.log('Admin created')
    }

    // 2. Bootstrap admin claim
    await BootstrapModel.updateOne(
      { _id: ADMIN_CLAIM_ID },
      { $setOnInsert: { _id: ADMIN_CLAIM_ID } },
      { upsert: true },
    )

    // 3. Ensure demo user exists
    const demo = await UserModel.findOne({
      email: 'demo@docuchat.app',
    })

    if (!demo) {
      await UserModel.create({
        email: 'demo@docuchat.app',
        passwordHash: await bcrypt.hash(`demo-${Date.now()}`, 10),
        role: 'user',
        isDemo: true,
      })

      console.log('Demo user created')
    }

    // 4. Read seed documents
    const seedDir = join(process.cwd(), 'seed-docs')
    const files = readdirSync(seedDir).filter(name =>
      name.endsWith('.txt'),
    )

    if (files.length === 0) {
      throw new Error('No .txt files found in seed-docs')
    }

    // 5. Re-ingest only demo seed documents
    for (const filename of files) {
      const existing = await DocumentModel.findOne({
        filename,
        isSeed: true,
        scopeKey: DEMO_SEED_SCOPE_KEY,
      })

      if (existing) {
        await ChunkModel.deleteMany({
          documentId: existing._id,
        })

        await DocumentModel.deleteOne({
          _id: existing._id,
        })
      }

      const buffer = readFileSync(join(seedDir, filename))

      const doc = await DocumentModel.create({
        filename,
        mimeType: 'text/plain',
        size: buffer.length,
        status: 'processing',
        uploadedBy: admin._id,
        isSeed: true,
        scopeKey: DEMO_SEED_SCOPE_KEY,
      })

      await ingestDocument(
        String(doc._id),
        buffer,
        'text/plain',
        {
          scopeKey: DEMO_SEED_SCOPE_KEY,
        },
      )

      // 6. Verify ingestion
      const savedDoc = await DocumentModel.findById(doc._id)
        .select('status chunkCount error')

      const savedChunks = await ChunkModel.countDocuments({
        documentId: doc._id,
        scopeKey: DEMO_SEED_SCOPE_KEY,
      })

      console.log('Verification:', {
        filename,
        status: savedDoc?.status,
        chunkCount: savedDoc?.chunkCount,
        savedChunks,
        error: savedDoc?.error,
      })

      if (savedDoc?.status !== 'ready' || savedChunks === 0) {
        throw new Error(`Ingestion failed for ${filename}`)
      }

      console.log(`Seeded successfully: ${filename}`)
    }

    // 7. Generate demo conversation fixtures
    const fixtures = await generateDemoConversationFixtures()

    console.log(`Generated ${fixtures.length} demo fixtures`)
    console.log('Demo setup complete')
  } finally {
    await disconnectDb()
  }
}

main().catch(error => {
  console.error('Demo setup failed:', error)
  process.exitCode = 1
})
