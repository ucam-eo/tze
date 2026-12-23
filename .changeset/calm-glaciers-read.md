---
"@ucam-eo/maplibre-tessera": minor
"@ucam-eo/tessera": minor
---

Read the final TESSERA v2 release from its Icechunk repository

- `TesseraSource` accepts zone URLs inside a public Icechunk repository, such
  as `https://host/store.icechunk/utm33`, read with `@earthmover/icechunk`.
  `readIcechunkCatalog()` lists a repository's zones.
- pcodec-compressed 32-bit arrays (`numcodecs.pcodec`) can be decoded.
- Stores that chunk the band axis offer the depths in their
  `embedding_prefixes` attribute, reading only the bands asked for.
- Chunks wider than 128 pixels are split into 64-pixel region tiles.
  `StoreMetadata.storageChunk` gives the chunk's own shape.
- `TesseraOptions.year` picks the year to open, and opening fails if the zone
  does not have it; `browseDepth` and
  `previewDepth` suggest depths for incidental reads; `fetchTileEmbeddings()`
  and `fetchTemporalPixel()` take a depth.
- Where a v2-layout store has no global preview, the MapLibre display draws
  one from the leading bands of the chunks in view. `onPreviewGate` reports
  when the map is zoomed too far out for that.
- The `previewContrast` option spreads the global preview's colours against their surroundings as the map zooms in. Preview tiles are now
  sampled bilinearly, and decoded pyramid chunks are cached.
- `MaplibreTesseraManager.getDisplaySource()` no longer adds a zone's layers
  twice when called again while the zone is opening.
- `@ucam-eo/maplibre-tessera` imports `@ucam-eo/tessera` rather than bundling a
  copy of it.
