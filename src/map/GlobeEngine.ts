import {
  BoundingSphere, Cartesian2, Cesium3DTileset, createGooglePhotorealistic3DTileset, Cartesian3, Cartographic, CesiumWidget, Color, ColorGeometryInstanceAttribute, CustomHeightmapTerrainProvider, EllipsoidTerrainProvider, GeometryInstance, HeadingPitchRange, RectangleGeometry, DirectionalLight, Transforms,
  ImageryLayer, IonImageryProvider, Math as CMath, Matrix4, PerInstanceColorAppearance, PolygonGeometry, PolygonHierarchy, Primitive, Rectangle, RequestScheduler, SceneTransforms, ScreenSpaceEventHandler, ScreenSpaceEventType, ShowGeometryInstanceAttribute,
  TileMapServiceImageryProvider, UrlTemplateImageryProvider, WebMercatorTilingScheme, Event as CesiumEvent, Ion, buildModuleUrl, type ImageryProvider,
} from 'cesium';
import type { BBox, LonLat } from '@/core/types';
import type { RenderingQualityManager } from '@/quality/RenderingQualityManager';
import { globeSky } from './globeSky';
import type { MapWorkers } from './MapWorkers';
import { BAKED_ZOOM, MapTiles } from './mapTiles';
import type { TileStyle } from './tileMaker';
import { basemap, buildingColours, type BasemapId, type MapEvents, type MapStatus, type MapView, type PlacedBuilding } from './types';

const SELECTED = Color.fromCssColorString('#e59a63');
const HEIGHTMAP = 33;
/**
 * Orders placed at once. Cesium asks again every frame, most important tile first, so a short
 * list keeps it free to change its mind when the camera moves on.
 */
const PICTURES_AT_ONCE = 8;
const HEIGHTS_AT_ONCE = 16;

/** Hands the app's own tiles to Cesium. */
class OwnImageryProvider {
  readonly tilingScheme = new WebMercatorTilingScheme();
  readonly rectangle = this.tilingScheme.rectangle;
  readonly minimumLevel = 0;
  readonly maximumLevel = MapTiles.maxZoom;
  readonly errorEvent = new CesiumEvent();
  readonly hasAlphaChannel = false;
  readonly tileDiscardPolicy = undefined;
  readonly credit = undefined;
  readonly proxy = undefined;
  /** Cesium picks zoom levels by this. Claiming fewer pixels than there are gets sharper streets and names. */
  readonly tileWidth: number;
  readonly tileHeight: number;
  private busy = 0;
  constructor(private readonly tiles: MapTiles, private readonly style: TileStyle, sharp: boolean) {
    this.tileWidth = this.tileHeight = sharp ? MapTiles.size * 0.6 : MapTiles.size;
  }
  getTileCredits(): undefined {
    return undefined;
  }
  pickFeatures(): undefined {
    return undefined;
  }
  requestImage(x: number, y: number, z: number): Promise<ImageBitmap> | undefined {
    if (this.busy >= PICTURES_AT_ONCE) return undefined;
    this.busy++;
    return this.tiles.render({ x, y, z }, this.style, undefined, true).finally(() => this.busy--);
  }
}

/** Elevation for the globe's surface. Seen from space the globe is smooth, so coarse tiles need no data at all. */
class ReliefProvider extends CustomHeightmapTerrainProvider {
  constructor(workers: MapWorkers) {
    let busy = 0;
    super({
      width: HEIGHTMAP, height: HEIGHTMAP, tilingScheme: new WebMercatorTilingScheme(),
      callback: (x, y, level) => {
        if (level <= BAKED_ZOOM) return new Float32Array(HEIGHTMAP * HEIGHTMAP);
        if (busy >= HEIGHTS_AT_ONCE) return undefined as never;
        busy++;
        // Without data the surface is drawn flat; elevations shown to the user are looked up separately.
        return workers.heightmap({ x, y, z: level }, HEIGHTMAP).catch(() => new Float32Array(HEIGHTMAP * HEIGHTMAP)).finally(() => busy--);
      },
    });
  }
  /** Knowing this lets Cesium go straight for the tiles in view instead of loading every level above them one by one. */
  override getTileDataAvailable(_x: number, _y: number, level: number): boolean {
    return level <= MapTiles.maxZoom;
  }
}

