import type { AppearanceController, AppearanceState } from './appearance.js'

declare global {
  interface Window {
    modexCloseMode?: string
    modexClose?: () => void
    modexAppearance?: AppearanceController
    ipc?: { postMessage(message: string): void }
    modexLanguage?: string
    modexSystemLanguage?: string
  }
  interface WindowEventMap {
    'modex-folder': CustomEvent<string | null>
    'modex-maximized': CustomEvent<boolean>
    'modex-appearance': CustomEvent<Readonly<AppearanceState>>
  }
}
