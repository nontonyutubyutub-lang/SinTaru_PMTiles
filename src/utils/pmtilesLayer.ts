import L from 'leaflet';
import { PMTiles } from 'pmtiles';
import { VectorTile, classifyRings } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';

export interface PmtilesFeatureStub {
  properties: Record<string, any>;
}

export type PmtilesStyleFn = (feature: PmtilesFeatureStub) => L.PathOptions;

interface DecodedPolygon {
  rings: Array<Array<{ x: number; y: number }>>;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface DecodedFeature {
  properties: Record<string, any>;
  polygons: DecodedPolygon[];
}

interface DecodedTile {
  extent: number;
  features: DecodedFeature[];
}

export interface PmtilesArchiveInfo {
  totalFeatures: number;
  vectorLayerId: string;
  bounds: L.LatLngBounds | null;
  minZoom: number;
  maxZoom: number;
}

const MAX_TILE_CACHE_ENTRIES = 320;

export function latLngToTilePoint(
  lat: number,
  lng: number,
  z: number,
  extent: number = 4096
): { z: number; x: number; y: number; px: number; py: number } {
  const n = Math.pow(2, z);
  const clampedLat = Math.max(-85.05112878, Math.min(85.05112878, lat));
  const fx = ((lng + 180) / 360) * n;
  const latRad = (clampedLat * Math.PI) / 180;
  const fy =
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;
  const x = Math.max(0, Math.min(n - 1, Math.floor(fx)));
  const y = Math.max(0, Math.min(n - 1, Math.floor(fy)));
  const px = (fx - x) * extent;
  const py = (fy - y) * extent;
  return { z, x, y, px, py };
}

function isPointInRingXY(
  px: number,
  py: number,
  ring: Array<{ x: number; y: number }>
): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i].x;
    const yi = ring[i].y;
    const xj = ring[j].x;
    const yj = ring[j].y;
    const intersect =
      yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
  if (intersect) inside = !inside;
  }
  return inside;
}

function isPointInDecodedPolygon(
  px: number,
  py: number,
  poly: DecodedPolygon
): boolean {
  if (px < poly.minX || px > poly.maxX || py < poly.minY || py > poly.maxY) {
    return false;
  }
  const { rings } = poly;
  if (!rings.length || !isPointInRingXY(px, py, rings[0])) return false;
  for (let i = 1; i < rings.length; i++) {
    if (isPointInRingXY(px, py, rings[i])) return false;
  }
  return true;
}

function parseDashArray(dash?: string): number[] {
  if (!dash) return [];
  return dash
    .split(',')
    .map((part) => Number(part.trim()))
    .filter((num) => Number.isFinite(num) && num > 0);
}

class PmtilesCanvasGridLayer extends L.GridLayer {
  private controller: PmtilesVectorLayerController;

  constructor(
    controller: PmtilesVectorLayerController,
    options: L.GridLayerOptions
  ) {
    super(options);
    this.controller = controller;
  }

  createTile(coords: L.Coords, done: L.DoneCallback): HTMLElement {
    const tileSize = this.getTileSize();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(tileSize.x * dpr);
    canvas.height = Math.round(tileSize.y * dpr);
    canvas.style.width = `${tileSize.x}px`;
    canvas.style.height = `${tileSize.y}px`;
    canvas.style.pointerEvents = 'none';

    this.controller
      .renderTileToCanvas(canvas, coords, tileSize.x, dpr)
      .then(() => done(undefined, canvas))
      .catch(() => done(undefined, canvas));

    return canvas;
  }
}

export class PmtilesVectorLayerController {
  public readonly url: string;
  public readonly layer: L.GridLayer;
  private archive: PMTiles;
  private styleFn: PmtilesStyleFn;
  private tileCache = new Map<string, DecodedTile | null>();
  private inflightTiles = new Map<string, Promise<DecodedTile | null>>();
  private infoPromise: Promise<PmtilesArchiveInfo> | null = null;
  private info: PmtilesArchiveInfo = {
    totalFeatures: 0,
    vectorLayerId: '',
    bounds: null,
    minZoom: 0,
    maxZoom: 14,
  };
  private destroyed = false;

  constructor(
    url: string,
    styleFn: PmtilesStyleFn,
    options?: {
      pane?: string;
      zIndex?: number;
    }
  ) {
    this.url = encodeURI(url);
    this.archive = new PMTiles(this.url);
    this.styleFn = styleFn;
    this.layer = new PmtilesCanvasGridLayer(this, {
      tileSize: 256,
      minZoom: 0,
      maxZoom: 20,
      pane: options?.pane,
      zIndex: options?.zIndex,
      updateWhenIdle: false,
      updateWhenZooming: false,
      keepBuffer: 2,
    });
  }

