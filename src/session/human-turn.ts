import type { SessionEvent } from '@deepseek-ai/dsh-session'

const TURN_DRIVER_KINDS = new Set([
  'user',
  'goal',
  'schedule',
  'im',
  'webhook',
  'retry',
  'session-auto-resume',
  'agent-message',
  'team-message',
])

interface OpenTurnState {
  started: number
  messageId?: string
  driverId?: string
}

interface QueuedTurnInput {
  readonly time: number
  readonly messageId?: string
  readonly driverId: string
}

// Запоминаем границы текущего хода, сообщения из очереди/Steering и ID последнего подтверждённого ввода.
// Восстановление чата и сводка не публикуют заново старые события пользователя.
export class HumanTurns {
  readonly #open = new Map<string, OpenTurnState>()
  readonly #queued = new Map<string, QueuedTurnInput>()

  // После первого действия модели тот же ввод уже нельзя использовать как разрешение на повтор,
  // но новое сообщение человека из очереди или Steering открывает свежее разрешение.
  observe(id: string, event: SessionEvent): void {
    if (event.type === 'turn/start') {
      const queued = this.#queued.get(id)
      this.#queued.delete(id)
      if (queued) {
        this.#open.set(id, {
          started: Math.max(event.time, queued.time),
          ...(queued.messageId ? { messageId: queued.messageId } : {}),
          driverId: queued.driverId,
        })
      } else {
        this.#open.set(id, { started: event.time })
      }
      return
    }
    if (
      event.type === 'turn/end' ||
      event.type === 'assistant/message' ||
      event.type === 'tool/call' ||
      event.type === 'tool/result'
    ) {
      this.#open.delete(id)
      return
    }
    if (event.type === 'user/message' && event.surfaceOp === 'append') {
      const kind = event.data.source.kind
      if (!TURN_DRIVER_KINDS.has(kind)) return
      const isHuman = kind === 'user'
      const msgId = event.data.id
      const state = this.#open.get(id)
      if (state) {
        if (event.time >= state.started) {
          if (isHuman) state.messageId = msgId
          state.driverId = msgId
        }
      } else {
        // Steering внутри открытого хода после tool/call либо постановка в очередь до следующего turn/start.
        this.#open.set(id, {
          started: event.time,
          ...(isHuman ? { messageId: msgId } : {}),
          driverId: msgId,
        })
        this.#queued.set(id, {
          time: event.time,
          ...(isHuman ? { messageId: msgId } : {}),
          driverId: msgId,
        })
      }
    }
  }

  // Маркер неизвестной доставки (inFlight) требует строго нового сообщения человека после отметки.
  isNew(id: string, messageId: string, since: number): boolean {
    const state = this.#open.get(id)
    return !!messageId && state?.messageId === messageId && state.started > since
  }

  // Подтверждает любой живой инициирующий шаг DSH (включая goal, субагентов, schedule и retry) для не-inFlight сброса.
  isActiveTurnDriver(id: string, messageId: string, since: number): boolean {
    const state = this.#open.get(id)
    return !!messageId && (state?.driverId === messageId || state?.messageId === messageId) && state.started > since
  }

  // При выгрузке сессии даже незавершённый ход сразу теряет своё разрешение.
  release(id: string): void {
    this.#open.delete(id)
    this.#queued.delete(id)
  }
}
