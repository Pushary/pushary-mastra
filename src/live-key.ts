import { z } from 'zod'
import type { PusharyMastraConfig } from './core'

const DEFAULT_BASE_URL = 'https://pushary.com/api/v1/server'
const IDENTITY_TIMEOUT_MS = 10_000
const PRINTABLE_WITHOUT_SPACES = /^[\x21-\x7e]+$/
const MALFORMED_KEY = 'Pushary: PUSHARY_API_KEY holds a space, a line break or another character a key never has. Copy the key again.'
const identitySchema = z.object({ sandbox: z.boolean() })

export const SANDBOX_KEY_REFUSED =
  'Pushary: this is a sandbox key. It answers every question by itself, so no person would approve anything. Use a live key.'

/**
 * Throws unless PUSHARY_API_KEY reaches real people. A sandbox key says yes by itself, so call this
 * once when your server starts and before any action a person must approve.
 */
export const requirePusharyLiveKey = async (config: PusharyMastraConfig = {}): Promise<void> => {
  const apiKey = (config.apiKey ?? process.env.PUSHARY_API_KEY)?.trim()
  if (!apiKey) throw new Error('Pushary: set PUSHARY_API_KEY, or pass apiKey in the config.')
  if (!PRINTABLE_WITHOUT_SPACES.test(apiKey)) throw new Error(MALFORMED_KEY)
  const response = await fetch(`${config.baseUrl ?? DEFAULT_BASE_URL}/identity`, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(IDENTITY_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(`Pushary: the key could not be checked (HTTP ${response.status}).`)
  const identity = identitySchema.safeParse(await response.json().catch(() => null))
  if (!identity.success) throw new Error('Pushary: the key check returned a reply this version cannot read.')
  if (identity.data.sandbox) throw new Error(SANDBOX_KEY_REFUSED)
}