interface Batch {
  primitive: Primitive;
  ids: Map<string, PlacedBuilding>;
}

/** The 3D globe. Draws only when something changes. */
export class GlobeEngine implements MapView {
  readonly kind = 'globe' as const;
  readonly element: HTMLElement;
  private readonly widget: CesiumWidget;
  private readonly handler: ScreenSpaceEventHandler;
  private readonly batches = new Map<string, Batch>();
  private readonly cleanups: (() => void)[] = [];
  private selected: string | null = null;
  private basemap: BasemapId | null = null;
  private paused = false;
  private moving = false;
  private raised = true;
  private flight = 0;
  /** Google and Cesium require their own credits on screen. Everything else is credited by the app. */
  private readonly credits = document.createElement('div');
  private photoreal: Cesium3DTileset | null = null;
  private caps: Primitive | null = null;
  private readonly grounds = new WeakMap<LonLat, { h: number; at: number }>();

  constructor(
    host: HTMLElement,
    private readonly quality: RenderingQualityManager,
    private readonly workers: MapWorkers,
    private readonly tiles: MapTiles,
    private readonly events: MapEvents,
    private readonly keys: { ion?: string; google?: string } = {},
  ) {
    this.element = host;
    if (keys.ion) Ion.defaultAccessToken = keys.ion;
    const { profile } = quality.current;
    const credits = this.credits;
    credits.className = 'map-suppliers';
    this.widget = new CesiumWidget(host, {
      baseLayer: false,
      terrainProvider: new EllipsoidTerrainProvider(),
      requestRenderMode: true,
      maximumRenderTimeChange: Infinity,
      creditContainer: credits, // sources are credited in the app's own attribution line
      creditViewport: credits,
      showRenderLoopErrors: false,
      useBrowserRecommendedResolution: false,
      msaaSamples: profile.globeSamples,
      skyAtmosphere: false, // thousands of ray-marched triangles; see globeSky
      skyBox: false,
      orderIndependentTranslucency: false,
      scene3DOnly: true,
      contextOptions: { requestWebgl1: false, webgl: { powerPreference: profile.name === 'low' ? 'low-power' : 'high-performance', alpha: false } },
    });
    RequestScheduler.maximumRequestsPerServer = 12;
    const { scene } = this.widget;
    scene.backgroundColor = Color.fromCssColorString('#080c0c');
    scene.globe.baseColor = Color.fromCssColorString('#8bbcd4');
    scene.globe.showGroundAtmosphere = false;
    scene.globe.enableLighting = false;
    scene.globe.depthTestAgainstTerrain = true;
    scene.globe.preloadSiblings = false;
    scene.fog.enabled = true;
    if (scene.sun) scene.sun.show = false;
    if (scene.moon) scene.moon.show = false;
    scene.primitives.add(globeSky());
    const c = scene.screenSpaceCameraController;
    c.minimumZoomDistance = 60;
    c.maximumZoomDistance = 40_000_000;
    c.enableCollisionDetection = true;
    this.applyProfile();
    this.cleanups.push(quality.subscribe(() => this.applyProfile()));
    this.setTerrain(true);
    this.setBasemap('map');

    this.handler = new ScreenSpaceEventHandler(scene.canvas);
    this.handler.setInputAction((e: { position: Cartesian2 }) => {
      const at = this.unproject(e.position.x, e.position.y);
      const id = this.pick(e.position);
      if (at || id) events.onClick(at ?? this.status().centre, id);
    }, ScreenSpaceEventType.LEFT_CLICK);
    let lastHover = 0;
    this.handler.setInputAction((e: { endPosition: Cartesian2 }) => {
      const now = performance.now();
      if (this.moving || now - lastHover < 80) return; // nobody reads coordinates while dragging
      lastHover = now;
      events.onHover(this.unproject(e.endPosition.x, e.endPosition.y));
    }, ScreenSpaceEventType.MOUSE_MOVE);

    this.cleanups.push(scene.postRender.addEventListener(() => events.onRender()) as () => void);
    this.cleanups.push(scene.camera.moveStart.addEventListener(() => {
      this.moving = true;
      events.onHover(null); // the place under the pointer is no longer what it was
    }) as () => void);
    this.cleanups.push(
      scene.camera.moveEnd.addEventListener(() => {
        this.moving = false;
        this.placeLight();
        events.onSettled();
      }) as () => void,
    );
    this.cleanups.push(scene.renderError.addEventListener(() => events.onContextLost(true)) as () => void);
    let last = 0;
    this.cleanups.push(
      scene.preRender.addEventListener(() => {
        const now = performance.now();
        if (this.moving && last) quality.frame(now - last, now);
        last = this.moving ? now : 0;
      }) as () => void,
    );
    const lost = (e: Event) => {
      e.preventDefault();
      events.onContextLost(true);
    };
    scene.canvas.addEventListener('webglcontextlost', lost);
    this.cleanups.push(() => scene.canvas.removeEventListener('webglcontextlost', lost));
    const visible = () => this.syncLoop();
    document.addEventListener('visibilitychange', visible);
    this.cleanups.push(() => document.removeEventListener('visibilitychange', visible));
    const observer = new ResizeObserver(() => {
      this.widget.resize();
      scene.requestRender();
    });
    observer.observe(host);
    this.cleanups.push(() => observer.disconnect());
  }

