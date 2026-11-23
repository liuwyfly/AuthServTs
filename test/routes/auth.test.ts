import { test } from 'node:test'
import * as assert from 'node:assert'
import {
  constants as cryptoConstants,
  createPublicKey,
  publicEncrypt
} from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { build } from '../helper'

async function loginWithEncryptedPassword (
  app: FastifyInstance,
  username: string,
  password: string
) {
  const challengeRes = await app.inject({
    method: 'GET',
    url: '/auth/login/challenge'
  })

  assert.strictEqual(challengeRes.statusCode, 200)

  const { challengeId, nonce, publicKey } = challengeRes.json<{
    challengeId: string
    nonce: string
    publicKey: string
  }>()

  const publicKeyObject = createPublicKey({
    key: Buffer.from(publicKey, 'base64'),
    format: 'der',
    type: 'spki'
  })

  const encryptedPayload = publicEncrypt(
    {
      key: publicKeyObject,
      padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256'
    },
    Buffer.from(JSON.stringify({ username, password, nonce }))
  ).toString('base64')

  const payload = { username, challengeId, encryptedPayload }
  const loginRes = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload
  })

  return { challengeRes, loginRes, payload }
}

function setPrismaUserMock (app: any, overrides: {
  findUnique?: (args?: unknown) => Promise<unknown>
  create?: (args?: unknown) => Promise<unknown>
}) {
  app.prisma = {
    ...app.prisma,
    user: {
      ...app.prisma.user,
      ...overrides
    }
  }
}

// These tests use dependency injection via fastify.prisma mock.
// They assume the Prisma plugin is replaceable via skipOverride,
// or that a real DB connection is available (integration test).
//
// For unit-level testing without a live DB, mock fastify.prisma on the instance:
//   app.decorate('prisma', { user: { findUnique: async () => null, create: async () => ({}) } })

test('POST /auth/register - returns 201 on success', async (t) => {
  const app = await build(t)

  setPrismaUserMock(app, {
    findUnique: async () => null,
    create: async () => ({ id: 1 })
  })

  const res = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { username: 'testuser', password: 'password123', validation_code: process.env.REGISTER_VALIDATION_CODE }
  })

  assert.strictEqual(res.statusCode, 201)
  const payload = JSON.parse(res.payload)
  assert.ok(Object.prototype.hasOwnProperty.call(payload, 'message'))
  assert.ok(Object.prototype.hasOwnProperty.call(payload, 'uid'))
})

test('POST /auth/register - returns 409 when username taken', async (t) => {
  const app = await build(t)

  setPrismaUserMock(app, {
    findUnique: async () => ({ id: 1, uid: 'existing_uid', username: 'testuser', password: 'hashed' })
  })

  const res = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { username: 'testuser', password: 'password123', validation_code: process.env.REGISTER_VALIDATION_CODE }
  })

  assert.strictEqual(res.statusCode, 409)
})

// 登录，不存在的用户
test('POST /auth/login - returns 401 for unknown user', async (t) => {
  const app = await build(t)

  setPrismaUserMock(app, {
    findUnique: async () => null
  }) // no user found

  const { loginRes } = await loginWithEncryptedPassword(app, 'nobody', 'password123')

  assert.strictEqual(loginRes.statusCode, 401)
})

test('POST /auth/login - rejects replayed challenge', async (t) => {
  const app = await build(t)

  setPrismaUserMock(app, {
    findUnique: async () => null
  })

  const { payload } = await loginWithEncryptedPassword(app, 'nobody', 'password123')

  const replayRes = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload
  })

  assert.strictEqual(replayRes.statusCode, 401)
})

// 只有 username 字段
test('POST /auth/login - returns 400 on missing fields', async (t) => {
  const app = await build(t)

  setPrismaUserMock(app, {
    findUnique: async () => null
  })

  const res = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { username: 'u' } // missing password, username too short
  })

  assert.strictEqual(res.statusCode, 400)
})

test('OPTIONS /auth/login - returns CORS preflight headers', async (t) => {
  const app = await build(t)

  const res = await app.inject({
    method: 'OPTIONS',
    url: '/auth/login',
    headers: {
      origin: 'http://localhost:5173',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type'
    }
  })

  assert.strictEqual(res.statusCode, 204)
  assert.strictEqual(res.headers['access-control-allow-origin'], 'http://localhost:5173')
  assert.match(String(res.headers['access-control-allow-methods']), /POST/)
})