  public init(): Promise<PmtilesArchiveInfo> {
    if (this.infoPromise) return this.infoPromise;

    this.infoPromise = (async () => {
      const header = await this.archive.getHeader();
      const metadata: any = await this.archive.getMetadata().catch(() => null);

      const vectorLayers = Array.isArray(metadata?.vector_layers)
        ? metadata.vector_layers
        : [];
      const vectorLayerId = vectorLayers[0]?.id ? String(vectorLayers[0].id) : '';

      const tilestatsLayers = Array.isArray(metadata?.tilestats?.layers)
        ? metadata.tilestats.layers
        : [];
      const totalFeatures = Number(tilestatsLayers[0]?.count) || 0;

      let bounds: L.LatLngBounds | null = null;
      if (
        Number.isFinite(header.minLat) &&
        Number.isFinite(header.minLon) &&
        Number.isFinite(header.maxLat) &&
        Number.isFinite(header.maxLon)
      ) {
        const candidate = L.latLngBounds(
          [header.minLat, header.minLon],
          [header.maxLat, header.maxLon]
        );
        if (candidate.isValid()) {
          bounds = candidate;
          (this.layer.options as L.GridLayerOptions).bounds = candidate;
        }
      }

      this.info = {
        totalFeatures,
        vectorLayerId,
        bounds,
        minZoom: header.minZoom ?? 0,
        maxZoom: header.maxZoom ?? 14,
      };

      return this.info;
    })();

    return this.infoPromise;
  }

  public setStyle(styleFn: PmtilesStyleFn): void {
    this.styleFn = styleFn;
    if (!this.destroyed) {
      this.layer.redraw();
    }
  }

  public getBounds(): L.LatLngBounds | null {
    return this.info.bounds;
  }

