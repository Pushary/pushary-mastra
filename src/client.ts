import { createPusharyServer } from '@pushary/server'
import type { PusharyMastraConfig } from './core'

export const pusharyClient = (config: PusharyMastraConfig) => createPusharyServer({
  apiKey: config.apiKey ?? process.env.PUSHARY_API_KEY ?? '',
  ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
})