  /** Web Mercator tiles stop at 85°, which would leave a hole at each pole. */
  /** Web Mercator ends at 85 degrees, so what lies beyond gets the colour of its edge. */
  private capPoles(): void {
    const { primitives } = this.widget.scene;
    if (this.caps) primitives.remove(this.caps);
    const dark = this.basemap === 'night';
    const cap = (south: number, north: number, css: string) =>
      new GeometryInstance({
        geometry: new RectangleGeometry({ rectangle: Rectangle.fromDegrees(-180, south, 180, north), height: 0, vertexFormat: PerInstanceColorAppearance.FLAT_VERTEX_FORMAT, granularity: CMath.toRadians(2) }),
        attributes: { color: ColorGeometryInstanceAttribute.fromColor(Color.fromCssColorString(css)) },
      });
    this.caps = primitives.add(new Primitive({
      show: this.basemap !== 'photoreal', geometryInstances: [cap(85.0, 90, dark ? '#08131c' : '#8bbcd4'), cap(-90, -85.0, dark ? '#5d4b3e' : '#f1ebe0')], appearance: new PerInstanceColorAppearance({ flat: true, translucent: false }), allowPicking: false, asynchronous: false,
    })) as Primitive;
  }

  /** Light from the north-west, as on printed relief maps, wherever on Earth the camera is. */
  private placeLight(): void {
    const { scene, camera } = this.widget;
    const local = Transforms.eastNorthUpToFixedFrame(camera.positionWC);
    const direction = Matrix4.multiplyByPointAsVector(local, new Cartesian3(0.5, -0.42, -0.76), new Cartesian3());
    scene.light = new DirectionalLight({ direction: Cartesian3.normalize(direction, direction), intensity: 0.95 });
    scene.requestRender();
  }

  /** Height of the drawn surface. Coarse tiles cut far below sea level between their corners, so such values are ignored. */
  private groundAt(at: Cartographic): number {
    const h = this.widget.scene.globe.getHeight(at);
    return h === undefined || h < -450 ? 0 : h;
  }

  /** The same few places are projected on every frame, so their ground height is looked up only now and then. */
  private labelGround(p: LonLat, at: Cartographic): number {
    const now = performance.now();
    const known = this.grounds.get(p);
    if (known && now - known.at < 400) return known.h;
    const h = this.groundAt(at);
    this.grounds.set(p, { h, at: now });
    return h;
  }

  private applyProfile(): void {
    const { profile, pixelRatio } = this.quality.current;
    const { scene } = this.widget;
    this.widget.resolutionScale = pixelRatio;
    scene.globe.maximumScreenSpaceError = profile.globeError;
    scene.globe.tileCacheSize = profile.globeTileCache;
    scene.msaaSamples = profile.globeSamples;
    // No frame rate limit here: Cesium's limiter skips screen refreshes unevenly, which looks like stutter.
    scene.requestRender();
  }

  private syncLoop(): void {
    this.widget.useDefaultRenderLoop = !this.paused && !document.hidden;
    if (this.widget.useDefaultRenderLoop) this.widget.scene.requestRender();
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    this.syncLoop();
    if (paused) this.widget.scene.globe.tileCacheSize = 0;
    else this.applyProfile();
  }

