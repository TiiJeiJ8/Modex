export {}

declare global {
  interface Window {
    ipc?: { postMessage(message: string): void }
    modexLanguage?: string
    modexSystemLanguage?: string
  }
}
