export const STOPPED_STATUS = 'stopped'

export const isStopped = (decision: { readonly status: string }): boolean => decision.status === STOPPED_STATUS

export const AGENT_STOPPED =
  'This agent was stopped in Pushary, so nobody was asked. Stop what you are doing and end your turn.'
