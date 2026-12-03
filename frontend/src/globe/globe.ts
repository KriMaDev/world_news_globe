/**
 * The 3D globe: globe.gl with NASA day, night and relief textures, atmosphere, stars,
 * coastlines and borders, the severity pillars (grouped where they crowd, see ../clusters.ts)
 * with their rings and count badges, auto-rotation and smooth camera moves, and the geography
 * view (countries coloured by severity, decluttered map labels, events as dots). Loaded lazily
 * by main.ts, so the page shell appears before three.js is downloaded.
 */

import Globe from 'globe.gl';
import {
  Color,
  MeshBasicMaterial,
  NoColorSpace,
  RepeatWrapping,
  SRGBColorSpace,
  TextureLoader,
  type Mesh,
  type PerspectiveCamera,
  type Texture,
  type Vector3,
  type LineSegments,
  type WebGLRenderer,
} from 'three';
import {
  clusterDegrees,
  clusterEvents,
  clusterOf,
  fanOut,
  clusterDaysOld,
  isOlder,
  markersUnder,
  type Cluster,
} from '../clusters';
import {
  angularDegrees,
  labelLevel,
  labelsFor,
  labelsInView,
  screenRadiusDegrees,
  flyTiltDegrees,
  lakeLabel,
  type CountryNews,
  type GeographyData,
  type LakeShape,
  type MapLabel,
  type MapView,
} from '../geography';
import { SEVERITY_STYLES } from '../severity';
import { CATEGORY_LABELS, hazardLabel, type GlobeEvent, type Severity } from '../types';
import { CATEGORY_ICONS } from './category-icons';
import { HAZARD_ICONS, iconIndex, iconSvg, type HazardIcon } from './hazard-icons';
import { createAtmosphere } from './atmosphere';
import { createDayNightMaterial, setSunDirection } from './daynight';
import { nearPlane } from './depth';
import { DetailLayer } from './detail';
import { createLines, createWaterLines, parseLines } from './lines';
import { PillarField, type ClearLook } from './markers';
import { PressTracker } from './press';
import { ResolutionGuard } from './resolution';
import { findShapeGroups, ShapeLayer, type Rgba } from './shapes';
import { ShoreIndex } from './shore';
import { createStars } from './stars';
import { sunPosition } from './sun';

export interface GlobeAppOptions {
  events: GlobeEvent[];
  reducedMotion: boolean;
  /** Called when a pillar (one event, or a group of several) is clicked or tapped. */
  onSelect: (cluster: Cluster) => void;
  /** Called with the camera's position whenever it moves (for the readout). */
  onView?: (view: { lat: number; lng: number; altitude: number }) => void;
  /** Geography view: a country (its shape or its name) was clicked. */
  onCountry?: (iso2: string) => void;
  /** Geography view: an ocean, sea, range, desert or peak label was clicked. */
  onPlace?: (label: MapLabel) => void;
  /** Geography view: the lines shown under a country's name when hovering it. */
  describeCountry?: (iso2: string) => string[];
  /** Called when auto-rotation is switched on or off (for the Rotate button). */
  onRotationChange?: (on: boolean) => void;
}

export interface GlobeApp {
  /** Shows these events (after filtering), regrouped for the current zoom; news wholly older
   * than `recentFrom` is drawn as small dots (null: none; filters.ts, recentFrom). */
  setEvents(events: GlobeEvent[], recentFrom?: number | null): void;
  /** Flies to an event (or group lead), seen from a little south so its pillar stands up. */
  flyTo(target: { lat: number; lng: number }): void;
  /** Flies straight over a point at a given altitude (for places). */
  flyOver(lat: number, lng: number, altitude: number): void;
  /** Highlights the pillar holding this event (or group), or none. */
  select(id: string | null): void;
  setReducedMotion(on: boolean): void;
  /** The Rotate button: rotation on (now) or off (until switched on again). */
  setRotating(on: boolean): void;
  /** While a card or list is open, rotation does not come back by itself. */
  setCardOpen(open: boolean): void;
  /** Which map to draw: the Geography map or the Atlas with this data, or the News map with
   * null. Call again whenever the filtered events change. */
  /** The map, each country's news (colour and symbol) and which of the three maps shows. */
  setGeography(data: GeographyData | null, news: Map<string, CountryNews>, view: MapView): void;
  rotateBy(degreesLng: number, degreesLat: number): void;
  /** Back to the view the globe opens on, at its starting distance. */
  showWholeGlobe(): void;
  zoomBy(factor: number): void;
}

/** Transparent, so the page's background and grid show behind the stars. */
const BACKGROUND = 'rgba(0, 0, 0, 0)';
const GLOBE_RADIUS = 100;
/** Pillars stand on the surface (just above it, so the ground spot is not hidden). */
const LIGHT_ALTITUDE = 0.002;
/** Coastlines and borders sit just above the surface, under the pillars. */
const LINE_ALTITUDE = 0.0012;
const RING_ALTITUDE = 0.004;
const BADGE_ALTITUDE = 0.004;
/** Country shapes in the geography view sit just above the coastlines... */
const COUNTRY_ALTITUDE = 0.0035;
/** ...lakes just above the countries (water over the country colour), and rivers and lake
 * shores above both. */
const LAKE_ALTITUDE = 0.0038;
const WATER_ALTITUDE = 0.0041;
/** Map labels this close to the globe's edge (cosine of the angle from the view's centre)
 * are hidden: they would be squeezed together there. */
const LABEL_EDGE = 0.3;
const DECLUTTER_MS = 120;
/** Most map labels in the page at once (only a few dozen fit on screen after decluttering). */
const MAX_HTML_LABELS = window.matchMedia('(any-pointer: coarse)').matches ? 150 : 250;
/** Labels are chosen again once the view has turned this far. */
const LABEL_REFRESH_DEGREES = 8;
const FOLLOW_VIEW_MS = 200;
/** How long to wait for globe.gl to finish building the country shapes. */
const ADOPT_MAX_FRAMES = 240;
/** Screen space a country's symbol takes when it shows without its name (half sizes, px). */
const SYMBOL_HALF: [number, number] = [11, 11];
/** Screen space a count badge keeps clear of labels (half width, half height in px). */
const BADGE_HALF: [number, number] = [14, 10];
/** Panels that map labels keep clear of. */
const LABEL_OBSTACLES = '.brand h1, .preview-note, .topbar-actions > *, .legend, .bottom-right > *';
/** Markers closer than this on screen (CSS px) are fanned out, so each can be tapped. */
const FAN_SPACING_PX = 60;
/** Markers closer than this on screen (CSS px) share a click, which lists all their events: a
 * fingertip on touch screens, less with a mouse. */
