import { LlmError } from '@deepseek-ai/dsh-llm'
import { redactSensitiveText } from './redact.js'

// Внешние коды AGY_* в современном DSH передаются через fromFailure.
// До 0.2.2-alpha.2 такой фабрики не было, конструктор принимал строку.
export function agyError(message: string, code: string): LlmError {
  const safe = redactSensitiveText(message)
  return typeof LlmError.fromFailure === 'function'
    ? LlmError.fromFailure({ message: safe, code })
    : Reflect.construct(LlmError, [safe, code])
}