  setTerrain(on: boolean): void {
    const scene = this.widget.scene;
    if (this.raised !== on) {
      this.raised = on;
      for (const [key, batch] of [...this.batches]) this.addBuildings(key, [...batch.ids.values()]);
    }
    scene.terrainProvider = on
      ? new ReliefProvider(this.workers)
      : new EllipsoidTerrainProvider();
    scene.requestRender();
  }

  setBasemap(id: BasemapId): void {
    if (this.basemap === id) return;
    const look = (b: BasemapId | null) => (b ? JSON.stringify(buildingColours(b)) : '');
    const repaint = look(this.basemap) !== look(id);
    this.basemap = id;
    this.capPoles();
    this.widget.scene.globe.baseColor = Color.fromCssColorString(id === 'night' ? '#0b1518' : '#8bbcd4');
    if (repaint) for (const [key, batch] of [...this.batches]) this.addBuildings(key, [...batch.ids.values()]);
    const { imageryLayers } = this.widget.scene;
    imageryLayers.removeAll(true);
    this.setPhotoreal(id === 'photoreal');
    this.credits.remove();
    const { external, own } = basemap(id);
    if (id === 'photoreal' || id === 'ion') this.element.append(this.credits);
    if (id === 'photoreal') return;
    if (id === 'ion') {
      const layer = ImageryLayer.fromProviderAsync(IonImageryProvider.fromAssetId(2));
      layer.errorEvent.addEventListener(() => this.events.onBasemapHealth(false));
      imageryLayers.add(layer);
      return;
    }
    if (own) {
      const provider = new OwnImageryProvider(this.tiles, own, this.quality.current.profile.name !== 'low');
      let failures = 0;
      provider.errorEvent.addEventListener(() => {
        if (++failures === 3 && this.basemap === id) this.events.onBasemapHealth(false);
      });
      imageryLayers.add(new ImageryLayer(provider as unknown as ImageryProvider));
      this.widget.scene.requestRender();
      return;
    }
    if (!external) return;
    // Bundled Natural Earth underneath: there is a planet even when the tile server is unreachable.
    imageryLayers.add(ImageryLayer.fromProviderAsync(TileMapServiceImageryProvider.fromUrl(buildModuleUrl('Assets/Textures/NaturalEarthII'))));
    const provider = new UrlTemplateImageryProvider({ url: external.url, maximumLevel: external.maxZoom, tilingScheme: new WebMercatorTilingScheme() });
    let failures = 0;
    provider.errorEvent.addEventListener(() => {
      if (++failures === 3 && this.basemap === id) this.events.onBasemapHealth(false);
    });
    imageryLayers.add(new ImageryLayer(provider));
    this.widget.scene.requestRender();
  }

  /**
   * Google's photographed city models, straight from Google with the visitor's own key. They are only
   * displayed: nothing is measured, copied or rebuilt from them, and no other map data is drawn on top.
   */
  private setPhotoreal(on: boolean): void {
    const { scene } = this.widget;
    scene.globe.show = !on;
    for (const { primitive } of this.batches.values()) primitive.show = !on;
    if (this.photoreal) scene.primitives.remove(this.photoreal); // also destroys it
    this.photoreal = null;
    if (!on) return;
    const { name } = this.quality.current.profile;
    const megabytes = { low: 128, balanced: 384, high: 1024 }[name] * 1_048_576;
    createGooglePhotorealistic3DTileset(
      { key: this.keys.google || undefined, onlyUsingWithGoogleGeocoder: true }, // the app leaves this mode before it shows a search result
      { maximumScreenSpaceError: { low: 32, balanced: 20, high: 12 }[name], cacheBytes: megabytes, maximumCacheOverflowBytes: megabytes / 2, showCreditsOnScreen: true },
    ).then(
      (tiles) => {
        if (this.basemap !== 'photoreal' || this.widget.isDestroyed()) return tiles.destroy();
        this.photoreal = tiles;
        scene.primitives.add(tiles);
        scene.requestRender();
      },
      () => this.basemap === 'photoreal' && this.events.onBasemapHealth(false),
    );
  }

  /** The point of the surface behind a pixel. */
  private surfaceAt(at: Cartesian2): Cartesian3 | undefined {
    const { scene, camera } = this.widget;
    if (!scene.globe.show) return camera.pickEllipsoid(at);
    const ray = camera.getPickRay(at);
    return ray && scene.globe.pick(ray, scene);
  }

