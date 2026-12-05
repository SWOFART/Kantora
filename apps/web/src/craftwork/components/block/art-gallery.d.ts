import type { CSSProperties, ReactElement } from 'react'

export function ArtGallery(props: {
  images?: string[]
  items?: {title: string; year: string | number}[]
  cellSize?: number
  zoomLevel?: number
  showHint?: boolean
  className?: string
  style?: CSSProperties
}): ReactElement
