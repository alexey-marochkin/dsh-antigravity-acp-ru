/**
 * Кнопка автоустановки или ссылка на скачивание официального agy CLI.
 * На системах без автоустановки (например, Windows) сразу отображается ссылка на официальный установщик.
 */
import React from 'react'
import { Button } from 'dsh-provider-ui'
import { DEFAULT_CLI_DOWNLOAD_URL } from '../../shared/rpc-contract.js'
import type { TranslateFn } from '../i18n.js'

/** Состояние официального CLI на хосте для отображения вкладок настроек. */
export interface CliInstallState {
  cliInstalled: boolean
  cliAutoInstallAvailable?: boolean
  cliDownloadUrl?: string
}

/**
 * Отображает ссылку на скачивание официального CLI (на Windows и неподдерживаемых ОС)
 * либо кнопку автоматической установки (на Linux/macOS), если CLI ещё не установлен.
 */
export function CliInstallAction({
  cliInstalled,
  cliAutoInstallAvailable,
  cliDownloadUrl,
  installing,
  disabled = false,
  onInstall,
  t,
}: {
  cliInstalled: boolean
  cliAutoInstallAvailable?: boolean
  cliDownloadUrl?: string
  installing: boolean
  disabled?: boolean
  onInstall: () => void
  t: TranslateFn
}) {
  if (cliInstalled) return null
  if (cliAutoInstallAvailable === false) {
    return (
      <a
        className="dpui-btn"
        href={cliDownloadUrl || DEFAULT_CLI_DOWNLOAD_URL}
        target="_blank"
        rel="noreferrer noopener"
        style={{ textDecoration: 'none' }}
      >
        {t('accounts.downloadCli')}
      </a>
    )
  }
  return (
    <Button disabled={disabled || installing} onClick={onInstall}>
      {installing ? t('accounts.installingCli') : t('accounts.installCli')}
    </Button>
  )
}