  /* ---------------------------------------------------------------- camera */

  status(): MapStatus {
    const { scene, camera } = this.widget;
    const { clientWidth: w, clientHeight: h } = scene.canvas;
    const hit = this.surfaceAt(new Cartesian2(w / 2, h / 2));
    const eye = camera.positionCartographic;
    const centre = hit ? Cartographic.fromCartesian(hit) : eye;
    const distance = hit ? Cartesian3.distance(camera.positionWC, hit) : eye.height;
    const fovy = (camera.frustum as { fovy?: number }).fovy ?? 1;
    const r = camera.computeViewRectangle();
    let bbox: BBox | null = null;
    if (r && r.east > r.west && r.width < CMath.toRadians(120)) bbox = [r.west, r.south, r.east, r.north].map(CMath.toDegrees) as BBox;
    return {
      centre: [CMath.toDegrees(centre.longitude), CMath.toDegrees(centre.latitude)],
      metresPerPixel: (2 * distance * Math.tan(fovy / 2)) / Math.max(1, h),
      heading: eye.height > 5_000_000 ? 0 : CMath.toDegrees(CMath.zeroToTwoPi(camera.heading)) % 360,
      tilt: 90 + CMath.toDegrees(camera.pitch),
      bbox,
    };
  }

  flyTo({ position, bbox, radius }: { position: LonLat; bbox?: BBox; radius?: number }, instant = matchMedia('(prefers-reduced-motion: reduce)').matches): void {
    const { camera, scene } = this.widget;
    const duration = instant ? 0 : undefined;
    const wide = bbox && (bbox[2] - bbox[0] > 1.5 || bbox[3] - bbox[1] > 1.5);
    if (wide && !radius) {
      this.flight++;
      camera.flyTo({ destination: Rectangle.fromDegrees(...bbox), duration });
      return;
    }
    const half = radius ?? (bbox ? (Math.max((bbox[2] - bbox[0]) * Math.cos((position[1] * Math.PI) / 180), bbox[3] - bbox[1]) * 111_320) / 2 : 2500);
    const flight = ++this.flight;
    const go = (ground: number) => {
      if (flight !== this.flight) return; // a newer destination was chosen meanwhile
      this.flight++;
      camera.flyToBoundingSphere(new BoundingSphere(Cartesian3.fromDegrees(position[0], position[1], ground), half), {
        duration, offset: new HeadingPitchRange(0, CMath.toRadians(half < 3000 ? -48 : -80), Math.max(140, half * 2.4)),
        complete: () => camera.lookAtTransform(Matrix4.IDENTITY),
      });
      scene.requestRender();
    };
    // The surface at the destination is not loaded yet, so its height comes from the elevation data.
    if (!this.raised) return go(0);
    setTimeout(() => go(0), 1500);
    void this.workers.sample([position]).then(([h]) => go(Number.isFinite(h) ? h : 0), () => go(0));
  }

  zoomBy(factor: number): void {
    const { camera } = this.widget;
    const { metresPerPixel } = this.status();
    const distance = metresPerPixel * this.widget.canvas.clientHeight * 0.9;
    if (factor > 1) camera.zoomIn(Math.min(distance * (1 - 1 / factor), Math.max(0, camera.positionCartographic.height - 120)));
    else camera.zoomOut(distance * (1 / factor - 1));
    this.events.onSettled();
    this.widget.scene.requestRender();
  }

  resetNorth(): void {
    const { centre, metresPerPixel } = this.status();
    const range = (metresPerPixel * this.widget.canvas.clientHeight) / 0.9;
    const ground = this.groundAt(Cartographic.fromDegrees(...centre));
    this.widget.camera.flyToBoundingSphere(new BoundingSphere(Cartesian3.fromDegrees(centre[0], centre[1], ground), 1), { duration: 0.6, offset: new HeadingPitchRange(0, CMath.toRadians(-89), range), complete: () => this.widget.camera.lookAtTransform(Matrix4.IDENTITY) });
  }

