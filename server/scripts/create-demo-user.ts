import 'dotenv/config'
import bcrypt from 'bcryptjs'
import { connectDb, disconnectDb } from '../src/db/connect.js'
import { UserModel } from '../src/models/User.js'

async function main() {
  await connectDb()

  const existing = await UserModel.findOne({
    email: 'demo@docuchat.app',
  })

  if (existing) {
    console.log('Demo account already exists.')
    return
  }

  await UserModel.create({
    email: 'demo@docuchat.app',
    passwordHash: await bcrypt.hash(`demo-${Date.now()}-unused`, 10),
    role: 'user',
    isDemo: true,
  })

  console.log('Demo account created successfully.')
}

main()
  .catch(console.error)
  .finally(disconnectDb)