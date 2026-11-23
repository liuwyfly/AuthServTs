import fp from 'fastify-plugin'
import { createPublicKey, generateKeyPairSync } from 'node:crypto'
import type { FastifyPluginAsync } from 'fastify'

export interface LoginChallengeRecord {
  nonce: string
  expiresAt: number
  used: boolean
}

export interface LoginKeyPair {
  publicKeyBase64: string
  privateKeyPem: string
}

const toPositiveInt = (value: string | undefined, fallback: number): number => {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback
}

const normalizePem = (value?: string): string | undefined => {
  if (!value) {
    return undefined
  }

  return value.trim().replace(/\\n/g, '\n')
}

const exportPublicKeyBase64 = (publicKey: string | Buffer): string => {
  const der = createPublicKey(publicKey).export({
    type: 'spki',
    format: 'der'
  }) as Buffer

  return der.toString('base64')
}

const createLoginKeyPair = (): LoginKeyPair => {
  const configuredPrivateKey = normalizePem(process.env.LOGIN_RSA_PRIVATE_KEY_PEM)

  if (configuredPrivateKey) {
    return {
      privateKeyPem: configuredPrivateKey,
      publicKeyBase64: exportPublicKeyBase64(configuredPrivateKey)
    }
  }

  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  })

  return {
    privateKeyPem: privateKey.toString(),
    publicKeyBase64: exportPublicKeyBase64(publicKey.toString())
  }
}

export const getLoginChallengeTtlMs = (): number =>
  toPositiveInt(process.env.LOGIN_CHALLENGE_TTL_SECONDS, 60) * 1000

export const getLoginChallengeMaxEntries = (): number =>
  toPositiveInt(process.env.LOGIN_CHALLENGE_MAX_ENTRIES, 10000)

const loginChallengePlugin: FastifyPluginAsync = async (fastify) => {
  fastify.decorate('loginKeyPair', createLoginKeyPair())
  fastify.decorate('loginChallengeStore', new Map<string, LoginChallengeRecord>())

  fastify.addHook('onClose', async () => {
    fastify.loginChallengeStore.clear()
  })
}

export default fp(loginChallengePlugin, { name: 'loginChallenge' })

declare module 'fastify' {
  interface FastifyInstance {
    loginKeyPair: LoginKeyPair
    loginChallengeStore: Map<string, LoginChallengeRecord>
  }
}