  private setCache(key: string, value: DecodedTile | null): void {
    if (this.tileCache.has(key)) {
      this.tileCache.delete(key);
    } else if (this.tileCache.size >= MAX_TILE_CACHE_ENTRIES) {
      const oldestKey = this.tileCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.tileCache.delete(oldestKey);
      }
    }
    this.tileCache.set(key, value);
  }

  private async getDecodedTile(
    z: number,
    x: number,
    y: number
  ): Promise<DecodedTile | null> {
    if (this.destroyed) return null;
    await this.init();
    if (this.destroyed) return null;

    if (z < this.info.minZoom || z > this.info.maxZoom) {
      return null;
    }

    const key = `${z}/${x}/${y}`;
    if (this.tileCache.has(key)) {
      const cached = this.tileCache.get(key) ?? null;
      // Refresh LRU order
      this.tileCache.delete(key);
      this.tileCache.set(key, cached);
      return cached;
    }

    const existingInflight = this.inflightTiles.get(key);
    if (existingInflight) {
      return existingInflight;
    }

    const promise = (async (): Promise<DecodedTile | null> => {
      try {
        const tileRes = await this.archive.getZxy(z, x, y);
        if (!tileRes || !tileRes.data || this.destroyed) {
          this.setCache(key, null);
          return null;
        }

        const vt = new VectorTile(new PbfReader(new Uint8Array(tileRes.data)));
        const layerNames = Object.keys(vt.layers);
        if (layerNames.length === 0) {
          this.setCache(key, null);
          return null;
        }

        const targetLayerName =
          this.info.vectorLayerId && vt.layers[this.info.vectorLayerId]
            ? this.info.vectorLayerId
            : layerNames[0];
        const vtLayer = vt.layers[targetLayerName];
        if (!vtLayer || vtLayer.length === 0) {
          this.setCache(key, null);
          return null;
        }

        const extent = vtLayer.extent || 4096;
        const features: DecodedFeature[] = [];

        for (let i = 0; i < vtLayer.length; i++) {
          const f = vtLayer.feature(i);
          if (f.type !== 3) continue; // Polygon only
          const rawRings = f.loadGeometry();
          const classified = classifyRings(rawRings);
          if (!classified.length) continue;

          const polygons: DecodedPolygon[] = [];
          for (const polyRings of classified) {
            if (!polyRings.length || !polyRings[0].length) continue;
            let minX = Infinity;
            let minY = Infinity;
            let maxX = -Infinity;
            let maxY = -Infinity;
            const rings = polyRings.map((ring) =>
              ring.map((pt) => {
                if (pt.x < minX) minX = pt.x;
                if (pt.x > maxX) maxX = pt.x;
                if (pt.y < minY) minY = pt.y;
                if (pt.y > maxY) maxY = pt.y;
                return { x: pt.x, y: pt.y };
              })
            );
            polygons.push({ rings, minX, minY, maxX, maxY });
          }

          if (polygons.length > 0) {
            features.push({
              properties: { ...f.properties },
              polygons,
            });
          }
        }

        const decoded: DecodedTile = { extent, features };
        this.setCache(key, decoded);
        return decoded;
      } catch {
        return null;
      } finally {
        this.inflightTiles.delete(key);
      }
    })();

    this.inflightTiles.set(key, promise);
    return promise;
  }

  public async renderTileToCanvas(
    canvas: HTMLCanvasElement,
    coords: L.Coords,
    tileSize: number,
    dpr: number
  ): Promise<void> {
    await this.init();
    if (this.destroyed) return;

    const maxNativeZoom = this.info.maxZoom || 14;
    const dz = Math.max(0, coords.z - maxNativeZoom);
    const scale = Math.pow(2, dz);
    const tz = Math.min(coords.z, maxNativeZoom);
    const tx = Math.floor(coords.x / scale);
    const ty = Math.floor(coords.y / scale);
    const subX = coords.x - tx * scale;
    const subY = coords.y - ty * scale;

    const decoded = await this.getDecodedTile(tz, tx, ty);
    if (!decoded || decoded.features.length === 0 || this.destroyed) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    const extent = decoded.extent || 4096;
    const factor = (tileSize * scale) / extent;
    const offsetX = subX * tileSize;
    const offsetY = subY * tileSize;

    for (let i = 0; i < decoded.features.length; i++) {
      const feat = decoded.features[i];
      const style = this.styleFn({ properties: feat.properties });
      const fillOpacity = style.fillOpacity ?? 0;
      const strokeOpacity = style.opacity ?? 0;
      const hasFill = Boolean(style.fillColor && fillOpacity > 0);
      const hasStroke = Boolean(
        style.stroke &&
          style.color &&
          style.color !== 'transparent' &&
          (style.weight ?? 0) > 0 &&
          strokeOpacity > 0
      );

      if (!hasFill && !hasStroke) continue;

      ctx.beginPath();
      for (let pIdx = 0; pIdx < feat.polygons.length; pIdx++) {
        const poly = feat.polygons[pIdx];
        for (let rIdx = 0; rIdx < poly.rings.length; rIdx++) {
          const ring = poly.rings[rIdx];
          if (ring.length === 0) continue;
          ctx.moveTo(ring[0].x * factor - offsetX, ring[0].y * factor - offsetY);
          for (let k = 1; k < ring.length; k++) {
            ctx.lineTo(ring[k].x * factor - offsetX, ring[k].y * factor - offsetY);
          }
          ctx.closePath();
        }
      }

      if (hasFill && style.fillColor) {
        ctx.globalAlpha = fillOpacity;
        ctx.fillStyle = style.fillColor;
        ctx.fill('evenodd');
      }

      if (hasStroke && style.color) {
        ctx.globalAlpha = strokeOpacity;
        ctx.strokeStyle = style.color;
        ctx.lineWidth = style.weight ?? 1;
        ctx.setLineDash(
          typeof style.dashArray === 'string' ? parseDashArray(style.dashArray) : []
        );
        ctx.stroke();
      }
    }

    ctx.restore();
  }

  public async queryAtLatLng(
    lat: number,
    lng: number
  ): Promise<PmtilesFeatureStub | null> {
    await this.init();
    if (this.destroyed) return null;

    if (this.info.bounds && !this.info.bounds.contains([lat, lng])) {
      return null;
    }

    const queryZoom = this.info.maxZoom || 14;
    const { x, y } = latLngToTilePoint(lat, lng, queryZoom, 4096);
    const decoded = await this.getDecodedTile(queryZoom, x, y);
    if (!decoded || decoded.features.length === 0) return null;

    const { px, py } = latLngToTilePoint(lat, lng, queryZoom, decoded.extent);

    // Reverse order so topmost drawn polygon wins if any overlap
    for (let i = decoded.features.length - 1; i >= 0; i--) {
      const feat = decoded.features[i];
      for (let pIdx = 0; pIdx < feat.polygons.length; pIdx++) {
        if (isPointInDecodedPolygon(px, py, feat.polygons[pIdx])) {
          return { properties: { ...feat.properties } };
        }
      }
    }

    return null;
  }

  public async computeCategoryCounts(
    classifyFn: (feature: PmtilesFeatureStub) => { code: string; subCode?: string }
  ): Promise<Record<string, number>> {
    await this.init();
    if (this.destroyed || !this.info.bounds) return {};

    const overviewZoom = Math.min(8, this.info.maxZoom || 14);
    const sw = this.info.bounds.getSouthWest();
    const ne = this.info.bounds.getNorthEast();
    const minTile = latLngToTilePoint(ne.lat, sw.lng, overviewZoom);
    const maxTile = latLngToTilePoint(sw.lat, ne.lng, overviewZoom);

    const counts: Record<string, number> = {};
    for (let tx = minTile.x; tx <= maxTile.x; tx++) {
      for (let ty = minTile.y; ty <= maxTile.y; ty++) {
        const decoded = await this.getDecodedTile(overviewZoom, tx, ty);
        if (!decoded) continue;
        for (const feat of decoded.features) {
          const classified = classifyFn({ properties: feat.properties });
          counts[classified.code] = (counts[classified.code] || 0) + 1;
          if (classified.subCode) {
            counts[classified.subCode] = (counts[classified.subCode] || 0) + 1;
          }
        }
      }
    }
    return counts;
  }

  public destroy(): void {
    this.destroyed = true;
    this.tileCache.clear();
    this.inflightTiles.clear();
  }
}