const SHARED_CLICK_PX = { touch: 40, mouse: 28 };
/** The fan is worked out again each time the zoom changes by this factor. */
const FAN_ZOOM_STEP = 1.35;
const FLY_MS = 1400;
const STEP_MS = 350;
const AUTO_ROTATE_SPEED = 0.35;
/** Auto-rotation comes back after this long without any interaction. */
const AUTO_ROTATE_RESUME_MS = 10_000;
const SUN_UPDATE_MS = 60_000;
/**
 * Closest zoom. NASA's sharp tiles (./detail.ts) take over from the globe's own images on the
 * way in; until they arrive (or if they can't load) the view is softer, but the zoom never
 * stops. It used to stop at 0.5 until the first tile showed, which felt like a broken zoom
 * whenever the tiles were slow (owner, 18 Nov 2026).
 */
const MIN_ALTITUDE = 0.15;
/** Furthest zoom, well past the point where the whole globe fits (phones start at 3.6). */
const MAX_ALTITUDE = 7;

/** Windows at least this wide (CSS pixels) get 4K textures; phones and small tablets 2K. */
const WIDE_SCREEN = 1024;

/** 4K textures only on wide screens whose graphics chip can hold them. */
function textureSize(renderer: WebGLRenderer): '2k' | '4k' {
  return renderer.capabilities.maxTextureSize >= 4096 && window.innerWidth >= WIDE_SCREEN
    ? '4k'
    : '2k';
}

/** Degrees the camera stays south of a chosen event: more on portrait screens, where the
 * card covers the lower part. */
function viewTilt(): number {
  return window.innerWidth < window.innerHeight ? 22 : 12;
}

/** Start further out on narrow (portrait) screens, so the whole globe fits across. */
function startAltitude(): number {
  return window.innerWidth < window.innerHeight ? 3.6 : 2.4;
}

/** `color` textures are sRGB images; data textures (elevation) are read as plain numbers. */
async function loadTexture(url: string, renderer: WebGLRenderer, color = true): Promise<Texture> {
  const texture = await new TextureLoader().loadAsync(url);
  texture.colorSpace = color ? SRGBColorSpace : NoColorSpace;
  texture.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  return texture;
}

function ringColor(cluster: Cluster): (t: number) => string {
  const hex = SEVERITY_STYLES[cluster.severity].color;
  const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
  return (t) => `rgba(${r}, ${g}, ${b}, ${((1 - t) * 0.75).toFixed(3)})`;
}

/** A hover label built from text nodes only: titles come from outside sources. An older
 * dot says its age, so its small size explains itself. */
function labelFor(cluster: Cluster, recentFrom: number | null): HTMLElement {
  const age = isOlder(cluster, recentFrom)
    ? `${clusterDaysOld(cluster, recentFrom!)} days old`
    : null;
  const label = document.createElement('div');
  label.className = 'globe-label';
  const title = document.createElement('strong');
  const meta = document.createElement('span');
  if (cluster.events.length > 1) {
    title.textContent = `${cluster.events.length} events near ${cluster.lead.place}`;
    meta.textContent = [
      `Most severe: ${SEVERITY_STYLES[cluster.severity].label}`,
      age,
      'click to list them',
    ]
      .filter(Boolean)
      .join(' · ');
  } else {
    title.textContent = cluster.lead.title;
    meta.textContent = [
      hazardLabel(cluster.lead),
      SEVERITY_STYLES[cluster.severity].label,
      cluster.lead.place,
      age,
    ]
      .filter(Boolean)
      .join(' · ');
  }
  label.append(title, meta);
  return label;
}

/** Keeps a button's pointer events from the globe, which would otherwise also treat the
 * press as a click on whatever lies beneath it (a country, a pillar). */
function shield(element: HTMLElement): void {
  for (const type of ['pointerdown', 'pointerup'] as const) {
    element.addEventListener(type, (event) => event.stopPropagation());
  }
  element.addEventListener('pointerdown', (down) => passDragToGlobe(element, down));
}

/** A finger or mouse that moves this far (CSS px) from a label is turning the globe. */
const DRAG_PX = 8;

/** Smallest area a tap can land in to choose a label or badge (CSS px). */
const TOUCH_TARGET_PX = 44;

/** The showing label or badge a tap at this point means, nearest first, or null. */
function labelUnder(container: HTMLElement, x: number, y: number): HTMLElement | null {
  let nearest: HTMLElement | null = null;
  let nearestDistance = Infinity;
  for (const element of container.querySelectorAll<HTMLElement>('.map-label, .cluster-badge')) {
    if (element.matches('.is-hidden, .is-crowded')) continue;
    const box = element.getBoundingClientRect();
    if (!box.width) continue;
    const dx = Math.abs(x - (box.x + box.width / 2));
    const dy = Math.abs(y - (box.y + box.height / 2));
    if (dx > Math.max(box.width, TOUCH_TARGET_PX) / 2) continue;
    if (dy > Math.max(box.height, TOUCH_TARGET_PX) / 2) continue;
    const distance = Math.hypot(dx, dy);
    if (distance < nearestDistance) {
      nearest = element;
      nearestDistance = distance;
    }
  }
  return nearest;
}

/**
 * For the mouse: labels and badges sit above the globe, so a press that moves is handed to it,
 * as if it had started on the map. A press that doesn't move stays an ordinary click. Touch
 * screens never come here: labels let fingers through (style.css), because a second finger
 * handed over like this was never seen lifting, and the globe then counted two fingers for good.
 */
