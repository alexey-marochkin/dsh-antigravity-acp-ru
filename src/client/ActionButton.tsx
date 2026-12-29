import { Button, type ButtonProps } from 'dsh-provider-ui'

const icons = {
  refresh: <path d="M20 5v6h-6m6 0a8 8 0 1 0-2 6" />,
  settings: (
    <>
      <path d="M4 6h4m4 0h8M4 12h10m4 0h2M4 18h2m4 0h10" />
      <circle cx="10" cy="6" r="2" />
      <circle cx="16" cy="12" r="2" />
      <circle cx="8" cy="18" r="2" />
    </>
  ),
  more: <path d="M5 12h.01M12 12h.01M19 12h.01" strokeWidth="3.5" />,
}

/** Сохраняет ref, клавиатурное управление и индикатор загрузки штатной кнопки DSH. */
export function ActionButton({ icon, label, ...props }: ButtonProps & { icon: keyof typeof icons; label: string }) {
  return (
    <Button {...props} type="button" iconOnly title={label} aria-label={label} style={{ minWidth: 40, minHeight: 40 }}>
      <svg
        aria-hidden="true"
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        style={{ flex: 'none' }}
      >
        {icons[icon]}
      </svg>
    </Button>
  )
}
