/** Mirrors the backend's share frame contract; see docs/share-frames.md. */

export type Point = { x: number; y: number }

export type ShareFrameQuad = {
  topLeft: Point
  topRight: Point
  bottomRight: Point
  bottomLeft: Point
}

export type ShareFrameLayout = {
  layoutVersion: 1
  key: string
  canvas: { width: number; height: number }
  content: {
    kind: "phone" | "polaroid"
    aspectRatio: number
    quad: ShareFrameQuad
  }
  caption: {
    position: Point
    anchor: "topLeft" | "topRight" | "bottomLeft" | "bottomRight"
    rotationDegrees: number
    maxWidth: number
    maxLines: number
    maxFontSize: number
    minFontSize: number
    lineHeight: number
    align: "left" | "right"
    inkColor: string
    backing: { color: string; paddingX: number; paddingY: number } | null
  }
  brand: {
    position: Point
    anchor: "center"
    markHeight: number
    fontSize: number
    color: string
    backing: { color: string; paddingX: number; paddingY: number; cornerRadius: number } | null
  }
}

/** A frame shown on each couple's own date instead of between fixed dates. */
export type ShareFrameOccasion = "anniversary"

/** A country a frame can be limited to. */
export type ShareFrameCountry = { code: string; name: string }

export type ShareFrameItem = {
  key: string
  version: number
  title: string
  sortOrder: number
  availableFrom: string | null
  availableUntil: string | null
  occasion: ShareFrameOccasion | null
  /** ISO country codes the frame is limited to; null for everywhere. */
  regions: string[] | null
  frameUrl: string
  thumbnailUrl: string
  originalUrl: string
  width: number
  height: number
  layout: ShareFrameLayout
  published: boolean
  contentLocked: boolean
  publishedAt: string | null
  createdAt: string
  updatedAt: string
}
