import type { FontMetadata } from './font-metadata.js'
export type { FontMetadata } from './font-metadata.js'

export type FontKey = 'font' | 'codeFont'
export type ColorMode = 'lightColors' | 'darkColors'
export interface AppearanceState {
  theme: 'system' | 'light' | 'dark'
  font: string
  codeFont: string
  fontSize: number
  weight: number
  scale: number
  accent: string
  darkColors: Readonly<Record<string, string>>
  lightColors: Readonly<Record<string, string>>
}
export interface AppearanceController {
  version: 1
  get(): Readonly<AppearanceState>
  update(patch: unknown): Readonly<AppearanceState>
  reset(): Readonly<AppearanceState>
  subscribe(listener: (state: Readonly<AppearanceState>) => void): () => void
}
export type FontFamilies = Record<FontKey, Record<string, string>>
export interface LocalFontRecord extends FontMetadata {
  id: string
  name: string
  file: string
  blob: Blob
}
export interface FontEntry extends FontMetadata {
  id: string
  key: FontKey
  preview: string
  file?: string
  blob?: Blob
  family?: string
  size?: number
  option?: HTMLOptionElement
  local?: boolean
}
export interface LocalFontLibrary {
  entries(key: FontKey): FontEntry[]
  show(font: FontEntry, action: 'import' | 'remove' | 'details'): void
  importFile(file: File, key: FontKey): Promise<void>
  load(font: Pick<FontEntry, 'id'>): Promise<void>
}
export interface FontStatus {
  installed?: boolean | undefined
  failed?: boolean | undefined
  cancelable?: boolean | undefined
  received?: number | null | undefined
}
export interface FontLibrary {
  appearance: AppearanceController
  defaults: Record<FontKey, string>
  pending: Set<string>
  local: LocalFontLibrary
  status?: Record<string, FontStatus>
  error?: boolean
  select(font: FontEntry, name: string): void
  confirm(font: FontEntry, remove: boolean): void
  change(font: FontEntry, action: string, apply?: boolean): Promise<void>
  refresh(): Promise<void>
  closeAll(): void
}
