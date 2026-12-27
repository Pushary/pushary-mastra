import { afterEach, expect, it, vi } from 'vitest'
import { requirePusharyLiveKey } from './live-key'

const config = { apiKey: 'pk_test.sk_test', baseUrl: 'https://pushary.test/api/v1/server' }
const identityReplies = (reply: () => Response) => vi.stubGlobal('fetch', vi.fn(async () => reply()))
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

it('accepts a live key', async () => {
  identityReplies(() => Response.json({ sandbox: false }))
  await expect(requirePusharyLiveKey(config)).resolves.toBeUndefined()
  expect(fetch).toHaveBeenCalledWith('https://pushary.test/api/v1/server/identity', expect.objectContaining({ headers: { Authorization: 'Bearer pk_test.sk_test' } }))
})

it('refuses a sandbox key, because it says yes by itself', async () => {
  identityReplies(() => Response.json({ sandbox: true }))
  await expect(requirePusharyLiveKey(config)).rejects.toThrow('sandbox key')
})

it.each([
  ['a refused key', () => Response.json({ error: 'no' }, { status: 401 }), 'HTTP 401'],
  ['a reply without the field', () => Response.json({}), 'cannot read'],
  ['a reply that is not JSON', () => new Response('<html>'), 'cannot read'],
])('does not treat %s as a live key', async (_name, reply, message) => {
  identityReplies(reply)
  await expect(requirePusharyLiveKey(config)).rejects.toThrow(message)
})

it.each([
  ['a line break', 'pk_fake\nsk_fake'],
  ['a space', 'pk_fake sk_fake'],
  ['a character a header cannot hold', 'pk_fake\u2026sk_fake'],
])('refuses a key with %s without repeating it', async (_name, apiKey) => {
  identityReplies(() => Response.json({ sandbox: false }))
  const refusal = await requirePusharyLiveKey({ ...config, apiKey }).catch((error: unknown) => String(error))
  expect(refusal).toContain('PUSHARY_API_KEY')
  expect(refusal).not.toMatch(/fake/)
  expect(fetch).not.toHaveBeenCalled()
})

it('names the missing variable', async () => {
  vi.stubEnv('PUSHARY_API_KEY', '')
  await expect(requirePusharyLiveKey()).rejects.toThrow('PUSHARY_API_KEY')
})