function passDragToGlobe(element: HTMLElement, down: PointerEvent): void {
  // Captured: the label stops `pointerup` from bubbling (shield), and if this never saw it,
  // the next mouse movement would start a drag with no button held.
  const stop = (): void => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onEnd, true);
    window.removeEventListener('pointercancel', onEnd, true);
  };
  const onEnd = (event: PointerEvent): void => {
    if (event.pointerId === down.pointerId) stop();
  };
  const onMove = (move: PointerEvent): void => {
    if (move.pointerId !== down.pointerId) return;
    if (Math.hypot(move.clientX - down.clientX, move.clientY - down.clientY) < DRAG_PX) return;
    stop();
    const canvas = element.closest('.globe')?.querySelector('canvas');
    canvas?.dispatchEvent(new PointerEvent('pointerdown', down));
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onEnd, true);
  window.addEventListener('pointercancel', onEnd, true);
}

/** What the one HTML layer holds: group count badges and, in the geography view, map labels. */
type HtmlItem =
  | { type: 'badge'; cluster: Cluster; lat: number; lng: number }
  | { type: 'label'; label: MapLabel; lat: number; lng: number };

/** A map label (country, ocean, sea, range, desert, peak): a button that opens "About this
 * place". Not in the Tab order (like the count badges); hidden or crowded labels cannot be
 * clicked. */
function mapLabelFor(
  label: MapLabel,
  news: CountryNews | undefined,
  onClick: (label: MapLabel) => void,
): HTMLElement {
  const element = document.createElement('button');
  element.type = 'button';
  element.tabIndex = -1;
  element.className = `map-label kind-${label.kind}`;
  if (label.kind === 'country') dressCountry(element, label, news);
  else {
    element.textContent = label.kind === 'peak' ? `▲ ${label.text}` : label.text;
    element.title = `${label.type}: ${label.name} · click for more`;
  }
  element.addEventListener('click', (event) => {
    event.stopPropagation();
    onClick(label);
  });
  shield(element);
  return element;
}

/** The symbol of a country's main news: its category's, or its disaster's own. */
function newsIcon(news: CountryNews): HazardIcon {
  if (news.category !== 'natural-disasters') return CATEGORY_ICONS[news.category];
  return HAZARD_ICONS[iconIndex({ categories: ['natural-disasters'], hazard: news.hazard })!];
}

/** "War", or the disaster's type ("Earthquake") for natural disasters of a known type. */
function newsName(news: CountryNews): string {
  return (
    (news.category === 'natural-disasters' && hazardLabel({ hazard: news.hazard })) ||
    CATEGORY_LABELS[news.category]
  );
}

/**
 * A country's label on the Geography map: the symbol of its main news in its severity colour,
 * its name and "+2" for its other categories (docs/severity.md, "Geography view"); only the
 * symbol for a country too small for its name yet. Built with DOM calls only.
 */
function dressCountry(element: HTMLElement, label: MapLabel, news: CountryNews | undefined): void {
  element.classList.toggle('has-news', Boolean(news));
  // Which symbol shows ("war", or a disaster's type such as "EQ"), for tests and styles.
  if (news) element.dataset.symbol = newsIcon(news).code;
  else delete element.dataset.symbol;
  element.classList.toggle('is-symbol-only', Boolean(label.symbolOnly));
  const name = document.createElement('span');
  name.className = 'map-label-name';
  name.textContent = label.text;
  if (!news) {
    element.replaceChildren(name);
    element.title = `${label.type}: ${label.name} · click for more`;
    return;
  }
  const icon = iconSvg(newsIcon(news), SEVERITY_STYLES[news.severity].color);
  icon.classList.add('news-icon');
  const others = news.categories.length - 1;
  const parts: Node[] = [icon, name];
  if (others > 0) {
    const more = document.createElement('span');
    more.className = 'map-label-more';
    more.textContent = `+${others}`;
    parts.push(more);
  }
  element.replaceChildren(...parts);
  const also = others > 0 ? `, ${others} more categor${others === 1 ? 'y' : 'ies'}` : '';
  element.title = `${label.name}: main news ${newsName(news)} (${SEVERITY_STYLES[news.severity].label.toLowerCase()})${also} · click for more`;
  element.setAttribute('aria-label', element.title);
}

interface CountryFeature {
  iso2: string;
  name: string;
  geometry: { type: 'MultiPolygon'; coordinates: number[][][][] };
  lake?: undefined;
}

/** A lake, painted as water over the country colours in the geography view. */
interface LakeFeature {
  lake: LakeShape;
  name: string;
  geometry: { type: 'MultiPolygon'; coordinates: number[][][][] };
}

type ShapeFeature = CountryFeature | LakeFeature;

/** globe.gl's own shape objects are never drawn (./shapes.ts), only clicked and hovered. */
const pickMaterial = new MeshBasicMaterial();

/** Lakes: deep water blue, nearly opaque, unlit like the countries. */
const lakeTint = new Color('#123e66');
const LAKE_COLOR: Rgba = [lakeTint.r, lakeTint.g, lakeTint.b, 0.9];
/** Countries on the Atlas: invisible, but still there to tap. */
const NO_COLOR: Rgba = [0, 0, 0, 0];

/** A country's tint: its severity colour, or a faint neutral glass without events; unlit, so
 * the colours read the same on the night side. */
const countryColors = new Map<Severity | 'none', Rgba>();
function countryColor(severity: Severity | undefined): Rgba {
  const key = severity ?? 'none';
  let color = countryColors.get(key);
  if (!color) {
    const tint = new Color(severity ? SEVERITY_STYLES[severity].color : '#d6dae0');
    color = [tint.r, tint.g, tint.b, severity ? 0.42 : 0.05];
    countryColors.set(key, color);
  }
  return color;
}

/** The count badge at the foot of a group's pillar: a clear click target for the group.
 * Not in the Tab order (keyboard users reach every event through the event list). */
