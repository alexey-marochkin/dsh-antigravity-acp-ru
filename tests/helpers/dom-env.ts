/**
 * 轻量 `happy-dom` + `react-dom/client` 测试夹具（替代 React 19 已弃用的 `react-test-renderer`）。
 *
 * 关键：`react-dom/client` 必须在 `globalThis.window` / `globalThis.document` 就绪之后再动态导入，
 * 否则 React 会在模块初始化期把 `canUseDOM` 锁成 `false` 并跳过受控输入事件。
 */
import { Window } from 'happy-dom'
import React from 'react'

export interface MountedDom {
  readonly window: Window
  readonly document: Document
  readonly container: HTMLDivElement
  rerender(element: React.ReactElement): Promise<void>
  flush(ms?: number): Promise<void>
  unmount(): Promise<void>
}

let cachedCreateRoot: ((container: Element) => { render(el: React.ReactNode): void; unmount(): void }) | undefined

export async function mountInDom(element: React.ReactElement): Promise<MountedDom> {
  const g = globalThis as Record<string, unknown>
  const keys = [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'HTMLSelectElement',
    'Element',
    'Node',
    'Event',
    'MouseEvent',
    'PointerEvent',
    'KeyboardEvent',
    'InputEvent',
    'CompositionEvent',
    'MutationObserver',
    'ResizeObserver',
    'getComputedStyle',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const
  const prev = Object.fromEntries(keys.map((k) => [k, g[k]]))

  const win = new Window({ url: 'https://dsh.local/', width: 1024, height: 768 })
  const winRec = win as unknown as Record<string, unknown>
  g.IS_REACT_ACT_ENVIRONMENT = true
  for (const key of keys) {
    if (key === 'IS_REACT_ACT_ENVIRONMENT') continue
    if (key === 'window') {
      Object.defineProperty(globalThis, 'window', { value: win, configurable: true, writable: true })
    } else if (key === 'getComputedStyle') {
      Object.defineProperty(globalThis, 'getComputedStyle', {
        value: win.getComputedStyle.bind(win),
        configurable: true,
        writable: true,
      })
    } else if (key === 'requestAnimationFrame') {
      Object.defineProperty(globalThis, 'requestAnimationFrame', {
        value: (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0),
        configurable: true,
        writable: true,
      })
    } else if (key === 'cancelAnimationFrame') {
      Object.defineProperty(globalThis, 'cancelAnimationFrame', {
        value: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
        configurable: true,
        writable: true,
      })
    } else if (key === 'ResizeObserver' && typeof winRec.ResizeObserver !== 'function') {
      g.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    } else if (winRec[key] !== undefined) {
      Object.defineProperty(globalThis, key, { value: winRec[key], configurable: true, writable: true })
    }
  }

  if (!cachedCreateRoot) {
    const reactDomClient = await import('react-dom/client')
    cachedCreateRoot = reactDomClient.createRoot as unknown as NonNullable<typeof cachedCreateRoot>
  }

  const container = win.document.createElement('div')
  win.document.body.appendChild(container)
  const root = cachedCreateRoot(container as unknown as Element)

  await React.act(async () => {
    root.render(element)
  })

  const restoreGlobals = (): void => {
    for (const key of keys) {
      Object.defineProperty(globalThis, key, { value: prev[key], configurable: true, writable: true })
    }
  }

  return {
    window: win,
    document: win.document as unknown as Document,
    container: container as unknown as HTMLDivElement,
    async rerender(next) {
      await React.act(async () => {
        root.render(next)
      })
    },
    async flush(ms = 20) {
      await React.act(async () => {
        await new Promise((r) => setTimeout(r, ms))
      })
    },
    async unmount() {
      await React.act(async () => {
        root.unmount()
      })
      await win.happyDOM.close()
      restoreGlobals()
    },
  }
}

export async function clickElement(el: Element | null): Promise<void> {
  if (!el) throw new Error('Expected clickable element')
  await React.act(async () => {
    el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }))
  })
}

export async function setInputValue(input: HTMLInputElement | null, value: string): Promise<void> {
  if (!input) throw new Error('Expected input element')
  await React.act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
    if (setter) setter.call(input, value)
    else input.value = value
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
    input.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
}

export async function pressKey(el: Element | null, key: string): Promise<void> {
  if (!el) throw new Error('Expected keyboard target element')
  await React.act(async () => {
    el.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  })
}

export async function blurElement(el: HTMLElement | null): Promise<void> {
  if (!el) throw new Error('Expected blur target element')
  await React.act(async () => {
    el.dispatchEvent(new window.FocusEvent('blur', { bubbles: false }))
    el.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true }))
  })
}
