import { type FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import {
  constants as cryptoConstants,
  privateDecrypt,
  randomBytes,
  randomUUID
} from 'node:crypto'
import bcrypt from 'bcryptjs'
import { findUserByUsername, createUser } from '../../models/user'
import {
  getLoginChallengeMaxEntries,
  getLoginChallengeTtlMs
} from '../../plugins/loginChallenge'

export interface AuthBody {
  username: string
  challengeId: string
  encryptedPayload: string
}

export interface DecryptedLoginPayload {
  username: string
  password: string
  nonce: string
}

export interface RegisterBody {
  username: string
  password: string
  validation_code: string
}

export interface LoginChallengeResponse {
  challengeId: string
  nonce: string
  publicKey: string
  expiresAt: string
}

export const loginChallengeResponseSchema = {
  type: 'object',
  required: ['challengeId', 'nonce', 'publicKey', 'expiresAt'],
  properties: {
    challengeId: { type: 'string' },
    nonce: { type: 'string' },
    publicKey: { type: 'string' },
    expiresAt: { type: 'string' }
  }
}

export const loginBodySchema = {
  type: 'object',
  required: ['username', 'challengeId', 'encryptedPayload'],
  properties: {
    username: { type: 'string', minLength: 3, maxLength: 50 },
    challengeId: { type: 'string', minLength: 1, maxLength: 100 },
    encryptedPayload: { type: 'string', minLength: 1, maxLength: 8192 }
  }
}

export const registerBodySchema = {
  type: 'object',
  required: ['username', 'password', 'validation_code'],
  properties: {
    username: { type: 'string', minLength: 3, maxLength: 50 },
    password: { type: 'string', minLength: 6 },
    validation_code: { type: 'string' }
  }
}

export async function loginThrottlePreHandler (
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const fastify = request.server
  const ip = request.ip
  const key = `login-throttle:${ip}`
  const now = Date.now()
  const windowMs = 10 * 1000 // 10 seconds
  const maxAttempts = 3
  const store = fastify.throttleStore
  let entry = store.get(key)
  if (!entry || now - entry.start > windowMs) {
    entry = { count: 0, start: now }
  }
  entry.count++
  store.set(key, entry)
  if (entry.count > maxAttempts) {
    return reply.code(429).send({ error: 'Too many login attempts, please try again later.' })
  }
}

function pruneLoginChallenges (fastify: FastifyInstance): void {
  const now = Date.now()
  const store = fastify.loginChallengeStore

  for (const [challengeId, challenge] of store) {
    if (challenge.used || challenge.expiresAt <= now) {
      store.delete(challengeId)
    }
  }

  const maxEntries = getLoginChallengeMaxEntries()
  while (store.size >= maxEntries) {
    const oldestChallengeId = store.keys().next().value
    if (!oldestChallengeId) {
      break
    }
    store.delete(oldestChallengeId)
  }
}

export async function loginChallengeHandler (
  this: FastifyInstance,
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const fastify = this
  pruneLoginChallenges(fastify)

  const challengeId = randomUUID()
  const nonce = randomBytes(16).toString('base64')
  const expiresAt = Date.now() + getLoginChallengeTtlMs()

  fastify.loginChallengeStore.set(challengeId, {
    nonce,
    expiresAt,
    used: false
  })

  const response: LoginChallengeResponse = {
    challengeId,
    nonce,
    publicKey: fastify.loginKeyPair.publicKeyBase64,
    expiresAt: new Date(expiresAt).toISOString()
  }

  return reply.send(response)
}

function decryptLoginPayload (
  fastify: FastifyInstance,
  encryptedPayload: string
): DecryptedLoginPayload | null {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encryptedPayload)) {
    return null
  }

  try {
    const plaintext = privateDecrypt(
      {
        key: fastify.loginKeyPair.privateKeyPem,
        padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: 'sha256'
      },
      Buffer.from(encryptedPayload, 'base64')
    )

    const parsed = JSON.parse(plaintext.toString('utf8')) as Partial<DecryptedLoginPayload>

    if (
      typeof parsed.username !== 'string' ||
      typeof parsed.password !== 'string' ||
      typeof parsed.nonce !== 'string' ||
      parsed.password.length < 6 ||
      parsed.password.length > 128
    ) {
      return null
    }

    return parsed as DecryptedLoginPayload
  } catch {
    return null
  }
}

export async function registerHandler (
  request: FastifyRequest<{ Body: RegisterBody }>,
  reply: FastifyReply
): Promise<void> {
  const { username, password, validation_code } = request.body

  if (validation_code !== process.env.REGISTER_VALIDATION_CODE) {
    return reply.code(403).send({ error: 'Invalid validation code' })
  }

  const fastify = request.server
  const existing = await findUserByUsername(fastify, username)
  if (existing) {
    return reply.code(409).send({ error: 'Username already taken' })
  }

  const hashedPassword = await bcrypt.hash(password, 10)
  const uid = await createUser(fastify, username, hashedPassword)

  return reply.code(201).send({ message: 'User registered successfully', uid })
}

export async function loginHandler (
  this: FastifyInstance,
  request: FastifyRequest<{ Body: AuthBody }>,
  reply: FastifyReply
): Promise<void> {
  const fastify = this
  const { username, challengeId, encryptedPayload } = request.body
  const now = Date.now()

  const challenge = fastify.loginChallengeStore.get(challengeId)
  if (!challenge || challenge.used || challenge.expiresAt <= now) {
    fastify.loginChallengeStore.delete(challengeId)
    return reply.code(401).send({ message: 'Invalid or expired login challenge' })
  }

  challenge.used = true
  fastify.loginChallengeStore.delete(challengeId)

  const decrypted = decryptLoginPayload(fastify, encryptedPayload)
  if (!decrypted || decrypted.nonce !== challenge.nonce || decrypted.username !== username) {
    return reply.code(401).send({ message: 'Invalid username or password' })
  }

  const user = await findUserByUsername(fastify, username)
  if (!user) {
    return reply.code(401).send({ message: 'Invalid username or password' })
  }

  const valid = await bcrypt.compare(decrypted.password, user.password)
  if (!valid) {
    return reply.code(401).send({ message: 'Invalid username or password' })
  }

  const token = fastify.jwt.sign(
    { uid: user.uid, username: user.username },
    { expiresIn: '7d' }
  )

  return reply.send({ token, uid: user.uid })
}
