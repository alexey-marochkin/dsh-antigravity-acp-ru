import type { SessionEvent } from '@deepseek-ai/dsh-session'

// Запоминаем только границы текущего хода и ID последнего подтверждённого ввода.
// Восстановление чата и сводка не публикуют заново старые события пользователя.
export class HumanTurns {
  readonly #open = new Map<string, { started: number; messageId?: string }>()

  // После первого действия модели тот же ввод уже нельзя использовать как разрешение на повтор.
  observe(id: string, event: SessionEvent): void {
    if (event.type === 'turn/start') {
      this.#open.set(id, { started: event.time })
    } else if (
      event.type === 'turn/end' ||
      event.type === 'assistant/message' ||
      event.type === 'tool/call' ||
      event.type === 'tool/result'
    ) {
      this.release(id)
    } else if (event.type === 'user/message' && event.surfaceOp === 'append' && event.data.source.kind === 'user') {
      const state = this.#open.get(id)
      if (state && event.time >= state.started) state.messageId = event.data.id
    }
  }

  // Маркер неизвестной доставки должен предшествовать началу всего хода, а не только сообщению.
  isNew(id: string, messageId: string, since: number): boolean {
    const state = this.#open.get(id)
    return !!messageId && state?.messageId === messageId && state.started > since
  }

  // При выгрузке сессии даже незавершённый ход сразу теряет своё разрешение.
  release(id: string): void {
    this.#open.delete(id)
  }
}
