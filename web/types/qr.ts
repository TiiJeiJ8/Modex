export interface QRCode {
  addData(text: string): void
  make(): void
  getModuleCount(): number
  isDark(row: number, column: number): boolean
}
export type QRFactory = (size: number, correction: 'M') => QRCode
