import type { AppearanceController, AppearanceState } from './appearance.js'

declare global {
  interface Window {
    modexAppearance?: AppearanceController
    ipc?: { postMessage(message: string): void }
    modexLanguage?: string
    modexSystemLanguage?: string
  }
  interface WindowEventMap {
    'modex-appearance': CustomEvent<Readonly<AppearanceState>>
  }
}
