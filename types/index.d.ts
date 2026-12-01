/** One quota window of a model group, as `agy /usage` reports it. */
export type Bucket = {
  window: string
  /** 0 to 1: what is left of the window. */
  remaining: number
  /** ISO time the window fully refreshes. */
  resetTime: string
}

export type UsageGroup = { name: string; buckets: Bucket[] }

export type Usage = {
  /** ms since the epoch of the last check; 0 = never checked. */
  checkedAt: number
  groups: UsageGroup[]
  /** Why the last check failed, if it did. */
  error?: string
}

/** One step of an agy run, from its stream-json `step_update` events. */
export type GeminiStep = {
  index: number
  /** `tool`: a tool Gemini ran; `response`: text it wrote; `thinking`: a turn with no text. */
  kind: 'tool' | 'response' | 'thinking'
  name: string
  /** The tool's main argument, shortened (a file name, a command, a query). */
  detail?: string
  state: 'active' | 'done' | 'error'
  durationSec?: number
}

/** One request sent to Gemini through agy. */
export type GeminiRequest = {
  id: string
  at: number
  /** `tool`: through this mod's tool; `manual`: an agy command in Bash or PowerShell. */
  source: 'tool' | 'manual'
  mode: 'text' | 'image'
  model: string
  prompt: string
  status: 'running' | 'ok' | 'error'
  durationSec?: number
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  conversationId?: string
  error?: string
  /** The Claude Code session that made the request: its live row shows there alone. */
  sessionId?: string
  /** The run's steps, as they streamed (requests through the tool only). */
  steps?: GeminiStep[]
}

declare module 'claude-code' {
  interface PluginState {
    'agy-gemini': {
      usage: Shaped<Usage>
      requests: Shaped<GeminiRequest[]>
      /** Request id → the tail of the text Gemini is writing now; session only. */
      live: Shaped<Record<string, string>>
    }
  }
}