  project(p: LonLat): [number, number] | null {
    const { scene, camera } = this.widget;
    const carto = Cartographic.fromDegrees(p[0], p[1]);
    const ground = camera.positionCartographic.height < 200_000 ? this.labelGround(p, carto) : 0;
    const world = Cartesian3.fromRadians(carto.longitude, carto.latitude, ground);
    // Behind the horizon when the surface there faces away from the eye.
    const toEye = Cartesian3.subtract(camera.positionWC, world, new Cartesian3());
    if (Cartesian3.dot(toEye, world) < 0) return null;
    const s = SceneTransforms.worldToWindowCoordinates(scene, world);
    return s ? [s.x, s.y] : null;
  }

  unproject(x: number, y: number): LonLat | null {
    const hit = this.surfaceAt(new Cartesian2(x, y));
    if (!hit) return null;
    const c = Cartographic.fromCartesian(hit);
    return [CMath.toDegrees(c.longitude), CMath.toDegrees(c.latitude)];
  }

  setInteractive(on: boolean): void {
    this.widget.scene.screenSpaceCameraController.enableInputs = on;
  }

  /* ------------------------------------------------------------- buildings */

  private pick(at: Cartesian2): string | null {
    const hit = this.widget.scene.pick(at, 6, 6) as { id?: unknown } | undefined;
    return typeof hit?.id === 'string' ? hit.id : null;
  }

  private colour(id: string, b: PlacedBuilding): Color {
    if (id === this.selected) return SELECTED;
    const { known, guessed, opacity } = buildingColours(this.basemap ?? 'map');
    return Color.fromCssColorString(b.known ? known : guessed).withAlpha(opacity);
  }

  addBuildings(key: string, list: PlacedBuilding[]): void {
    this.removeBuildings(key);
    if (!list.length) return;
    const ids = new Map<string, PlacedBuilding>();
    const instances: GeometryInstance[] = [];
    const ring = (r: LonLat[]) => Cartesian3.fromDegreesArray(r.flat());
    for (const b of list) {
      ids.set(b.building.id, b);
      const ground = this.raised ? b.ground : 0;
      const { outer, holes } = b.building.footprint;
      instances.push(
        new GeometryInstance({
          id: b.building.id,
          geometry: new PolygonGeometry({
            polygonHierarchy: new PolygonHierarchy(ring(outer), holes.map((h) => new PolygonHierarchy(ring(h)))),
            // Sunk a little so sloping ground doesn't open a gap beneath the walls.
            height: ground + b.base - (b.base ? 0 : 4),
            extrudedHeight: ground + b.height,
            vertexFormat: PerInstanceColorAppearance.VERTEX_FORMAT,
          }),
          attributes: { color: ColorGeometryInstanceAttribute.fromColor(this.colour(b.building.id, b)), show: new ShowGeometryInstanceAttribute(true) },
        }),
      );
    }
    const primitive = new Primitive({ show: this.basemap !== 'photoreal', geometryInstances: instances, appearance: new PerInstanceColorAppearance({ closed: true, translucent: buildingColours(this.basemap ?? 'map').opacity < 1 }), asynchronous: true, releaseGeometryInstances: true });
    this.widget.scene.primitives.add(primitive);
    this.batches.set(key, { primitive, ids });
    this.pumpUntilReady(primitive);
  }

  /** Primitives compile over several frames, which render-on-demand would otherwise never draw. */
  private pumpUntilReady(p: Primitive): void {
    const step = () => {
      if (p.isDestroyed() || this.widget.isDestroyed()) return;
      this.widget.scene.requestRender();
      if (!p.ready) setTimeout(step, 80);
    };
    step();
  }

  removeBuildings(key: string): void {
    const b = this.batches.get(key);
    if (!b) return;
    this.batches.delete(key);
    this.widget.scene.primitives.remove(b.primitive); // also destroys it
    this.widget.scene.requestRender();
  }

  select(id: string | null): void {
    const previous = this.selected;
    this.selected = id;
    for (const { primitive, ids } of this.batches.values()) {
      for (const k of [previous, id]) {
        const b = k ? ids.get(k) : undefined;
        if (!b || !k || !primitive.ready) continue;
        const a = primitive.getGeometryInstanceAttributes(k) as { color: Uint8Array } | undefined;
        if (a) a.color = ColorGeometryInstanceAttribute.toValue(this.colour(k, b));
      }
    }
    this.widget.scene.requestRender();
  }

  dispose(): void {
    for (const c of this.cleanups) c();
    this.handler.destroy();
    this.batches.clear();
    if (!this.widget.isDestroyed()) this.widget.destroy();
  }
}