function badgeFor(cluster: Cluster, onSelect: (cluster: Cluster) => void): HTMLElement {
  const badge = document.createElement('button');
  badge.type = 'button';
  badge.className = 'cluster-badge';
  badge.tabIndex = -1;
  badge.textContent = String(cluster.events.length);
  badge.title = `${cluster.events.length} events near ${cluster.lead.place}`;
  badge.style.setProperty('--dot-color', SEVERITY_STYLES[cluster.severity].color);
  badge.addEventListener('click', (event) => {
    event.stopPropagation();
    onSelect(cluster);
  });
  shield(badge);
  return badge;
}

export async function createGlobeApp(
  container: HTMLElement,
  options: GlobeAppOptions,
): Promise<GlobeApp> {
  let reducedMotion = options.reducedMotion;
  let selectedId: string | null = null;
  let events = options.events;
  let recentFrom: number | null = null;
  let degrees = -1;
  let stateLines: LineSegments[] = [];
  let statesRequested = false;
  /** Zoomed right in: which zoom step the markers were last fanned out for. */
  let fanStep: number | null = null;
  /** Rings are sized in degrees; below altitude 1 they shrink with the zoom, so up close a
   * ring stays around its marker instead of covering the region. */
  let ringScale = 1;
  /** Degrees that keep fanned-out markers apart on screen, at the widest view of a zoom step. */
  const fanSpacing = (step: number): number =>
    (screenRadiusDegrees(FAN_ZOOM_STEP ** (step + 1), 0) * 2 * FAN_SPACING_PX) /
    Math.max(1, container.clientHeight);
  let clusters: Cluster[] = [];
  let geography: GeographyData | null = null;
  let mapView: MapView = 'news';
  let countryFeatures: CountryFeature[] = [];
  let lakeFeatures: LakeFeature[] = [];
  /** Rivers and lake shores, loaded the first time the geography view opens. */
  let waterLines: LineSegments[] = [];
  let waterRequested = false;
  let labelsAt = -1;
  /** The HTML layer's items, badges first, then labels by importance (for decluttering). */
  let htmlItems: HtmlItem[] = [];
  const labelElements = new Map<HtmlItem, HTMLElement>();
  const badgeElements = new WeakMap<HtmlItem, HTMLElement>();
  /** Each badge's measured half size (px); a group's count never changes. */
  const badgeSizes = new WeakMap<HTMLElement, [number, number]>();
  const labelSizes = new WeakMap<HTMLElement, [number, number]>();

  // No grow-in animation: the atmosphere is a separate object and would not grow with it.
  const globe = new Globe(container, {
    animateIn: false,
    rendererConfig: { antialias: true, alpha: true, powerPreference: 'high-performance' },
  });
  const renderer = globe.renderer();
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));

  const size = textureSize(renderer);
  const [day, night, topo] = await Promise.all([
    loadTexture(`/textures/day-${size}.webp`, renderer),
    loadTexture(`/textures/night-${size}.webp`, renderer),
    loadTexture(`/textures/topo-${size}.webp`, renderer, false),
  ]);
  const width = size === '4k' ? 4096 : 2048;
  // The detail patch reads elevation across the date line (./detail.ts).
  topo.wrapS = RepeatWrapping;
  const material = createDayNightMaterial({ day, night, topo, width, height: width / 2 });
  const sunVector = material.uniforms.sunDirection.value as Vector3;
  container.dataset.textures = size;

  const resize = (): void => {
    globe.width(container.clientWidth).height(container.clientHeight);
  };
  resize();
  window.addEventListener('resize', resize);

  const press = new PressTracker(DRAG_PX);
  window.addEventListener(
    'pointerdown',
    (event) => press.down(event.pointerId, event.clientX, event.clientY),
    true,
  );
  window.addEventListener(
    'pointermove',
    (event) => press.move(event.pointerId, event.clientX, event.clientY),
    true,
  );
  for (const type of ['pointerup', 'pointercancel'] as const) {
    window.addEventListener(type, (event) => press.up(event.pointerId), true);
  }
  // On touch screens every finger goes straight to the globe, so a gesture can start anywhere.
  // A real tap is then matched to the label or badge it landed on.
  if (window.matchMedia('(any-pointer: coarse)').matches) {
    renderer.domElement.addEventListener('pointerup', (event) => {
      if (!press.wasTap) return;
      const element = labelUnder(container, event.clientX, event.clientY);
      if (!element) return;
      press.cancelTap();
      element.click();
    });
  }

  const pillarCoords = (lat: number, lng: number) => globe.getCoords(lat, lng, LIGHT_ALTITUDE);

  /** What a click on a marker opens: it, or the list of every marker touching it on screen
   * (clusters.ts, markersUnder). */
  const underClick = (hit: Cluster): Cluster =>
    markersUnder(
      hit,
      clusters,
      (cluster) => globe.getScreenCoords(cluster.lat, cluster.lng, LIGHT_ALTITUDE),
      window.matchMedia('(any-pointer: coarse)').matches
        ? SHARED_CLICK_PX.touch
        : SHARED_CLICK_PX.mouse,
    );
  let pillars = new PillarField([], pillarCoords);
  // Low-severity markers on shores, islands and the night side are drawn clearer
  // (./markers.ts); the shores are known once the coastlines have loaded.
  let shore: ShoreIndex | null = null;
  const clearLook: ClearLook = {
    nearShore: (lat, lng) => shore?.near(lat, lng) ?? false,
    sunDirection: sunVector,
  };

  globe
    .backgroundColor(BACKGROUND)
    .globeMaterial(material)
    .showAtmosphere(false)
    .customThreeObject((d) => pillars.hitTarget(d as Cluster))
    .customThreeObjectUpdate((obj, d) => {
      const cluster = d as Cluster;
      pillars.placeHitTarget(
        obj as Mesh,
        globe.getCoords(cluster.lat, cluster.lng, LIGHT_ALTITUDE),
      );
    })
    .customLayerLabel((d) => labelFor(d as Cluster, recentFrom))
    .onCustomLayerClick((d) => {
      if (press.wasTap) options.onSelect(underClick(d as Cluster));
    })
    .ringAltitude(RING_ALTITUDE)
    .ringColor((d: object) => ringColor(d as Cluster))
    .ringMaxRadius((d) => ((d as Cluster).severity === 'critical' ? 5 : 3.2) * ringScale)
    .ringPropagationSpeed((d) => ((d as Cluster).severity === 'critical' ? 3.2 : 2) * ringScale)
    .ringRepeatPeriod(
      (d: object) => (SEVERITY_STYLES[(d as Cluster).severity].pulseSeconds ?? 2) * 1000,
    )
    .htmlLat((d) => (d as HtmlItem).lat)
    .htmlLng((d) => (d as HtmlItem).lng)
    .htmlAltitude(BADGE_ALTITUDE)
    .htmlElement((d) => {
      const item = d as HtmlItem;
      if (item.type === 'badge') {
        const badge = badgeFor(item.cluster, options.onSelect);
        badgeElements.set(item, badge);
        return badge;
      }
      const element = mapLabelFor(item.label, newsOf(item.label), (label) =>
        label.iso2 ? options.onCountry?.(label.iso2) : options.onPlace?.(label),
      );
      labelElements.set(item, element);
      return element;
    })
    // Flat shapes: no sides, and no outline (the borders are drawn already, see ./lines.ts).
    .polygonCapMaterial(() => pickMaterial)
    .polygonSideColor(() => '')
    .polygonStrokeColor(() => '')
    .polygonAltitude((d) => ((d as ShapeFeature).lake ? LAKE_ALTITUDE : COUNTRY_ALTITUDE))
    // globe.gl's own cut is replaced by an exact one when the shapes are adopted (./cap.ts,
    // ./shapes.ts); its coarsest is the quickest to build meanwhile.
    .polygonCapCurvatureResolution(180)
    .polygonsTransitionDuration(0)
    .polygonLabel((d) => {
      const shape = d as ShapeFeature;
      if (shape.lake && mapView !== 'atlas') return '';
      const label = document.createElement('div');
      label.className = 'globe-label';
      const title = document.createElement('strong');
      title.textContent = shape.name;
      label.append(title);
      if (shape.lake) {
        const span = document.createElement('span');
        span.textContent = 'Lake · click for more';
        label.append(span);
        return label;
      }
      for (const line of options.describeCountry?.(shape.iso2) ?? []) {
        const span = document.createElement('span');
        span.textContent = line;
        label.append(span);
      }
      return label;
    })
    .onPolygonClick((d) => {
      if (!press.wasTap) return;
      const shape = d as ShapeFeature;
      if (!shape.lake) options.onCountry?.(shape.iso2);
      else if (geography && mapView === 'atlas')
        options.onPlace?.(lakeLabel(shape.lake, geography));
    })
    .htmlElementVisibilityModifier((el, isVisible) => {
      el.classList.toggle('is-hidden', !isVisible);
    })
    .htmlTransitionDuration(0);

  /** Rings pulse in the news view only (and never with reduced motion). */
  const ringClusters = (): Cluster[] =>
    reducedMotion || geography
      ? []
      : clusters.filter((c) => SEVERITY_STYLES[c.severity].rings && !isOlder(c, recentFrom));

  /** Markers belong to the News map; the others have none to see or to tap. */
  const showMarkers = (): void => {
    pillars.group.visible = mapView === 'news';
    container.dataset.markers = mapView === 'news' ? 'on' : 'off';
  };

  /** The same item for the same label or group, so the page keeps its element between
   * refreshes instead of rebuilding it. */
  const labelItems = new Map<string, HtmlItem>();
  const badgeItems = new WeakMap<Cluster, HtmlItem>();
  let labelsCentre = { lat: 0, lng: 0, altitude: 2 };

  /** The group badges and, in the geography view, the map labels for the current view. Only
   * labels that can be on screen are kept in the page: every one is moved on every frame. */
  const refreshHtml = (): void => {
    // Badges in the order they claim room (see declutter): newer groups, then bigger ones.
    const items: HtmlItem[] = clusters
      .filter((c) => mapView === 'news' && c.events.length > 1)
      .map((cluster) => ({ cluster, older: isOlder(cluster, recentFrom) }))
      .sort(
        (a, b) =>
          Number(a.older) - Number(b.older) || b.cluster.events.length - a.cluster.events.length,
      )
      .map(({ cluster }) => {
        let item = badgeItems.get(cluster);
        if (!item) {
          item = { type: 'badge', cluster, lat: cluster.lat, lng: cluster.lng };
          badgeItems.set(cluster, item);
        }
        return item;
      });
    if (geography) {
      const pov = globe.pointOfView();
      labelsCentre = pov;
      const all = labelsFor(pov.altitude, geography, mapView, newsShown());
      const aspect = container.clientWidth / Math.max(1, container.clientHeight);
      const shown = labelsInView(all, pov.lat, pov.lng, pov.altitude, MAX_HTML_LABELS, aspect);
      for (const label of shown) {
        let item = labelItems.get(label.id);
        if (!item) {
          item = { type: 'label', label, lat: label.lat, lng: label.lng };
          labelItems.set(label.id, item);
        }
        items.push(item);
      }
    }
    htmlItems = items;
    globe.htmlElementsData(items);
  };

  /**
   * Hides count badges that sit near the globe's edge or would overlap a badge placed before
   * them (newer and bigger groups first; owner, 19 Nov 2026: 14 days piled them up), then map
   * labels that would overlap a more important one or a badge, or that sit near the globe's
   * edge. Labels are placed in order of importance, so the most important always shows. A
   * hidden badge's marker can still be clicked.
   */
  const declutter = (): void => {
    const view = camera.position.clone().normalize();
    // The page's own panels (title, switches, legend, readout) are taken first, so labels
    // never sit behind them, and labels must fit inside the globe's area.
    const area = container.getBoundingClientRect();
    const placed: [number, number, number, number][] = [];
    for (const panel of document.querySelectorAll<HTMLElement>(LABEL_OBSTACLES)) {
      const r = panel.getBoundingClientRect();
      if (r.width > 0)
        placed.push([
          r.left - area.left,
          r.top - area.top,
          r.right - area.left,
          r.bottom - area.top,
        ]);
    }
    const inside = (box: [number, number, number, number]): boolean =>
      box[0] >= 0 && box[1] >= 0 && box[2] <= area.width && box[3] <= area.height;
    const overlaps = (
      box: [number, number, number, number],
      boxes: [number, number, number, number][],
    ): boolean =>
      boxes.some((b) => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1]);
    const free = (box: [number, number, number, number]): boolean => !overlaps(box, placed);
    const badgeBoxes: [number, number, number, number][] = [];
    for (const item of htmlItems) {
      const point = globe.getCoords(item.lat, item.lng, BADGE_ALTITUDE);
      const facing =
        (point.x * view.x + point.y * view.y + point.z * view.z) /
        Math.hypot(point.x, point.y, point.z);
      const screen = globe.getScreenCoords(item.lat, item.lng, BADGE_ALTITUDE);
      if (item.type === 'badge') {
        const element = badgeElements.get(item);
        let size = element ? badgeSizes.get(element) : undefined;
        if (element && !size && element.offsetWidth > 0) {
          size = [element.offsetWidth / 2 + 1, element.offsetHeight / 2 + 1];
          badgeSizes.set(element, size);
        }
        const [w, h] = size ?? BADGE_HALF;
        const box: [number, number, number, number] = [
          screen.x - w,
          screen.y - h,
          screen.x + w,
          screen.y + h,
        ];
        const shows = facing > LABEL_EDGE && !overlaps(box, badgeBoxes);
        element?.classList.toggle('is-crowded', !shows);
        if (shows) {
          badgeBoxes.push(box);
          placed.push(box);
        }
        continue;
      }
      const element = labelElements.get(item);
      if (!element) continue;
      const symbolOnly = Boolean(item.label.symbolOnly);
      const hasSymbol = element.classList.contains('has-news');
      let size: [number, number] | undefined = symbolOnly ? SYMBOL_HALF : labelSizes.get(element);
      if (!size && element.offsetWidth > 0) {
        // Measured at full size: a label shown as its symbol alone is narrower.
        element.classList.remove('is-compact');
        size = [element.offsetWidth / 2 + 4, element.offsetHeight / 2 + 2];
        labelSizes.set(element, size);
      }
      // On its point if there is room, else just below or above it (e.g. clear of a badge),
      // else, for a country with news, its symbol alone on its point.
      let box: [number, number, number, number] | null = null;
      let shift = 0;
      let compact = false;
      if (size && facing > LABEL_EDGE) {
        for (const dy of [0, size[1] * 2, -size[1] * 2]) {
          const y = screen.y + dy;
          const candidate: [number, number, number, number] = [
            screen.x - size[0],
            y - size[1],
            screen.x + size[0],
            y + size[1],
          ];
          if (inside(candidate) && free(candidate)) {
            box = candidate;
            shift = dy;
            break;
          }
        }
        if (!box && hasSymbol && !symbolOnly) {
          const [w, h] = SYMBOL_HALF;
          const candidate: [number, number, number, number] = [
            screen.x - w,
            screen.y - h,
            screen.x + w,
            screen.y + h,
          ];
          if (inside(candidate) && free(candidate)) {
            box = candidate;
            compact = true;
          }
        }
      }
      element.classList.toggle('is-compact', compact);
      element.classList.toggle('is-crowded', box === null);
      element.style.translate = shift ? `0 ${shift}px` : '';
      if (box) placed.push(box);
    }
  };

  /** Rebuilds the pillars, rings and badges for the current events and grouping. */
  const regroup = (): void => {
    clusters = fanOut(clusterEvents(events, degrees), fanStep === null ? 0 : fanSpacing(fanStep));
    container.dataset.fanned = String(clusters.filter((c) => c.anchor).length);
    pillars.dispose();
    pillars = new PillarField(clusters, pillarCoords, recentFrom, clearLook);
    container.dataset.older = String(pillars.olderCount);
    container.dataset.shore = shore ? String(pillars.shoreCount) : '';
    showMarkers();
    globe.scene().add(pillars.group);
    globe.customLayerData(mapView === 'news' ? clusters : []).ringsData(ringClusters());
    refreshHtml();
  };

  /** Regroups only when the zoom crosses a grouping step. */
  const regroupForAltitude = (altitude: number): void => {
    const next = clusterDegrees(altitude);
    // Only the News map has markers to fan out.
    const step =
      next === 0 && mapView === 'news'
        ? Math.floor(Math.log(altitude) / Math.log(FAN_ZOOM_STEP))
        : null;
    if (next === degrees && step === fanStep) return;
    degrees = next;
    fanStep = step;
    ringScale = Math.min(1, Math.max(0.08, altitude));
    regroup();
  };

  const camera = globe.camera() as PerspectiveCamera;
  globe.scene().add(createStars(2000, Math.min(camera.far * 0.8, 20_000)));
  globe.scene().add(createAtmosphere(GLOBE_RADIUS, sunVector));

  // Coastlines and borders: loaded after the globe shows; the globe works without them.
  void fetch('/geo/lines.bin')
    .then((response) =>
      response.ok ? response.arrayBuffer() : Promise.reject(new Error(`HTTP ${response.status}`)),
    )
    .then((buffer) => {
      const coords = (lat: number, lng: number) => globe.getCoords(lat, lng, LINE_ALTITUDE);
      const data = parseLines(buffer);
      for (const lines of createLines(data, coords, sunVector)) globe.scene().add(lines);
      shore = new ShoreIndex(data.coastlines);
      if (events.length > 0) regroup();
    })
    .catch((error: unknown) => console.warn('Coastlines and borders unavailable:', error));

  /** The lines between the US states, on the Geography map and the Atlas. */
  function loadStates(): void {
    if (statesRequested) return;
    statesRequested = true;
    void fetch('/geo/states.bin')
      .then((response) =>
        response.ok ? response.arrayBuffer() : Promise.reject(new Error(`HTTP ${response.status}`)),
      )
      .then((buffer) => {
        const coords = (lat: number, lng: number) => globe.getCoords(lat, lng, WATER_ALTITUDE);
        stateLines = createLines(parseLines(buffer), coords, sunVector);
        for (const line of stateLines) {
          line.visible = geography !== null;
          globe.scene().add(line);
        }
      })
      .catch((error: unknown) => console.warn('US state lines unavailable:', error));
  }

  /** Rivers and lake shores for the geography view; the map works without them. */
  function loadWater(): void {
    if (waterRequested) return;
    waterRequested = true;
    void fetch('/geo/water.bin')
      .then((response) =>
        response.ok ? response.arrayBuffer() : Promise.reject(new Error(`HTTP ${response.status}`)),
      )
      .then((buffer) => {
        const coords = (lat: number, lng: number) => globe.getCoords(lat, lng, WATER_ALTITUDE);
        waterLines = createWaterLines(parseLines(buffer), coords, sunVector);
        for (const line of waterLines) {
          line.visible = mapView === 'atlas';
          globe.scene().add(line);
        }
      })
      .catch((error: unknown) => console.warn('Rivers and lakes unavailable:', error));
  }

  // Sharp NASA tiles over the area in view when zooming in.
  const minAltitude = MIN_ALTITUDE;
  const detail = new DetailLayer({
    base: material,
    renderer,
    coords: (lat, lng, altitude) => globe.getCoords(lat, lng, altitude),
    sun: sunVector,
    maxTiles: size === '4k' ? 6 : 4,
    onFirstTile: () => {
      container.dataset.detail = 'on';
    },
  });
  globe.scene().add(detail.mesh);
  const updateDetail = (pov: { lat: number; lng: number; altitude: number }): void => {
    const screenPx = container.clientHeight * Math.min(window.devicePixelRatio, 2);
    detail.update(pov, camera.fov, container.clientWidth / container.clientHeight, screenPx);
  };

  /** Groups and labels follow the camera a few times a second, not on every frame. */
  let viewTimer = 0;
  const followView = (): void => {
    viewTimer = 0;
    const pov = globe.pointOfView();
    regroupForAltitude(pov.altitude);
    if (!geography) return;
    const level = labelLevel(pov.altitude);
    const moved = angularDegrees(pov.lat, pov.lng, labelsCentre.lat, labelsCentre.lng);
    // Close up the view is small, so the labels are chosen again after a shorter move.
    const aspect = container.clientWidth / Math.max(1, container.clientHeight);
    const refreshAfter = Math.min(
      LABEL_REFRESH_DEGREES,
      screenRadiusDegrees(pov.altitude, aspect) * 0.3,
    );
    // Zooming out shows more of the map, so the labels are chosen again for that too.
    const zoomed = Math.abs(Math.log(pov.altitude / labelsCentre.altitude)) > 0.12;
    if (level !== labelsAt || moved > refreshAfter || zoomed) {
      labelsAt = level;
      refreshHtml();
    }
  };

  /** The near plane follows the zoom, so map shapes never flicker against the globe. */
  const fitNearPlane = (altitude: number): void => {
    const near = nearPlane(altitude);
    if (Math.abs(near - camera.near) < near * 0.01) return;
    camera.near = near;
    camera.updateProjectionMatrix();
  };

  globe.onZoom((pov) => {
    fitNearPlane(pov.altitude);
    updateDetail(pov);
    if (!viewTimer) viewTimer = window.setTimeout(followView, FOLLOW_VIEW_MS);
    options.onView?.(pov);
  });

  // The sun, now and every minute.
  const updateSun = (): void => {
    const sun = sunPosition(new Date());
    setSunDirection(material, globe.getCoords(sun.lat, sun.lng, 0));
  };
  updateSun();
  window.setInterval(updateSun, SUN_UPDATE_MS);

  /** The view the globe opens on: on the side where the day meets the night. */
  const startView = (): { lat: number; lng: number; altitude: number } => ({
    lat: 22,
    lng: sunPosition(new Date()).lng + 40,
    altitude: startAltitude(),
  });
  globe.pointOfView(startView());
  fitNearPlane(globe.pointOfView().altitude);
  regroupForAltitude(globe.pointOfView().altitude);
  options.onView?.(globe.pointOfView());

  // Zoom limits (globe.gl allows from the surface to 100 radii out).
  const controls = globe.controls();
  controls.minDistance = GLOBE_RADIUS * (1 + minAltitude);
  controls.maxDistance = GLOBE_RADIUS * (1 + MAX_ALTITUDE);
  const clampAltitude = (altitude: number): number =>
    Math.max(minAltitude, Math.min(MAX_ALTITUDE, altitude));

  // Zoom goes straight in and out. globe.gl's zoom towards the pointer fights its own rule that
  // the camera always faces the centre: a pinch made the view wander, and the wheel got stuck.
  controls.zoomToCursor = false;
  controls.addEventListener('start', () => detail.setGesturing(true));
  controls.addEventListener('end', () => detail.setGesturing(false));

  // Auto-rotation: the Rotate button switches it on or off (off at first with reduced
  // motion). Any interaction pauses it; it comes back after 10 s, but not while a card is
  // open, unless the Rotate button is pressed.
  controls.autoRotateSpeed = AUTO_ROTATE_SPEED;
  let rotationOn = !reducedMotion;
  let idle = true;
  let cardOpen = false;
  let forced = false;
  let resumeTimer = 0;
  const applyRotation = (): void => {
    controls.autoRotate = rotationOn && idle && (!cardOpen || forced);
  };
  const pauseAutoRotate = (): void => {
    idle = false;
    forced = false;
    applyRotation();
    window.clearTimeout(resumeTimer);
    resumeTimer = window.setTimeout(() => {
      idle = true;
      applyRotation();
    }, AUTO_ROTATE_RESUME_MS);
  };
  controls.addEventListener('start', pauseAutoRotate);
  applyRotation();

  // Countries and lakes, drawn as one object once globe.gl has built its own (./shapes.ts).
  const shapeLayer = new ShapeLayer();
  globe.scene().add(shapeLayer.mesh);
  /** Each country's news: its colour and, on the Geography map, its symbol. */
  let countryNewsMap = new Map<string, CountryNews>();
  const newsShown = (): Map<string, CountryNews> =>
    mapView === 'geo' ? countryNewsMap : new Map<string, CountryNews>();
  const newsOf = (label: MapLabel): CountryNews | undefined =>
    label.iso2 ? newsShown().get(label.iso2) : undefined;
  let shapesWanted = 0;
  const colorOfShape = (shape: unknown): Rgba => {
    const feature = shape as ShapeFeature;
    if (feature.lake) return LAKE_COLOR;
    return mapView === 'atlas'
      ? NO_COLOR
      : countryColor(countryNewsMap.get(feature.iso2)?.severity);
  };
  const adoptShapes = (shapes: ShapeFeature[], wanted: number): void => {
    const expected = shapes.reduce((sum, s) => sum + s.geometry.coordinates.length, 0);
    let frames = 0;
    const attempt = (): void => {
      if (wanted !== shapesWanted) return;
      const groups = findShapeGroups(globe.scene());
      frames += 1;
      if (groups.length >= expected || (groups.length > 0 && frames > ADOPT_MAX_FRAMES)) {
        shapeLayer.adopt(groups, colorOfShape);
        container.dataset.shapes = String(groups.length);
      } else if (frames <= ADOPT_MAX_FRAMES * 2) {
        window.requestAnimationFrame(attempt);
      }
    };
    attempt();
  };

  // Pulses and pillar sizes: one loop for every light.
  const start = performance.now();
  const resolution = new ResolutionGuard(renderer.getPixelRatio());
  let lastFrame = start;
  let lastDeclutter = 0;
  const tick = (now: number): void => {
    const sharper = resolution.frame(now - lastFrame);
    lastFrame = now;
    if (sharper !== null) renderer.setPixelRatio(sharper);
    // The Geography map's labels, and the News map's count badges.
    if (htmlItems.length > 0 && now - lastDeclutter > DECLUTTER_MS) {
      lastDeclutter = now;
      declutter();
    }
    detail.tick(now);
    pillars.pulse((now - start) / 1000, reducedMotion);
    const highlighted = selectedId ? (clusterOf(clusters, selectedId)?.id ?? selectedId) : null;
    pillars.update(camera.position.length(), highlighted);
    window.requestAnimationFrame(tick);
  };
  window.requestAnimationFrame(tick);

  // Nothing to draw while the tab is hidden.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) globe.pauseAnimation();
    else globe.resumeAnimation();
  });

  const move = (pov: { lat: number; lng: number; altitude: number }, ms: number): void => {
    pauseAutoRotate();
    globe.pointOfView(pov, reducedMotion ? 0 : ms);
  };

  return {
    setEvents(next, cut = null) {
      events = next;
      recentFrom = cut;
      regroup();
    },
    flyTo(target) {
      // Look from a little south of the target, so its pillar is seen standing up and it
      // sits above the screen's middle, clear of the card.
      const current = globe.pointOfView();
      const altitude = Math.min(current.altitude, 1.6);
      const lat = Math.max(-80, Math.min(80, target.lat - flyTiltDegrees(viewTilt(), altitude)));
      move({ lat, lng: target.lng, altitude }, FLY_MS);
    },
    flyOver(lat, lng, altitude) {
      move({ lat, lng, altitude: clampAltitude(altitude) }, FLY_MS);
    },
    select(id) {
      selectedId = id;
    },
    setReducedMotion(on) {
      reducedMotion = on;
      globe.ringsData(ringClusters());
    },
    setRotating(on) {
      rotationOn = on;
      window.clearTimeout(resumeTimer);
      idle = true;
      forced = on;
      applyRotation();
      options.onRotationChange?.(on);
    },
    setCardOpen(open) {
      cardOpen = open;
      if (open) forced = false;
      // Closing a card starts the 10 s before rotation comes back.
      if (!open) pauseAutoRotate();
      else applyRotation();
    },
    setGeography(data, news, view) {
      const switched = (data === null) !== (geography === null);
      const viewChanged = view !== mapView;
      geography = data;
      mapView = view;
      container.dataset.view = view;
      if (data && countryFeatures.length === 0) {
        countryFeatures = data.countries.map((c) => ({
          iso2: c.iso2,
          name: c.name,
          geometry: { type: 'MultiPolygon', coordinates: c.polygons },
        }));
        lakeFeatures = data.lakes.map((lake) => ({
          lake,
          name: lake.name,
          geometry: { type: 'MultiPolygon', coordinates: lake.polygons },
        }));
      }
      const newsChanged = news !== countryNewsMap;
      countryNewsMap = news;
      if (switched) {
        const shapes = data ? [...countryFeatures, ...lakeFeatures] : [];
        globe.polygonsData(shapes);
        shapesWanted += 1;
        if (data) adoptShapes(shapes, shapesWanted);
        else {
          shapeLayer.clear();
          delete container.dataset.shapes;
        }
      } else {
        shapeLayer.paint(colorOfShape);
      }
      if (view === 'atlas') loadWater();
      for (const line of waterLines) line.visible = view === 'atlas';
      if (data) loadStates();
      for (const line of stateLines) line.visible = data !== null;
      if (viewChanged) {
        regroupForAltitude(globe.pointOfView().altitude);
        showMarkers();
        globe.customLayerData(view === 'news' ? clusters : []);
        globe.ringsData(ringClusters());
        labelsAt = labelLevel(globe.pointOfView().altitude);
      }
      if (newsChanged || viewChanged) {
        // The labels already in the page take their new symbols; sizes are measured again.
        for (const [item, element] of labelElements) {
          if (item.type !== 'label' || item.label.kind !== 'country') continue;
          dressCountry(element, item.label, newsOf(item.label));
          labelSizes.delete(element);
        }
        refreshHtml();
      }
    },
    rotateBy(degreesLng, degreesLat) {
      const p = globe.pointOfView();
      const lat = Math.max(-85, Math.min(85, p.lat + degreesLat));
      move({ lat, lng: p.lng + degreesLng, altitude: p.altitude }, STEP_MS);
    },
    showWholeGlobe() {
      move(startView(), FLY_MS);
    },
    zoomBy(factor) {
      const p = globe.pointOfView();
      const altitude = clampAltitude(p.altitude * factor);
      move({ lat: p.lat, lng: p.lng, altitude }, STEP_MS);
    },
  };
}
