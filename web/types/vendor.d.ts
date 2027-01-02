declare module '*/vendor/highlight.js' {
  const highlight: {
    getLanguage(name: string): unknown
    registerLanguage(name: string, definition: unknown): void
    highlight(source: string, options: { language: string, ignoreIllegals: boolean }): { value: string }
    highlightAuto(source: string, languages: string[]): { value: string }
  }
  export default highlight
}

declare module '*/vendor/powershell.js' {
  const definition: unknown
  export default definition
}

declare module '*/vendor/qr.js' {
  const factory: import('./qr.js').QRFactory
  export default factory
}

declare module '*/vendor/qr-scanner.js' {
  export default class QrScanner {
    constructor(video: HTMLVideoElement, result: (value: { data: string }) => void, options: {
      preferredCamera?: string
      returnDetailedScanResult?: true
      calculateScanRegion?: (video: HTMLVideoElement) => {
        x?: number
        y?: number
        width?: number
        height?: number
        downScaledWidth?: number
        downScaledHeight?: number
      }
    })
    start(): Promise<void>
    destroy(): void
  }
}
