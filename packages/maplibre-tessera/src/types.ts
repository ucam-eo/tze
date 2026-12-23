// Display-specific types for the MapLibre plugin.
// Data types (StoreMetadata, EmbeddingRegion, etc.) come from @ucam-eo/tessera.

export interface MaplibreDisplayOptions {
  bands?: [number, number, number];
  opacity?: number;
  maxCached?: number;
  maxLoadPerUpdate?: number;
  globalPreviewUrl?: string;
  globalPreviewBounds?: [number, number, number, number];
  /**
   * How far to spread the global preview's colours against their surroundings,
   * from 0 (as published, the default) to 1. Fades in with zoom.
   */
  previewContrast?: number;
  /**
   * Called as the map moves, on stores whose preview is drawn from the
   * embeddings themselves: `true` if it is zoomed too far out to draw one.
   */
  onPreviewGate?: (tooFar: boolean) => void;
}

export interface CachedChunk {
  ci: number;
  cj: number;
  canvas: HTMLCanvasElement | null;
  sourceId: string | null;
  layerId: string | null;
}
