/**
 * Builds the WebSocket URL for the /ws/conversation endpoint.
 *
 * The backend WebSocket route is NOT covered by Next.js rewrites.
 * The browser connects directly to the backend using NEXT_PUBLIC_API_URL.
 */
export function buildConversationWsUrl(): string {
  const base = (process.env.NEXT_PUBLIC_API_URL ?? '')
    .trim()
    .replace(/\/+$/, '')

  let wsBase: string

  if (base) {
    wsBase = base.replace(/^http/, 'ws')
  } else {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    wsBase = `${proto}//${window.location.host}`
  }

  return `${wsBase}/ws/conversation`
}

// ─── Incoming and outgoing WS message types ──────────────────────────────────

export interface TranscriptMessage {
  type: 'transcript'
  role: 'user' | 'assistant'
  text: string
  final: boolean
  turn_id?: number
}

export interface BargeInMessage {
  type: 'barge_in'
  turn_id?: number
}

export interface InterruptMessage {
  type: 'interrupt'
}

export interface SessionWarningMessage {
  type: 'session_warning'
  reason: 'max_duration' | 'inactivity'
  remaining_seconds: number
  turn_id?: number
}

export interface SessionEndMessage {
  type: 'session_end'
  reason: 'max_duration' | 'inactivity'
  limit?: 'daily' | 'weekly' | 'freemium'
  turn_id?: number
}

export interface StatusMessage {
  type: 'status'
  value: 'transcribing' | 'thinking' | 'speaking' | 'listening'
  turn_id?: number
}

export interface ErrorMessage {
  type: 'error'
  code: string
  message?: string
  reason?: 'freemium_exhausted' | 'freemium_unavailable'
  feature?: 'voice' | 'situations'
  remaining?: number
  limit?: number
  turn_id?: number
}

export interface MemoryUpdatedMessage {
  type: 'memory_updated'
  turn_id?: number
}

export interface TurnCompleteMessage {
  type: 'turn_complete'
  turn_id?: number
}

export interface SituationStartedMessage {
  type: 'situation_started'
}

export type WsMessage =
  | TranscriptMessage
  | BargeInMessage
  | SessionWarningMessage
  | SessionEndMessage
  | StatusMessage
  | ErrorMessage
  | MemoryUpdatedMessage
  | TurnCompleteMessage
  | SituationStartedMessage

export type WsOutgoingMessage = InterruptMessage

// ─── Chat context passed from tutor chat to voice session ────────────────────

export interface ChatContextItem {
  role: 'user' | 'assistant'
  content: string
}
