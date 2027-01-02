export interface FontMetadataRequest {
  buffer: ArrayBuffer
  chinese: boolean
}

export interface FontMetadata {
  name?: string | undefined
  alias?: string | undefined
  weight?: number | undefined
  author?: string | undefined
  copyright?: string | undefined
  license?: string | undefined
}
