import { Button, Modal, Row, Stack } from 'dsh-provider-ui'
import React from 'react'

/** Подтверждение в портале DSH. Первой получает фокус безопасная кнопка отмены. */
export function ConfirmAction({
  title,
  message,
  cancelLabel,
  confirmLabel,
  onCancel,
  onConfirm,
}: {
  title: string
  message: string
  cancelLabel: string
  confirmLabel: string
  onCancel: () => void
  onConfirm: () => void
}) {
  React.useLayoutEffect(() => {
    const trigger = document.activeElement
    return () => {
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus()
    }
  }, [])
  return (
    <Modal
      open
      size="sm"
      showClose={false}
      title={title}
      onOpenChange={(open) => {
        if (!open) onCancel()
      }}
    >
      <Stack gap="12px">
        <span>{message}</span>
        <Row gap="8px" wrap>
          <Button onClick={onCancel}>{cancelLabel}</Button>
          <Button variant="danger" onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </Row>
      </Stack>
    </Modal>
  )
}
