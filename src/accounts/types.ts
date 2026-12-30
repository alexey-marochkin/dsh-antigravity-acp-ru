/**
 * 多账号领域内部类型（对外视图统一复用 `src/shared/rpc-contract.ts`）。
 */
export type {
  AccountAuthKind,
  AccountAuthPhase,
  AccountAuthView,
  AccountLoginMethod,
  AccountView,
  HostGatewayView,
} from '../shared/rpc-contract.js'

import type { AccountAuthKind } from '../shared/rpc-contract.js'

export interface AccountRecord {
  id: string
  alias: string
  email?: string
  authKind?: AccountAuthKind
  gatewayUrl?: string
  gatewayHost?: string
  autoSyncHostConfig?: boolean
  dir: string
  createdAt: number
  lastUsedAt?: number
}

export interface ResolvedAccount {
  id: string
  alias: string
  authKind?: AccountAuthKind
  gatewayHost?: string
  /** 仅用于宿主侧目录缓存隔离，不进入账号视图。 */
  gatewayDigest?: string
  autoSyncHostConfig?: boolean
  /** Оба пути ведут в рабочий HOME CLI, а не обязательно в корень карточки из реестра. */
  home: string
  dir: string
  /** Только для проверки браузерного входа 1.x на хосте. Не часть маршрута ACP. */
  quotaProfile?: { readonly root: string; readonly email?: string }
  revision: number
}
